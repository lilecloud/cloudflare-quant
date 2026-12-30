# AGENTS.md

面向在这个项目上工作的 AI / 开发者的说明。

## 项目简介

Cloudflare 量化监控项目，**双项目结构**：

- **`pages/`（Cloudflare Pages）** — 用户访问的页面 + API，`https://quant-el2.pages.dev`（国内可访问；`quant.pages.dev` 是别人的项目，别用）。
- **`worker/`（Cloudflare Worker）** — 只跑 cron 定时 + 邮件通知，`https://quant.lile-0126.workers.dev`（workers.dev 国内被墙，但 cron 服务端照跑）。
- 两者共用 KV：`PE_HISTORY` / `MONITOR_KV`。

**为什么拆**：`workers.dev` 国内被 GFW DNS 污染打不开，`pages.dev` 正常。所以页面/API 放 Pages，定时任务放 Worker。

详细功能/部署见 `README.md`，本文件侧重「改代码要遵守什么」。

## 站点鉴权（重要）

整站由 `pages/functions/_middleware.ts` 的口令门拦住（静态页面 + `/api/*` 都要）：

- 口令存 Pages secret `SITE_KEY`；配置方式 `printf '%s' "<口令>" | npx wrangler pages secret put SITE_KEY --project-name quant`
- 首次访问 `https://quant-el2.pages.dev/?k=<口令>` 写 1 年 cookie；脚本用请求头 `x-quant-key`
- `SITE_KEY` 未配置时 fail-open；改完 secret 要重新在 `pages/` 目录部署才对生产生效
- 原 Cloudflare Zero Trust Access 应用已删除，口令门是唯一访问控制；脚本自检用 `x-quant-key` 请求头

## 快速命令

```bash
npm install                        # 依赖（两个项目共用根 node_modules）
(cd pages && npx wrangler pages deploy public --project-name quant --commit-dirty=true)   # 部署 Pages（必须在 pages/ 目录，否则不传 Functions bundle，API 与口令门全失效）
cd worker && npx wrangler deploy   # 部署 Worker（cron）
npx wrangler deploy --dry-run      # 在 worker/ 下：只打包不部署
npx wrangler dev --test-scheduled  # 在 worker/ 下：本地跑 cron
node --check pages/public/monitor.js
```

## 目录结构

```
core/                    @quant/core 共享包（npm workspace，TS 直接打包，无构建器）
  src/                   time/cache/instruments/keys/rules/types 基础层（data/notify/strategy 后续迁入）
pages/
  functions/api/    /api/* 路由（indexes / rules / results / five-etf）
  functions/_lib/   页面侧数据逻辑（csindex）
  public/           index.html / five-etf.html / five-etf.js / monitor.html / monitor.js
  wrangler.toml     Pages 配置（KV 绑定）
worker/
  src/index.ts      scheduled 入口
  src/lib/          monitoring / five-etf / treasury / notify / csindex / spread
  wrangler.toml     Worker 配置（cron + KV + vars）
```

## 指标 / 规则 / 信号

| indicator | 含义 | 数据源 |
|---|---|---|
| `erp_csi300` | 沪深300股权风险溢价 = (1/PE)×100 − 10Y国债 | csindex + 东财国债 |
| `pe_percentile_<code>` | 指数 PE 十年历史百分位 | csindex |
| `dividend_yield_<code>` | 指数最新股息率(%) | csindex indicator.xls |
| `dividend_spread_<code>` | 股息率 − 10Y国债收益率 | csindex + 东财国债 |
| `dividend_spread_percentile_<code>` | 股债利差 10 年分位（股息率由全收益/价格指数反推）| csindex 全收益+价格 + 东财国债 |

- `direction: high`：值 ≥ buyThreshold → BUY；值 ≤ sellThreshold → SELL；中间 HOLD。
- `direction: low`：值 ≤ buyThreshold → BUY；值 ≥ sellThreshold → SELL；中间 HOLD。
- **股息率利差硬门槛**：`dividend_spread_*`（不含 `dividend_spread_percentile_*`）必须「股息率 > 国债利率」（差值 > 0）才允许 BUY。
- 只在信号变化时写 `signal_log` + 发邮件。

默认规则**代码内置在 `core/src/rules.ts` 的 `RULES`（唯一来源）**；`GET /api/rules` 只读返回规则与指标文案（`INDICATOR_DOCS`），页面无编辑入口，规则**不落 KV**（无此键）：

| 规则 | indicator | 方向 | BUY | SELL |
|---|---|---|---|---|
| 中证红利股息率−10Y国债利差 | `dividend_spread_000922` | high | ≥ 1.0 | ≤ 0.5 |
| 中证红利股债利差10年分位 | `dividend_spread_percentile_000922` | high | ≥ 60 | ≤ 40 |

> 注：`dividend_spread_000922` 阈值 2.5/1.0 → 1.0/0.5 是按 2016-2026 回测（约 7.6%/年）优化的结果；股息率已内嵌于利差(=股息率−国债)与利差分位，故不单列股息率规则。

## 结果数据（KV `results`）

`RuleResult` 含：`value` / `signal` / `prevSignal` / `changed` / **`detail`**（底层数据）/ **`reason`**（命中原因）/ `updatedAt`。

前端结果表展示：规则 / 当前值 / 底层数据 / 信号 / 命中原因 / 更新时间（`pages/public/monitor.js` 的 `formatDetail`）。

## 利差分位的数据缓存（增量拉取）

`dividend_spread_percentile_<code>` 需要 10 年股息率历史，由「全收益指数 / 价格指数」的 12 月累计差反推。为免每次 cron 全量拉 12 年数据，用 **KV 持久化 + 增量拉取**：

- KV key：`close:<code>`（价格/全收益收盘价日频）、`ty:10y`（10Y 国债日频）。
- 首次（key 空）拉约 12 年全量；之后每次 cron 从 KV 最后一条日期**续拉**（重叠去重，无断档）。
- 分位在内存中由完整序列计算（shift 252 反推股息率 → 利差 → 分位）。
- 若数据源长期失效或要重建，删除对应 KV key 即可触发下次全量拉取。

## 邮件通知

- `worker/src/lib/notify.ts`，信号变化时经 **Resend** HTTP API 发送，正文含底层数据与命中原因；五腿组合邮件经 `sendFiveEtfEmail`（纯文本）。
- secret：`RESEND_API_KEY`（`cd worker && npx wrangler secret put RESEND_API_KEY`）；vars：`ALERT_TO` / `ALERT_FROM`。
- **手动重跑监控**：`GET https://quant.lile-0126.workers.dev/__run`（worker 的 fetch 入口，返回各规则 value/signal/detail；国内需走代理访问 workers.dev）。等价于一次 cron，会写 `results` KV。
- **手动重跑五腿策略**：`GET https://quant.lile-0126.workers.dev/__run-five-etf`。
- Resend 免费无域名时只能发到注册邮箱。

## 五腿组合（worker/src/lib/five-etf.ts）

- 与信号监控共用 cron（scheduled 里先跑 `runMonitor` 再跑 `runFiveEtf`）。
- PE 复用 `PE_HISTORY` 的 `pe:000300`；ETF 价格 / IOPV 取腾讯行情（GBK 解码，字段解析同 `5-etf/`），腾讯失败自动降级东财 ulist.np（无 IOPV → 溢价置 null → 按 >4% 不买标普）。
- 状态全部在 `MONITOR_KV` 的 `five_etf:*` 前缀：`portfolio`（持仓配置）/ `state`（月检进度、pendingBand、冷却、溢价与偏离签名、dataIssueOpen）/ `latest`（日更展示）/ `lastReview`（最近一次月检清单，不被次日覆盖）/ `history`（近 50 次月检）/ `quotes:<date>`（行情快照，TTL 400 天，含腾讯 PE 参考值）/ `mail:pending:*`、`mail:sent:*`（outbox）。
- Pages `/api/five-etf` 只读写 `five_etf:portfolio / latest / lastReview / history / state`，不参与计算；KEY 常量与 worker 侧必须保持一致。PUT 保存后清空 `pendingBand / pendingSince / lastEmergencySignature / lastPremiumClass`。
- 阈值与手册一致：10 / 13 档位线、9.90–10.00 / 13.00–13.10 缓冲（仅当有历史档位）、6 个月冷却、季末 5pp、非月末单腿 10pp 例外、最小交易额 3000、溢价 2% / 4% 三档、缺口 0–3 月短融 / 3–6 月国债 / 满 6 月继续短融。
- 月检在下月 PE 出现后按上月最后 PE 计算；数据缺失/过旧只发一次数据异常提醒（dataIssueOpen 标记），恢复后发恢复通知；不发买卖结论。
- 切换建议进入 `pendingBand` 待确认：期间抑制非月末偏离预警；用户在页面把 activeBand 改成与建议一致即自动确认。
- 首次运行（无 activeBand）自动按 PE 数值初始化档位并发初始化邮件；持仓未录入前 status=needs_setup、无清单。
- 持仓配置在 `/five-etf` 页面录入；策略只出建议清单，不自动下单。
- 手动入口：`/__run-five-etf`（重跑策略）、`/__probe`（腾讯接口探活）。心跳：scheduled 结束后 ping `HEALTHCHECK_URL`（secret，失败带 `/fail`）。

## 对拍测试（改引擎前必跑）

```bash
npm run parity   # worker/test/parity/run.mjs + state.mjs
```

- `run.mjs`：esbuild 打包 JS 引擎 + 父仓库 `5-etf/scripts/five_leg.py`（真相基线，勿改），对 11 个场景断言档位 / mode / 下单清单 / post（lastSwitch、lastRebalance、spxGapSince）逐项一致，外加一条 5 个月连续性链（缺口计时出现/转国债/回短融/清空/重计）。
- `state.mjs`：miniflare 内存 KV + fetch/PE/邮件桩，覆盖自动初始化、pendingBand 抑制与自愈、月检 lastReview 与状态回写、反向切换冷却阻挡、数据故障只报一次与恢复通知。
- 依赖父仓库 `.venv/bin/python`（含 `duckdb` 外的纯标准库 five_leg）；换机器用 `FIVE_ETF_PYTHON=/path/to/python npm run parity` 覆盖。
- 全部 PASS 才能改别处；**部署 Worker 前必跑**（`npx wrangler deploy --dry-run && npm run parity`）。

## 已知限制

- 个股分析功能已移除（东财 `push2` 按 IP 拦 Cloudflare 边缘）。本地个股分析用 `legacy/stock_analyzer.py`。
- **`workers.dev` 国内被 DNS 污染**：Worker 的 URL 打不开，但 cron 服务端照常执行，别把用户入口指到 Worker。

## Watch out

- 用户访问入口是 **Pages（pages.dev）**，不是 Worker（workers.dev 被墙）。
- **规则不可配置**：只认 `core/src/rules.ts` 的 `RULES`；KV 里没有也不应有 `rules` 键（两个 namespace 均已确认无此键，注册表 `core/src/keys.ts` 已移除该条目）；`PUT /api/rules`、页面编辑器、任何 KV 覆盖均已删除，不要重新引入。
- 前端 `monitor.js` 依赖 `monitor.html` 里的元素 id，改布局别动 id。
- 数据源第三方公开接口，有变动/限流风险；短期 HTTP 缓存用 `@quant/core` 的 `fetchCached`。

## 修改约定（重要）

- 改规则 / 指标 / 信号逻辑时，**必须同步更新本文件 + `README.md`**。
- 改动要落在对应位置：
  - 需要**用户访问**的 → `pages/`（functions/api + functions/_lib + public）
  - **定时计算**的 → `worker/`（src）
- 共享基础逻辑（时间、HTTP 缓存、标的清单、KV key 注册表、规则与指标文案）已收敛到 `core/src/`，两侧 `import '@quant/core'`，不要再复制副本。
- `csindex` / `treasury` 等数据采集逻辑目前在 `pages/functions/_lib/` 与 `worker/src/lib/` 仍各有一份（统一数据基座是后续阶段），改时评估两侧是否都要动。
- 改规则阈值或指标文案只改 `core/src/rules.ts`（`RULES` / `INDICATOR_DOCS`），无需改前端、无需动 KV。
- 五腿 KV key 以 `core/src/keys.ts` 注册表为准；`five_etf:*` 前缀在五腿模块与 Pages API 完成收敛前仍各有一份，改 key 必须两边同步。
- 部署前一定一定一定要commit push代码，保证线上和github 仓库的代码一致
- 部署：Pages `(cd pages && npx wrangler pages deploy public --project-name quant)`（**必须在 `pages/` 目录执行**，wrangler 才会编译上传 `functions/`；在仓库根 `deploy pages/public` 只传静态文件，API 和 `_middleware.ts` 都不会更新）；Worker `cd worker && npx wrangler deploy`。

