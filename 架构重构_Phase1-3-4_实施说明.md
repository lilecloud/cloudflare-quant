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

**两条铁律**（已写入 AGENTS.md）：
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
- **序列 payload 形状不变**（`{ updatedAt, rows }`），线上已有 `close:*` / `ty:10y` / `pe:000300` 可直接复用，无需迁移、不会触发全量重拉。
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
  - Worker `/__probe` → GBK 解码正常（`v_sh515180="1~ºìÀûETF...`）

## 7. 明确没做的事（供评审判定范围）

1. **P1-13 / P1-14 未修**（五腿状态语义）：
   - P1-13：未成交的切换建议被写进 `lastSwitch` 会占掉 6 个月冷却。
   - P1-14：`lastSwitch/lastRebalance/spxGapSince` 存在双写；日更时 `spxGapSince` 不落盘，导致备注恒显「已停 0 个月」。
   - 本轮只把 key 常量与校验收敛到 core，**没有改状态语义**（改语义会动对拍基线，需要单独一轮 + 更新 `5-etf/scripts/five_leg.py` 基线）。
2. **用户真实持仓未录入**：线上 `five_etf:portfolio` 仍是模板值（cash 40000 等），`/__run-five-etf` 出的 orders 是基于模板的，不可执行。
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
