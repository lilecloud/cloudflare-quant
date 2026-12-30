# 评测复验发现（Phase 1/3/4）— 待处理清单

- 来源：对 `7a1ec8f`（tag `v3`）的第三方评测，对照《架构重构_Phase1-3-4_实施说明.md》
- 总判定：**通过**（39 项对拍全绿；worker dry-run / pages functions build 通过；线上口令门 401 实测复验；实查 KV 的 results/latest/quotes/mail:sent 与文档 §6 冒烟记录一致）
- 本文件只登记**需要跟进处理**的事项，供下一个接手者处理。均为文档瑕疵，不需要改代码。

---

## 待处理事项

### 1. §2「序列 payload 形状不变（`{updatedAt, rows}`）」写错（文档修正）

- 实际：`pe:*` / `close:*` / `ty:10y` 的 KV 值一直是**纯 JSON 数组**（历史实现 `af39ed2` 与 `core/src/data/store.ts` 均为 `JSON.stringify(items)`），不是 `{updatedAt, rows}`。
- 影响：结论（无需迁移、不触发全量重拉）仍然成立（新旧形状一致），仅文档把形状名写错。
- 修法：把《实施说明》§2 该句改为「序列 payload 形状不变（纯 JSON 数组）」。

### 2. §7.2「真实持仓未录入、仍是模板值、orders 基于模板不可执行」不准确（文档修正）

- 实际（评测时实查线上 KV `five_etf:portfolio`）：份额是用户真实持仓
  `RED 8300 / A500 4700 / SPX 100 / GOLD 100 / BOND 100 / PARK 100，activeBand=S`；
  §6 冒烟出的 3 条 orders（卖 A500 4700、买红利 12200、买黄金 2700）正是基于这些真实份额算的。
  唯一占位的是 `cash 40000`（用户截图无可用资金）。
- 修法：改为「份额已录入，现金为占位值 40000（待用户按券商可用资金确认），据此生成的清单需在现金确认后复核」。

### 3. §5 与 §6 的 PE 数值口径未标注（文档澄清）

- 现象：§5 冒烟写「PE 末值 13.24」，§6 线上 `/__run-five-etf` 报「pe 13.08」。两者是不同字段/口径：
  - 13.24 = 中证接口当日 `peg` 快照值；
  - 13.08 = 2026-12-29 的中证 PE（策略档位判定用的历史序列末值，落在 13.00–13.10 缓冲带内）。
- 修法：在两处各加一句口径标注，避免评测者误以为数据不一致。

### 4. §1「两条铁律已写入 AGENTS.md」与 AGENTS 实际表述形式不同（轻微，可选）

- 现状：AGENTS.md 里是「分层铁律」一段（sources/store/read/strategy/notify 各自边界）+ 修改约定里的取数规则（「取数只允许经 core/src/data/read.ts」）+ 发送出口描述（「唯一发送出口是 core/src/notify/send.ts」），没有两条独立编号的铁律。
- 修法（可选）：要么把文档 §1 改为「分层铁律已写入 AGENTS.md（分层铁律段 + 修改约定）」，要么在 AGENTS.md 补两条编号铁律，二选一，让两边措辞对齐。

---

## 附：评测结论速览（供接手者参考，无需处理）

- 通过项：目录落位与 §1 一致；strategy 363 行 / worker 编排层 255 行与 §4 精确一致；pages `_lib/` 已删、双份取数消除；三项 grep 全过（无 five_etf 字面量、strategy 无 fetch、RESEND 仅 send.ts + index.ts env）；`npm run parity` 实测 39 项全 PASS；worker dry-run、pages functions build 均通过。
- 线上复验（评测时实查）：无凭证 `GET https://quant-el2.pages.dev/api/rules` → 401 ✓；KV `results` = 规则1 2.881 BUY（股息率 4.44）/ 规则2 74.7 BUY / `historyDays 2697`（与文档「2664→2697 增量续拉」一致）；`five_etf:latest` = mode emergency、orders 3 条、溢价 10.18%、totalValue 82,614.4；`quotes:2026-12-30` 快照带 TTL；`mail:sent:emergency:*` 存在（outbox 端到端真实发信）。
- 无法复验项：worker 线上冒烟（workers.dev 本机超时），只能凭文档 Version ID 与上述 KV 证据间接佐证。
- 行为提示（非缺陷）：线上 `lastEmergencySignature="GOLD,RED,SPX"` 表示部署当天已按真实持仓 + 占位现金发出「非月末单腿偏离预警」邮件（S 档下 A500 目标 0%、实际 11.8%，偏离 ≥10pp），属预期行为。
