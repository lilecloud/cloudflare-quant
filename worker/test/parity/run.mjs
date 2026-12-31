// 对拍测试：同一输入分别喂 JS buildDecision 与 Python five_leg.decide()，
// 断言档位 / mode / 下单清单 / post 状态回写逐项一致（评审清单 §6.3 + §14.6）。
// 运行：npm run parity（需 ../.venv/bin/python 可执行 five_leg，见根仓库 5-etf/；可用 FIVE_ETF_PYTHON 覆盖）。

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');            // cloudflare-quant/
const QUANT_ROOT = resolve(REPO_ROOT, '..');            // 父仓库（含 5-etf / .venv）
const FIVE_LEG_DIR = join(QUANT_ROOT, '5-etf', 'scripts');
const PYTHON_BIN = process.env.FIVE_ETF_PYTHON || join(QUANT_ROOT, '.venv', 'bin', 'python');
const ESBUILD = join(REPO_ROOT, 'node_modules', '.bin', 'esbuild');

const PRICES = { RED: 1.3897, A500: 1.0610, SPX: 2.6000, GOLD: 7.3860, BOND: 134.759, PARK: 114.335 };
const LEGS = ['RED', 'A500', 'SPX', 'GOLD', 'BOND', 'PARK'];

// ---------------------------------------------------------------- 场景

function scenario({ positions, cash, band, lastSwitch, spxGapSince, pe, review, iopv, emergency = false, expect, expectMode, expectBand, expectPost = null, expectNotes = [] }) {
  return {
    positions, cash, band, lastSwitch, spxGapSince, pe, review, iopv, emergency,
    expect: expect ?? null,        // null = 只比 JS 与 Python 一致性，不锚定期望
    expectMode: expectMode ?? null,
    expectBand: expectBand ?? null,
    expectPost: expectPost ?? null,
    expectNotes,                   // 只对 JS 断言：缺口停放落点等规则体现在 notes 上
  };
}

const SCENARIOS = [
  { name: 'S1 建仓期：档位被冷却挡住，仍按当前档补齐', ...scenario({
    positions: [8300, 4700, 100, 100, 100, 100], cash: 40000,
    band: 'N', lastSwitch: '2026-08', spxGapSince: null,
    pe: 13.4, review: '2026-11', iopv: 2.86,
    expect: [['A500', '买入', 100], ['GOLD', '买入', 2600], ['RED', '买入', 12400], ['SPX', '买入', 1300]],
    expectMode: 'deploy', expectBand: 'N',
    expectPost: { lastSwitch: '2026-08', lastRebalance: null, spxGapSince: null },
    expectNotes: ['冷却期 6 个月', '建仓期（总市值 82429 元 < 10 万）'],
  }) },
  { name: 'S2 S→B 切换', ...scenario({
    positions: [8300, 4700, 100, 100, 100, 100], cash: 40000,
    band: 'S', lastSwitch: '2026-01', spxGapSince: null,
    pe: 9.5, review: '2026-11', iopv: 2.86,
    expect: [['RED', '买入', 12400], ['GOLD', '买入', 2600], ['SPX', '买入', 1300], ['A500', '买入', 100]],
    expectMode: 'switch', expectBand: 'B',
    expectPost: { lastSwitch: '2026-11', lastRebalance: null, spxGapSince: null },
  }) },
  { name: 'S3 建仓期：季末不走权重带、直接按目标补齐', ...scenario({
    positions: [8300, 4700, 100, 100, 100, 100], cash: 40000,
    band: 'S', lastSwitch: '2026-01', spxGapSince: null,
    pe: 13.6, review: '2026-09', iopv: 2.86,
    expect: [['A500', '卖出', 4700], ['GOLD', '买入', 2600], ['RED', '买入', 12400], ['SPX', '买入', 3200]],
    expectMode: 'deploy', expectBand: 'S',
    expectPost: { lastSwitch: '2026-01', lastRebalance: null, spxGapSince: null },
    expectNotes: ['建仓期（总市值 82429 元 < 10 万）'],
  }) },
  { name: 'S4 溢价 3% 限量', ...scenario({
    positions: [100700, 75400, 4600, 13500, 100, 500], cash: 30000,
    band: 'B', lastSwitch: '2026-06', spxGapSince: null,
    pe: 9.7, review: '2026-12', iopv: 2.5243,
    expect: [['RED', '买入', 8100], ['GOLD', '买入', 1100], ['SPX', '买入', 4000], ['A500', '买入', 100]],
    expectMode: 'rebalance', expectBand: 'B',
    expectPost: { lastSwitch: '2026-06', lastRebalance: '2026-12', spxGapSince: '2026-12' },
  }) },
  { name: 'S5 缺口已停 4 月', ...scenario({
    positions: [100700, 75400, 4600, 13500, 300, 300], cash: 10000,
    band: 'N', lastSwitch: '2026-06', spxGapSince: '2026-08',
    pe: 11.5, review: '2026-12', iopv: 2.86,
    expect: [['A500', '卖出', 36100], ['RED', '买入', 4100], ['GOLD', '买入', 500], ['SPX', '买入', 14900]],
    expectMode: 'rebalance', expectBand: 'N',
    expectPost: { lastSwitch: '2026-06', lastRebalance: '2026-12', spxGapSince: null },  // 缺口被补上 → 自动清空
  }) },
  { name: 'S6 非月末偏离(emergency)', ...scenario({
    positions: [57600, 37700, 15400, 13500, 600, 300], cash: 0,
    band: 'B', lastSwitch: '2026-06', spxGapSince: null,
    pe: 11.8, review: '2026-12', iopv: 2.86, emergency: true,
    expect: [['GOLD', '卖出', 800], ['BOND', '卖出', 400], ['RED', '买入', 36800], ['SPX', '买入', 3300]],
    expectMode: 'emergency', expectBand: 'B',
    expectPost: { lastSwitch: '2026-06', lastRebalance: '2026-12', spxGapSince: null },
  }) },
  // S7–S9：标普缺口停放分支（溢价 10%：0–3 月短融 / 满 3 月转国债 / 满 6 月继续国债）
  // 注：「钱最终买到哪个标的」会被季末权重带的目标金额叠加掩盖（常见 diff 不足一手），
  //     所以落点规则用 notes 断言（expectNotes），orders 只做 JS↔Python 一致性。
  { name: 'S7 缺口停 1 月→短融', ...scenario({
    positions: [100700, 75400, 4600, 13500, 100, 500], cash: 30000,
    band: 'B', lastSwitch: '2026-06', spxGapSince: '2026-11',
    pe: 9.7, review: '2026-12', iopv: 2.36,
    expectPost: { lastSwitch: '2026-06', lastRebalance: '2026-12', spxGapSince: '2026-11' },
    expectNotes: ['标普缺口 52878 元先停短融（已停 1 个月，满 3 个月转国债）'],
  }) },
  { name: 'S8 缺口停 4 月→国债', ...scenario({
    positions: [100700, 75400, 4600, 13500, 100, 500], cash: 30000,
    band: 'B', lastSwitch: '2026-06', spxGapSince: '2026-08',
    pe: 9.7, review: '2026-12', iopv: 2.36,
    expectPost: { lastSwitch: '2026-06', lastRebalance: '2026-12', spxGapSince: '2026-08' },
    expectNotes: ['标普缺口 52878 元已停 4 个月，本档可放十年国债 511260'],
  }) },
  { name: 'S9 缺口停满 7 月→继续国债（不二次替代）', ...scenario({
    positions: [100700, 75400, 4600, 13500, 100, 500], cash: 30000,
    band: 'B', lastSwitch: '2026-06', spxGapSince: '2026-05',
    pe: 9.7, review: '2026-12', iopv: 2.36,
    expectPost: { lastSwitch: '2026-06', lastRebalance: '2026-12', spxGapSince: '2026-05' },
    expectNotes: ['已停满 7 个月，继续停十年国债 511260、不做二次替代'],
  }) },
  // S10：建仓期金额摊到各腿都不足一手 → 不出单、mode 归 null
  { name: 'S10 建仓期：可投入金额摊不开', ...scenario({
    // BOND 超配约 5.2%，其他腿缺口合计 < 3000 元
    positions: [15112, 5656, 3462, 2031, 92, 0], cash: 0,
    band: 'N', lastSwitch: '2026-06', spxGapSince: null,
    pe: 11.5, review: '2026-12', iopv: 2.6,
    expect: [], expectMode: null, expectBand: 'N',
    expectPost: { lastSwitch: '2026-06', lastRebalance: null, spxGapSince: null },
    expectNotes: ['建仓期：可投入金额摊到各腿都不足一手，本月不交易'],
  }) },
  // S11：极小持仓档位切换，各腿都不足一手 → traded=0 → 必须降级为无单，
  //      否则空单的 switch 会误写 lastSwitch、白占 6 个月冷却。
  { name: 'S11 极小持仓切换不足一手（防空单误记切换）', ...scenario({
    positions: [100, 50, 100, 0, 0, 0], cash: 0,
    band: 'S', lastSwitch: null, spxGapSince: null,
    pe: 9.5, review: '2026-11', iopv: 2.86,
    expect: [], expectMode: null, expectBand: 'B',
    expectPost: { lastSwitch: null, lastRebalance: null, spxGapSince: null },
    expectNotes: ['按最小交易额规则本月不做'],
  }) },
  // S12–S14：缺口停放的「一手金额降级链」（用户约定：钱要流向国债时，
  //   不足一手国债 → 改停短融；不足一手短融 → 留现金）
  { name: 'S12 缺口不足一手国债 → 改停短融', ...scenario({
    positions: [100, 0, 6900, 100, 100, 0], cash: 167700,
    band: 'B', lastSwitch: '2026-06', spxGapSince: '2026-08',
    pe: 9.7, review: '2026-12', iopv: 2.36,
    expectNotes: ['标普缺口 12059 元不足一手国债（13476 元），改停短融 511360'],
  }) },
  { name: 'S13 缺口不足一手短融 → 留现金', ...scenario({
    positions: [100, 0, 6200, 100, 100, 0], cash: 100000,
    band: 'B', lastSwitch: '2026-06', spxGapSince: '2026-08',
    pe: 9.7, review: '2026-12', iopv: 2.36,
    expectNotes: ['标普缺口 3451 元不足一手国债（13476 元）、也不足一手短融（11434 元），留现金'],
  }) },
  { name: 'S14 缺口达一手国债 → 放国债', ...scenario({
    positions: [100, 0, 6000, 100, 100, 0], cash: 170000,
    band: 'B', lastSwitch: '2026-06', spxGapSince: '2026-08',
    pe: 9.7, review: '2026-12', iopv: 2.36,
    expectNotes: ['标普缺口 14393 元已停 4 个月，本档可放十年国债 511260'],
  }) },
  // S15：满仓期、非季末 → 即使偏离很大也不做权重带（只有日更 10pp 例外能提前动）
  { name: 'S15 满仓期非季末：偏离大也不调仓', ...scenario({
    positions: [57600, 37700, 15400, 13500, 600, 300], cash: 0,
    band: 'B', lastSwitch: '2026-06', spxGapSince: null,
    pe: 11.8, review: '2026-11', iopv: 2.86,
    expect: [], expectMode: null, expectBand: 'B',
    expectPost: { lastSwitch: '2026-06', lastRebalance: null, spxGapSince: null },
    expectNotes: ['非季度末（2026-11），5pp 权重带本月不检查'],
  }) },
];

// ---------------------------------------------------------------- 连续性链（P0-4 缺口计时）

// 同一条链连跑 5 个月：2026-12 缺口出现 → 2027-03 已停 3 月转国债 → 2027-06 满 6 月继续国债
// （不做二次替代，不再挪回短融）→ 2027-09 溢价回落缺口被直接买掉（gapSince 自动清空）→ 2027-12 溢价回升重新计时。
const CHAIN_STEPS = [
  { review: '2026-12', iopv: 2.36, expectGapSince: '2026-12', park: true, bondGap: false },
  { review: '2027-03', iopv: 2.36, expectGapSince: '2026-12', park: false, bondGap: true },
  { review: '2027-06', iopv: 2.36, expectGapSince: '2026-12', park: false, bondGap: true },
  { review: '2027-09', iopv: 2.60, expectGapSince: null, park: false, bondGap: false },
  { review: '2027-12', iopv: 2.36, expectGapSince: '2027-12', park: true, bondGap: false },
];
const CHAIN_BASE = {
  positions: [100700, 75400, 4600, 13500, 100, 500],
  cash: 300000, band: 'N', lastSwitch: '2026-06', spxGapSince: null,
};

// ---------------------------------------------------------------- 工具

function normOrders(orders) {
  return orders.map((o) => [o.leg, o.side, o.shares]).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]) || a[2] - b[2]);
}

function toPortfolio(sc) {
  return {
    positions: Object.fromEntries(LEGS.map((leg, i) => [leg, sc.positions[i]])),
    cash: sc.cash,
    activeBand: sc.band,
    lastSwitch: sc.lastSwitch,
    lastRebalance: null,
    spxGapSince: sc.spxGapSince,
  };
}

function toQuote(sc) {
  return {
    asOf: `${sc.review}-30`,
    prices: PRICES,
    iopvSPX: sc.iopv,
    timestamps: Object.fromEntries(LEGS.map((leg) => [leg, null])),
  };
}

function runPython(led, quote, emergency, pe) {
  const pyInput = {
    led: {
      positions: Object.fromEntries(LEGS.map((leg) => [leg, { shares: led.positions[leg] }])),
      cash: led.cash,
      last_band: led.activeBand,
      last_switch: led.lastSwitch,
      last_rebalance: led.lastRebalance,
      spx_gap_since: led.spxGapSince,
    },
    quotes: { as_of: quote.asOf, pe_ttm: pe, quotes: quote.prices, iopv: { SPX: quote.iopvSPX } },
    emergency_only: emergency,
  };
  const raw = execFileSync(PYTHON_BIN, [join(HERE, 'py_driver.py')], {
    input: JSON.stringify(pyInput),
    env: { ...process.env, FIVE_LEG_DIR },
    encoding: 'utf-8',
  });
  return JSON.parse(raw);
}

// ---------------------------------------------------------------- 主流程

async function main() {
  if (!existsSync(PYTHON_BIN)) {
    console.error(`缺少 Python：${PYTHON_BIN}（可设 FIVE_ETF_PYTHON 覆盖）`);
    process.exit(2);
  }
  if (!existsSync(join(FIVE_LEG_DIR, 'five_leg.py'))) {
    console.error(`缺少 five_leg.py：${FIVE_LEG_DIR}`);
    process.exit(2);
  }

  const outDir = mkdtempSync(join(tmpdir(), 'five-etf-parity-'));
  const outFile = join(outDir, 'five-etf.mjs');
  execFileSync(ESBUILD, [
    join(REPO_ROOT, 'worker', 'src', 'lib', 'five-etf.ts'),
    '--bundle', '--format=esm', '--platform=node', `--outfile=${outFile}`,
  ], { stdio: 'inherit' });

  const { buildDecision } = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);

  let failed = 0;
  const compare = (name, jsOut, pyOut, expected, noteCheck = null) => {
    const problems = [];
    if (JSON.stringify(jsOut) !== JSON.stringify(pyOut)) {
      problems.push(`JS≠Python\n      js: ${JSON.stringify(jsOut)}\n      py: ${JSON.stringify(pyOut)}`);
    }
    if (expected && JSON.stringify(jsOut) !== JSON.stringify(expected)) {
      problems.push(`JS≠期望\n      js: ${JSON.stringify(jsOut)}\n   期望: ${JSON.stringify(expected)}`);
    }
    if (noteCheck && noteCheck.wants.length) {
      const missing = noteCheck.wants.filter((want) => !noteCheck.notes.some((note) => note.includes(want)));
      if (missing.length) problems.push(`notes 缺规则说明: ${missing.join(' | ')}\n    实际: ${JSON.stringify(noteCheck.notes)}`);
    }
    const ok = problems.length === 0;
    if (!ok) failed += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n' + problems.join('\n')}`);
    return ok;
  };

  for (const sc of SCENARIOS) {
    const portfolio = toPortfolio(sc);
    const quote = toQuote(sc);
    const js = buildDecision(portfolio, quote, sc.pe, `${sc.review}-30`, sc.review, sc.emergency);
    const jsOut = {
      band: js.result.activeBand,
      mode: js.result.mode,
      orders: normOrders(js.result.orders),
      post: js.post,
    };
    const py = runPython(portfolio, quote, sc.emergency, sc.pe);
    const pyMode = py.mode === 'band' ? (sc.emergency ? 'emergency' : 'rebalance') : py.mode;
    const pyOut = { band: py.active_band, mode: pyMode, orders: normOrders(py.orders), post: py.post };
    const expected = sc.expect ? {
      band: sc.expectBand,
      mode: sc.expectMode,
      orders: normOrders(sc.expect.map(([l, s, n]) => ({ leg: l, side: s, shares: n }))),
      post: sc.expectPost,
    } : null;
    compare(sc.name, jsOut, pyOut, expected, { notes: js.result.notes, wants: sc.expectNotes ?? [] });
  }

  // ── 连续性链：post 逐月回写，JS 与 Python 全程一致
  let chainPortfolio = toPortfolio(CHAIN_BASE);
  let chainFailed = false;
  for (const step of CHAIN_STEPS) {
    const quote = { asOf: `${step.review}-30`, prices: PRICES, iopvSPX: step.iopv, timestamps: Object.fromEntries(LEGS.map((l) => [l, null])) };
    const js = buildDecision(chainPortfolio, quote, 11.5, `${step.review}-30`, step.review, false);
    const py = runPython(chainPortfolio, quote, false, 11.5);
    const pyMode = py.mode === 'band' ? 'rebalance' : py.mode;
    const jsOut = { band: js.result.activeBand, mode: js.result.mode, orders: normOrders(js.result.orders), post: js.post };
    const pyOut = { band: py.active_band, mode: pyMode, orders: normOrders(py.orders), post: py.post };
    const stepOk = compare(`链 ${step.review}`, jsOut, pyOut, null);
    const parkBuy = js.result.orders.some((o) => o.leg === 'PARK' && o.side === '买入');
    const bondBuy = js.result.orders.some((o) => o.leg === 'BOND' && o.side === '买入');
    if (js.post.spxGapSince !== step.expectGapSince) {
      chainFailed = true;
      failed += 1;
      console.log(`FAIL  链 ${step.review} gapSince=${js.post.spxGapSince}，期望 ${step.expectGapSince}`);
    } else if (step.expectGapSince === null && step.park) {
      chainFailed = true; // unreachable guard
    }
    if (step.park && !parkBuy) {
      chainFailed = true; failed += 1;
      console.log(`FAIL  链 ${step.review} 期望缺口停短融（PARK 买入），实际无`);
    }
    if (!step.park && step.bondGap && (!bondBuy || parkBuy)) {
      chainFailed = true; failed += 1;
      console.log(`FAIL  链 ${step.review} 期望缺口转国债（BOND 买入且无 PARK 买入）`);
    }
    if (!step.park && !step.bondGap && step.expectGapSince === null && parkBuy) {
      chainFailed = true; failed += 1;
      console.log(`FAIL  链 ${step.review} 缺口已清空，不应再买 PARK`);
    }
    // 回写 post（缺口计时、切换月），持仓不动（建议清单需人工成交）
    chainPortfolio.lastSwitch = js.post.lastSwitch;
    chainPortfolio.lastRebalance = js.post.lastRebalance;
    chainPortfolio.spxGapSince = js.post.spxGapSince;
    if (!stepOk) chainFailed = true;
  }
  if (!chainFailed) console.log('PASS  链 5 个月连续性（缺口计时 + 停放落点）');

  console.log(`\n${failed === 0 ? '全部通过 ✅' : `${failed} 个场景不一致 ❌`}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('对拍脚本异常：', error);
  process.exit(2);
});
