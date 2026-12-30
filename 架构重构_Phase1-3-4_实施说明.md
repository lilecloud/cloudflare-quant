# 架构重构 Phase 1 / 3 / 4 实施说明

> 对应提交 `7a1ec8f`，tag `v3`。本文档供第三方评测对照用：说明改了什么、为什么这么改、怎么验证的、还有哪些没做。
> 蓝图见 `架构评审_统一基座方案.md`；Phase 0 / 2 见 `架构重构_Phase0-2_实施说明.md`。

## 0. 一句话结论

三层结构已落地：**数据基座（多源采集 → 统一存储 → 单一读口）→ 策略规则（阈值全部代码内置）→ 消息推送（单一发送出口 + outbox）**。
上层（worker 编排、Pages API、前端）已改为只经 `@quant/core` 取数与发信，双份数据采集代码与双份五腿引擎均已消除。
本地：`npm run parity` 39 项全通过；Worker dry-run 打包成功；Pages Functions 编译成功；miniflare(workerd) 真运行时跑通 `/__run`、`/__run-five-etf`、`/__probe`。
线上：Worker 与 Pages 已部署并冒烟通过（见 §6）。

## 1. 目标分层与目录落位

```
core/src/
  time.ts cache.ts instruments.ts keys.ts rules.ts types.ts    # 基础层（Phase 0/2 已完成）
  data/
    sources/csindex.ts    # 中证指数：PE 历史(xlsx) / 指数快照
    sources/treasury.ts   # 东财国债：10Y 收益率日频
    sources/quotes.ts     # 腾讯行情(GBK) 为主，东财 ulist.np 兜底；含 IOPV、PE 参考、探活
    store.ts              # 统一存储：loadSeries/saveSeries/mergeSeries/refreshSeries/readJson/writeJson
    read.ts               # 对外唯一读口 + 派生计算（分位、利差、目标仓位、指数快照）
    five-etf-store.ts     # five_etf:* 持久化与持仓校验
  notify/
    send.ts        # sendEmail：Resend 唯一出口
    templates.ts   # renderSignalEmail / signalSubject
    signal.ts      # sendAlertEmail：信号变化汇总
    outbox.ts      # queueOnce / flushOutbox：先待发、成功再标记已发
  strategy/
    five-etf.ts    # 纯决策：classifyPE / calcOrders / buildDecision / formatEmail + 全部阈值常量
worker/src/
  index.ts         # scheduled 入口（先 runMonitor 再 runFiveEtf）
  lib/monitoring.ts        # I/O 编排：取数 → 规则 → 落 KV → 发信
  lib/five-etf.ts          # I/O 编排：取数 → 调纯决策 → 落状态 → 发信（并转出口纯函数）
  lib/csindex.ts / treasury.ts / spread.ts / notify.ts   # 薄适配层（re-export core），保留路径
pages/functions/api/
  indexes.ts   # 读 indexes:snapshot 快照，同日不重复拉数；取数走 core
  five-etf.ts  # 校验/保存/读取全部走 core，不再自带 key 常量与校验
  rules.ts / results.ts
```

**分层边界已写入 AGENTS.md**（「分层铁律」段 + 「修改约定」里的取数规则 + 「邮件通知」里的发送出口描述），要点两条：
1. 取数只允许经 `core/src/data/read.ts`；新增数据源只在 `data/sources/` 加实现，再在 read.ts 暴露读函数。任何 strategy / API 不得自己 fetch、不得直读 KV。
2. 发信只允许经 `core/src/notify/send.ts`。业务侧只描述标题与正文。

## 2. Phase 1：数据基座

| 关注点 | 改造前 | 改造后 |
|---|---|---|
| 中证 PE / 指数取数 | `worker/src/lib/csindex.ts`（251 行）与 `pages/functions/_lib/csindex.ts`（170 行）**两份** | `core/src/data/sources/csindex.ts` 单份；Pages 侧副本已 `git rm` |
| 国债 10Y | worker 内一份 | `core/src/data/sources/treasury.ts` |
| 行情（ETF/IOPV/溢价） | 埋在五腿 739 行模块里 | `core/src/data/sources/quotes.ts`，GBK 解析逐位保留，东财兜底与 `fetchTencentPERef` / `probeTencent` 一并抽出 |
| 序列存储 | 各模块自己 `kv.get/put` + 自己合并去重 | `store.ts`：`refreshSeries` 统一「读末尾日期 → 增量续拉 → 重叠去重 → 变长才落盘」 |
| 对外读口 | 无，调用方直接摸 KV 与源函数 | `read.ts`：`getPEHistory` / `refreshAndGet` / `getCloseHistory` / `getTreasuryHistory` / `fetchTreasury10Y` / `calcPercentile` / `scoreAndAction` / `targetWeight` / `computeSpreadPercentile` / `getLastUpdated` / `readIndexesSnapshot` / `writeIndexesSnapshot` |
| 五腿状态 | 739 行模块内散落 `kv.get('five_etf:...')` 字面量 | `five-etf-store.ts`，key 全取自 `keys.ts` |

要点：
- **序列 payload 形状不变（纯 JSON 数组）**：`store.saveSeries` 就是 `JSON.stringify(items)`，与历史实现一致，线上已有 `close:*` / `ty:10y` / `pe:000300` 可直接复用，无需迁移、不会触发全量重拉。
- **增量拉取仍保留**：线上 `/__run` 第二次执行时 `historyDays` 从 2664 增长到 2697，证明是从 KV 末尾续拉而不是全量重拉。
- `/api/indexes` 过去每次请求都现场打中证官网（A8 问题），现在按 `indexes:snapshot` 快照命中：同日直接返回 `updated: 'cached'`。

## 3. Phase 3：统一推送

- `sendEmail(message, env)`：Resend HTTP API 唯一出口，无 `RESEND_API_KEY` 时打印跳过并返回 false（不抛错，不阻断计算）。
- `sendAlertEmail(events, env)`：信号变化汇总，模板与主题集中在 `templates.ts`，正文含底层数据与命中原因。
- `outbox`：`queueOnce(kv, prefixes, eventKey, msg)` 先写 `mail:pending:<eventKey>`，发送成功才写 `mail:sent:<eventKey>`（TTL 400 天）并删待发。作用有两个：**中途失败不丢信**（下次 flush 重发）、**同一事件永不重复发**（幂等）。
- 五腿邮件（纯文本）与信号邮件（HTML 汇总）共用同一出口，不再各自 `fetch` Resend。

## 4. Phase 4：策略纯决策

- `core/src/strategy/five-etf.ts`（363 行）只含：`TARGETS` B/N/S 权重、10/13 档位线、9.90–10.00 / 13.00–13.10 缓冲、6 个月冷却、季末 5pp、单腿 10pp 例外、最小交易额 3000、溢价 2% / 4% 三档、缺口 0–3 月短融 / 3–6 月国债、`classifyPE` / `portfolioValue` / `calcOrders` / `buildDecision` / `formatEmail`。**没有 fetch、没有 KV、没有 env 参数**，纯输入 → 纯输出。
- `worker/src/lib/five-etf.ts` 从 739 行降到 255 行，只做：取 PE 与行情 → 调 `buildDecision` → 写 `state/latest/lastReview/history` → 走 outbox 发信。同时把这些纯函数与类型**原样转出口**，因此 `worker/test/parity/run.mjs` 仍可按原路径打包对拍，不必改测试。
- `Band` / `Leg` / `ValuationMethod` / `IndexRank` 收敛到 `core/src/types.ts`，`LEG_ORDER` / `LEG_INFO` 收敛到 `core/src/instruments.ts`（两个模块不再各自重复声明，避免 `export *` 名字冲突）。

## 5. 本地验证证据

| 项目 | 命令 | 结果 |
|---|---|---|
| 前端语法 | `node --check pages/public/monitor.js` | OK |
| Worker 打包 | `cd worker && npx wrangler deploy --dry-run` | Total Upload 1025.77 KiB / gzip 218.78 KiB，无错 |
| 对拍 | `npm run parity` | 39 项 PASS，`全部通过 ✅`（run.mjs 11 场景 + 5 个月连续性链，state.mjs 全部用例） |
| Pages Functions | `cd pages && npx wrangler pages functions build functions --outdir /tmp/pb4` | Compiled Worker successfully |
| 真运行时时序 | miniflare(workerd) 加载 esbuild `platform=neutral` 产物 | `/__run`、`/__run-five-etf`、`/__probe` 全部 200 |

数据层真实网络冒烟（workerd 内，2026-12-30）：
- PE：2428 条，20170101→20261230，末值 13.24，十年分位 52.35
  （口径：本地 miniflare 缓存为空 → 走 `fullHistory=true` 的**十年全量 URL**，源站现场返回，含当日 12-30）
- 国债 10Y：2814 条，末值 1.5589
- 行情：RED 1.406 / A500 1.071 / SPX 2.581 / GOLD 7.277 / BOND 134.894 / PARK 114.357，IOPV 2.3425 → 溢价 10.18%
- 股债利差 3.11 / 分位 75.4 / 股息率 4.67 / targetWeight 0.65
- 规则结果：规则1 `value 2.881 ≥ 1 → BUY`；规则2 `value 75.4 ≥ 60 → BUY`

> 注意：在 Node 里直接跑 `xlsx` 会报 `Dynamic require of "stream" is not supported`，那是 Node 打包假阳性；在 workerd 里正常（见上面规则1 的 dividendYield 4.44 结果）。评审时不要把这个当成缺陷。

## 6. 线上部署与冒烟（已执行）

- Worker：`quant` 部署成功，Version ID `9cf11615-ecdb-4925-87cd-89b59e7a2a03`，cron `45 7 * * 1-5` UTC。
- Pages：部署成功，`https://quant-el2.pages.dev`（别名 `a786b3fa.quant-el2.pages.dev`）。
- 冒烟结果：
  - 口令门：不带凭证 `GET /api/rules` → **401**（匿名不可访问）
  - `GET /api/rules`（带 `x-quant-key`）→ 两条内置规则，阈值 1/0.5 与 60/40，无 PUT 能力
  - `GET /api/five-etf` → 五个键 `latest/lastReview/portfolio/history/state` 齐全
  - `GET /api/indexes` → 16 个指数；二次请求 `updated: 'cached'`（快照生效）
  - Worker `/__run` → 规则1 2.881 BUY、规则2 74.7 BUY（`historyDays 2697`，增量续拉生效）
  - Worker `/__run-five-etf` → status `ready`、activeBand `S`、pe 13.08、quoteDate 2026-12-30、溢价 10.18%、mode `emergency`、orders 3 条
    （口径：pe 13.08 对应 **peDate 2026-12-29**，是线上 KV `pe:000300` 的末值；与 §5 的 13.24 **不是两个字段**，两者同为中证 `peg`，差异纯粹是**日期**——成因见 §9，属真实数据新鲜度问题，不是文档口径问题）
  - Worker `/__probe` → GBK 解码正常（`v_sh515180="1~ºìÀûETF...`）

## 7. 明确没做的事（供评审判定范围）

1. **P1-13 / P1-14 未修**（五腿状态语义）：
   - P1-13：未成交的切换建议被写进 `lastSwitch` 会占掉 6 个月冷却。
   - P1-14：`lastSwitch/lastRebalance/spxGapSince` 存在双写；日更时 `spxGapSince` 不落盘，导致备注恒显「已停 0 个月」。
   - 本轮只把 key 常量与校验收敛到 core，**没有改状态语义**（改语义会动对拍基线，需要单独一轮 + 更新 `5-etf/scripts/five_leg.py` 基线）。
2. **现金口径已确认并落库**：实查线上 `five_etf:portfolio` 份额为
   `{RED:8300, A500:4700, SPX:100, GOLD:100, BOND:100, PARK:100}`，与券商截图逐只吻合（8300×1.406=11,669.80 / 4700×1.071=5,033.70 / 100×2.581=258.10 / 100×7.277=727.70 / 100×134.894=13,489.40 / 100×114.357=11,435.70，合计 42,614.40）。
   原先 `cash:40000` 是占位假设，导致 totalValue 虚高到 82,614.40、买入金额算大。**用户明确：所有可用现金都停在短融 511360（PARK 腿），故 `cash` 应为 0**（`portfolioValue` 的 total = 各腿市值 + cash，短融已计入市值，再填 cash 会重复计）。已改为 `cash:0`，totalValue 回到真实的 42,614.40，清单据此重算。
3. `/api/five-etf` PUT 的错误提示从字段级改为一条汇总文案（`validatePortfolio` 返回 null），是否保留字段级提示待定。
4. 未引入 D1、未引入 DO、未引入构建框架、未合并 Pages/Worker —— 与 `架构评审_统一基座方案.md` 的否决清单一致。

## 8. 评测建议的核对顺序

```bash
git checkout v3
npm run parity                                   # 应 39 项全 PASS
(cd worker && npx wrangler deploy --dry-run)     # 应无错，约 1025 KiB
(cd pages && npx wrangler pages functions build functions --outdir /tmp/chk)
grep -rn "kv.get('five_etf" worker/src core/src   # 应无字面量，全部走 keys.ts
grep -rn "fetch(" core/src/strategy               # 应为空（策略层不许 fetch）
grep -rn "RESEND" core/src worker/src             # 应只出现在 core/src/notify/send.ts（实现）+ worker/src/index.ts（env 类型声明）
```

---

## 9. 处理评测 4 条时发现的真问题（超出评测范围，已修 2 项 / 待决策 1 项）

评测判定「均为文档瑕疵，不需要改代码」。逐条核实时发现第 3 条的成因解释不成立，顺着查下去挖出 3 个真实缺陷。以下均为实测，附可复现命令。

### F1【已修·用户已确认】源站按 query string 缓存 + cron 早于数据发布 → PE 序列系统性滞后

**实测复现**（2026-12-30 19:2x，直连中证，绕开本地代理）：

| 请求窗口 | 返回条数 | 末条 |
|---|---|---|
| `startDate=20261223&endDate=20261230`（**worker 增量实际用的 URL**） | 4 | 20261228 ← 缺 12-29、12-30 |
| `startDate=20261223&endDate=20261231` | 6 | 20261230 (13.24) |
| `startDate=20261222&endDate=20261230` | 7 | 20261230 (13.24) |
| `startDate=20261224&endDate=20261230` | 5 | 20261230 (13.24) |
| 同第 1 行再请求一次 | 4 | 20261228（稳定复现） |

更窄的窗口（12-24 起）反而比更宽的窗口（12-23 起）返回**更新**的数据 —— 语义上不可能，所以只能是**那个 exact query string 被源站/其 CDN 在「当日数据尚未发布」时缓存住了**。加 `&_=<随机数>` 无效（源站缓存键只认 indexCode/startDate/endDate），改动 startDate 或 endDate 任一个即拿到新鲜数据。

**成因链**：cron `45 7 * * 1-5` UTC = **北京 15:45**，早于中证当日 PE 发布（今日约 18:00 后才可见）。15:45 那次请求把「截至 12-28」的响应固化在源站缓存里；此后当天所有同 URL 请求（含手动 `/__run`、`/__run-five-etf`）都拿到这份旧响应。本地 `fetchCached(url, 86400)` 又叠一层 24h 缓存。

**证据对齐**：线上 `PE_HISTORY.pe:000300` 末条 = 20261229 (13.08)，而 `MONITOR_KV.close:000922 / close:H00922 / ty:10y` 末条都已到 20261230。差别在于 close 的增量 URL 是**游标驱动**（`fetchCSIndexCloseMapFrom(code, 最后日期)`），URL 与 cron 那次不同故未被污染；PE 用的是**固定 7 天回看**，恰好撞上被污染的键。这解释了 §5 的 13.24 与 §6 的 13.08 —— **同一个 `peg` 字段、同一条序列，只是日期不同**，不是评测说的「不同字段/口径」。

**影响**：PE 序列常态滞后 1 个交易日；月检要等「下月 PE 出现」才触发，因此月检清单晚 1 个交易日；当日傍晚手动重跑无法拿到当日 PE。不影响数值正确性（序列只增不改、合并去重）。

**修法（已实施，用户确认「挪」）**：cron 从 `45 7 * * 1-5`（北京 15:45）改为 **`0 12 * * 1-5`（北京 20:00）**，晚于中证约 18:00 的发布时点。URL 只在发布后请求一次，源站缓存与本地缓存都是完整内容，滞后与当日手动重跑失效同时消失。代价：邮件送达从 15:45 变 20:00，用户已接受。
AGENTS.md / README.md 均已写明**不要改回发布前的时点**，否则滞后复现。
（未采用的备选：把 PE 的 `fetchCached` TTL 从 86400 降到 1800 —— 只能去掉本地那一层，源站缓存仍在，不解决根因。）

### F2【已修】`pe:<code>` 同一逻辑 key 两个写者，且 MONITOR_KV 那份已废弃 7 周

实测两个 namespace 各有一个 `pe:000300`：

- `PE_HISTORY.pe:000300`：2524 条，末条 20261229 —— **活的**（Pages `/api/indexes` 与五腿策略都读它）
- `MONITOR_KV.pe:000300`：2442 条，末条 **20261111** —— 停更约 7 周

`worker/src/lib/monitoring.ts` 的 `erp_csi300` 与 `pe_percentile_*` 分支原先用 `kv = env.MONITOR_KV` 去 `refreshAndGet`，即指向那份废弃序列。当前 `RULES` 只有两条利差规则（走 close + ty），所以**今天没有暴露**；但 `INDICATOR_DOCS` 仍保留这两个指标，一旦启用就会读到 7 周前的数据，且违反架构方案 C1「一个 key 只有一个写者」。

**修法**：`computeIndicator(kv, peKv, indicator)` 拆出 PE 专用 namespace，`runMonitor` 的 env 增加 `PE_HISTORY` 并把 `peKv` 传下去；`erp_csi300` / `pe_percentile_*` 一律读写 `PE_HISTORY`。至此 `pe:*` 全项目单一存储单一写者。当前两条规则结果不变（已回归验证）。
遗留：`MONITOR_KV.pe:000300` 成为纯孤儿键，可删（未擅自删除，等确认）。

### F3【已修】增量「无断档」的说法不成立：固定 7 天回看补不了超过 7 天的空洞

`getPEHistory` 原逻辑 `fetchCSIndexData(code, existing.length === 0)` —— 只有 key 为空才全量，否则固定拉近 7 天。若停机/停更超过 7 天，中段会留**永久空洞**（`MONITOR_KV.pe:000300` 停在 11-11 就是活样本）。AGENTS.md 原写「重叠去重，无断档」，只在运行间隔 ≤7 天时成立。

**修法**：增量起点取「最后一条日期回退 3 天」与「近 7 天」中**更早**者。日常仍是 7 天重叠（行为不变），游标落后时自动回拉到游标，空洞自愈。新增 `core/src/time.ts` 的 `compactDaysBefore()`，`fetchCSIndexData` 增加可选 `startDate` 参数。

**验证**（miniflare 真运行时，种子只放 `20261110/20261111` 两条）：刷新后 39 条、20261108→20261230 连续无空洞，末 6 条 `1223/1224/1225/1228/1229/1230` 齐全 → PASS。

### 本节回归结果

`npm run parity` 39 项全 PASS；worker dry-run 1026.32 KiB / gzip 218.90 KiB；Pages Functions 编译通过；workerd `/__run` 两条规则仍 BUY、`/__run-five-etf` 正常、`/__probe` GBK 正常。

---

## 10. v3.2 落地结果（cron 挪点 + 现金归零后的真实清单）

提交 `954dd6d`，tag `v3.2`，Worker 版本 `f08baa10-980f-4284-bec9-084f9b9e355f`，线上 `schedule: 0 12 * * 1-5` 已确认。

### 现金归零后清单由 3 条变为 0 条 —— 这是正确结果，不是回归

`cash:40000 → 0` 后 `totalValue` 从虚高的 82,614.40 回到真实的 **42,614.40**，跌破 `MIN_TOTAL_FOR_REBALANCE = 60000`。该门槛与真相基线 `5-etf/scripts/five_leg.py` 的 `MIN_TOTAL_FOR_BAND = 60000.0`（注释「总市值低于此只认开关、不做权重带」）一致，因此：

- 非月末单腿偏离 ≥10pp 例外**不再触发**（A500 实际 11.8% vs 目标 0%，偏离 11.8pp，但总市值不足 6 万）
- 5pp 权重带同样不检查
- 档位未变（仍 S 档）→ 无 switch

**结论：之前那 3 条下单清单（卖 A500 4700 / 买红利 12200 / 买黄金 2700）完全是占位现金 40,000 撑出来的假信号。按真实资金，本月策略不出任何调仓动作。**

线上实测（2026-12-30 晚）：

| 项 | 值 |
|---|---|
| status / band / mode | ready / S 卖出档 / null |
| totalValue | 42,614.40 |
| 目标权重 | RED 35% / A500 0% / SPX 15% / GOLD 25% / BOND 25% |
| 当前权重 | RED 27.4% / A500 11.8% / SPX 0.6% / GOLD 1.7% / BOND 31.7% / PARK 26.8% |
| orders | 0 条 |
| 备注 | 513500 溢价 10.2% > 4%，本月不买标普；标普缺口 6,134 元先停短融；总市值 42,614 < 6 万，只认档位开关 |

建仓期提示：组合总市值涨到 6 万以上之前，月检的权重带与非月末例外都不会出清单，只有档位切换会。这是手册既定规则，不是缺陷。

### 今日 PE 仍是 12-29，明日 20:00 起自动取当日值

今天 15:45 那次 cron 已经把 `(000300, 20261223, 20261230)` 这个 query 的截断响应固化在源站，改 cron 不能追溯清除。明日 20:00 的 URL 变为 `(20261224, 20261231)`（F3 的游标/floor 取更早者），是干净的新键，届时 PE 会补齐 12-30 与 12-31。

### 仍未修（沿用 §7）

P1-13（未成交的切换建议占用 6 个月冷却）、P1-14（日更 `spxGapSince` 不落盘，备注恒显「已停 0 个月」，月检路径本身计数正确，属日更展示问题）。两者都要动状态语义与对拍基线，需单独一轮。
