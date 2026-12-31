// 五腿组合纯决策层（架构方案 Phase 4）：只吃归一后的输入、只吐结论，
// 禁止 fetch / 直读 KV / 读 env（硬约束 C6）。I/O 编排在 worker/src/lib/five-etf.ts。
// 逐行搬迁自原 worker 实现，逻辑未改；与父仓库 5-etf/scripts/five_leg.py 对拍锁定。
import { LEG_INFO, LEG_ORDER } from '../instruments';
import type { Band, Leg } from '../types';
import type { QuoteSnapshot } from '../data/sources/quotes';
import { isQuarterEnd, monthDiff } from '../time';

export interface FiveEtfPortfolio {
  positions: Record<Leg, number>;
  cash: number;
  activeBand: Band | null;
  lastSwitch: string | null;
  lastRebalance: string | null;
  spxGapSince: string | null;
}

export interface Order {
  leg: Leg;
  code: string;
  name: string;
  side: '买入' | '卖出';
  shares: number;
  price: number;
  amount: number;
}

export interface FiveEtfResult {
  status: 'ready' | 'needs_setup' | 'data_error';
  updatedAt: string;
  quoteDate: string | null;
  peDate: string | null;
  pe: number | null;
  candidateBand: Band | null;
  activeBand: Band | null;
  bandName: string;
  bandReason: string;
  targetWeights: Partial<Record<Leg, number>>;
  currentWeights: Partial<Record<Leg, number>>;
  totalValue: number;
  premium: number | null;
  mode: string | null;
  orders: Order[];
  notes: string[];
  reviewMonth?: string;
  error?: string;
}

export interface RuntimeState {
  lastReviewMonth: string | null;
  pendingBand: Band | null;
  pendingSince: string | null;
  lastPremiumClass: string | null;
  lastEmergencySignature: string | null;
  dataIssueOpen: boolean;
}

export const LOT = 100;
export const MIN_TRADE = 3000;
// 建仓期阈值：总市值低于 10 万视为「建仓期」。建仓期按档位目标权重直接补齐
// （不做 5pp 权重带、不计算偏离 pp、不受最小交易额 3,000 限制）；
// 达到 10 万后才启用季末 5pp 权重带与非月末 10pp 例外。
export const MIN_TOTAL_FOR_DEPLOY = 100000;
export const COOLDOWN_MONTHS = 6;
/** 待执行建议挂到这个月数就恢复非月末偏离预警（避免长期漏执行却毫无提醒）。 */
export const PENDING_ALERT_MONTHS = 3;
// 切换建议挂起超过这个月数仍未确认，就恢复非月末偏离预警（避免用户漏执行后长期没有任何提醒）。
// 只影响预警抑制，不参与档位/冷却判定，故不影响与 five_leg.py 的对拍口径。
export const PREM_BUY = 0.02;
export const PREM_LIMIT = 0.04;
export const TIER1 = 3; // 标普缺口 0–3 月停短融
export const TIER2 = 6; // 3 月起转国债；满 6 月继续国债（不做二次替代），仍按一手门槛降级
export const BAND_ABS = 0.05;
export const COST = 0.0005;
export const BUF_LO = [9.9, 10.0] as const;
export const BUF_HI = [13.0, 13.1] as const;

export const DEFAULT_PORTFOLIO: FiveEtfPortfolio = {
  positions: { RED: 0, A500: 0, SPX: 0, GOLD: 0, BOND: 0, PARK: 0 },
  cash: 0,
  activeBand: null,
  lastSwitch: null,
  lastRebalance: null,
  spxGapSince: null,
};

export const BAND_NAMES: Record<Band, string> = { B: '买入档', N: '中性档', S: '卖出档' };
export const TARGETS: Record<Band, Record<Exclude<Leg, 'PARK'>, number>> = {
  B: { RED: 0.35, A500: 0.20, SPX: 0.15, GOLD: 0.25, BOND: 0.05 },
  N: { RED: 0.35, A500: 0.10, SPX: 0.15, GOLD: 0.25, BOND: 0.15 },
  S: { RED: 0.35, A500: 0, SPX: 0.15, GOLD: 0.25, BOND: 0.25 },
};
const BUY_PRIORITY: Leg[] = ['RED', 'GOLD', 'SPX', 'A500', 'BOND', 'PARK'];

export function emptyState(): RuntimeState {
  return {
    lastReviewMonth: null, pendingBand: null, pendingSince: null,
    lastPremiumClass: null, lastEmergencySignature: null, dataIssueOpen: false,
  };
}

/**
 * PE 三档判定。与 five_leg.py band_of 一致：
 * - 有历史档位时，9.90–10.00 / 13.00–13.10 缓冲带内维持原档；
 * - 无历史档位时不短路，按数值判 B/N/S（首月未启用缓冲带）。
 */
export function classifyPE(pe: number, previous: Band | null): { band: Band | null; reason: string } {
  if (!Number.isFinite(pe) || pe <= 0) return { band: null, reason: 'PE 无效' };
  if (previous) {
    if ((pe >= BUF_LO[0] && pe <= BUF_LO[1]) || (pe >= BUF_HI[0] && pe <= BUF_HI[1])) {
      return { band: previous, reason: `PE ${pe.toFixed(2)} 位于缓冲带（9.90–10.00 / 13.00–13.10），维持原档位` };
    }
  }
  if (pe < 10) return { band: 'B', reason: `PE ${pe.toFixed(2)} < 10` };
  if (pe > 13) return { band: 'S', reason: `PE ${pe.toFixed(2)} > 13` };
  return { band: 'N', reason: `10 ≤ PE ${pe.toFixed(2)} ≤ 13` };
}

export function portfolioValue(portfolio: FiveEtfPortfolio, quotes: QuoteSnapshot): {
  marketValue: Record<Leg, number>; currentWeights: Partial<Record<Leg, number>>; total: number;
} {
  const marketValue = {} as Record<Leg, number>;
  for (const leg of LEG_ORDER) marketValue[leg] = portfolio.positions[leg] * quotes.prices[leg];
  const total = Object.values(marketValue).reduce((sum, value) => sum + value, portfolio.cash);
  const currentWeights: Partial<Record<Leg, number>> = {};
  for (const leg of LEG_ORDER) currentWeights[leg] = total > 0 ? marketValue[leg] / total : 0;
  return { marketValue, currentWeights, total };
}

/**
 * 下单清单。与 five_leg.py 步骤 ⑤⑥⑦ 对齐：
 * 目标集合由 buildDecision 统一算出（含标普溢价闸门与缺口停放落点），
 * 这里只做：五腿目标 × total + 标普/国债/蓄水池覆盖值 → 先卖后买、
 * 买按 RED→GOLD→SPX→A500→BOND→PARK、整手、现金约束、单边 5bp。
 */
export function calcOrders(
  portfolio: FiveEtfPortfolio,
  quotes: QuoteSnapshot,
  total: number,
  marketValue: Record<Leg, number>,
  targets: Record<Exclude<Leg, 'PARK'>, number>,
  mode: 'switch' | 'rebalance' | 'emergency' | 'deploy',
  wantedOverrides: { spx: number; bondExtra: number; park: number },
): { orders: Order[]; notes: string[]; wanted: Record<Leg, number>; traded: number } {
  const notes: string[] = [];
  const wanted: Record<Leg, number> = { ...marketValue };
  for (const leg of ['RED', 'A500', 'SPX', 'GOLD', 'BOND'] as const) {
    wanted[leg] = targets[leg] * total;
  }
  // 满仓期换档只动两只（手册第五章第 4 步）：A500 与国债此消彼长，
  // 红利 / 标普 500 / 黄金冻结在当前市值。标普的溢价补足「每月查一次」（手册 8.1）在换档月让路，
  // 缺口停放的国债加码（bondExtra）同样让路；账户现金也不参与换档，故下面 cashAvail 从 0 起算。
  const switchOnly = mode === 'switch';
  if (switchOnly) {
    for (const leg of ['RED', 'SPX', 'GOLD'] as const) wanted[leg] = marketValue[leg];
    wanted.PARK = marketValue.PARK;
    notes.push('本月为档位切换：只动 A500 与国债 511260，红利 / 标普 500 / 黄金三腿冻结不动');
  } else {
    wanted.SPX = wantedOverrides.spx;
    wanted.BOND += wantedOverrides.bondExtra;
    wanted.PARK = wantedOverrides.park;
    // 买不完的零头进蓄水池（对齐 five_leg.py 步骤 ⑤：mode in deploy 才做）
    if (mode === 'deploy') wanted.PARK += Math.max(portfolio.cash - 1000, 0);
  }

  // ⑥ 下单：先卖后买，买按优先级、整手、现金约束（单边 5bp）
  // 换档月 cashAvail 从 0 起算：能用的钱只有卖出净额，账户里的短融 / 余额理财不参与换档。
  const orders: Order[] = [];
  let cashAvail = switchOnly ? 0 : portfolio.cash;
  let sellLeg: Leg | null = null;
  for (const leg of LEG_ORDER) {
    const diff = wanted[leg] - marketValue[leg];
    if (diff >= 0) continue;
    const lots = Math.floor(-diff / quotes.prices[leg] / LOT);
    if (lots <= 0) continue;
    const amount = lots * LOT * quotes.prices[leg];
    cashAvail += amount * (1 - COST);
    sellLeg = leg;
    orders.push({ leg, code: LEG_INFO[leg].code, name: LEG_INFO[leg].name, side: '卖出', shares: lots * LOT, price: quotes.prices[leg], amount: Math.round(amount * 100) / 100 });
  }

  // ⑥.5 短融＝现金（用户约定）：账户现金 = 场内短融 511360 + 券商余额理财，两者都是随时可用的钱，
  // PARK 只是这笔现金的存放形式，不是第六条目标腿。买单资金不够时，从 PARK 按整手卖出补足；
  // 卖出后把 PARK 目标压到「卖出后余额」，否则下个月月检会把它判成低配又买回来，变成来回摩擦。
  const buyNeed = BUY_PRIORITY.filter((leg) => leg !== 'PARK')
    .reduce((sum, leg) => sum + Math.max(0, wanted[leg] - marketValue[leg]), 0);
  if (!switchOnly && buyNeed > cashAvail && marketValue.PARK > 0) {
    const parkPrice = quotes.prices.PARK;
    const parkLots = Math.floor(Math.min(buyNeed - cashAvail, marketValue.PARK) / parkPrice / LOT);
    if (parkLots > 0) {
      const parkShares = parkLots * LOT;
      const parkAmount = parkShares * parkPrice;
      cashAvail += parkAmount * (1 - COST);
      orders.push({
        leg: 'PARK', code: LEG_INFO.PARK.code, name: LEG_INFO.PARK.name, side: '卖出',
        shares: parkShares, price: parkPrice, amount: Math.round(parkAmount * 100) / 100,
      });
      wanted.PARK = marketValue.PARK - parkAmount;
      notes.push(`账户现金不足，卖出短融 ${parkShares} 份（约 ${Math.round(parkAmount)} 元）补足买款；短融按现金管理，随时可取`);
    }
  }

  // 换档月只允许买对手腿（A500 ↔ 国债），其余腿的目标已冻结、diff 本就为 0，这里再锁一道。
  const buyLegs: Leg[] = switchOnly ? ['A500', 'BOND'] : BUY_PRIORITY;
  for (const leg of buyLegs) {
    const diff = wanted[leg] - marketValue[leg];
    if (diff <= 0) continue;
    const lots = Math.floor(Math.min(diff, cashAvail / (1 + COST)) / quotes.prices[leg] / LOT);
    if (lots <= 0) continue;
    const amount = lots * LOT * quotes.prices[leg];
    cashAvail -= amount * (1 + COST);
    orders.push({ leg, code: LEG_INFO[leg].code, name: LEG_INFO[leg].name, side: '买入', shares: lots * LOT, price: quotes.prices[leg], amount: Math.round(amount * 100) / 100 });
  }
  const traded = orders.reduce((sum, order) => sum + order.amount, 0);

  // ⑦ 买单不成要说清原因，不许假装建满
  const bought = new Set(orders.filter((order) => order.side === '买入').map((order) => order.leg));
  const sold = new Set(orders.filter((order) => order.side === '卖出').map((order) => order.leg));
  // 卖单卖不动同样要说清：国债一手约 1.35 万，小账户的 5pp 常常不足一手，
  // 档位切了却没有单，不说清用户会以为引擎漏了。建仓期不计算偏离，故不提示（那里超配是「钱停放着」）。
  if (mode !== 'deploy') {
    for (const leg of ['RED', 'A500', 'SPX', 'GOLD', 'BOND'] as const) {
      const over = marketValue[leg] - wanted[leg];
      const lotAmt = quotes.prices[leg] * LOT;
      if (over > 0 && over < lotAmt && !sold.has(leg)) {
        notes.push(`${LEG_INFO[leg].name} 本腿超配 ${Math.round(over)} 元 < 一手 ${Math.round(lotAmt)} 元，整手约束下本月卖不动（攒到下月或手动处理）`);
      }
    }
  }
  for (const leg of LEG_ORDER) {
    const need = wanted[leg] - marketValue[leg];
    const lotAmt = quotes.prices[leg] * LOT;
    if (!bought.has(leg) && need > 0 && need < lotAmt && need >= Math.max(MIN_TRADE, lotAmt * 0.5)) {
      notes.push(`${LEG_INFO[leg].name} 单手 ${Math.round(lotAmt)} 元 > 本腿缺口 ${Math.round(need)} 元，本月买不进（钱并入蓄水池或留现金）`);
    }
  }
  if (switchOnly) {
    // 手册第七章「卖出的钱去哪」：换档卖出所得只能进对手腿，买不进就留现金 / 短融，不得挪去买红利或标普。
    if (cashAvail > 0) {
      const counterpart: Leg = sellLeg === 'BOND' ? 'A500' : 'BOND';
      notes.push(`换档卖出净额 ${Math.round(cashAvail)} 元不足一手${LEG_INFO[counterpart].name}（${Math.round(quotes.prices[counterpart] * LOT)} 元），买不进的部分停短融 511360 / 券商余额理财，不闲置超过 5 个交易日，不得挪去买红利或标普`);
    }
  } else if (mode === 'deploy' && cashAvail > MIN_TRADE) {
    notes.push(`剩余现金 ${Math.round(cashAvail)} 元不足一手短融（${Math.round(quotes.prices.PARK * LOT)} 元），转入券商余额理财（自动计息、随时可用）`);
  }

  return { orders, notes, wanted, traded };
}

export function buildDecision(
  portfolio: FiveEtfPortfolio,
  quote: QuoteSnapshot,
  pe: number,
  peDate: string,
  reviewMonth: string,
  emergencyOnly = false,
): { result: FiveEtfResult; changedBand: boolean; blocked: boolean; post: { lastSwitch: string | null; lastRebalance: string | null; spxGapSince: string | null } } {
  const unchangedPost = {
    lastSwitch: portfolio.lastSwitch,
    lastRebalance: portfolio.lastRebalance,
    spxGapSince: portfolio.spxGapSince,
  };
  const classified = classifyPE(pe, portfolio.activeBand);
  const candidateBand = emergencyOnly ? portfolio.activeBand : classified.band;
  const currentBand = portfolio.activeBand;
  const changedBand = !!candidateBand && !!currentBand && candidateBand !== currentBand;
  const cooldown = monthDiff(portfolio.lastSwitch, reviewMonth);
  // 冷却口径按手册第五章第 3 步：**任何**换档都要距上次切换满 6 个自然月，不分方向
  // （第六章「同向继续不受限」是从更细档位刻度沿袭的说法，三档模型里没有「更卖出」这一档）。
  const blocked = changedBand && cooldown !== null && cooldown < COOLDOWN_MONTHS;
  const activeBand = blocked ? currentBand : candidateBand;
  const notes: string[] = [];
  const bandReason = emergencyOnly
    ? '日常检查沿用当前执行档位；档位变化只在月末月检时评估'
    : classified.reason;

  if (!activeBand) {
    return {
      result: {
        status: 'needs_setup', updatedAt: new Date().toISOString(), quoteDate: quote.asOf,
        peDate, pe, candidateBand, activeBand: null, bandName: '需初始化', bandReason: classified.reason,
        targetWeights: {}, currentWeights: {}, totalValue: 0,
        premium: quote.iopvSPX ? quote.prices.SPX / quote.iopvSPX - 1 : null,
        mode: null, orders: [], notes: ['PE 位于临界缓冲区或当前档位未配置；请先在页面录入实际执行档位和持仓'],
      }, changedBand: false, blocked: false, post: unchangedPost,
    };
  }
  if (blocked) {
    notes.push(`档位已变（${BAND_NAMES[currentBand!]} → ${BAND_NAMES[candidateBand!]}），但距上次切换仅 ${cooldown} 个月（冷却期 ${COOLDOWN_MONTHS} 个月），本月仍按${BAND_NAMES[currentBand!]}执行`);
  }

  const targets = TARGETS[activeBand];
  const values = portfolioValue(portfolio, quote);
  const premium = quote.iopvSPX && quote.iopvSPX > 0 ? quote.prices.SPX / quote.iopvSPX - 1 : null;

  // ② ③ 标普溢价闸门 + 缺口落点：所有 mode 都走（对齐 five_leg.py 步骤 ②③，包括 mode=null 时）
  const spxTarget = targets.SPX * values.total;
  let spxAllow = Math.max(spxTarget - values.marketValue.SPX, 0);
  if (spxAllow < quote.prices.SPX * LOT) {
    spxAllow = 0;
  } else if (premium == null) {
    notes.push('513500 缺 IOPV，溢价无法判定，按 >4% 处理：本月不买');
    spxAllow = 0;
  } else if (premium > PREM_LIMIT) {
    notes.push(`513500 溢价 ${(premium * 100).toFixed(1)}% > 4%，本月不买标普`);
    spxAllow = 0;
  } else if (premium > PREM_BUY) {
    // 手册六章「标普补足」：单次不超过**该腿差额**的 1/3，分月补完（不是目标的 1/3）。
    const cap = spxAllow / 3;
    if (spxAllow > cap) {
      notes.push(`513500 溢价 ${(premium * 100).toFixed(1)}% 在 2–4%，单次最多补该腿差额的 1/3（上限 ${Math.round(cap)} 元）`);
      spxAllow = cap;
    }
    notes.push(`溢价 ${(premium * 100).toFixed(1)}%：可买场内但限量；同时查 050025 / 161125 场外份额是否已恢复申购，恢复申购才走场外（溢价本身不是改买场外的理由）`);
  }

  // ③ 缺口落点：短融 →（3/6 月后）国债，且**每一段都按一手金额降级**。
  // 统一规则（用户约定）：钱要流向国债时，剩余金额不足一手国债 → 改停短融；
  // 不足一手短融 → 留现金。这条规则对所有「钱流向国债」的分支生效（含满 6 个月续停国债）。
  // 满仓期换档月（switchMonth）不动标普、也不做缺口落点（换档只动 A500 与国债），
  // 但缺口计时照常维护，否则起算点要等换档结束、最多晚一个月。
  const deployPhase = values.total > 0 && values.total < MIN_TOTAL_FOR_DEPLOY;
  const switchMonth = !deployPhase && !emergencyOnly && changedBand && !blocked && values.total > 0;
  const bondLotAmt = quote.prices.BOND * LOT;
  const parkLotAmt = quote.prices.PARK * LOT;
  let gap = spxTarget - values.marketValue.SPX - spxAllow;
  const wantedSPX = values.marketValue.SPX + spxAllow;
  if (gap < MIN_TRADE) gap = 0;
  let parkTarget = 0;
  let bondExtra = 0;
  let gapSince = gap > 0 ? (portfolio.spxGapSince ?? reviewMonth) : null;
  if (gap > 0 && switchMonth) {
    notes.push(`标普缺口 ${Math.round(gap)} 元继续计时（已停 ${monthDiff(gapSince, reviewMonth) ?? 0} 个月）；本月为换档月，标普腿不动、缺口落点下月处理`);
  } else if (gap > 0) {
    const waitMonths = monthDiff(gapSince, reviewMonth) ?? 0;
    if (waitMonths < TIER1) {
      if (gap >= parkLotAmt) {
        parkTarget = gap;
        notes.push(`标普缺口 ${Math.round(gap)} 元先停短融（已停 ${waitMonths} 个月，满 ${TIER1} 个月转国债）`);
      } else {
        notes.push(`标普缺口 ${Math.round(gap)} 元不足一手短融（${Math.round(parkLotAmt)} 元），这笔钱留现金、本月不买（下次注资再一并处理），停满 ${TIER1} 个月再评估`);
      }
    } else if (gap >= bondLotAmt) {
      bondExtra = gap;
      notes.push(waitMonths >= TIER2
        ? `标普缺口 ${Math.round(gap)} 元已停满 ${waitMonths} 个月，继续停十年国债 511260、不做二次替代，每年 12 月重评是否补回 15%`
        : `标普缺口 ${Math.round(gap)} 元已停 ${waitMonths} 个月，本档可放十年国债 511260`);
    } else if (gap >= parkLotAmt) {
      parkTarget = gap;
      notes.push(`标普缺口 ${Math.round(gap)} 元不足一手国债（${Math.round(bondLotAmt)} 元），改停短融 511360`);
    } else {
      notes.push(`标普缺口 ${Math.round(gap)} 元不足一手国债（${Math.round(bondLotAmt)} 元）、也不足一手短融（${Math.round(parkLotAmt)} 元），留现金`);
    }
  } else {
    gapSince = null;
  }

  // ④ 本月动不动。建仓期（total < 10 万）与满仓期（≥ 10 万）是两套规则：
  //   建仓期：按档位目标权重直接补齐（卖出所得可以流入任何欠配的腿），不设 5pp 权重带、**不计算偏离 pp**；
  //   满仓期：换档只动 A500 与国债；季末 5pp 权重带 + 日更 10pp 非月末例外。
  //   达到 10 万即默认退出建仓期，不再回到 deploy。
  let mode: 'switch' | 'rebalance' | 'emergency' | 'deploy' | null = null;
  // 建仓期优先 deploy，不能被 switch 抢走：建仓期本来就没有「刚切换就反悔」的问题
  // （有钱就按目标补、没钱就等），而 switch 受 3,000 门槛与「国债一手约 1.35 万」的
  // 颗粒度限制，4~5 万的账户一次换档常常连一手都调不动，档位切了钱却没动。
  // 冷却仍然有效：blocked 时 activeBand 保持当前档，deploy 就按当前档补齐。
  if (deployPhase) {
    mode = 'deploy';
    notes.push(`建仓期（总市值 ${Math.round(values.total)} 元 < ${Math.round(MIN_TOTAL_FOR_DEPLOY / 10000)} 万）：按${BAND_NAMES[activeBand]}目标权重补齐各腿，不设 5pp 权重带、不计算偏离`);
  } else if (switchMonth) {
    mode = 'switch';
  }
  if (mode === null && values.total > 0) {
    // 满仓期才计算偏离（建仓期不计算 pp）
    const maxDeviation = Math.max(
      ...(Object.keys(targets) as Array<keyof typeof targets>).map(
        (leg) => Math.abs((values.currentWeights[leg] ?? 0) - targets[leg]),
      ),
    );
    if (emergencyOnly) {
      if (maxDeviation >= 0.10) {
        mode = 'emergency';
        notes.push(`单腿偏离 ${(maxDeviation * 100).toFixed(1)}pp ≥ 10pp，触发非月末例外检查`);
      }
    } else if (!isQuarterEnd(reviewMonth)) {
      notes.push(`非季度末（${reviewMonth}），5pp 权重带本月不检查`);
    } else if (maxDeviation >= BAND_ABS) {
      mode = 'rebalance';
      notes.push(`权重带触发：最大偏离 ${(maxDeviation * 100).toFixed(1)}pp ≥ 5pp`);
    } else {
      notes.push(`权重带未触发：最大偏离 ${(maxDeviation * 100).toFixed(1)}pp < 5pp`);
    }
  }
  if (!emergencyOnly && mode === null && values.total > 0 && portfolio.cash >= MIN_TRADE && portfolio.cash / values.total >= 0.02) {
    notes.push('账户有未配置现金；监控不会自行按比例投入，请按分批建仓计划核对');
  }

  let orders: Order[] = [];
  const targetWeights: Partial<Record<Leg, number>> = { ...targets };
  if (mode && values.total > 0) {
    const orderResult = calcOrders(
      portfolio, quote, values.total, values.marketValue, targets, mode,
      { spx: wantedSPX, bondExtra, park: values.marketValue.PARK + parkTarget },
    );
    orders = orderResult.orders;
    notes.push(...orderResult.notes);
    // 对齐 five_leg.py:242：档位切换 / 权重带 / 偏离例外只要调仓金额不足 3,000（含 0）就不执行。
    // 建仓期（deploy）不受 3,000 限制——建仓本来就是把有限的钱按目标权重一点点补进去，
    // 否则小额补仓永远被挡，建仓期等于停摆。
    if (mode !== 'deploy' && orderResult.traded < MIN_TRADE) {
      notes.push(`本次调仓金额 ${Math.round(orderResult.traded)} 元 < ${MIN_TRADE} 元，按最小交易额规则本月不做`);
      orders = [];
      mode = null;
    } else if (mode === 'deploy' && orders.length === 0) {
      notes.push('建仓期：可投入金额摊到各腿都不足一手，本月不交易');
      mode = null;
    }
  }

  // 手册第九章红线：任何单只标的权重不超过 40%（PARK 是现金，不算腿）。
  for (const leg of ['RED', 'A500', 'SPX', 'GOLD', 'BOND'] as const) {
    const weight = values.currentWeights[leg] ?? 0;
    if (weight > 0.4) {
      notes.push(`${LEG_INFO[leg].name} 当前占比 ${(weight * 100).toFixed(1)}% > 40%，已越过手册第九章红线，优先减持本腿`);
    }
  }
  // 手册六章「大额调仓」：单笔 > 20% 总市值要拆 2–3 个交易日、每天不超过 1/3。
  if (values.total > 0) {
    const bigOrders = orders.filter((order) => order.amount > values.total * 0.2);
    if (bigOrders.length) {
      notes.push(`单笔 ${bigOrders.map((order) => `${order.name} ${Math.round(order.amount)} 元`).join('、')} 超过总市值 20%，按手册六章拆 2–3 个交易日、每天不超过 1/3`);
    }
  }

  const hasPositions = Object.values(portfolio.positions).some((shares) => shares > 0) || portfolio.cash > 0;
  if (!hasPositions) {
    mode = null;
    orders = [];
    notes.push('持仓尚未录入，请在页面填写实际份额和现金后再生成清单');
  }

  // 状态回写（对齐 five_leg.py 的 _post：在最小交易额降级之后计算，避免把未成交的 switch 记成 lastSwitch）
  // 建仓期的 deploy 若真的换了档（changedBand 且未被冷却挡住、且有单落地），同样算「档位已变」，
  // 否则 lastSwitch 永远不更新，冷却期在建仓期就等于不存在，PE 在临界带反复时会来回买卖。
  const switchedThisRun = mode === 'switch' || (mode === 'deploy' && changedBand && !blocked && !emergencyOnly);
  const post = {
    lastSwitch: switchedThisRun ? reviewMonth : portfolio.lastSwitch,
    lastRebalance: mode === 'rebalance' || mode === 'emergency' ? reviewMonth : portfolio.lastRebalance,
    spxGapSince: gapSince,
  };

  const result: FiveEtfResult = {
    status: hasPositions ? 'ready' : 'needs_setup',
    updatedAt: new Date().toISOString(), quoteDate: quote.asOf,
    peDate, pe, candidateBand, activeBand, bandName: BAND_NAMES[activeBand],
    bandReason, targetWeights, currentWeights: values.currentWeights,
    totalValue: Math.round(values.total * 100) / 100, premium, mode, orders, notes,
  };
  return { result, changedBand, blocked, post };
}

/** 五腿邮件正文（纯文本）。 */
export function formatEmail(result: FiveEtfResult, reviewMonth: string): string {
  const lines = [
    `五腿组合月检 ${reviewMonth}`,
    `沪深300 PE-TTM：${result.pe ?? '—'}（PE 日期 ${result.peDate ?? '—'}；ETF 行情日期 ${result.quoteDate ?? '—'}）`,
    `当前执行档位：${result.bandName}`,
    `目标权重：${Object.entries(result.targetWeights).filter(([leg]) => leg !== 'PARK').map(([leg, weight]) => `${LEG_INFO[leg as Leg].name} ${Math.round((weight ?? 0) * 100)}%`).join(' / ') || '—'}`,
    `513500 溢价：${result.premium == null ? '无法判断' : `${(result.premium * 100).toFixed(2)}%`}`,
  ];
  if (result.orders.length) {
    lines.push('建议清单（仅建议，不自动下单）：');
    for (const order of result.orders) {
      lines.push(`${order.side} ${order.name} ${order.shares} 份，约 ${Math.round(order.amount)} 元，参考价 ${order.price.toFixed(3)}`);
    }
  } else {
    lines.push('本次没有可执行清单。');
  }
  for (const note of result.notes) lines.push(`• ${note}`);
  lines.push('历史回测不代表未来收益；请核对行情、持仓及交易限制后自行决定。');
  return lines.join('\n');
}
