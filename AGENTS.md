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
scripts/deploy-all.sh v3.9         # 应急手动部署：测试 → Worker → Pages（自动 unset *_proxy）
```

## 发版与自动部署（测试在本地，部署在 CI）

流程拆成两段：**推送 tag 前在本地跑测试做门禁，tag 推上去由 GitHub Actions 部署。**

- **本地门禁**：`.githooks/pre-push` 检测到 `refs/tags/v*` 就跑 `npm run parity`；**失败则阻止推送**（`exit 1`）。每台机器启用一次：`git config core.hooksPath .githooks`；没设过的机器没有本地门禁，但 CI 仍会拦。
- **CI 部署**：`.github/workflows/deploy.yml` 由 `push: tags: v*`（以及手动 `workflow_dispatch`）触发：`npm ci` → `npm run parity` → `wrangler deploy`（worker/）→ `wrangler pages deploy public --project-name quant`（pages/）。
- **CI 运行时**：`actions/checkout@v5` + `actions/setup-node@v5` + `node-version: '22'`（与本地 `node -v` 一致）。不要把 actions 降回 `@v4`：它们的 runtime 是 Node 20，GitHub 已弃用并强制跑在 Node 24，每次 run 都会报 deprecation 警告。
- **CI 需要的 repo secret**：`CF_TOKEN`（Cloudflare API Token，需 Workers Scripts:Edit + Pages:Edit 权限）。**secret 名就叫 `CF_TOKEN`，不是 `CLOUDFLARE_API_TOKEN`**。account id 默认在 workflow 里回退到本账户值，可用同名 secret `CLOUDFLARE_ACCOUNT_ID` 覆盖（一般不必）。缺 `CF_TOKEN` 时部署步骤失败，测试步骤仍会跑。
- **Pages 步骤的 `--branch main` 不能删**：Actions 里是 detached HEAD，wrangler 会把分支认成 `HEAD` 而部署成 Preview（只更新预览域名，生产域名 `quant-el2.pages.dev` 不动）。v3.9 首次跑 CI 就踩了这个，v3.11 加 `--branch main` 后落成 Production。
- **口令门双守卫（`deploy.yml` 里两步，别删）**：
  - 部署前 `口令门守卫（部署前）`：`wrangler pages secret list` 里必须有 `SITE_KEY`，没有就 `exit 1` 阻止部署。因为 middleware 取不到口令是 **fail-open**，把没有 secret 的版本推上去等于全站（含 `/api/*`）公开。
  - 部署后 `口令门守卫（部署后）`：不带口令 curl 生产域名，必须 `401`，最多重试 12 次 × 10 秒，否则整次 run 判失败。挡的是「secret 丢了」「middleware 被改坏」「部署没生效」。
  - 本地复现：`bash /tmp/g_post.sh`（从 workflow 里提取该 step 的 run 段即可）。
- CI 的优点：**任何来源的 tag 推送都会部署**（网页上打 tag、换机器、`git push --tags` 都算），不再依赖某台机器设过 hooksPath。本地 hook 只是给人看的快反馈，CI 才是权威门禁。
- 应急手动部署（CI 不可用时）：`scripts/deploy-all.sh <tag>`，同样先跑测试再部署；脚本内部 `unset` 所有 proxy 变量——`wrangler` 走代理必 `fetch failed`，而 `git push` 需要代理，两者在同一过程里冲突，只能由脚本显式处理。
- 临时跳过本地门禁：`SKIP_TESTS=1 git push origin v3.9`（不推荐，CI 仍会跑测试）。

## 目录结构

```
core/                    @quant/core 共享包（npm workspace，TS 直接打包，无构建器）
  src/                   基础层：time / cache / instruments / keys / rules / types
  src/data/              数据基座（Phase 1）
    sources/             各数据源实现：csindex（中证）/ treasury（东财国债）/ quotes（腾讯+东财行情）
    store.ts             统一存储：序列增量合并、JSON 读写、TTL
    read.ts              统一读接口（策略与 API 只从这里取数）+ 分位/利差计算 + 指数快照
    five-etf-store.ts    五腿 five_etf:* 持久化与持仓校验
  src/notify/            统一推送（Phase 3）：send（Resend）/ templates / signal / outbox
  src/strategy/          纯决策层（Phase 4）：five-etf.ts（无 fetch、无 KV、无 env）
pages/
  functions/api/    /api/* 路由（indexes / rules / results / five-etf）
  functions/_lib/   页面侧辅助（原 csindex 副本已删除，直接用 core）
  public/           index.html / five-etf.html / five-etf.js / monitor.html / monitor.js
  wrangler.toml     Pages 配置（KV 绑定）
worker/
  src/index.ts      scheduled 入口
  src/lib/          I/O 编排（monitoring / five-etf）+ 薄适配层（csindex / treasury / spread / notify 只是转出口）
  wrangler.toml     Worker 配置（cron + KV + vars）
```

**分层铁律**：`sources` 只负责取与归一；`store/read` 是唯一存储与读入口；`strategy` 只吃归一后的数据、只吐结论，禁止 fetch / 直读 KV / 读 env；`notify` 是唯一发送出口。`worker/src/lib/{csindex,treasury,spread,notify}.ts` 均为转出口薄壳，实现不要写回那里。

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

- KV key：`close:<code>`（价格/全收益收盘价日频，存 `MONITOR_KV`）、`ty:10y`（10Y 国债日频，存 `MONITOR_KV`）、`pe:<code>`（**只存 `PE_HISTORY`，单一写者**）。
- 首次（key 空）拉约 12 年全量；之后从 KV 最后一条日期**续拉**（重叠去重）。PE 增量起点取「末条日期回退 3 天」与「近 7 天」中更早者，因此停更超过 7 天也能自动补齐空洞；收盘序列本来就是游标驱动。
- 分位在内存中由完整序列计算（shift 252 反推股息率 → 利差 → 分位）。
- 若数据源长期失效或要重建，删除对应 KV key 即可触发下次全量拉取。
- **中证接口按 query string 缓存**：同一 `indexCode+startDate+endDate` 若在当日数据发布前被请求过，源站会长时间返回那份截断响应，加随机 query 参数无效（缓存键只认这三个）。因此 cron 定为 `0 12 * * 1-5` UTC = **北京 20:00**，晚于中证当日 PE 发布（约 18:00 后）；**不要改回 15:45 等发布前的时点**，否则 PE 序列滞后一个交易日、当日手动重跑也刷不出新值。详见《架构重构_Phase1-3-4_实施说明.md》§9 F1。

## 邮件通知

- 唯一发送出口是 `core/src/notify/send.ts` 的 `sendEmail`（Resend HTTP API）；信号汇总邮件由 `notify/signal.ts` 的 `sendAlertEmail` 组装模板；五腿邮件经 outbox 排队。
- **正文一律 HTML + 纯文本双份**（multipart/alternative）：`html` 给支持排版的客户端，`text` 兜底给纯文本客户端与反垃圾策略。五腿的 text 仍由策略层 `formatEmail` 产出，HTML 由 `notify/templates.ts` 渲染。
- 排版原语在 `core/src/notify/layout.ts`（`emailShell` / `headline` / `statGrid` / `dataTable` / `deviationBar` / `callout` / `bulletList` / `emailFooter`）。**邮件客户端约束**：布局只用 table（不用 flex/grid/position）、样式内联、不引外部字体与图片、显式声明 light color-scheme 防深色模式反色。`<style>` 里只放 ≤520px 的移动端微调。
- 颜色语义：**买入红 `#d92d20` / 卖出绿 `#067647` / 不动或停作灰 `#475569` / 注意橙 `#b54708`**。溢价 >4%「本月不买」属停作，必须用灰，不能用绿（绿会被读成好消息）。
- 窄屏用 `hideOnSmall` 隐藏次要列（持仓表隐藏「市值」、下单表隐藏「参考价」），保留「当前/目标/偏离」决策列。改表格列数后必须复核 342px 可用宽度（390 视口 − 20 页边距 − 28 卡片内边距）内不溢出。
- **`sendFiveEtfEmail(subject, text, env, html?)` 的参数顺序不可改**：对拍桩 `worker/test/parity/stubs/notify.mjs` 按 `(subject, text)` 签名替换，且 `state.mjs` 只断言 subject 文案，故邮件标题字符串也不要随意改。
- outbox（`core/src/notify/outbox.ts`）：先写 `mail:pending:<eventKey>`，发送成功才写 `mail:sent:<eventKey>`（TTL 400 天）并删待发，保证中途失败不丢信、同一事件永不重复发。
- secret：`RESEND_API_KEY`、`MAIL_TO`（收件人邮箱）——都用 `cd worker && npx wrangler secret put <NAME>` 配。`ALERT_FROM` 可选（不配用 Resend 默认 `onboarding@resend.dev`）。**收件邮箱绝不写进仓库**；`core/src/notify/send.ts` 读 `MAIL_TO || ALERT_TO`，缺失时只记日志不发信。
- 邮件里的页面链接**不带口令**（`?k=` 绝不写进邮件），用户浏览器已有 cookie。
- 本地看排版：用 miniflare 渲染真实决策结果落 HTML，再用 Chrome headless 截图。注意 **headless 最小视口宽 500**，`--window-size=390` 会渲染 500 再裁切、造成「溢出」假象；要验证窄屏就把断点临时抬高并量各 table 在 342px 容器里的 `scrollWidth`。
- **手动重跑监控**：`GET https://quant.lile-0126.workers.dev/__run`（worker 的 fetch 入口，返回各规则 value/signal/detail；国内需走代理访问 workers.dev）。等价于一次 cron，会写 `results` KV。
- **手动重跑五腿策略**：`GET https://quant.lile-0126.workers.dev/__run-five-etf`。
- Resend 免费无域名时只能发到注册邮箱。

## 运行异常告警（cron 出错要能知道）

- `worker/src/index.ts` 的 `runScheduled` 把两段任务（`runMonitor` / `runFiveEtf`）各自包 try/catch，失败项收集后统一决定通知；`scheduled` 外面还有一层兜底 catch（Env 绑定缺失这类连分段 try 都兜不住的异常）。
- 状态存 `MONITOR_KEYS.cronAlert`（`cron:alert`，**单一写者：worker/src/index.ts 的 scheduled**）：`{ open, since, lastNotifiedOn }`。
  - 进入异常期发一封「监控异常」，`since` 记首次异常时间；
  - **异常期内每天最多一封**（`lastNotifiedOn` 比日期），避免每天刷同一封；
  - 恢复正常时若 `open` 为 true，发一封「监控已恢复」并清空状态；恢复通知发送失败则保留 `open`，下次再试。
- 告警**直发不走 outbox**：坏消息要马上到，不能排在五腿邮件后面等下次 flush。出口仍是 `worker/src/lib/notify.ts` 的 `sendOpsEmail`（内部 `sendEmail`），保持「notify 是唯一发送出口」。
- 时间戳一律北京时间（`beijingStamp()` 用 `Asia/Shanghai`），与本项目 cron 时区的口径一致。
- **边界**：这套告警只覆盖「跑了但出错」。「根本没跑」（触发丢失、Worker 被删、cron 被改）它不会有任何消息。
- **补这个盲区的是 `.github/workflows/heartbeat.yml`**（不是 healthchecks.io）：工作日北京 22:00（UTC `0 14 * * 1-5`，比 Worker cron 晚 2 小时）读线上 `GET /api/results` 的 `results.updatedAt`，转成北京日期后**必须等于今天**，否则整次 run 判失败并（配了 `RESEND_API_KEY` + `ALERT_TO` 时）用 Resend 直发一封「cron 疑似没跑」，再用 `exit 1` 留红叉。
  - 查的是「结果有没有更新」而不是「有没有 ping」，所以还能抓到「跑了但没写成功」这类。
  - repo secrets：`SITE_KEY`（必需，读 `/api/results` 用）、`RESEND_API_KEY` / `ALERT_TO`（可选，不配就只剩 Actions 红叉）。
  - 周末不跑（cron 只 `1-5`）；手动验证在 Actions 里点 `heartbeat` → `Run workflow`。
  - `worker` 侧的 `HEALTHCHECK_URL` ping 仍保留在代码里，但**不是必需**：它只能证明「scheduled 被调用过」，不能证明结果落地，主用上面这条心跳。

## 五腿组合（core/src/strategy/five-etf.ts 纯决策 + worker/src/lib/five-etf.ts I/O）

- 与信号监控共用 cron（scheduled 里先跑 `runMonitor` 再跑 `runFiveEtf`）。
- **纯决策**（`classifyPE` / `calcOrders` / `buildDecision` / `formatEmail` 与全部阈值常量）在 `core/src/strategy/five-etf.ts`；`worker/src/lib/five-etf.ts` 只做取数 → 调决策 → 落状态 → 发通知，并把这些函数原样转出口（`worker/test/parity/*.mjs` 仍按该路径打包，别改名或删掉）。
- PE 复用 `PE_HISTORY` 的 `pe:000300`（经 `data/read.getPEHistory` 增量拉取）；ETF 价格 / IOPV 走 `data/sources/quotes`（腾讯 GBK 为主，失败降级东财 ulist.np → 无 IOPV → 溢价置 null → 按 >4% 不买标普）。
- 状态全部在 `MONITOR_KV` 的 `five_etf:*` 前缀，读写统一经 `core/src/data/five-etf-store.ts`（key 只来自 `core/src/keys.ts`）：`portfolio`（持仓配置 + 引擎维护的 activeBand / lastSwitch / lastRebalance / spxGapSince）/ `state`（月检进度、**待执行建议 `pendingBand / pendingSince`**、溢价与偏离签名、dataIssueOpen）/ `latest`（日更展示）/ `lastReview`（最近一次月检清单，不被次日覆盖）/ `history`（近 50 次月检）/ `quotes:<date>`（行情快照，TTL 400 天，含腾讯 PE 参考值）/ `mail:pending:*`、`mail:sent:*`（outbox）。
- Pages `/api/five-etf` 只读写 `five_etf:portfolio / latest / lastReview / history / state`，不参与计算；校验与保存都调 core（`validatePortfolio` / `savePortfolio`），不再复制 key 常量。**PUT 只接受 `positions + cash`**（v3.16）：档位由策略给出，但**执行由份额变化确认**——PUT 逐腿比对前后份额，有 diff 且存在 `pendingBand` 时把 `activeBand` 落到建议档、写 `lastSwitch = 当月`、清空 pending，并返回 `execution: { month, diffs, bandApplied }` 供页面提示「已记录成交」；份额没变则视为未调仓，档位与建议原样保留。body 里带的 `activeBand / lastSwitch / spxGapSince` 一律不采信。
- **引擎进度字段单一写者（P1-14）**：`activeBand / lastSwitch / lastRebalance / spxGapSince` 都不由 body 决定——`lastRebalance / spxGapSince` 只有编排层（月检 / 日更 patch）能写，`activeBand / lastSwitch` 只有 Pages PUT 的「份额 diff + 存在 pendingBand」确认路径能写。开着旧标签页保存不会覆盖任何引擎字段（PUT 一律从 KV 已存值出发）。页面上这几个字段都不出现在表单里（只读展示）。
- 阈值与手册一致：10 / 13 档位线、9.90–10.00 / 13.00–13.10 缓冲（仅当有历史档位）、6 个月冷却、季末 5pp、非月末单腿 10pp 例外、最小交易额 3000、溢价 2% / 4% 三档。
- **建仓期 vs 满仓期（`MIN_TOTAL_FOR_DEPLOY = 100000`）**：
  - 总市值 < 10 万 = **建仓期** → `mode='deploy'`，按当前档位目标权重直接补齐各腿，**不设 5pp 权重带、不计算偏离 pp、不受最小交易额 3,000 限制**（只保留「摊到各腿都不足一手 → 本月不交易」的兜底）。建仓期不发非月末偏离预警。
  - 总市值 ≥ 10 万 = **满仓期** → 季末 5pp 权重带 + 日更 10pp 非月末例外，仍受 3,000 门槛。
  - **满仓期换档只动两只**：`switch` 模式下 `calcOrders` 把 `RED / SPX / GOLD` 的 `wanted` 冻结成当前市值（`switchOnly` 分支），只有 A500 与 BOND 按目标此消彼长（三档里这两腿之和恒为 0.25）。标普溢价补足（手册 8.1「每月查一次」）与缺口停放的 `bondExtra` 在换档月让路，否则「红利、标普、黄金这一腿不动」守不住。**换档月的可用买款只有卖出净额**：`cashAvail` 从 0 起算，`portfolio.cash` 与短融不参与，⑥.5 卖短融补款也跳过；卖出所得只能买对手腿，买不进的部分留现金 / 短融，不得挪去买红利或标普（手册第七章「卖出的钱去哪」）。季末 `rebalance` 与非月末 `emergency` 仍是全腿拉回目标，不受此限。
  - **卖不动也要有说明**：整手约束下差额不足一手（国债一手约 1.35 万，12 万账户的 5pp 常不足一手）就不成交，但 `notes` 必须写「本腿超配 N 元 < 一手 M 元，本月卖不动」，否则用户看到档位切了却没单会以为引擎漏了。建仓期不提示（那里超配是「钱停放着」，且本来就不算偏离）。
  - **冷却＝纯间隔 6 个自然月（手册第五章第 3 步）**：`blocked = changedBand && cooldown != null && cooldown < 6`，`cooldown = monthDiff(lastSwitch, reviewMonth)`（只看年月，不看日）。**任何换档都受此约束，不分同向/反向**——第六章「同向继续（中性→卖出→更卖出）不受限」是从更细档位刻度沿袭的说法，三档模型里没有「更卖出」这一档，不实现为方向豁免（早先按方向做过一版，已回退，别再引入）。从未切换（`lastSwitch` 为空）时 `cooldown` 为 null，不挡。
  - **手册六/九章另外两条硬约束**：① 单腿实际占比 > 40% 时 `notes` 报「越过红线，优先减持本腿」（PARK 是现金，不算腿）；② 单笔订单金额 > 20% 总市值时提示「拆 2–3 个交易日、每天不超过 1/3」。标普 2–4% 溢价的限幅是**该腿差额**的 1/3（不是目标的 1/3），分月补完。
  - **建仓期优先 `deploy`，不被 `switch` 抢走（v3.14）**：判定顺序改成 `deployPhase ? deploy : (changedBand && !blocked ? switch : …)`。原因：`switch` 受 3,000 门槛 + 「国债一手约 1.35 万 ≈ 4~5 万账户的 5pp」颗粒度限制，4~5 万的账户换档时常常连一手都调不动（实测总市值 42,569 的账户，S→N 只想卖 7,083 元国债，一手 13,468，`floor` 后 0 手，全单被 3,000 门槛降级为不做，档位切了钱没动）。建仓期没有「刚切换就反悔」问题，直接按目标补齐。冷却仍有效：`blocked` 时 `activeBand` 保持当前档，`deploy` 就按当前档补。
  - 建仓期 `deploy` 若真的换了档（`changedBand && !blocked`，且模板降级后 `mode` 仍为 `deploy`），**同样写 `post.lastSwitch = reviewMonth`**，否则 `lastSwitch` 永不更新、冷却在建仓期等于不存在，PE 在临界带反复时会来回买卖。
- **缺口停放的一手降级链（用户约定）**：任何「钱流向国债」的分支都按一手金额降级——不足一手国债（约 13,476 元）→ 改停短融；不足一手短融（约 11,434 元）→ 留现金。等待时长决定去向：0–3 月短融，满 3 月转国债并**一直停着（满 6 月继续国债、不做二次替代，每年 12 月重评）**，不再挪回短融。
- 月检在下月 PE 出现后按上月最后 PE 计算；数据缺失/过旧只发一次数据异常提醒（dataIssueOpen 标记），恢复后发恢复通知；不发买卖结论。
- **档位由策略判定，执行由份额确认（v3.16）**：月检**不写** `portfolio.activeBand / lastSwitch`，只把「本应切到的档」写进 `state.pendingBand`（首次置 `pendingSince`）并在 `notes` 说明「份额未更新前不视为调仓」；`latest` 的清单按建议档算（照它下单就能落到建议档）。用户在页面回填份额后由 Pages PUT 确认：档位落地、`lastSwitch = 当月`、清空 pending —— **只有份额真的变了才算调仓**，不手动改份额一律视为未调仓，建议继续挂、月检每月重提。缓冲带（9.90–10.00 / 13.00–13.10）与 6 个月冷却在 `buildDecision` 内部处理；被冷却挡住时不产生新建议（`pendingBand` 不动），建仓期仍按当前档 deploy 补齐。
- **「建议作废」的判据必须共用 `suggestionVoided(pe, activeBand)`（P1-1）**：判据 = 不在临界缓冲带 **且** 按数值判档已回到当前档。缓冲带按手册是「本月不动作」，不算作废；早先月检只看 `changedBand`，PE 落在 13.0–13.1 时会把挂起建议当「候选回到当前档」清掉，与同日更路径的缓冲带守卫自相矛盾，结果是 PE 在临界带反复时建议被反复作废重建、「已挂 N 个月」永远攒不到 3 个月。两条路径**不要各自内联判断**。
- **`lastSwitch` 只有一个业务写入口：Pages PUT 的份额确认（v3.16）**：份额 diff 非空且存在 `pendingBand` 时才写 `portfolio.lastSwitch = 当月`（同时 `activeBand = pendingBand`）。月检与日更都**不写**这两个字段（`decision.post` 仍只作纯决策层的「假设照成交」投影，供 `run.mjs` 回归；编排层不再用它落盘）。body 里传的 `lastSwitch` 一律不采信；日更只 patch `spxGapSince`。
- **缺口计时在日更路径也要落盘（P1-14）**：日常分支发现 `post.spxGapSince` 与已存值不同（null→月份 / 月份→null）就重读 KV 后只 patch 这一个字段。否则缺口若在月中出现，起算点要等下次月检，最多晚一个月，期间「已停 N 个月」与停放档位都按 0 月算。
- 首次运行（无 activeBand）自动按 PE 数值初始化档位并发初始化邮件；持仓未录入前 status=needs_setup、无清单。
- **展示上的「现金」＝短融 + 余额理财（v3.17）**：清单表与持仓卡的 PARK 行改标「现金（短融＋余额理财）」并合并占比——清单表用快照反推的隐含现金（`1 − ΣcurrentWeights`）加到 `currentWeights.PARK`，持仓卡用实时的「短融市值 + `portfolio.cash`」；`目标` 列仍固定 `0.0%`。**只合并展示，决策层不合并**：`calcOrders` 里短融按整手卖出、`portfolio.cash` 优先花掉，两者粒度不同；`portfolioValue()` 的 `currentWeights.PARK`、`total`、全部规则期望值一律不动（改了会连带 `run.mjs` golden 断言）。表单仍分开填「511360 份额」与「账户现金」，只是标签写明二者合并显示。**邮件持仓对照表同样合并**（`renderFiveEtfEmail` 里用 `1 − ΣcurrentWeights` 补出 `impliedCash`，PARK 行改「现金 / 短融＋余额理财」，目标 `0%`、偏离列写「待投出」）；清单表的「现在份额/调整后份额」两列对现金行加「短融」小标，并在表下说明「余额理财没有份额」，避免 100 份 ≠ 12,437 元被误读。表下「当前 N% 属待投资金」的 N 也必须用合并后的占比，不能取 `currentWeights.PARK`。
- **两种口径并存（页面）**：`latest`（本月执行清单）是 Worker 日更快照，改完份额/现金不会立刻重算；「我的持仓」卡用**实时口径**——用快照单价（`currentWeights × totalValue ÷ 快照份额`）乘当前份额、再加 `portfolio.cash`，得到当前总资产与占比，所以改完现金当场就能看到它被算进去。两者差异 > 1 元时，持仓卡出现提示「与清单快照不一致（差 N 元），下次日更按新持仓重算」。**不要为了消掉这条提示去 PUT 时改 `latest`**：那会让「清单」和「现状」两套数混在一张快照里。
- 持仓配置在 `/five-etf` 页面维护，**默认只读展示**：点卡片右上「编辑」才进表单，保存前弹二次确认并列出改动 diff（**只比份额与现金**）。**档位不是用户输入**：`activeBand / lastSwitch / lastRebalance / spxGapSince` 全部由引擎写，页面只提交 `positions + cash`；页面上「本月执行清单」一张表给出 现状占比 / 目标占比 / 现在份额 / 调整份数 / 调整后份额（成交后份额直接照最后一列填回）。相关 id（`btn-edit` / `portfolio-view` / `portfolio-view-tbody` / `portfolio-view-meta` / `portfolio-form` / `plan-tbody` / `confirm-mask` / `btn-confirm-ok`）不要改名，`form` 元素始终留在 DOM 里只切 `hidden`，否则 `collectForm()` 读不到值。策略只出建议清单，不自动下单。
- **现金口径（用户约定）**：用户把所有可用现金都停在短融 511360（PARK 腿），因此 `portfolio.cash` 恒为 **0**。`portfolioValue` 的 total = 各腿市值 + cash，短融已计入市值，再填 cash 会重复计一次、把买入金额算虚。录入/改持仓时不要凭截图猜一个现金数。
- **短融＝现金的存放形式，不是第六条目标腿（v3.14，用户约定）**：`TARGETS` 里没有 PARK，PARK 只是「现金放在哪」。**口径：占比与决策的分母都是「总资产」（五腿市值 + 短融 + 券商余额理财），短融必须计入**——目标权重合计 100% 就是按含现金的总资产算，短融的钱靠买入优先级逐步投出（剔除它会让钱永远卡在短融，等于复活「只进不出」）。展示上 PARK 行的目标列固定显示 0.0%（现金池），页面底部有一句分母口径说明。`calcOrders` 在卖单之后、买单之前有一段 **⑥.5**：把 `BUY_PRIORITY`（剔除 PARK）的买入总需求与 `cashAvail` 相比，不够就从 PARK 按整手卖出补足，并把 `wanted.PARK` 压到「卖出后余额」——**这一行不能省**，否则下个月月检会把 PARK 判成低配又买回来，变成来回摩擦。改动前 PARK 目标恒等于「当前市值 + 新停放的钱」，只进不出，钱一旦停进短融就再也买不回任何腿（回测：同样 10 万、10.6 年，只成交 1 笔、年化 3.13%；修复后 83 笔、年化 9.83%）。
- 不足一手短融的余钱（< 约 11,437 元）不再提示「做逆回购」，而是 **转入券商余额理财**（自动计息、T+0），引擎不为它建腿：`portfolio.cash` 就是它。短融卖出资金当日可用，同一天能完成「卖短融 → 买其他腿」。
- 手动入口：`/__run-five-etf`（重跑策略）、`/__probe`（腾讯接口探活）。心跳：scheduled 结束后 ping `HEALTHCHECK_URL`（secret，失败带 `/fail`）。

## 引擎回归测试（改引擎前必跑）

```bash
npm run parity   # worker/test/parity/run.mjs + state.mjs + pages/test/put-writer.mjs（共 90 项）
```

- `run.mjs`：esbuild 打包 JS 引擎，对固定期望值做 20 个场景的 golden 回归，断言档位 / mode / 下单清单 / post（lastSwitch、lastRebalance、spxGapSince）逐项一致，外加一条 5 个月连续性链（缺口计时出现/转国债/满 6 月继续国债/清空/重计）。场景分四类：建仓期（S1–S3/S10/S11，`deploy` 补齐、不走权重带、卖出所得可流入任何欠配腿）、满仓期（S4–S6/S15，5pp 与 10pp）、缺口停放（S7–S9 + S12–S14，覆盖一手降级链的三个分支）、满仓期换档只动两只（S16/S17 双向 + S18 国债不足一手卖不动）、冷却间隔（S19 未满 6 个月挡 / S20 满 6 个月放行）。**缺口落点用 `expectNotes` 断言**：钱最终买到哪个标的会被季末权重带的目标金额叠加掩盖（diff 常不足一手），只有 notes 能反映「短融 / 国债 / 留现金」的决策。
- `state.mjs`：miniflare 内存 KV + fetch/PE/邮件桩，覆盖自动初始化、**月检只写 pendingBand 不写 activeBand/lastSwitch**、冷却期内换档被挡住时档位与 lastSwitch 都不动且不产生新建议、缓冲带内不换档不产生建议、待执行建议期间抑制偏离预警、挂满 3 个月恢复预警、PE 反转后日更作废建议、日更不改档且只 patch `spxGapSince`（P1-14：出现即置位、补上即清空）、建仓期语义（冷却挡住档位仍 deploy 补齐、deploy 不写 lastSwitch、不发偏离预警且 notes 不出现 pp 计算）、数据故障只报一次与恢复通知。**`realPortfolio` 是建仓期持仓、`fullPortfolio` 是满仓期持仓**：涉及偏离预警/权重带/冷却无单的用例必须用 `fullPortfolio`，用错会测不到。`__spxIopv` 桩变量可把标普溢价调到 0 来验证缺口被买掉后的清空。
- `pages/test/put-writer.mjs`：esbuild 打包 Pages `functions/api/five-etf.ts` + miniflare 内存 KV，直接调 `onRequestPut`，守「引擎字段单一写者」：PUT 只接受 `positions + cash`，body 里带 `activeBand / lastSwitch / spxGapSince`（含 `confirm:true`）一律不采信；非法份额返回 400。
- **Python 基线 `5-etf/scripts/five_leg.py` 已退役**（功能迁移完成，`5-etf/` 目录计划删除）：不再做跨语言对拍，只对固定期望值回归。期望值必须是实测 dump 出来的数字，**不要手算**；改规则后同步更新对应场景的 `expect` / `expectNotes`。不要再引入任何跨语言对拍。
- 测试依赖显式声明在 `devDependencies`（`esbuild` / `miniflare`），不要依赖 wrangler 的传递依赖——CI 用 `npm ci`，传递依赖不受你控制。
- 两个脚本仍以 `worker/src/lib/five-etf.ts` 为打包入口（该文件已转出口 core 的纯决策函数）；`state.mjs` 用路径桩替换 `./csindex` 与 `./notify`，因此这两个薄壳文件**不要改名或删掉**，也不要让 five-etf 绕过它们直接 import core 的同名能力。
- 全部 PASS 才能改别处；**推 tag 前必跑**（CI 与本地 hook 都会跑，本地先跑能省一次失败的 CI 记录）。
- 真 workerd 冒烟（验证 xlsx/GBK 等 Node 跑不出来的能力）：用 miniflare 加载 esbuild（`platform=neutral`）打好的 `worker/src/index.ts`，请求 `/__run`、`/__run-five-etf`、`/__probe`。Node 里 xlsx 会报 `Dynamic require of "stream"`，那是 Node 打包假阳性，不是线上问题。

## 已知限制

- 个股分析功能已移除（东财 `push2` 按 IP 拦 Cloudflare 边缘）。本地个股分析用 `legacy/stock_analyzer.py`。
- **`workers.dev` 国内被 DNS 污染**：Worker 的 URL 打不开，但 cron 服务端照常执行，别把用户入口指到 Worker。

## Watch out

- 用户访问入口是 **Pages（pages.dev）**，不是 Worker（workers.dev 被墙）。
- **规则不可配置**：只认 `core/src/rules.ts` 的 `RULES`；KV 里没有也不应有 `rules` 键（两个 namespace 均已确认无此键，注册表 `core/src/keys.ts` 已移除该条目）；`PUT /api/rules`、页面编辑器、任何 KV 覆盖均已删除，不要重新引入。
- 前端 `monitor.js` 依赖 `monitor.html` 里的元素 id，改布局别动 id。
- **`pe:*` 只认 `PE_HISTORY`**：`monitoring.ts` 的 `erp_csi300` / `pe_percentile_*` 必须用 `peKv`（= `env.PE_HISTORY`），不要用 `MONITOR_KV`。`MONITOR_KV.pe:000300` 是历史遗留孤儿键（停在 20261111），已无人读写，别再接回去。
- **`cron:alert` 只归 `worker/src/index.ts` 的 scheduled 写**：Pages 与五腿编排层都不要碰它；其中 `open` 是「异常期」的唯一判据，手动清空它等于放弃「已恢复」通知，只在确认线上一切正常时才手工删。
- 数据源第三方公开接口，有变动/限流风险；短期 HTTP 缓存用 `@quant/core` 的 `fetchCached`。

## 修改约定（重要）

- **这是 GitHub 公开仓库**：任何个人信息、个人数据都不能进代码或文档——邮箱、手机号、真实持仓/账户数字、私有口令、个人 token 一律用 secret / 环境变量。写文档时用占位符（如 `<你的邮箱>`），不要把真实值贴进来。

- 改规则 / 指标 / 信号逻辑时，**必须同步更新本文件 + `README.md`**。
- 改动要落在对应位置：
  - 需要**用户访问**的 → `pages/`（functions/api + functions/_lib + public）
  - **定时计算**的 → `worker/`（src）
- 共享基础逻辑（时间、HTTP 缓存、标的清单、KV key 注册表、规则与指标文案、数据源、存储、读接口、推送、五腿纯决策）全部在 `core/src/`，worker 与 pages 一律 `import '@quant/core'`，不要再复制副本。
- 取数只允许经 `core/src/data/read.ts`（新增数据源时在 `data/sources/` 加实现，再在 read.ts 暴露读函数），策略/API 不得自己 fetch 或直读 KV。
- 改规则阈值或指标文案只改 `core/src/rules.ts`（`RULES` / `INDICATOR_DOCS`），无需改前端、无需动 KV。
- 改五腿决策逻辑只改 `core/src/strategy/five-etf.ts`；改持久化只改 `core/src/data/five-etf-store.ts`；KV key 一律加到 `core/src/keys.ts`。
- 部署前一定一定一定要commit push代码，保证线上和github 仓库的代码一致
- 部署：Pages `(cd pages && npx wrangler pages deploy public --project-name quant)`（**必须在 `pages/` 目录执行**，wrangler 才会编译上传 `functions/`；在仓库根 `deploy pages/public` 只传静态文件，API 和 `_middleware.ts` 都不会更新）；Worker `cd worker && npx wrangler deploy`。

