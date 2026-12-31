# quant

Cloudflare 量化监控项目，采用 **Pages（页面+API）+ Worker（Cron 定时+邮件）** 双项目结构：

- **Pages** `https://quant-el2.pages.dev` — 用户访问的页面和 API（国内可访问；整站有口令门，见下）
- **Worker** `https://quant.lile-0126.workers.dev` — 只跑定时计算和邮件通知（workers.dev 国内被墙，但 cron 服务端照常执行）
- 两者共用同一套 KV（`PE_HISTORY` / `MONITOR_KV`）。分工：`pe:<code>` 与 `indexes:snapshot` 只在 `PE_HISTORY`；`close:<code>` / `ty:10y` / `results` / `signal_log` / `five_etf:*` 只在 `MONITOR_KV`。同一逻辑 key 只有一个写者。

# IMPORTANT
我这是github 公开项目，你不要给我添加任何个人信息，个人的数据

## 为什么拆两个

`workers.dev` 在国内被 GFW DNS 污染（打不开），而 `pages.dev` 正常。所以：
- 用户访问的页面/API 放 Pages（pages.dev）；
- 定时任务放 Worker（不依赖用户访问，cron 由 Cloudflare 服务端触发）。



## 目录结构

```
core/                      # @quant/core 共享包：统一数据基座 + 规则 + 推送 + 纯策略
  src/                     # 基础层：time / cache / instruments / keys / rules / types
  src/data/                # sources（csindex / treasury / quotes）+ store + read + five-etf-store
  src/notify/              # send / templates / signal / outbox
  src/strategy/            # five-etf 纯决策
pages/                     # Cloudflare Pages 项目
  functions/api/           # /api/* 路由（indexes / rules / results / five-etf）
  functions/_lib/          # 页面侧辅助（数据逻辑已全部在 core）
  public/                  # 静态页面（index.html / five-etf.html / monitor.html）
  wrangler.toml

worker/                    # Cloudflare Worker 项目（cron）
  src/index.ts             # scheduled 定时入口
  src/lib/                 # I/O 编排（monitoring / five-etf）+ 转出口薄壳（csindex / treasury / spread / notify）
  wrangler.toml

package.json               # npm workspaces（core + 共用依赖 wrangler/xlsx）
tsconfig.json
README.md
AGENTS.md
```

## 分层

- **数据基座**：不同来源（中证 / 东财 / 腾讯）各自在 `core/src/data/sources/` 实现，归一后按统一序列格式存 KV，读写只经 `store.ts`，对外只暴露 `read.ts` 的读函数；策略与 API 不直接 fetch、不直读 KV。
- **策略规则**：阈值与指标文案只在 `core/src/rules.ts`（信号监控）与 `core/src/strategy/`（五腿），不做在线配置。
- **消息推送**：唯一出口 `core/src/notify/send.ts`，业务侧只描述标题与正文；五腿走 outbox（待发 → 已发标记）保证不丢不重。

## 功能

| 功能 | 地址 |
|---|---|
| 指数估值 | `https://quant-el2.pages.dev/` |
| 信号规则管理 / 运行状态 | `https://quant-el2.pages.dev/monitor` |
| 五腿组合监控 | `https://quant-el2.pages.dev/five-etf` |
| 定时计算（cron） | Worker `scheduled`，`0 12 * * 1-5`（UTC）= 北京 20:00（须晚于中证当日 PE 发布） |
| 信号变化邮件通知 | Worker cron 内，经 Resend 发送 |

## 访问口令门（整站）

`pages/functions/_middleware.ts` 给整站（静态页面 + `/api/*`）加了一层口令校验，口令存在 Pages secret `SITE_KEY`：

- 首次打开 `https://quant-el2.pages.dev/?k=<SITE_KEY>`（或任一页面登录框输一次），会写一个 1 年有效的 HttpOnly cookie，之后不用再输
- 脚本 / 自检：带请求头 `x-quant-key: <SITE_KEY>` 直接过
- 未配置 `SITE_KEY` 时 fail-open（放行），避免把自己锁在门外
- 改口令：`printf '%s' "<新口令>" | npx wrangler pages secret put SITE_KEY --project-name quant`，之后重新部署 Pages
- 原 Cloudflare Zero Trust Access 应用已删除，当前仅口令门一层；脚本带 `x-quant-key` 请求头访问

> 个股多维度分析功能已移除（依赖东财 push2，云端稳定不可用；本地脚本见 `legacy/stock_analyzer.py`）。

## API（Pages）

| 接口 | 说明 |
|---|---|
| `GET /api/indexes` | 16 个指数估值（读当日快照 `indexes:snapshot`，跨日才重算，不在请求里反复拉数） |
| `GET /api/rules` | 只读规则数组 + 指标说明文案（阈值代码内置，无 PUT/在线编辑） |
| `GET /api/results` | 最新结果（含 `detail` 底层数据、`reason` 命中原因）+ 信号历史 |
| `GET /api/five-etf` | 五腿组合最新状态 + 最近月检清单 + 持仓配置 + 历史月检（只读展示） |
| `PUT /api/five-etf` | 保存五腿实际份额与现金；份额有变化即确认调仓（供 `/five-etf` 页面使用） |
| `GET https://quant.lile-0126.workers.dev/__run` | 手动触发一次监控计算（worker 入口，国内需代理） |
| `GET https://quant.lile-0126.workers.dev/__run-five-etf` | 手动触发一次五腿策略计算（worker 入口） |
| `GET https://quant.lile-0126.workers.dev/__probe` | 腾讯行情接口探活（状态码 + 前 200 字节 + GBK 解码结果） |

## 指标 / 规则 / 信号

| indicator | 含义 | 数据源 |
|---|---|---|
| `erp_csi300` | 沪深300股权风险溢价 = (1/PE)×100 − 10Y国债 | csindex + 东财国债 |
| `pe_percentile_<code>` | 指数 PE 十年历史百分位（0–100） | csindex |
| `dividend_yield_<code>` | 指数最新股息率(%) | csindex indicator.xls |
| `dividend_spread_<code>` | 股息率 − 10Y国债收益率（百分点） | csindex + 东财国债 |
| `dividend_spread_percentile_<code>` | 股债利差 10 年分位（股息率由全收益/价格指数反推） | csindex 全收益+价格 + 东财国债 |

- `direction: high`：值 ≥ buyThreshold → BUY；值 ≤ sellThreshold → SELL；中间 HOLD。
- `direction: low`：值 ≤ buyThreshold → BUY；值 ≥ sellThreshold → SELL；中间 HOLD。
- **股息率利差硬门槛**：`dividend_spread_*`（不含 `dividend_spread_percentile_*`）必须「股息率 > 国债利率」（差值 > 0）才允许 BUY。
- 只在信号变化时写 `signal_log` + 发邮件。

默认规则（唯一来源 `core/src/rules.ts`，不支持在线修改）：

| 规则 | indicator | 方向 | BUY | SELL |
|---|---|---|---|---|
| 中证红利股息率−10Y国债利差 | `dividend_spread_000922` | high | ≥ 1.0（且股息率 > 国债） | ≤ 0.5 |
| 中证红利股债利差10年分位 | `dividend_spread_percentile_000922` | high | ≥ 60 | ≤ 40 |

## 结果数据（KV `results`）

```jsonc
{
  "ruleId": "div_spread_000922", "name": "…", "indicator": "dividend_spread_000922",
  "value": 1.25, "signal": "BUY", "prevSignal": "HOLD", "changed": true,
  "reason": "值 1.25 ≥ BUY 阈值 1.0 → 买入",
  "detail": { "dividendYield": 3.05, "treasuryYield": 1.8, "spread": 1.25 },
  "updatedAt": "2026-10-25T07:45:24Z"
}
```

## 邮件通知

- Worker cron 阶段，信号变化时经 **Resend** 发邮件。
- secret：`RESEND_API_KEY`（在 `worker/` 目录执行 `npx wrangler secret put RESEND_API_KEY`）。
- 收件人用 secret `MAIL_TO`（`cd worker && npx wrangler secret put MAIL_TO`）；`ALERT_FROM` 可选，不配就用 Resend 的 `onboarding@resend.dev`。**收件邮箱不进仓库**（公开仓库，不放任何个人联系方式）。
- Resend 免费无域名时只能发到注册邮箱。
- **邮件正文为 HTML + 纯文本双份**：结论先行（本月要做什么 / 为什么不动）→ 关键指标卡（PE、档位、总市值、标普溢价）→ 下单清单 → 持仓与目标对照（偏离 ≥10pp 标红并带条形）→ 判定说明 → 数据口径与页脚。手机上自动隐藏次要列，表格不横向溢出。
- 颜色语义：买入红、卖出绿、不动/停作灰、注意橙；溢价 >4%「本月不买」用灰不用绿。

## 五腿组合策略

`worker/src/lib/five-etf.ts` 在现有 cron 里运行（信号监控之后），复用了沪深300 PE 缓存（`PE_HISTORY` 的 `pe:000300`）和 Resend 通知：

- 数据：ETF 价格 / 513500 IOPV 取腾讯行情（GBK）；腾讯失败自动降级东财 ulist.np，无 IOPV 时溢价置 null、按不买处理。PE 走中证指数（与信号监控同源，统一存 `PE_HISTORY`），腾讯 PE 仅记录快照对照。
- **PE 新鲜度**：中证接口按 query string 缓存，同一 URL 若在当日数据发布前被请求过会长期返回截断响应。cron 已挪到**北京 20:00**（晚于约 18:00 的发布时点）以规避，因此 PE 序列取当日值、月检在次月首个交易日即可触发。**不要把 cron 改回 15:45 之类的盘中/收盘即时点**，否则滞后复现。详见《架构重构_Phase1-3-4_实施说明.md》§9 F1。
- 状态：`MONITOR_KV` 的 `five_etf:*` 前缀（portfolio / state / latest / lastReview / history / quotes:<date> / 邮件 outbox），不经 DuckDB。
- 档位与缓冲：PE <10 买入档、10–13 中性档、>13 卖出档；有历史档位时 9.90–10.00 / 13.00–13.10 缓冲区维持原档，首月无历史档位按数值判档。
- **建仓期与满仓期**：总市值 < 10 万视为建仓期，按当前档位目标权重直接补齐各腿，**不设 5pp 权重带、不计算偏离 pp、不受最小交易额限制**（只保留「摊到各腿都不足一手就不交易」的兜底），也不发非月末偏离预警。总市值 ≥ 10 万才进入满仓期规则。
- **建仓期优先补齐、不走换档清单**：建仓期即便 PE 换了档，也按新档目标直接 `deploy` 补齐，不生成「切换清单」、不进待确认挂起（4~5 万的账户受一手国债 1.35 万 + 3,000 门槛限制，走换档清单常出现「档位切了钱没动」）。冷却仍生效：冷却期内档位不动，按当前档补。**短融（PARK）不是第六条目标腿，它就是「现金放在哪」**（占比与决策分母都用含短融/余额理财的总资产；短融目标恒 0%，它的钱按买入优先级逐步投出）——买入腿缺钱时引擎自动按整手卖短融补足，不足一手短融的余钱转券商余额理财，`portfolio.cash` 即该余钱。**页面展示上短融与 `portfolio.cash` 合并成一条「现金（短融＋余额理财）」**（清单表用快照、持仓卡用实时市值），目标列仍 0.0%；决策层仍按「短融按整手卖、现金优先花」分开算。
- 执行约束（满仓期）：月末 PE 数据确认上月结束后才出月检；**换档只动两只**——A500 与国债 511260 此消彼长，红利 / 标普 500 / 黄金冻结不动，卖出所得只能进对手腿，买不进的钱留现金 / 短融（不得挪去买红利或标普），换档月不做标普溢价补足与缺口落点；6 个自然月冷却（任何换档都要距上次切换满 6 个月，只看年月不看日，不分方向）；季末 5pp 权重带（全腿拉回目标，仅 3/6/9/12 月最后交易日检查）；非月末单腿偏离 ≥10pp 例外；最小交易额 3,000 元。单腿实际占比 >40% 越过手册红线会单独提示；单笔 >20% 总市值提示拆 2–3 个交易日。整手约束下差额不足一手就不成交，`notes` 会写明「本腿超配 N 元 < 一手 M 元」。
- 标普溢价：≤2% 可买、2–4% 限额 1/3、>4% 不买。缺口按等待时长停放：0–3 月短融，满 3 月转国债并一直停着（满 6 月继续国债、不做二次替代，每年 12 月重评）。**每一段都按一手金额降级**——不足一手国债改停短融，不足一手短融留现金。建仓期间周五检查、档位变化才发信。
- 邮件有 KV outbox 去重与重试；数据不可用时只发一次数据异常提醒，恢复后发恢复通知；不发买卖结论。
- 持仓录入：`/five-etf` 页面保存到 `five_etf:portfolio`。**只做提示，不会自动下单。**
- **档位由策略判定，执行由份额确认**：月检只把「本应切到的档」作为**待执行建议**挂起（页面出现「⏳ 待执行：建议换档…」提示），清单按建议档算；用户在券商成交后回填各腿份额，系统比对前后份额、有变化才确认调仓并起算 6 个月冷却。**不手动改份额 = 没调仓**，建议继续挂、月检每月重提；PE 反转回当前档则自动作废。档位永远不是用户输入。
- `lastRebalance` 与 `spxGapSince` 由引擎维护：缺口计时在月检和日更两条路径都会落盘（缺口出现即起算、补上即清空）。这三个进度字段在页面上只读展示，普通保存不会覆盖；`spxGapSince` 可通过 API 显式回填历史起始月。
- 回归测试：`npm run parity`，20 个场景 + 5 个月连续性链 + 状态机 e2e + Pages PUT 写入护栏（共 90 项，纯 Node，改引擎前必跑）。**期望值是实测 dump 的固定值，改规则后同步更新对应场景**；早先的 Python 基线 `5-etf/` 已退役，不再跨语言对拍。

## 部署

**测试在本地、部署在 CI**：推 `v*` 标签 → 本地 `.githooks/pre-push` 先跑 `npm run parity`（失败则阻止推送）→ 推成功后 GitHub Actions 部署 Worker 与 Pages。

本地启用门禁（每台机器一次）：

```bash
git config core.hooksPath .githooks
```

CI 需要 repo secret `CF_TOKEN`（Cloudflare API Token，需 Workers Scripts:Edit + Pages:Edit 权限；**secret 名就是 `CF_TOKEN`**）。account id 已在 workflow 里回退为本账户值，一般不用单独配。部署 workflow 见 `.github/workflows/deploy.yml`（含口令门双守卫：部署前要求 `SITE_KEY` 存在，部署后要求无口令访问必须是 401）；另有 `.github/workflows/heartbeat.yml` 在工作日北京 22:00 检查 `results.updatedAt` 是否已更新，用来发现「cron 根本没跑」（需 repo secret `SITE_KEY`，可选 `RESEND_API_KEY` / `ALERT_TO` 以便失败时发信）。，任何来源的 tag 推送都会触发（网页打 tag 也算）。

手动部署：

```bash
npm install

# 部署 Pages（页面 + API）
cd pages
npx wrangler pages deploy public --project-name quant --commit-dirty=true

# 部署 Worker（cron）
cd ../worker
npx wrangler deploy

# 应急手动部署（CI 不可用时；含测试，自动清代理）
scripts/deploy-all.sh v3.6
```

`wrangler` 必须直连：走系统代理会 `fetch failed`，脚本已自动 `unset *_proxy`。

首次创建 Pages 项目：`npx wrangler pages project create quant --production-branch main`。

## 运行异常告警

- cron 的两段任务（信号监控、五腿策略）各自兜错；任一段抛错就发一封「监控异常」邮件，写明失败环节与错误信息。
- 异常期间**每天最多一封**（`MONITOR_KV` 的 `cron:alert` 记状态），避免刷屏；恢复正常后自动发一封「监控已恢复」并清空状态。
- 告警直发、不走 outbox：坏消息要马上到，不该排在五腿邮件后面等下次 flush。
- 这套告警只覆盖「跑了但出错」。**「根本没跑」**（触发丢失、Worker 被删）没有消息就无从得知，只能靠外部心跳：`HEALTHCHECK_URL` secret（healthchecks.io 之类），失败时 ping `<url>/fail`。

## 已知限制

- 个股多维度分析已从云端移除；本地脚本见 `legacy/stock_analyzer.py`。
- 指数估值、信号监控、五腿组合均不受东财 push2 影响。
- `workers.dev` 国内被 DNS 污染，Worker 的 URL 打不开——但 cron 服务端照常执行，不影响功能。
- **操作手册里几件依赖人工或行情明细的事，引擎不做**（清单只给份数，下单与例外处理仍由人执行）：
  - 限价挂对手价、不追价 0.3%、单笔不超过当日成交额 5%——需实时盘口与成交量，引擎只给份数与参考价。
  - 标的停牌 / 涨跌停顺延、国债 ETF 单日成交 < 1000 万换 511010——没有停牌与成交量数据源，行情整体取不到时走 `data_error` 只发数据异常、不出结论。
  - 分红到账当日再投——没有分红事件流；分红现金请填进页面的「账户现金」，引擎在下一次清单里按目标权重把它补进欠配的腿。
  - 需要临时用钱时「按目标权重同比例减持、从偏离最大的腿开始」——这是人为决定的动作，引擎不预测用钱需求。
  - PE 数据源拿不到时手册要求「用上月值并标沿用」，本系统选择更保守的「不发买卖结论、只发一次数据异常提醒」。
  - 手册「总市值 < 6 万只做档位开关、暂停 5pp 权重带」一条，本项目按用户口径改为「< 10 万为建仓期，按档位目标补齐各腿」——建仓期用有限资金把五腿补齐比只做档位开关更实际。
- 同花顺 / 券商账户无接口，持仓需手工回填页面。
