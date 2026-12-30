# 架构重构 Phase 0 / Phase 2 实施说明（供第三方评测）

- 仓库：`cloudflare-quant`（Cloudflare Pages + Worker 双项目）
- 分支：`main`
- 本次涉及提交：
  - `1339ca9` refactor(core): Phase 0 建立 @quant/core 共享包
  - `3afe8f3` refactor(rules)!: Phase 2 规则代码内置，移除 KV 覆盖与在线编辑
- 基线：`af39ed2`（tag `v2`）
- **部署状态：两个提交都已 push 到 GitHub，但尚未部署到 Cloudflare**（线上内容等价于 `af39ed2`，即 tag `v2`）。本文所有结论仅代表仓库代码状态。
  - 澄清：tag `v2` 指向 `af39ed2`，而 `af39ed2` **已经包含**口令门提交 `6b866e4` 与 `_routes.json` 的 `b114be9` 之后的内容；因此"线上仍是 v2"与"§3.3 用 `x-quant-key` 实测线上接口"并不矛盾——线上本来就有口令门。

---

## 1. 目标架构与本次落地范围

锁定的目标形态（见 `架构评审_统一基座方案.md`）：

1. 统一数据底层基座：数据源可以不同（中证 / 东财 / 腾讯 / 中债），但归一后统一存储，对外只暴露统一读接口，策略不直接 fetch；
2. 统一策略规则：阈值全部代码内置，不做 KV / 页面在线配置；
3. 统一消息推送：单一发送入口 + outbox + 去重；
4. 分层之后，扩展与修改只动一层。

本次只做两个"低风险、可独立验证"的阶段：

| 阶段 | 内容 | 是否改变线上行为 |
|---|---|---|
| Phase 0 | 建立 `@quant/core`，把**无业务逻辑**的重复实现收编（时间、HTTP 缓存、标的清单、KV key 注册表、类型） | 否，纯搬迁 |
| Phase 2 | 规则与指标文案收敛到 `core/src/rules.ts`，**删除 KV `rules` 覆盖链路与页面规则编辑器** | 是（有意为之，用户明确要求） |
| Phase 1 | 统一数据采集 / 存储 / 读取层 | 未开始 |
| Phase 3 | 推送归一 | 未开始 |
| Phase 4 | 五腿引擎拆纯函数 | 未开始 |

**为什么先做 Phase 2 而不是 Phase 1**：Phase 1（数据基座）是最大的一块，涉及 `csindex` / `treasury` / 腾讯行情 / 东财降级四条链路合并，需要做数值对拍；Phase 2 是纯"删能力"，改动面小、可立即验证，且是用户最明确的一条硬约束（阈值只认代码）。先清掉在线配置这条分叉，之后再动数据层不会叠加变量。

---

## 2. Phase 0：`@quant/core` 共享包（`1339ca9`）

### 2.1 做了什么

`core/` 为一个 npm workspace 包，`package.json` 里 `main`/`types`/`exports` 全部直接指向 `src/index.ts`：

- **不引入任何构建器**（不用 tsup / Vite / rollup）。wrangler 与 esbuild 都原生消费 TS 源码，worker 打包与 Pages Functions 编译直接 `import '@quant/core'` 即可，不产生 `dist/`，也不新增构建步骤与产物一致性风险。
- 根 `package.json` 增加 `"workspaces": ["core"]`，`npm install` 时把 `core` 软链进根 `node_modules/@quant/core`。

| 文件 | 内容 | 来源（被谁替代） |
|---|---|---|
| `core/src/time.ts` | 日期/月份纯函数：`utcCompactDate`、`utcCompactDaysAgo`、`chinaDateStr`、`monthOf`、`addMonth`、`monthDiff`、`isQuarterEnd`、`dateDiffDays` | `worker/src/lib/csindex.ts` 内联的 `todayStr/daysAgoStr`；`five-etf.ts` 内联的 `monthOf/addMonth/monthDiff/isQuarterEnd/dateDiffDays/chinaDate` |
| `core/src/cache.ts` | `fetchCached(url, ttl, init?)`（Cache API 短 TTL，仅缓存 ok 响应） | `worker/src/lib/cache.ts` 与 `pages/functions/_lib/cache.ts`（两份字节级相同的文件，已删除） |
| `core/src/instruments.ts` | `INDEX_POOL`（16 个行业/宽基指数 + 估值方法）、`VALUATION_LABELS`、`NON_PE_NOTES` | `pages/functions/api/indexes.ts` 内联常量；`pages/functions/_lib/indexes.ts`（已删除，见下） |
| `core/src/keys.ts` | 两个 KV namespace 的 key 注册表 `PE_KEYS` / `MONITOR_KEYS`，并用注释标注每个 key 的**唯一写者** | 原先散落在 `monitoring.ts` / `five-etf.ts` / Pages API 的字符串字面量（本次只登记，未全量切换） |
| `core/src/types.ts` | 跨层共用类型 | 原分散定义 |
| `core/src/index.ts` | 统一出口，并写明分层约定与"C6 策略层禁止 fetch / 直读 KV / 读 env" | 新增 |

### 2.2 关键设计决策

1. **两套日期语义刻意保留、不合并**：`utcCompact*`（UTC，yyyyMMdd）是中证接口参数与增量游标的历史口径；`chinaDateStr`（北京，yyyy-MM-dd）是行情日期与月检业务日期。两者混用会直接改错日期判断（跨日边界），因此在 `time.ts` 顶部写明"Phase 1 统一前不要擅自互换"，本次只搬迁不改语义。
2. **`monthDiff` 保留对外导出**：`five-etf.ts` 里改为 `export { monthDiff }` 转发，避免测试脚本与外部的既有引用断裂。
3. **删除 `pages/functions/_lib/indexes.ts`**：该文件 141 行，确认无任何模块引用（grep 无命中），其内容已被 `instruments.ts` + `api/indexes.ts` 覆盖。`api/indexes.ts` 的 `INDEX_POOL` 改为从 core 导入，其余逻辑（PE 百分位、非 PE 指标的股息率/市净率展示、排序规则）逐行保留。
4. **`keys.ts` 只登记不切换**：本次先把 key 名与"唯一写者"约定落到注册表，`five_etf:*` 前缀的常量仍在两侧各有一份（`worker/src/lib/five-etf.ts` 与 `pages/functions/api/five-etf.ts`）。因为切换到单一常量属于 P1-14（状态双写问题）的修复范围，不应该混在纯搬迁的提交里。

### 2.3 影响面

17 个文件、+269 / −268 行。属纯搬迁：无接口变化、无 KV key 变化、无计算逻辑变化。验证方式见 §4。

---

## 3. Phase 2：规则代码内置（`3afe8f3`）

### 3.1 契约变化（评测重点）

| 对象 | 改前 | 改后 |
|---|---|---|
| 规则来源 | KV `MONITOR_KV:rules` 优先，缺失/非法才回落 `DEFAULT_RULES`（代码） | **只有** `core/src/rules.ts` 的 `RULES`；KV 完全不读 |
| `GET /api/rules` | 返回 `Rule[]`（KV 覆盖后的值） | 返回 `{ rules: Rule[], docs: IndicatorDoc }` |
| `PUT /api/rules` | 支持整表覆盖保存 | **已删除**（`onRequestPut` 不存在，CORS 只放行 GET/OPTIONS） |
| 页面规则页 | 新增 / 编辑 / 启停 / 删除 / 保存，阈值可在线改 | 只读表格 + "指标说明"弹窗；文案由接口下发 |
| 指标文案 | 前端 `monitor.js` 内置 `RULE_DOCS` | 后端 `INDICATOR_DOCS`（core），经 `GET /api/rules` 下发 |

**这是 breaking change（提交信息带 `!`）**：任何依赖 `PUT /api/rules` 或 `GET /api/rules` 扁平数组的调用方都会失效。仓库内唯一的调用方 `pages/public/monitor.js` 已同步重写，全仓 grep 无其他引用。

### 3.2 逐文件

- `core/src/rules.ts`（新增，93 行）：`Signal`、`Rule`、`RULES`（2 条）、`applyRule(rule, value)`（`high`/`low` 方向语义原样保留）、`IndicatorDoc` 与 `INDICATOR_DOCS`（6 篇文案：erp / dividend_spread / dividend / dividend_spread_percentile / pe_percentile 等）。顺带修正了旧文案里两处**已经过期**的描述：仍写 `2.5` 阈值（实际早已是 1.0/0.5）、以及旧的红利目标仓位映射口径。
- `worker/src/lib/monitoring.ts`：`import { RULES, applyRule, MONITOR_KEYS }`；删除 `kv.get('rules')` + JSON 解析 + 兜底三段逻辑，改为 `const rules: Rule[] = RULES;`。results / signal_log 的 key 改用 `MONITOR_KEYS`。指标计算、`detail`/`reason` 组装、"只在信号变化时写日志+发邮件"逻辑未动。
- `pages/functions/api/rules.ts`：重写为只读，`GET` 返回 `{rules, docs}`。
- `pages/functions/api/monitor-shared.ts`：删除 Rules 转发与 `RULES_KEY`，`corsHeaders` 收敛为 `GET, OPTIONS`。
- `worker/src/lib/rules.ts`、`pages/functions/_lib/rules.ts`：`git rm`（两份重复的 `DEFAULT_RULES` + `applyRule`）。
- `pages/public/monitor.js`：删除 `saveRules` / `showForm` / 表单校验 / 增删改启停事件，`loadRules()` 改为一次拉 `{rules, docs}`；`docKeyForIndicator()` 按指标名前缀匹配文案（`dividend_spread_percentile` 必须先于 `dividend_spread` 判断，已按此顺序实现）。
- `pages/public/monitor.html`：删除"＋新增规则"按钮、规则表"操作"列（7 → 6 列）、整个 `#rule-form` 卡片；结果表依赖的元素 id 全部保留（`monitor.js` 强依赖 id）。
- `AGENTS.md` / `README.md`：规则唯一来源、KV `rules` 废弃、Access 已移除、目录新增 `core/`、`PUT /api/rules` 删除、示例 reason 里的旧阈值 2.5 一并订正。

### 3.3 为什么"删 KV 覆盖"是安全的

切换前先取线上生效值（带 `x-quant-key` 的 `GET https://quant-el2.pages.dev/api/rules`）核对，线上就是代码值：

- `div_spread_000922`：`high`，BUY 1.0 / SELL 0.5
- `div_spread_pct_000922`：`high`，BUY 60 / SELL 40

即 KV 覆盖层与代码值一致，删除后**不会产生任何信号跳变**。KV 里的旧 `rules` key 不删（`MONITOR_KEYS.rules` 标记 `@deprecated`），只是不再读取，留痕可回溯。

### 3.4 未做的事（有意为之）

- 没有把 `applyRule` 改成通用表达式引擎：规则只有 2 条且都是单指标阈值，抽象成 DSL 属过度设计。
- 没有动五腿策略的阈值：那属于 `strategy` 层（Phase 4），本次只处理信号监控规则。

---

## 4. 验证证据（可复现）

在仓库根执行，全部通过：

```bash
node --check pages/public/monitor.js          # → JS_OK
cd worker && npx wrangler deploy --dry-run    # → 打包成功，KV 绑定/变量正常（PE_HISTORY / MONITOR_KV / ALERT_TO）
npm run parity                                # → run.mjs 11 场景 + 5 个月连续性链 + state.mjs 全部 PASS，「全部通过 ✅」
```

另外 `pages/` 下 `npx wrangler pages functions build functions` 通过（Functions 能正确解析 `@quant/core`），证明 workspace 解析在 Pages 侧同样成立。

`npm run parity` 是这套引擎的真相对拍：把 JS 引擎与父仓库 `5-etf/scripts/five_leg.py`（Python 基线，不改）在 11 个场景上逐项比对档位 / mode / 下单清单 / post 状态，再加一条 5 个月连续性链和 `state.mjs` 的状态机用例。Phase 0 搬迁了时间函数、Phase 2 动了 key 常量，这两处只要搬错一个字符就会在这里暴露——所以它是本次两个提交的核心安全网。

静态检查：全仓 grep `DEFAULT_RULES` / `KEY_RULES` / `RULES_KEY` / `kv.get('rules')` 仅剩一处注释，无残留引用；grep `_lib/indexes` 无引用。

---

## 5. 已知缺口 / 风险（请评测时一并计入）

1. **未部署**：线上内容等价于 `v2`（`af39ed2`）。要让"规则只认代码"和只读规则页生效，必须部署 Worker + Pages。部署前需再跑一次 `npx wrangler deploy --dry-run && npm run parity`（项目约定）。
2. **`GET /api/rules` 响应结构变了**：如果有仓库外的脚本/收藏夹/浏览器插件在读这个接口，会拿到 `{rules, docs}` 而非数组。仓库内无此风险。
3. **数据采集仍是双份**：`csindex`、`treasury` 仍在 `worker/src/lib/` 与 `pages/functions/_lib/` 各一份（Phase 1 处理）。当前两处逻辑一致，但**改一处不同步另一处仍会漂移**——这是本次未消除的最大架构债。
4. **`five_etf:*` key 常量仍两侧各一份**（`five-etf.ts` 与 `api/five-etf.ts`），已在 `core/src/keys.ts` 登记但未切换，属 P1-14 范围。
5. **`/api/indexes` 仍在 HTTP 请求里现场拉中证数据算分位**（A8：请求路径做重计算）。Phase 1 会改为读采集层落好的快照；本次只做了常量外提。
6. **P1-13 / P1-14 未修**：①月检的"建议切换"被当成"已成交"写入 `lastSwitch`，可能误触发 6 个月冷却；②`lastSwitch / lastRebalance / spxGapSince` 存在 Worker 月检 patch 与 Pages PUT 双写；③日更路径 `spxGapSince` 不落盘，备注恒显示"已停 0 个月"。这三条在 `五腿策略_实现评审与修复清单.md` 里有细节，本次**没有**夹带修复（避免重构提交混入行为修复）。
7. **工作区有一处未提交改动**：根目录 `五腿策略_实现评审与修复清单.md` 显示为已删除但未暂存，未确认是误删还是有意，本次提交**刻意未包含**。可用 `git restore -- '五腿策略_实现评审与修复清单.md'` 恢复（已在第二轮整改中恢复，见 §9）。

---

## 6. 请评测人重点核查的 8 个点

1. `core/src/rules.ts` 的 `applyRule` 与旧 `worker/src/lib/rules.ts` 的 `applyRule` 是否**逐字等价**（`direction: low` 的边界方向最容易写反）。
2. `monitoring.ts` 的 `details/reason` 组装是否因 key 常量切换而改变（应只改 key 名，不改格式）。
3. `pages/public/monitor.js` 的 `docKeyForIndicator` 前缀匹配顺序是否正确（`dividend_spread_percentile` 必须先判），以及 `docs` 为空时是否优雅降级。
4. `monitor.html` 删除列/卡片后，`monitor.js` 依赖的元素 id 是否全部仍存在（缺一个会在运行时报 null）。
5. `pages/functions/api/indexes.ts` 在常量搬到 core 后，排序规则（PE 类在前按 score 降序，非 PE 类在后）是否与改前一致。
6. `time.ts` 搬迁是否把 UTC 紧凑日期与北京日期**混用**（任何一处互换都会在跨日时出错，parity 只覆盖部分路径）。
7. npm workspace 对部署的影响：`core` 未进 `pages/wrangler.toml` / `worker/wrangler.toml` 的构建配置，是否确认 esbuild 能解析 `@quant/core`（本地 dry-run 已通过，但线上 Pages 构建是另一条链路，部署时需看日志确认 Functions bundle 编译成功）。
8. 是否存在其他仓库外消费者依赖 `PUT /api/rules`。

---

## 7. 本地复验命令

```bash
cd /Users/le/le.ws/projects/quant/cloudflare-quant

git show --stat 1339ca9    # Phase 0 影响面
git show --stat 3afe8f3    # Phase 2 影响面

node --check pages/public/monitor.js
(cd worker && npx wrangler deploy --dry-run)
(cd pages && npx wrangler pages functions build functions)
npm run parity             # 需父仓库 .venv/bin/python；换机器用 FIVE_ETF_PYTHON=... 覆盖
```

---

## 8. 下一步（待用户定节奏）

- 选项 A：先部署这两个提交，线上验证 `/api/rules` 只读 + 规则页无编辑入口 + cron 仍正常出结果；
- 选项 B：直接做 Phase 1 统一数据基座（合并 `csindex`/`treasury`/腾讯/东财 → 归一 → 单一 KV 存储 → 唯一 `read()`，`/api/indexes` 改为读快照），完成后一起部署。

Phase 1 的验收口径建议：同一交易日，新旧两条链路对同一批指标产出的 `value` 完全一致（逐值对拍日志留档），否则不允许切换。

---

## 9. 第二轮整改记录（响应《评测_Phase0-2_复验发现.md》）

评测总判定"通过"，以下 4 条跟进事项 + 用户追加的"KV 规则删掉"已全部处理：

| # | 事项 | 处理 | 结果 |
|---|---|---|---|
| 1 | `pages/wrangler.toml` 注释仍是 `quant.pages.dev` | 改为 `https://quant-el2.pages.dev`，并注明 `quant.pages.dev` 是他人项目 | 已修 |
| 2 | §5.1「线上仍是 v2」与 §3.3「用口令头实测线上」表述张力 | 核实：tag `v2` → `af39ed2`，`af39ed2` 已在口令门 `6b866e4` 与 `_routes.json` `b114be9` **之后**，即 v2 本身就带口令门。原文不矛盾，已在 §5.1 补一句澄清（原评测推断"v2 无口令门"不成立） | 已澄清，无需改代码 |
| 3 | `pages/_worker.bundle` 等构建产物未 gitignore | 根 `.gitignore` 增加 `pages/_worker.bundle`、`pages/.wrangler/`、`worker/.wrangler/` | 已修 |
| 4 | `五腿策略_实现评审与修复清单.md` 悬着"已删除未暂存" | 已 `git restore` 恢复（P1-13/P1-14 仍未修，报告需要留底）。若确系有意删除，请明确告知，再单独提交删除 | 已恢复 |
| 5 | 用户追加：规则不做配置、KV 里的规则删掉 | ①`core/src/keys.ts` 移除 `MONITOR_KEYS.rules` 条目，改为注释说明"不存在此键、任何代码不得读写"；②实测 `MONITOR_KV`（11 个键）与 `PE_HISTORY`（17 个键）**均无 `rules` 键**，线上从未写入过该 key，因此无远端数据需要删除；③规则唯一来源仍是 `core/src/rules.ts`，无 KV 读写路径、无 `PUT /api/rules`、无页面编辑器 | 已彻底移除 |

验证（第二轮）：`node --check pages/public/monitor.js`、`(cd worker && npx wrangler deploy --dry-run)`、`npm run parity` 全部通过（`keys.ts` 仅删除一个无人引用的属性，grep 确认零引用）。
