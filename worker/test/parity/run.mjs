// 引擎回归测试（golden）：15 个场景 + 5 个月连续性链，断言 JS buildDecision 的
// 档位 / mode / 下单清单 / post 状态回写与实测期望值逐项一致（评审清单 §6.3 + §14.6）。
// Python 基线 five_leg.py 已退役，本测试不再跨语言对拍，只对固定期望值回归。
// 期望值必须是实测 dump 出来的数字，不要手算；改规则后同步更新对应场景。
// 运行：npm run parity（纯 Node，无 Python 依赖，CI 与本地一致）。

import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');            // cloudflare-quant/
const ESBUILD = join(REPO_ROOT, 'node_modules', '.bin', 'esbuild');

const PRICES = { RED: 1.3897, A500: 1.0610, SPX: 2.6000, GOLD: 7.3860, BOND: 134.759, PARK: 114.335 };
const LEGS = ['RED', 'A500', 'SPX', 'GOLD', 'BOND', 'PARK'];

// ---------------------------------------------------------------- 场景

function scenario({ positions, cash, band, lastSwitch, spxGapSince, pe, review, iopv, emergency = false, expect, expectMode, expectBand, expectPost = null, expectNotes = [] }) {
  return {
    positions, cash, band, lastSwitch, spxGapSince, pe, review, iopv, emergency,
    expect: expect ?? null,        // null = 只做 notes 断言（缺口落点被权重带叠加掩盖时用）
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
    expect: [['A500', '买入', 2800], ['GOLD', '买入', 2600], ['PARK', '卖出', 100], ['RED', '买入', 12400], ['SPX', '买入', 4600]],
    expectMode: 'deploy', expectBand: 'N',
    expectPost: { lastSwitch: '2026-08', lastRebalance: null, spxGapSince: null },
    expectNotes: ['冷却期 6 个月', '建仓期（总市值 82429 元 < 10 万）', '账户现金不足，卖出短融'],
  }) },
  { name: 'S2 S→B 切换', ...scenario({
    positions: [8300, 4700, 100, 100, 100, 100], cash: 40000,
    band: 'S', lastSwitch: '2026-01', spxGapSince: null,
    pe: 9.5, review: '2026-11', iopv: 2.86,
    expect: [['A500', '买入', 2800], ['GOLD', '买入', 2600], ['PARK', '卖出', 100], ['RED', '买入', 12400], ['SPX', '买入', 4600]],
    expectMode: 'deploy', expectBand: 'B',
    expectPost: { lastSwitch: '2026-11', lastRebalance: null, spxGapSince: null },
  }) },
  { name: 'S3 建仓期：季末不走权重带、直接按目标补齐', ...scenario({
    positions: [8300, 4700, 100, 100, 100, 100], cash: 40000,
    band: 'S', lastSwitch: '2026-01', spxGapSince: null,
    pe: 13.6, review: '2026-09', iopv: 2.86,
    expect: [['A500', '卖出', 4700], ['GOLD', '买入', 2600], ['PARK', '卖出', 100], ['RED', '买入', 12400], ['SPX', '买入', 4600]],
    expectMode: 'deploy', expectBand: 'S',
    expectPost: { lastSwitch: '2026-01', lastRebalance: null, spxGapSince: null },
    expectNotes: ['建仓期（总市值 82429 元 < 10 万）'],
  }) },
  { name: 'S4 溢价 3% 限量', ...scenario({
    positions: [100700, 75400, 4600, 13500, 100, 500], cash: 30000,
    band: 'B', lastSwitch: '2026-06', spxGapSince: null,
    pe: 9.7, review: '2026-12', iopv: 2.5243,
    expect: [['A500', '买入', 4300], ['GOLD', '买入', 1100], ['PARK', '卖出', 100], ['RED', '买入', 8100], ['SPX', '买入', 6700]],
    expectMode: 'rebalance', expectBand: 'B',
    expectPost: { lastSwitch: '2026-06', lastRebalance: '2026-12', spxGapSince: '2026-12' },
  }) },
  { name: 'S5 缺口已停 4 月', ...scenario({
    positions: [100700, 75400, 4600, 13500, 300, 300], cash: 10000,
    band: 'N', lastSwitch: '2026-06', spxGapSince: '2026-08',
    pe: 11.5, review: '2026-12', iopv: 2.86,
    expect: [['A500', '卖出', 36100], ['BOND', '买入', 100], ['GOLD', '买入', 500], ['PARK', '卖出', 300], ['RED', '买入', 4100], ['SPX', '买入', 19400]],
    expectMode: 'rebalance', expectBand: 'N',
    expectPost: { lastSwitch: '2026-06', lastRebalance: '2026-12', spxGapSince: null },  // 缺口被补上 → 自动清空
  }) },
  { name: 'S6 非月末偏离(emergency)', ...scenario({
    positions: [57600, 37700, 15400, 13500, 600, 300], cash: 0,
    band: 'B', lastSwitch: '2026-06', spxGapSince: null,
    pe: 11.8, review: '2026-12', iopv: 2.86, emergency: true,
    expect: [['A500', '买入', 25200], ['BOND', '卖出', 400], ['GOLD', '卖出', 800], ['PARK', '卖出', 300], ['RED', '买入', 36800], ['SPX', '买入', 6200]],
    expectMode: 'emergency', expectBand: 'B',
    expectPost: { lastSwitch: '2026-06', lastRebalance: '2026-12', spxGapSince: null },
  }) },
  // S7–S9：标普缺口停放分支（溢价 10%：0–3 月短融 / 满 3 月转国债 / 满 6 月继续国债）
  // 注：「钱最终买到哪个标的」会被季末权重带的目标金额叠加掩盖（常见 diff 不足一手），
  //     所以落点规则用 notes 断言（expectNotes），orders 不再用于这一层。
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
  // S11：极小持仓档位切换，各腿都不足一手 → 建仓期摊不开 → 必须降级为无单，
  //      否则空单的 switch 会误写 lastSwitch、白占 6 个月冷却。
  { name: 'S11 极小持仓切换不足一手（防空单误记切换）', ...scenario({
    positions: [100, 50, 100, 0, 0, 0], cash: 0,
    band: 'S', lastSwitch: null, spxGapSince: null,
    pe: 9.5, review: '2026-11', iopv: 2.86,
    expect: [], expectMode: null, expectBand: 'B',
    expectPost: { lastSwitch: null, lastRebalance: null, spxGapSince: null },
    expectNotes: ['建仓期：可投入金额摊到各腿都不足一手，本月不交易'],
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
  // S16–S18：满仓期换档只动两只（手册第五章第 4 步「红利、标普、黄金这一腿不动」
  //   + 第七章「切换卖出 A500 得到的钱只能进国债」）。红利超配 40% 也必须在换档月冻结。
  { name: 'S16 满仓期 S→N：只卖 A500 买国债，红利超配不动', ...scenario({
    positions: [57566, 37700, 11538, 6770, 0, 0], cash: 0,
    band: 'S', lastSwitch: '2026-01', spxGapSince: null,
    pe: 11.5, review: '2026-11', iopv: 2.86,
    expect: [['A500', '卖出', 18800], ['BOND', '买入', 100]],
    expectMode: 'switch', expectBand: 'N',
    expectPost: { lastSwitch: '2026-11', lastRebalance: null, spxGapSince: null },
    expectNotes: ['只动 A500 与国债', '买不进的部分停短融 511360'],
  }) },
  { name: 'S17 满仓期 N→B：只卖国债买 A500', ...scenario({
    positions: [57566, 18850, 11538, 6770, 223, 0], cash: 0,
    band: 'N', lastSwitch: '2026-01', spxGapSince: null,
    pe: 9.5, review: '2026-11', iopv: 2.86,
    expect: [['BOND', '卖出', 100], ['A500', '买入', 12600]],
    expectMode: 'switch', expectBand: 'B',
    expectPost: { lastSwitch: '2026-11', lastRebalance: null, spxGapSince: null },
    expectNotes: ['只动 A500 与国债'],
  }) },
  // S18：国债一手约 1.35 万，12 万账户的 5pp 只有 6,000 元 → 整手卖不动 → 不许假成交
  { name: 'S18 满仓期 N→B：国债不足一手卖不动', ...scenario({
    positions: [30197, 11310, 6923, 4062, 134, 0], cash: 0,
    band: 'N', lastSwitch: '2026-01', spxGapSince: null,
    pe: 9.5, review: '2026-11', iopv: 2.86,
    expect: [], expectMode: null, expectBand: 'B',
    expectPost: { lastSwitch: '2026-01', lastRebalance: null, spxGapSince: null },
    expectNotes: ['整手约束下本月卖不动'],
  }) },
  // S19–S20：冷却按手册第五章第 3 步的纯间隔口径——**任何**换档都要距上次切换满 6 个自然月，
  //   不分「同向 / 反向」。同一条 N→S，只隔 2 个月就挡（S19），满 6 个月才放行（S20）。
  { name: 'S19 冷却未满 6 个月：同一条换档也挡', ...scenario({
    positions: [49890, 22100, 11538, 6861, 193, 0], cash: 0,
    band: 'N', lastSwitch: '2026-09', spxGapSince: null,
    pe: 13.5, review: '2026-11', iopv: 2.86,
    expect: [], expectMode: null, expectBand: 'N',
    expectPost: { lastSwitch: '2026-09', lastRebalance: null, spxGapSince: null },
    expectNotes: ['距上次切换仅 2 个月', '本月仍按中性档执行'],
  }) },
  { name: 'S20 满 6 个自然月：换档放行', ...scenario({
    positions: [49890, 22100, 11538, 6861, 193, 0], cash: 0,
    band: 'N', lastSwitch: '2026-05', spxGapSince: null,
    pe: 13.5, review: '2026-11', iopv: 2.86,
    expect: [['A500', '卖出', 22100], ['BOND', '买入', 100]],
    expectMode: 'switch', expectBand: 'S',
    expectPost: { lastSwitch: '2026-11', lastRebalance: null, spxGapSince: null },
    expectNotes: ['只动 A500 与国债'],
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

// ---------------------------------------------------------------- 主流程

async function main() {
  const outDir = mkdtempSync(join(tmpdir(), 'five-etf-parity-'));
  const outFile = join(outDir, 'five-etf.mjs');
  execFileSync(ESBUILD, [
    join(REPO_ROOT, 'worker', 'src', 'lib', 'five-etf.ts'),
    '--bundle', '--format=esm', '--platform=node', `--outfile=${outFile}`,
  ], { stdio: 'inherit' });

  const { buildDecision } = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);

  let failed = 0;
  // 深比较时把对象 key 排序，避免 post 字段顺序影响断言（新增进度字段时不用改 18 处期望值）。
  const deepSort = (value) => (Array.isArray(value)
    ? value.map(deepSort)
    : (value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, deepSort(value[key])]))
      : value));
  const stable = (value) => JSON.stringify(deepSort(value));
  const compare = (name, jsOut, expected, noteCheck = null) => {
    const problems = [];
    if (expected && stable(jsOut) !== stable(expected)) {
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
    const expected = sc.expect ? {
      band: sc.expectBand,
      mode: sc.expectMode,
      orders: normOrders(sc.expect.map(([l, s, n]) => ({ leg: l, side: s, shares: n }))),
      post: sc.expectPost,
    } : null;
    compare(sc.name, jsOut, expected, { notes: js.result.notes, wants: sc.expectNotes ?? [] });
  }

  // ── 连续性链：post 逐月回写，逐月断言缺口计时与停放落点
  let chainPortfolio = toPortfolio(CHAIN_BASE);
  let chainFailed = false;
  for (const step of CHAIN_STEPS) {
    const quote = { asOf: `${step.review}-30`, prices: PRICES, iopvSPX: step.iopv, timestamps: Object.fromEntries(LEGS.map((l) => [l, null])) };
    const js = buildDecision(chainPortfolio, quote, 11.5, `${step.review}-30`, step.review, false);
    const jsOut = { band: js.result.activeBand, mode: js.result.mode, orders: normOrders(js.result.orders), post: js.post };
    const stepOk = compare(`链 ${step.review}`, jsOut, null);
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
