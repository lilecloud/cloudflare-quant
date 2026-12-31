# 性能待办（Performance backlog）

记录时间：2026-12-31　基线版本：v3.18　环境：Cloudflare Pages `quant-el2.pages.dev` + Worker `quant.lile-0126`

> 这是**待办清单**，不是已生效的改动。做完一项就把对应小节移到「已完成」并写上实测前后对比。
> 命令里的口令一律写成 `<SITE_KEY>`，不要提交真实值。

## 一、实测基线

带 `x-quant-key` 直连、每个 URL 测 3 次取区间：

| 资源 | 线上传输体积 | TTFB | 备注 |
|---|---|---|---|
| `/` | 598 B（br；未压 1.5 KB） | 0.68–0.78 s | |
| `/monitor` | — | 0.68–1.61 s | 冷启动时到 1.6 s |
| `/five-etf` | 2.0 KB（br；未压 5.8 KB） | 0.68–1.00 s | |
| `/theme.css` | 6.1 KB（br；未压 21 KB，压掉 71%） | 0.69–0.74 s | |
| `/icon.png` | **121 KB（PNG 压不动）** | 下载完成 1.08–1.44 s | 顶栏只显示 40 px |
| `/favicon-32.png` | 3.2 KB | 0.77–0.96 s | |
| `/api/five-etf` | 1.6 KB | 0.71–1.11 s | 单次有一次 1.55 s |
| `/api/indexes` | 4.1 KB | 0.74–0.94 s | |
| `/api/results` | 1.6 KB | 0.72–0.97 s | |

响应头现状：静态与 HTML 全是 `cache-control: public, max-age=0, must-revalidate`（每次回访都要 revalidate，虽有 ETag 走 304，仍付一个 RTT）。

结论：

- 文本资源 Cloudflare 已 brotli，体积不是瓶颈。
- TTFB ≈ 0.68 s 是固有成本：**每个请求（含 CSS、图片）都要先过 `pages/functions/_middleware.ts` 的口令校验**，叠加国内到 CF 边缘的一次 RTT。只能靠"少发请求"改善，压体积无效。
- 后端不慢：`getFiveEtfView` 已是 `Promise.all` 并行读 5 个 KV key，一次往返。
- `/__run`（完整监控：拉中证 xlsx + 东财国债 + 算 2 条规则 + 写 KV）墙钟 4.2 s，CPU 部分远低于免费版 10 ms 上限（否则会 `1102`）；`/__probe` 墙钟 0.69–0.88 s，与纯网络 RTT 同量级。

## 二、已完成（v3.19 发布）

四项在 v3.19 一起上线，实测结果写在各项末尾。

### ✅ P1　icon 缩到 128 px

- 现状：`icon.png` 256×256 / 121 KB，页面只按 40 px 显示（2× 屏 80 px）。
- 做法：导出 128×128（约 30 KB）覆盖 `icon.png`；`apple-touch-icon.png` 保持 180（只在 iOS 加主屏时拉，不进首屏）。
- 收益：首屏少 ~91 KB，移动网络约 0.1–0.3 s。
- 风险：无。3× 屏（120 px）略软，可接受。
- 结果：121 KB → 34.3 KB（线上 `/icon.png` size=34 340 B）。

### ✅ P1　首屏预取 API，省一次串行 RTT

- 现状：`HTML 到达 → 解析 → 执行 JS → 才 fetch /api/…`，两跳串行，出数据约 1.5 s。
- 做法：三页 `<head>` 内联一行 `window.__boot = fetch('/api/xxx', { credentials: 'same-origin' })`；对应 JS 的首次请求复用该 Promise（`api()` 里取一次即置空，避免二次使用同一 Response body）。
- 收益：五腿页出数据 ~1.5 s → ~0.8 s。**这是四项里最大的**。
- 风险：若 JS 侧 credentials 与预取不一致会重复请求，必须保持 `same-origin` 且只在首屏 GET 复用；PUT 不得复用。
- 不要用 `<link rel="preload" as="fetch">` 替代：同源带 cookie 的匹配规则易踩坑，不匹配反而多一次请求。
- 结果：本地 mock 计数验证，单次打开 `/five-etf` 时 `/api/five-etf` 请求数 = 1（未复用时会是 2）。

### ✅ P2　`_headers` 给静态资源加浏览器缓存

- 做法：新建 `pages/public/_headers`：
  ```
  /theme.css
    Cache-Control: private, max-age=604800

  /*.png
    Cache-Control: private, max-age=604800
  ```
  HTML 不动，继续 `must-revalidate`（改版立即生效）。
- 收益：7 天内回访不再 revalidate CSS 与图标。
- 风险：必须用 `private`（CDN 不缓存）。若写成 `public`，静态资源可能被边缘缓存后被未鉴权请求命中，绕过口令门。
- 注意：改样式后要提醒自己强刷，或临时改文件名。
- 结果：线上 `/theme.css` 已返回 `cache-control: private, max-age=604800`，`_headers` 在口径门后仍生效。

### ✅ P3　消除 CSS 到达前的白闪

- 做法：三页 `<head>` 在 `<link rel="stylesheet">` 之前内联 `html{background:#04070d;color-scheme:dark}`。
- 收益：首屏不再白闪（体验，不在数字上）。
- 风险：无。

## 三、明确不做

| 方案 | 为什么不做 |
|---|---|
| `_routes.json` 把静态资源排除出 Functions | 能让静态资源免走函数、TTFB 立刻降，但那样静态文件就绕过口令门了（`_middleware.ts` 是唯一访问控制），安全不能接受 |
| 全量内联 CSS | 三页重复维护，收益不到一个 RTT |
| 给静态资源加 `public` 长缓存 | 同上，CDN 共享缓存会破鉴权 |

## 四、Worker 换成 Rust 值不值

**结论：不值。当前瓶颈是网络 I/O，不是 CPU。**

依据：

1. `/__run` 墙钟 4.2 s，其中几乎全是外部 HTTP（中证 `indicator.xls` 下载与解析、东财国债接口）。语言换不掉这段等待。
2. `/__probe` 0.7–0.9 s 是纯网络 RTT 量级，说明单次请求的成本主要在往返，不在计算。
3. 计算量本身极小：2 条规则 + 一次五腿决策（`historyDays` 2697 个点算分位 = 一次线性扫描）+ 解析一张 xlsx。免费版 CPU 上限 10 ms，cron 一直没触发 `1102`，反向证明计算远低于 10 ms。
4. 换 Rust 的收益上界就是「<10 ms 变成 <5 ms」，对 4.2 s 的墙钟没有意义。

换 Rust 的代价（按项都是实打实的）：

- `core/` 的 TS 决策层（规则 + 五腿）要在 Rust 里重写，Pages 仍用 TS，**共享逻辑断裂**，违反「统一策略规则只写一份」的分层铁律。
- `worker/test/parity/*.mjs` 那 85 项回归全部作废，跨语言对拍也不在计划内（项目已明确退役 Python 基线）。
- 构建链要多 Rust toolchain + wasm 打包，CI 每次加数分钟；worker-rs 产物体积明显大。
- KV/D1 绑定在 Rust 侧 API 更啰嗦，调试只能靠 `tail` 日志。

**什么情况下才值得换**：本地全历史回测（20 年 × 多标的逐日）、组合参数搜索、蒙特卡洛这类真 CPU 密集任务——且那些应该在本机或队列里跑，不该塞进 Worker。

### 附：真要缩短 cron 墙钟，改并行比换语言有效得多

`worker/src/lib/monitoring.ts` 里有三处串行的外部 HTTP，一次 cron 要顺序等：

- L131 附近，规则是 `for (const rule of rules) await computeIndicator(...)` 逐条串行。默认两条规则各自要拉一次外部数据（一条走 `computeSpreadPercentile` 的 12 年序列，一条走 `fetchIndicator` + 国债），并行化能省掉整整一条链。
- L68 `fetchIndicator(code)` 与 L69 `fetchTreasury10Y()` 串行，可 `Promise.all`。
- L43 `refreshAndGet(peKv,'000300')` 与 L45 `fetchTreasury10Y()` 同理（`erp_csi300` 不在默认规则里，属代码卫生）。

`worker/src/lib/five-etf.ts` L106 `refreshAndGet(env.PE_HISTORY,'000300')` 与 L108 `fetchQuotes()` 也是串行，可并行。

注意边界：只动 I/O 编排，不碰决策层；`refreshAndGet` 自身的增量游标读写要各自保持顺序，不要把同一个 key 的读与写拆到两个并发分支里。按 `/__run` 4.2 s 的实测，这两处并行的量级是 0.5–2 s，比换运行时省下的「<10 ms」高两个数量级。

顺带记录一条排障经验：`wrangler tail` 走直连会 `ETIMEDOUT`（`api.cloudflare.com` 解析被污染），走代理大概率 `fetch failed`；本次没能拿到线上 `cpuTime` 实测，上面的 CPU 结论由「墙钟 vs 网络量级 + 未触发 1102」推得，若以后要精确数字，可在 Worker 里临时包一层 `performance.now()` 打印后回滚。
