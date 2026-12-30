# 评测复验发现（Phase 0/2）— 待处理清单

- 来源：对 `1339ca9` / `3afe8f3` 的第三方评测（见《架构重构_Phase0-2_实施说明.md》§6 八点 + §4 验证）
- 总判定：**通过**（8 个核查点 7 通过，1 个属仓库外不可证风险；四条验证命令全部可复现，parity 全绿）
- 本文件只登记**需要跟进处理**的事项，供下一个接手者处理。

---

## 待处理事项

### 1. `pages/wrangler.toml` 注释仍是旧域名（低，纯注释）

- 位置：`pages/wrangler.toml` 第 6 行注释
- 现状：`# Pages 项目：用户访问 https://quant.pages.dev`
- 实际：真实入口是 `https://quant-el2.pages.dev`（`quant.pages.dev` 是别人的项目，见 `6b866e4` 提交说明与 README/AGENTS 已修正的文案）
- 修法：把注释域名改为 `https://quant-el2.pages.dev`。纯注释、无功能影响，但评测文档要求“文档一处别漏”。

### 2. 实施说明 §3.3 与 §5.1 表述张力（低，文档澄清）

- 现象：§5.1 称“线上仍是 v2 的代码”；但 §3.3 自称实测线上 `GET https://quant-el2.pages.dev/api/rules` 需要 `x-quant-key` 口令头——口令门是 `6b866e4` 引入的（在 v2 之后），v2 代码没有口令门。
- 两种可能：① 线上实际已部署过含口令门的中间版本（并非纯 v2）；② §3.3 的“实测”其实在本地/带口令头的结果。
- 修法：请作者核实线上实际部署版本后，在《实施说明》§5.1 或 §3.3 补一句澄清（例如“线上当前为含口令门的中间版本，非 v2”），避免评测报告与实施说明互相矛盾。

### 3. 构建产物未被 gitignore 覆盖（低，防误提交）

- 现象：在 `pages/` 下执行 `npx wrangler pages functions build functions` 会生成 `pages/_worker.bundle`（约 1MB，本地打包产物），当前 `.gitignore` 未覆盖，会以未跟踪文件形式出现在工作区。
- 修法：在仓库根 `.gitignore`（或新增 `pages/.gitignore`）追加：
  ```
  pages/_worker.bundle
  pages/.wrangler/
  ```
- 说明：评测时已手动删除该产物；`.wrangler/` 目录同样建议忽略（本地状态目录）。

### 4. 工作区未暂存删除：五腿评审清单（中，需确认意图）

- 现状：`五腿策略_实现评审与修复清单.md` 在 HEAD 中存在，但工作区显示为**已删除、未暂存**（`git status` 的 ` D`）。实施说明 §5.7 已记录此情况并判定“未确认是误删还是有意”。
- 恢复方式（二选一，均已实测可用）：
  - `git restore -- '五腿策略_实现评审与修复清单.md'`（从 HEAD 恢复，推荐）
  - `git checkout v1 -- '五腿策略_实现评审与修复清单.md'`（实施说明建议，v1 确含该文件，成立）
- 请接手者与用户确认：是有意删除（则 `git add` 该删除并随下一个提交入库）还是误删（恢复文件），不要把状态悬着。

---

## 附：评测结论速览（供接手者参考，无需处理）

- 通过项：`applyRule` 等价性、monitoring detail/reason 不变、指标文案前缀顺序与空降级、monitor.html id 完整性、indexes 排序不变、时间口径未混用、workspace 本地解析（worker dry-run + pages functions build 均过）、`npm run parity` 全绿。
- 唯一不可本地核验项：仓库外是否有消费者依赖 `PUT /api/rules`（破坏性变更）；部署后如观察到 405 即命中。
- 部署前按约定再跑一次：`cd worker && npx wrangler deploy --dry-run && cd .. && npm run parity`。
