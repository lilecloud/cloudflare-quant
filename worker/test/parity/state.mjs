// 五腿状态机 e2e（miniflare 内存 KV + fetch/PE/邮件桩），对应评审 P0-2 / P0-3 / P1-4 / P2-7 验收项：
// 1. 首次运行自动初始化档位 + 初始化邮件，持仓未录前 status=needs_setup
// 2. 月检只给建议（pendingBand），不自动改档位 —— 份额回填才算执行（v3.16）
// 3. 冷却挡住换档时档位与 lastSwitch 都不动（纯间隔 6 个自然月，不分方向）
// 4. 待执行建议抑制偏离预警；挂满 3 个月恢复；PE 反转则作废
// 5. 同一数据故障连跑 3 次只发 1 封；恢复后发 1 封“已恢复”
// 6. P1-13：未确认的切换不占冷却，下月继续重提；挂起月数写进 notes
// 7. P1-14：日更缺口出现即置 spxGapSince、缺口补上即清空；日更不碰 lastSwitch
// 8. P1-13 配套：切换建议挂 ≥3 个月未确认，恢复非月末偏离预警

import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { Miniflare } from 'miniflare';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');

globalThis.__sentEmails = [];
globalThis.__marketDown = false;
globalThis.__peHistory = [];
globalThis.__spxIopv = 2.3425; // 默认溢价≈11%（>4% 不买标普）；调成 2.6 则溢价 0、缺口被买掉

// ---------------------------------------------------------------- fetch 桩

function chinaDate(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function shiftDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function tencentLine(symbol, price, ts, iopv) {
  const f = new Array(45).fill('0');
  f[3] = String(price);
  f[30] = ts;
  if (iopv != null) {
    f[36] = String(iopv);
    f[40] = 'CNY';
  }
  return `v_${symbol}="${f.join('~')}";`;
}

function indexLine(pe) {
  const f = new Array(45).fill('0');
  f[39] = String(pe);
  return `v_sh000300="${f.join('~')}";`;
}

const LEGS = ['sh515180', 'sh563360', 'sh513500', 'sh518880', 'sh511260', 'sh511360'];
const PRICES = { sh515180: 1.3897, sh563360: 1.061, sh513500: 2.6, sh518880: 7.386, sh511260: 134.759, sh511360: 114.335 };

function installFetch(quoteDate, indexPe) {
  const ts = quoteDate.replace(/-/g, '') + '150003';
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (globalThis.__marketDown) {
      return new Response('gateway error', { status: 502 });
    }
    if (u.includes('qt.gtimg.cn/q=sh000300')) {
      return new Response(indexLine(indexPe), { status: 200 });
    }
    if (u.includes('qt.gtimg.cn')) {
      const body = LEGS.map((s) => tencentLine(s, PRICES[s], ts, s === 'sh513500' ? globalThis.__spxIopv : null)).join('');
      return new Response(body, { status: 200 });
    }
    if (u.includes('push2.eastmoney.com')) {
      return new Response(JSON.stringify({ data: { diff: [] } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

// ---------------------------------------------------------------- 断言

let failures = 0;
function check(name, condition, extra = '') {
  if (condition) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${extra ? '\n      ' + extra : ''}`);
  }
}

function sentSubjects() {
  return globalThis.__sentEmails.map((m) => m.subject);
}

// ---------------------------------------------------------------- 场景

async function main() {
  // 打包（csindex / notify 用桩替换）
  const outDir = mkdtempSync(join(tmpdir(), 'five-etf-state-'));
  const outFile = join(outDir, 'five-etf.mjs');
  const dummyWorker = join(outDir, 'worker.mjs');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(dummyWorker, 'export default { fetch() { return new Response("ok"); } };\n');
  await esbuild.build({
    entryPoints: [join(REPO_ROOT, 'worker', 'src', 'lib', 'five-etf.ts')],
    bundle: true, format: 'esm', platform: 'node', outfile: outFile, write: true,
    plugins: [{
      name: 'stub-deps',
      setup(build) {
        build.onResolve({ filter: /^\.\/(csindex|notify)$/ }, (args) => ({
          path: join(HERE, 'stubs', `${args.path.slice(2)}.mjs`),
        }));
      },
    }],
  });
  const { runFiveEtf } = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);

  const mf = new Miniflare({
    modules: [{ type: 'ESModule', path: dummyWorker }],
    modulesRoot: outDir,
    kvNamespaces: ['MONITOR_KV'],
  });
  const kv = await mf.getKVNamespace('MONITOR_KV');
  const env = { PE_HISTORY: kv, MONITOR_KV: kv };

  const today = chinaDate();
  const yesterday = shiftDays(today, -1);
  const currentMonth = yesterday.slice(0, 7);
  const shiftMonth = (base, delta) => {
    const [y, m] = base.split('-').map(Number);
    const idx = y * 12 + m - 1 + delta;
    return `${Math.floor(idx / 12)}-${String(idx % 12 + 1).padStart(2, '0')}`;
  };
  const prevMonth = shiftMonth(currentMonth, -1);
  const lastReviewSeed = shiftMonth(currentMonth, -2);

  async function wipe() {
    const keys = ['five_etf:portfolio', 'five_etf:state', 'five_etf:latest', 'five_etf:lastReview', 'five_etf:history'];
    for (const key of keys) await kv.delete(key);
    const mails = await kv.list({ prefix: 'five_etf:mail:' });
    for (const key of mails.keys) await kv.delete(key.name);
    globalThis.__sentEmails = [];
    globalThis.__marketDown = false;
    globalThis.__spxIopv = 2.3425;
  }

  const realPortfolio = {
    positions: { RED: 8300, A500: 4700, SPX: 100, GOLD: 100, BOND: 100, PARK: 100 },
    cash: 40000, activeBand: 'S', lastSwitch: null, lastRebalance: null, spxGapSince: null,
  };
  // 满仓期持仓（总市值 ≥ 10 万）：只有满仓期才有 5pp 权重带与非月末 10pp 偏离预警，
  // 建仓期一律走 deploy 补齐，所以涉及偏离预警/冷却的用例必须用这个。
  const fullPortfolio = { ...realPortfolio, cash: 200000 };

  installFetch(today, 13.34);

  // ── 1. 自动初始化档位
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  await runFiveEtf(env);
  {
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    const latest = JSON.parse(await kv.get('five_etf:latest'));
    check('P2-7 自动初始化 activeBand=N', portfolio.activeBand === 'N', JSON.stringify(portfolio));
    check('P2-7 初始化邮件已发', sentSubjects().some((s) => s.includes('策略初始化')));
    check('P2-7 持仓未录前 needs_setup', latest.status === 'needs_setup', JSON.stringify(latest.status));
  }

  // ── 2. v3.16：月检只给建议，不自动改档位 —— 建议进 pendingBand，等份额回填才确认
  await wipe();
  globalThis.__peHistory = [
    { d: `${prevMonth.replace('-', '')}30`, p: 13.4 },
    { d: yesterday.replace(/-/g, ''), p: 12.5 },
  ];
  // 满仓期：建仓期换档走 deploy 补齐路径，这里测的是月检「给建议而不落库」
  await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'N', lastSwitch: null }));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: lastReviewSeed }));
  await runFiveEtf(env);
  {
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    const lastReview = JSON.parse(await kv.get('five_etf:lastReview'));
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('P1-4 月检清单写入 lastReview', lastReview && lastReview.reviewMonth === prevMonth, lastReview ? lastReview.reviewMonth : 'null');
    check('P1-4 月检清单有下单', Array.isArray(lastReview?.orders) && lastReview.orders.length > 0);
    check('v3.16 月检出换档清单（按建议档算）', lastReview.mode === 'switch' && lastReview.activeBand === 'S', JSON.stringify(lastReview?.activeBand));
    check('v3.16 月检不自动改 activeBand', portfolio.activeBand === 'N', JSON.stringify(portfolio.activeBand));
    check('v3.16 月检不写 lastSwitch（未执行不计冷却）', portfolio.lastSwitch === null, JSON.stringify(portfolio.lastSwitch));
    check('v3.16 建议进入 pendingBand(S)', state.pendingBand === 'S' && state.pendingSince === prevMonth, JSON.stringify(state));
    check('v3.16 notes 说明未执行', lastReview.notes.some((n) => n.includes('份额未更新前不视为调仓')), JSON.stringify(lastReview.notes));
    check('P0-4 缺口出现自动置 spxGapSince', portfolio.spxGapSince === prevMonth, JSON.stringify(portfolio.spxGapSince));
    check('月检邮件已发', sentSubjects().some((s) => s.includes(`${prevMonth} 月检`)));
  }

  // ── 3. 冷却：已执行过换档（lastSwitch 有值）且未满 6 个月时换档被挡，档位与建议都不动
  await wipe();
  globalThis.__peHistory = [
    { d: `${prevMonth.replace('-', '')}30`, p: 9.5 },
    { d: yesterday.replace(/-/g, ''), p: 13.08 },
  ];
  await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'S', lastSwitch: prevMonth }));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: lastReviewSeed }));
  await runFiveEtf(env);
  {
    const latest = JSON.parse(await kv.get('five_etf:latest'));
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('P0-4 冷却期内换档被挡住：mode=null 无单', latest.mode === null && latest.orders.length === 0, JSON.stringify(latest.mode));
    check('冷却期原因写进 notes', latest.notes.some((n) => n.includes('冷却期')), JSON.stringify(latest.notes));
    check('被挡住时 lastSwitch 未被误改', portfolio.lastSwitch === prevMonth, JSON.stringify(portfolio.lastSwitch));
    check('被挡住时 activeBand 保持 S', portfolio.activeBand === 'S', JSON.stringify(portfolio.activeBand));
    check('被挡住时不产生新建议', (state.pendingBand ?? null) === null, JSON.stringify(state.pendingBand));
  }

  // ── 4j. 建仓期：冷却挡住档位后仍按当前档 deploy 补齐，档位与 lastSwitch 都不动
  await wipe();
  globalThis.__peHistory = [
    { d: `${prevMonth.replace('-', '')}30`, p: 9.5 },
    { d: yesterday.replace(/-/g, ''), p: 13.08 },
  ];
  await kv.put('five_etf:portfolio', JSON.stringify({ ...realPortfolio, activeBand: 'S', lastSwitch: prevMonth }));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: lastReviewSeed }));
  await runFiveEtf(env);
  {
    const lastReview = JSON.parse(await kv.get('five_etf:lastReview'));
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    check('建仓期：冷却挡住档位后仍按当前档 deploy 补齐', lastReview.mode === 'deploy' && lastReview.orders.length > 0, JSON.stringify(lastReview?.mode));
    check('建仓期 deploy 不动档位', portfolio.activeBand === 'S', JSON.stringify(portfolio.activeBand));
    check('建仓期 deploy 不写 lastSwitch', portfolio.lastSwitch === prevMonth, JSON.stringify(portfolio.lastSwitch));
  }

  // ── 4k. 建仓期不计算偏离 pp：即使单腿偏离 ≥10pp 也不发非月末偏离预警，只给补齐清单
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  await kv.put('five_etf:portfolio', JSON.stringify(realPortfolio));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: currentMonth }));
  await runFiveEtf(env);
  {
    const latest = JSON.parse(await kv.get('five_etf:latest'));
    check('建仓期不发非月末偏离预警', !sentSubjects().some((s) => s.includes('非月末单腿偏离')), JSON.stringify(sentSubjects()));
    check('建仓期仍给补齐清单', latest.mode === 'deploy' && latest.orders.length > 0, JSON.stringify(latest.mode));
    check('建仓期 notes 不出现「偏离 X.Xpp」这类 pp 计算', !latest.notes.some((n) => /偏离 \d+(\.\d+)?pp/.test(n)), JSON.stringify(latest.notes));
  }

  // ── 4e. P1-14：缺口计时在日更路径也要落盘（出现即置位、补上即清空），且日更不动档位
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  await kv.put('five_etf:portfolio', JSON.stringify(realPortfolio));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: currentMonth }));
  await runFiveEtf(env);
  {
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    check('P1-14 日更缺口出现即置 spxGapSince', portfolio.spxGapSince === currentMonth, JSON.stringify(portfolio.spxGapSince));
    check('日更不写 lastSwitch', portfolio.lastSwitch === null, JSON.stringify(portfolio.lastSwitch));
    check('日更不改档位（档位只在 PUT 份额变化时确认）', portfolio.activeBand === 'S', JSON.stringify(portfolio.activeBand));
  }
  globalThis.__spxIopv = 2.6; // 溢价归零 → 缺口被买掉
  await runFiveEtf(env);
  {
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    check('P1-14 缺口补上后 spxGapSince 清空', portfolio.spxGapSince === null, JSON.stringify(portfolio.spxGapSince));
  }

  // ── 4f. 待执行建议期间抑制非月末偏离预警（份额没改 = 没调仓，别拿偏离当新问题报）
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  await kv.put('five_etf:portfolio', JSON.stringify(fullPortfolio));
  await kv.put('five_etf:state', JSON.stringify({
    lastReviewMonth: currentMonth, pendingBand: 'B', pendingSince: prevMonth,
  }));
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('待执行建议期间不发偏离预警', !sentSubjects().some((s) => s.includes('非月末单腿偏离')), JSON.stringify(sentSubjects()));
    check('待执行建议未被误清（档位未变）', state.pendingBand === 'B', JSON.stringify(state.pendingBand));
  }

  // ── 4g. 建议挂满 3 个月仍未回填份额 → 恢复非月末偏离预警并写明原因
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  await kv.put('five_etf:portfolio', JSON.stringify(fullPortfolio));
  await kv.put('five_etf:state', JSON.stringify({
    lastReviewMonth: currentMonth, pendingBand: 'B', pendingSince: shiftMonth(currentMonth, -3),
  }));
  await runFiveEtf(env);
  {
    const latest = JSON.parse(await kv.get('five_etf:latest'));
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('挂 3 个月后恢复偏离预警邮件', sentSubjects().some((s) => s.includes('非月末单腿偏离')), JSON.stringify(sentSubjects()));
    check('恢复原因写进 notes', latest.notes.some((n) => n.includes('仍未回填成交份额')), JSON.stringify(latest.notes));
    check('恢复预警时建议仍在（等用户回填）', state.pendingBand === 'B', JSON.stringify(state.pendingBand));
  }

  // ── 4h. 建议作废：PE 反转回当前档且不在缓冲带 → 日更清空 pendingBand
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 13.4 }];
  await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'S' }));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: currentMonth, pendingBand: 'B', pendingSince: shiftMonth(currentMonth, -2) }));
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('PE 反转后日更清空待执行建议', (state.pendingBand ?? null) === null, JSON.stringify(state.pendingBand));
    check('pendingSince 一并清空', (state.pendingSince ?? null) === null, JSON.stringify(state.pendingSince));
  }

  // ── 4l. 缓冲带（13.00–13.10）→ 本月不动作：不换档、不写 lastSwitch、不产生建议
  await wipe();
  globalThis.__peHistory = [
    { d: `${prevMonth.replace('-', '')}30`, p: 13.05 },
    { d: yesterday.replace(/-/g, ''), p: 13.05 },
  ];
  await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'N', lastSwitch: null }));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: lastReviewSeed }));
  await runFiveEtf(env);
  {
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    const latest = JSON.parse(await kv.get('five_etf:latest'));
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('缓冲带内不换档', portfolio.activeBand === 'N', JSON.stringify(portfolio.activeBand));
    check('缓冲带内不写 lastSwitch', portfolio.lastSwitch === null, JSON.stringify(portfolio.lastSwitch));
    check('缓冲带内不产生待执行建议', (state.pendingBand ?? null) === null, JSON.stringify(state.pendingBand));
    check('缓冲带内无切换清单', latest.mode !== 'switch', JSON.stringify(latest.mode));
  }

  // ── 5. 数据故障只报一次 + 恢复通知
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  await kv.put('five_etf:portfolio', JSON.stringify(realPortfolio));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: currentMonth }));
  globalThis.__marketDown = true;
  await runFiveEtf(env);
  await runFiveEtf(env);
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    const outageMails = sentSubjects().filter((s) => s.includes('数据不可用'));
    check('P0-3 连跑 3 次只发 1 封数据异常', outageMails.length === 1, `${outageMails.length} 封`);
    check('P0-3 dataIssueOpen=true', state.dataIssueOpen === true);
  }
  globalThis.__marketDown = false;
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    const recovered = sentSubjects().filter((s) => s.includes('数据已恢复'));
    check('P0-3 恢复后发 1 封已恢复', recovered.length === 1, `${recovered.length} 封`);
    check('P0-3 dataIssueOpen 复位', state.dataIssueOpen === false);
  }

  await mf.dispose();
  console.log(`\n${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('状态机测试异常：', error);
  process.exit(2);
});
