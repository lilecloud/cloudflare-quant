// 五腿状态机 e2e（miniflare 内存 KV + fetch/PE/邮件桩），对应评审 P0-2 / P0-3 / P1-4 / P2-7 验收项：
// 1. 首次运行自动初始化档位 + 初始化邮件，持仓未录前 status=needs_setup
// 2. pendingBand 待确认期间不发非月末偏离预警
// 3. 用户改档位后 pendingBand 自愈清空
// 4. 月检 switch：写 lastReview + pendingBand/pendingSince + 月检邮件（但不写 lastSwitch）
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

  // ── 2. pendingBand 待确认期间抑制偏离预警
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  await kv.put('five_etf:portfolio', JSON.stringify(realPortfolio));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: currentMonth, pendingBand: 'B', pendingSince: prevMonth }));
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('P0-2 pendingBand 期间无偏离预警邮件', !sentSubjects().some((s) => s.includes('非月末单腿偏离')));
    check('P0-2 pendingBand 未被误清（档位未变）', state.pendingBand === 'B', JSON.stringify(state.pendingBand));
  }

  // ── 3. 用户确认后自愈
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  const confirmedPortfolio = { ...realPortfolio, activeBand: 'B' };
  await kv.put('five_etf:portfolio', JSON.stringify(confirmedPortfolio));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: currentMonth, pendingBand: 'B', pendingSince: prevMonth }));
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('P0-2 用户确认后 pendingBand 自愈清空', state.pendingBand === null, JSON.stringify(state.pendingBand));
  }

  // ── 4. 月检 switch：lastReview + pendingBand/pendingSince + 邮件 + P0-4 状态回写
  await wipe();
  globalThis.__peHistory = [
    { d: `${prevMonth.replace('-', '')}30`, p: 13.4 },
    { d: yesterday.replace(/-/g, ''), p: 13.08 },
  ];
  // 挂起建议是满仓期语义（建仓期换档直接按目标补齐，无需等确认），必须用 fullPortfolio
  const neutralPortfolio = { ...fullPortfolio, activeBand: 'N' };
  await kv.put('five_etf:portfolio', JSON.stringify(neutralPortfolio));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: lastReviewSeed }));
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    const lastReview = JSON.parse(await kv.get('five_etf:lastReview'));
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    check('P1-4 月检清单写入 lastReview', lastReview && lastReview.reviewMonth === prevMonth, lastReview ? lastReview.reviewMonth : 'null');
    check('P0-2 切换进入 pendingBand(S)', state.pendingBand === 'S' && state.pendingSince === prevMonth, JSON.stringify(state));
    check('P1-13 月检不写 lastSwitch（建议≠成交）', portfolio.lastSwitch === null, JSON.stringify(portfolio.lastSwitch));
    check('P0-4 缺口出现自动置 spxGapSince', portfolio.spxGapSince === prevMonth, JSON.stringify(portfolio.spxGapSince));
    check('P0-4 不覆盖用户档位（activeBand 仍 N）', portfolio.activeBand === 'N', JSON.stringify(portfolio.activeBand));
    check('月检邮件已发', sentSubjects().some((s) => s.includes(`${prevMonth} 月检`)));
    check('月检清单有下单', Array.isArray(lastReview?.orders) && lastReview.orders.length > 0);
  }

  // ── 4b. 确认流程：用户把 activeBand 改成建议档位 → 自愈清空 pendingBand
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  const confirmed = { ...realPortfolio, activeBand: 'S', lastSwitch: prevMonth, spxGapSince: prevMonth };
  await kv.put('five_etf:portfolio', JSON.stringify(confirmed));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: currentMonth, pendingBand: 'S', pendingSince: prevMonth }));
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('确认后 pendingBand 自愈清空', state.pendingBand === null, JSON.stringify(state.pendingBand));
  }

  // ── 4c. 下月 PE 反向：P0-4 记下的 lastSwitch 让 6 个月冷却真正生效
  // candidateReview = prevMonth（当月 PE 已出现，prevMonth 可完成审核），
  // lastSwitch = prevMonth（模拟上月刚切过档）→ cooldown=0 < 6 → 挡住。
  // 用满仓期持仓：建仓期即使被挡住也会按当前档 deploy 补齐，测不到「无单」。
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
    check('P0-4 反向切换被冷却挡住：mode=null 无单', latest.mode === null && latest.orders.length === 0, JSON.stringify(latest.mode));
    check('冷却期原因写进 notes', latest.notes.some((n) => n.includes('冷却期')), JSON.stringify(latest.notes));
    check('lastSwitch 未被误改', portfolio.lastSwitch === prevMonth, JSON.stringify(portfolio.lastSwitch));
    check('被挡住的切换不设 pendingBand', (state.pendingBand ?? null) === null, JSON.stringify(state.pendingBand));
  }

  // ── 4j. 建仓期：档位被冷却挡住 → 不改档位，但仍按当前档 deploy 补齐（不写 lastSwitch）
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
    check('建仓期 deploy 不动档位', lastReview.activeBand === 'S', JSON.stringify(lastReview?.activeBand));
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

  // ── 4d. P1-13：建议没确认 → 不占冷却，月检继续重提，并提示挂了多久
  await wipe();
  globalThis.__peHistory = [
    { d: `${prevMonth.replace('-', '')}30`, p: 13.4 },
    { d: yesterday.replace(/-/g, ''), p: 13.08 },
  ];
  await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'N', lastSwitch: null }));
  await kv.put('five_etf:state', JSON.stringify({
    lastReviewMonth: lastReviewSeed, pendingBand: 'S', pendingSince: lastReviewSeed,
  }));
  await runFiveEtf(env);
  {
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    const lastReview = JSON.parse(await kv.get('five_etf:lastReview'));
    check('P1-13 未确认则继续出切换清单', lastReview.mode === 'switch' && lastReview.orders.length > 0, JSON.stringify(lastReview?.mode));
    check('P1-13 未确认期间 lastSwitch 仍为空', portfolio.lastSwitch === null, JSON.stringify(portfolio.lastSwitch));
    check('P1-13 挂起月数写进 notes', lastReview.notes.some((n) => n.includes('已挂 1 个月未确认')), JSON.stringify(lastReview.notes));
  }

  // ── 4e. P1-14：缺口计时在日更路径也要落盘（出现即置位、补上即清空）
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  await kv.put('five_etf:portfolio', JSON.stringify(realPortfolio));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: currentMonth }));
  await runFiveEtf(env);
  {
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    check('P1-14 日更缺口出现即置 spxGapSince', portfolio.spxGapSince === currentMonth, JSON.stringify(portfolio.spxGapSince));
    check('P1-14 日更不写 lastSwitch', portfolio.lastSwitch === null, JSON.stringify(portfolio.lastSwitch));
  }
  globalThis.__spxIopv = 2.6; // 溢价归零 → 缺口被买掉
  await runFiveEtf(env);
  {
    const portfolio = JSON.parse(await kv.get('five_etf:portfolio'));
    check('P1-14 缺口补上后 spxGapSince 清空', portfolio.spxGapSince === null, JSON.stringify(portfolio.spxGapSince));
  }

  // ── 4f. P1-13 配套：建议挂 ≥3 个月未确认 → 恢复非月末偏离预警
  // 满仓期专用：建仓期一律 deploy 补齐、不做偏离预警，测不到这条。
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 12.5 }];
  await kv.put('five_etf:portfolio', JSON.stringify(fullPortfolio));
  await kv.put('five_etf:state', JSON.stringify({
    lastReviewMonth: currentMonth, pendingBand: 'B', pendingSince: shiftMonth(currentMonth, -3),
  }));
  await runFiveEtf(env);
  {
    const latest = JSON.parse(await kv.get('five_etf:latest'));
    check('P1-13 挂 3 个月后恢复偏离预警邮件', sentSubjects().some((s) => s.includes('非月末单腿偏离')), JSON.stringify(sentSubjects()));
    check('P1-13 恢复原因写进 notes', latest.notes.some((n) => n.includes('恢复非月末偏离预警')), JSON.stringify(latest.notes));
  }

  // ── 4g. N1①：连续 4 个月未确认 → pendingSince 保持首月不刷新 → 挂起月数真实累计，
  //        第 4 次月检提示「已挂 3 个月」，第 5 次运行（日更）恢复偏离预警。
  await wipe();
  {
    const m0 = shiftMonth(currentMonth, -4);
    const m1 = shiftMonth(currentMonth, -3);
    const m2 = shiftMonth(currentMonth, -2);
    const m3 = prevMonth;
    globalThis.__peHistory = [
      { d: `${m0.replace('-', '')}30`, p: 9.5 },
      { d: `${m1.replace('-', '')}30`, p: 9.5 },
      { d: `${m2.replace('-', '')}30`, p: 9.5 },
      { d: `${m3.replace('-', '')}30`, p: 9.5 },
      { d: yesterday.replace(/-/g, ''), p: 9.5 },
    ];
    await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'S' }));
    await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: shiftMonth(m0, -1) }));
    for (let i = 0; i < 4; i++) await runFiveEtf(env);
    const state = JSON.parse(await kv.get('five_etf:state'));
    const lastReview = JSON.parse(await kv.get('five_etf:lastReview'));
    check('N1① 连续未确认时 pendingSince 保持首月', state.pendingSince === m0, JSON.stringify(state.pendingSince));
    check('N1① 第 4 次月检提示已挂 3 个月', lastReview.notes.some((n) => n.includes('已挂 3 个月未确认')), JSON.stringify(lastReview?.notes));
  }
  await runFiveEtf(env); // 第 5 次：candidateReview=当月、latestPEMonth=当月 → 日更路径
  {
    const latest = JSON.parse(await kv.get('five_etf:latest'));
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('N1① 挂满 3 个月后日更恢复偏离预警', latest.notes.some((n) => n.includes('恢复非月末偏离预警')), JSON.stringify(latest?.notes));
    check('N1① 恢复预警时 pendingBand 仍在（未确认）', state.pendingBand === 'B', JSON.stringify(state.pendingBand));
  }

  // ── 4h. N1②（日更兜底）：建议后 PE 反转回当前档 → 日更清空挂起建议
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 13.4 }];
  await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'S' }));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: currentMonth, pendingBand: 'B', pendingSince: shiftMonth(currentMonth, -2) }));
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('N1② 日更：PE 反转后清空挂起建议', (state.pendingBand ?? null) === null, JSON.stringify(state.pendingBand));
    check('N1② 日更：pendingSince 一并清空', (state.pendingSince ?? null) === null, JSON.stringify(state.pendingSince));
  }

  // ── 4i. N1②（月检路径）：建议后 PE 反转 → 下月月检清空挂起建议
  await wipe();
  globalThis.__peHistory = [
    { d: `${shiftMonth(currentMonth, -2).replace('-', '')}30`, p: 9.5 },
    { d: `${prevMonth.replace('-', '')}30`, p: 13.4 },
    { d: yesterday.replace(/-/g, ''), p: 13.4 },
  ];
  await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'S' }));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: shiftMonth(currentMonth, -3) }));
  await runFiveEtf(env); // 月检 shiftMonth(currentMonth,-2)：建议 B → pendingBand=B
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('N1② 月检：先产生挂起建议 B', state.pendingBand === 'B', JSON.stringify(state.pendingBand));
  }
  await runFiveEtf(env); // 月检 prevMonth：PE 13.4 回到 S → 建议作废 → 清空
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('N1② 月检：候选回到当前档后清空挂起建议', (state.pendingBand ?? null) === null, JSON.stringify(state.pendingBand));
    check('N1② 月检：pendingSince 一并清空', (state.pendingSince ?? null) === null, JSON.stringify(state.pendingSince));
  }

  // ── 4l. P1-1：PE 落在临界缓冲带（13.00–13.10）→ 建议只是「本月不动作」，不是作废。
  //        月检与日更两条路径都必须保留挂起建议，否则「已挂 3 个月」永远攒不起来。
  await wipe();
  globalThis.__peHistory = [
    { d: `${prevMonth.replace('-', '')}30`, p: 13.05 },
    { d: yesterday.replace(/-/g, ''), p: 13.05 },
  ];
  await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'N' }));
  await kv.put('five_etf:state', JSON.stringify({
    lastReviewMonth: lastReviewSeed, pendingBand: 'S', pendingSince: shiftMonth(currentMonth, -2),
  }));
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('P1-1 月检：缓冲带内不清空挂起建议', state.pendingBand === 'S', JSON.stringify(state.pendingBand));
    check('P1-1 月检：缓冲带内保留挂起起点', state.pendingSince === shiftMonth(currentMonth, -2), JSON.stringify(state.pendingSince));
  }
  await wipe();
  globalThis.__peHistory = [{ d: yesterday.replace(/-/g, ''), p: 13.05 }];
  await kv.put('five_etf:portfolio', JSON.stringify({ ...fullPortfolio, activeBand: 'N' }));
  await kv.put('five_etf:state', JSON.stringify({
    lastReviewMonth: currentMonth, pendingBand: 'S', pendingSince: shiftMonth(currentMonth, -2),
  }));
  await runFiveEtf(env);
  {
    const state = JSON.parse(await kv.get('five_etf:state'));
    check('P1-1 日更：缓冲带内不清空挂起建议', state.pendingBand === 'S', JSON.stringify(state.pendingBand));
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
