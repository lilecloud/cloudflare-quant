import { refreshAndGet, PEItem } from './csindex';
import { sendFiveEtfEmail, NotifyEnv } from './notify';

export type Band = 'B' | 'N' | 'S';
export type Leg = 'RED' | 'A500' | 'SPX' | 'GOLD' | 'BOND' | 'PARK';

export interface FiveEtfPortfolio {
  positions: Record<Leg, number>;
  cash: number;
  activeBand: Band | null;
  lastSwitch: string | null;
  lastRebalance: string | null;
  spxGapSince: string | null;
}

export interface FiveEtfEnv extends NotifyEnv {
  PE_HISTORY: KVNamespace;
  MONITOR_KV: KVNamespace;
  HEALTHCHECK_URL?: string;
}

export interface QuoteSnapshot {
  asOf: string;
  prices: Record<Leg, number>;
  iopvSPX: number | null;
  timestamps: Record<Leg, string | null>;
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

interface RuntimeState {
  lastReviewMonth: string | null;
  pendingBand: Band | null;
  pendingSince: string | null;
  lastPremiumClass: string | null;
  lastEmergencySignature: string | null;
  dataIssueOpen: boolean;
}

const PREFIX = 'five_etf:';
const KEY_PORTFOLIO = `${PREFIX}portfolio`;
const KEY_STATE = `${PREFIX}state`;
const KEY_LATEST = `${PREFIX}latest`;
const KEY_HISTORY = `${PREFIX}history`;
const KEY_LAST_REVIEW = `${PREFIX}lastReview`;
const KEY_QUOTES = `${PREFIX}quotes:`;
const MAIL_PENDING = `${PREFIX}mail:pending:`;
const MAIL_SENT = `${PREFIX}mail:sent:`;

const LOT = 100;
const MIN_TRADE = 3000;
const MIN_TOTAL_FOR_REBALANCE = 60000;
const COOLDOWN_MONTHS = 6;
const PREM_BUY = 0.02;
const PREM_LIMIT = 0.04;
const TIER1 = 3; // 标普缺口 0–3 月停短融
const TIER2 = 6; // 3–6 月转国债；满 6 月不再折腾
const BAND_ABS = 0.05;
const COST = 0.0005;
const BUF_LO = [9.9, 10.0] as const;
const BUF_HI = [13.0, 13.1] as const;

export const LEG_ORDER: Leg[] = ['RED', 'A500', 'SPX', 'GOLD', 'BOND', 'PARK'];
export const LEG_INFO: Record<Leg, { code: string; name: string }> = {
  RED: { code: '515180', name: '红利ETF' },
  A500: { code: '563360', name: 'A500ETF' },
  SPX: { code: '513500', name: '标普500ETF' },
  GOLD: { code: '518880', name: '黄金ETF' },
  BOND: { code: '511260', name: '十年国债ETF' },
  PARK: { code: '511360', name: '短融ETF' },
};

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

function monthOf(date: string): string {
  return /^\d{8}$/.test(date) ? `${date.slice(0, 4)}-${date.slice(4, 6)}` : date.slice(0, 7);
}

function addMonth(month: string, delta: number): string {
  const [year, value] = month.split('-').map(Number);
  const index = year * 12 + value - 1 + delta;
  return `${Math.floor(index / 12).toString().padStart(4, '0')}-${String(index % 12 + 1).padStart(2, '0')}`;
}

export function monthDiff(from: string | null, to: string): number | null {
  if (!from) return null;
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  return (ty - fy) * 12 + tm - fm;
}

function isQuarterEnd(month: string): boolean {
  return ['03', '06', '09', '12'].includes(month.slice(5, 7));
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

function dateDiffDays(from: string, to: string): number {
  return Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

function chinaDate(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

// ---------------------------------------------------------------- 取数

/**
 * 腾讯行情字段解析（与 5-etf/fetch_quotes.py 逐位一致，勿“优化”）：
 * 现价 fields[3]、14 位时间戳 fields[30]、"CNY" 往前第 4 位 IOPV、0.7–1.3 倍校验。
 */
function decodeTencentLine(line: string, leg: Leg): { price: number; date: string; ts: string; iopv: number | null } {
  const match = line.match(/="([^"]+)"/);
  if (!match) throw new Error(`${leg} 行情格式不正确`);
  const fields = match[1].split('~');
  if (fields.length < 40) throw new Error(`${leg} 行情字段不足`);
  const price = Number(fields[3]);
  if (!Number.isFinite(price) || price <= 0 || price >= 10000) throw new Error(`${leg} 现价异常`);
  const ts = fields[30];
  if (!/^\d{14}$/.test(ts)) throw new Error(`${leg} 时间戳异常`);
  let iopv: number | null = null;
  const cny = fields.indexOf('CNY');
  if (cny >= 4) {
    const parsed = Number(fields[cny - 4]);
    if (Number.isFinite(parsed) && parsed > price * 0.7 && parsed < price * 1.3) iopv = parsed;
  }
  return { price, date: `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`, ts, iopv };
}

async function fetchTencentQuotes(): Promise<QuoteSnapshot> {
  const symbols = LEG_ORDER.map((leg) => `sh${LEG_INFO[leg].code}`).join(',');
  const response = await fetch(`https://qt.gtimg.cn/q=${symbols}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
      Referer: 'https://finance.qq.com/',
    },
  });
  if (!response.ok) throw new Error(`腾讯行情 HTTP ${response.status}`);
  const text = new TextDecoder('gbk').decode(await response.arrayBuffer());
  const bySymbol = new Map<string, string>();
  for (const line of text.split(';')) {
    const match = line.match(/v_(sh\d+)=/);
    if (match) bySymbol.set(match[1], line);
  }
  const prices = {} as Record<Leg, number>;
  const timestamps = {} as Record<Leg, string | null>;
  const dates = new Set<string>();
  let iopvSPX: number | null = null;
  for (const leg of LEG_ORDER) {
    const symbol = `sh${LEG_INFO[leg].code}`;
    const line = bySymbol.get(symbol);
    if (!line) throw new Error(`腾讯行情缺少 ${LEG_INFO[leg].name}`);
    const parsed = decodeTencentLine(line, leg);
    prices[leg] = parsed.price;
    timestamps[leg] = parsed.ts;
    dates.add(parsed.date);
    if (leg === 'SPX') iopvSPX = parsed.iopv;
  }
  if (dates.size !== 1) throw new Error(`ETF 行情日期不一致：${[...dates].join(', ')}`);
  return { asOf: [...dates][0], prices, iopvSPX, timestamps };
}

/**
 * 东财兜底（腾讯失败时用）。UTF-8 JSON，无 IOPV 字段 → 溢价置 null，
 * 由下游按「无法判定 → 不买标普」处理，绝不拿价格猜溢价。
 */
async function fetchEastmoneyQuotes(): Promise<QuoteSnapshot> {
  const secids = LEG_ORDER.map((leg) => `1.${LEG_INFO[leg].code}`).join(',');
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${secids}&fields=f2,f12,f14,f86`;
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
      Referer: 'https://quote.eastmoney.com/',
    },
  });
  if (!response.ok) throw new Error(`东财行情 HTTP ${response.status}`);
  const data: any = await response.json();
  const rows: any[] = data?.data?.diff ?? [];
  const byCode = new Map<string, any>();
  for (const row of rows) byCode.set(String(row.f12), row);

  const prices = {} as Record<Leg, number>;
  const timestamps = {} as Record<Leg, string | null>;
  let latestTs: number | null = null;
  for (const leg of LEG_ORDER) {
    const row = byCode.get(LEG_INFO[leg].code);
    if (!row || !Number.isFinite(Number(row.f2)) || Number(row.f2) <= 0) {
      throw new Error(`东财行情缺少 ${LEG_INFO[leg].name}`);
    }
    prices[leg] = Number(row.f2);
    timestamps[leg] = null;
    if (Number.isFinite(Number(row.f86))) latestTs = Math.max(latestTs ?? 0, Number(row.f86));
  }
  const asOf = latestTs
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(latestTs * 1000))
    : chinaDate();
  return { asOf, prices, iopvSPX: null, timestamps };
}

async function fetchQuotes(): Promise<QuoteSnapshot> {
  try {
    return await fetchTencentQuotes();
  } catch (tencentError) {
    console.error('[five-etf] 腾讯行情失败，降级东财:', tencentError instanceof Error ? tencentError.message : tencentError);
    try {
      return await fetchEastmoneyQuotes();
    } catch (eastmoneyError) {
      throw new Error(`腾讯与东财行情均失败（腾讯: ${tencentError instanceof Error ? tencentError.message : '—'}；东财: ${eastmoneyError instanceof Error ? eastmoneyError.message : '—'}）`);
    }
  }
}

/** 腾讯 sh000300 的 PE 参考值（parts[39]），仅作快照对照，不参与判档。 */
async function fetchTencentPERef(): Promise<number | null> {
  try {
    const response = await fetch('https://qt.gtimg.cn/q=sh000300', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
        Referer: 'https://finance.qq.com/',
      },
    });
    if (!response.ok) return null;
    const text = new TextDecoder('gbk').decode(await response.arrayBuffer());
    const match = text.match(/="([^"]+)"/);
    if (!match) return null;
    const fields = match[1].split('~');
    if (fields.length < 40) return null;
    const pe = Number(fields[39]);
    return Number.isFinite(pe) && pe > 5 && pe < 80 ? pe : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 状态

async function readJson<T>(kv: KVNamespace, key: string, fallback: T): Promise<T> {
  const raw = await kv.get(key);
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

async function sendOrQueue(env: FiveEtfEnv, eventKey: string, subject: string, text: string): Promise<void> {
  const sentKey = `${MAIL_SENT}${eventKey}`;
  const pendingKey = `${MAIL_PENDING}${eventKey}`;
  if (await env.MONITOR_KV.get(sentKey)) return;
  if (!(await env.MONITOR_KV.get(pendingKey))) {
    await env.MONITOR_KV.put(pendingKey, JSON.stringify({ eventKey, subject, text, createdAt: new Date().toISOString() }));
  }
}

async function flushEmailOutbox(env: FiveEtfEnv): Promise<void> {
  const page = await env.MONITOR_KV.list({ prefix: MAIL_PENDING, limit: 20 });
  for (const key of page.keys) {
    const raw = await env.MONITOR_KV.get(key.name);
    if (!raw) continue;
    try {
      const message = JSON.parse(raw) as { eventKey: string; subject: string; text: string };
      const sent = await sendFiveEtfEmail(message.subject, message.text, env);
      if (sent) {
        await env.MONITOR_KV.put(`${MAIL_SENT}${message.eventKey}`, '1', { expirationTtl: 400 * 86400 });
        await env.MONITOR_KV.delete(key.name);
      }
    } catch (error) {
      console.error('[five-etf] email outbox failed:', error);
    }
  }
}

function emptyState(): RuntimeState {
  return {
    lastReviewMonth: null, pendingBand: null, pendingSince: null,
    lastPremiumClass: null, lastEmergencySignature: null, dataIssueOpen: false,
  };
}

// ---------------------------------------------------------------- 决策

function portfolioValue(portfolio: FiveEtfPortfolio, quotes: QuoteSnapshot): {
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
  mode: 'switch' | 'rebalance' | 'emergency',
  wantedOverrides: { spx: number; bondExtra: number; park: number },
): { orders: Order[]; notes: string[]; wanted: Record<Leg, number>; traded: number } {
  const notes: string[] = [];
  const wanted: Record<Leg, number> = { ...marketValue };
  for (const leg of ['RED', 'A500', 'SPX', 'GOLD', 'BOND'] as const) {
    wanted[leg] = targets[leg] * total;
  }
  wanted.SPX = wantedOverrides.spx;
  wanted.BOND += wantedOverrides.bondExtra;
  wanted.PARK = wantedOverrides.park;
  if (mode === 'switch') wanted.PARK += Math.max(portfolio.cash - 1000, 0);

  // ⑥ 下单：先卖后买，买按优先级、整手、现金约束（单边 5bp）
  const orders: Order[] = [];
  let cashAvail = portfolio.cash;
  for (const leg of LEG_ORDER) {
    const diff = wanted[leg] - marketValue[leg];
    if (diff >= 0) continue;
    const lots = Math.floor(-diff / quotes.prices[leg] / LOT);
    if (lots <= 0) continue;
    const amount = lots * LOT * quotes.prices[leg];
    cashAvail += amount * (1 - COST);
    orders.push({ leg, code: LEG_INFO[leg].code, name: LEG_INFO[leg].name, side: '卖出', shares: lots * LOT, price: quotes.prices[leg], amount: Math.round(amount * 100) / 100 });
  }
  for (const leg of BUY_PRIORITY) {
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
  for (const leg of LEG_ORDER) {
    const need = wanted[leg] - marketValue[leg];
    const lotAmt = quotes.prices[leg] * LOT;
    if (!bought.has(leg) && need > 0 && need < lotAmt && need >= Math.max(MIN_TRADE, lotAmt * 0.5)) {
      notes.push(`${LEG_INFO[leg].name} 单手 ${Math.round(lotAmt)} 元 > 本腿缺口 ${Math.round(need)} 元，本月买不进（钱并入蓄水池或留现金）`);
    }
  }
  if (mode === 'switch' && cashAvail > MIN_TRADE) {
    notes.push(`剩余现金 ${Math.round(cashAvail)} 元不足一手短融（${Math.round(quotes.prices.PARK * LOT)} 元），留现金或做 1 天期国债逆回购`);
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
    const cap = spxTarget / 3;
    if (spxAllow > cap) {
      notes.push(`513500 溢价 ${(premium * 100).toFixed(1)}% 在 2–4%，单次最多补该腿 1/3（上限 ${Math.round(cap)} 元）`);
      spxAllow = cap;
    }
    notes.push(`溢价 ${(premium * 100).toFixed(1)}%：可买场内但限量；同时查 050025 / 161125 场外份额是否已恢复申购，恢复申购才走场外（溢价本身不是改买场外的理由）`);
  }

  let gap = spxTarget - values.marketValue.SPX - spxAllow;
  const wantedSPX = values.marketValue.SPX + spxAllow;
  if (gap < MIN_TRADE) gap = 0;
  let parkTarget = 0;
  let bondExtra = 0;
  let gapSince = portfolio.spxGapSince;
  if (gap > 0) {
    if (!gapSince) gapSince = reviewMonth;
    const waitMonths = monthDiff(gapSince, reviewMonth) ?? 0;
    if (waitMonths < TIER1) {
      parkTarget = gap;
      notes.push(`标普缺口 ${Math.round(gap)} 元先停短融（已停 ${waitMonths} 个月，满 ${TIER1} 个月转国债）`);
    } else if (waitMonths < TIER2) {
      bondExtra = gap;
      notes.push(`标普缺口 ${Math.round(gap)} 元已停 ${waitMonths} 个月，本档可放十年国债 511260`);
    } else {
      parkTarget = gap;
      notes.push(`标普缺口已停满 ${waitMonths} 个月，不再二次替代，继续躺短融等溢价回落，每年 12 月重评是否补回 15%`);
    }
  } else {
    gapSince = null;
  }

  const deviations = (Object.keys(targets) as Array<keyof typeof targets>).map(
    (leg) => Math.abs((values.currentWeights[leg] ?? 0) - targets[leg]),
  );
  const maxDeviation = Math.max(...deviations);

  let mode: 'switch' | 'rebalance' | 'emergency' | null = null;
  if (!emergencyOnly && changedBand && !blocked) mode = 'switch';
  if (mode === null && values.total > 0 && values.total >= MIN_TOTAL_FOR_REBALANCE) {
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
  } else if (mode === null && values.total > 0) {
    notes.push(`总市值 ${Math.round(values.total)} 元 < 6 万，只认档位开关、不做 5pp 权重带`);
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
    // 对齐 five_leg.py:242：只要调仓金额不足 3,000（含 0），本次不执行、mode 降级
    if (orderResult.traded < MIN_TRADE) {
      notes.push(`本次调仓金额 ${Math.round(orderResult.traded)} 元 < ${MIN_TRADE} 元，按最小交易额规则本月不做`);
      orders = [];
      mode = null;
    }
  }

  const hasPositions = Object.values(portfolio.positions).some((shares) => shares > 0) || portfolio.cash > 0;
  if (!hasPositions) {
    mode = null;
    orders = [];
    notes.push('持仓尚未录入，请在页面填写实际份额和现金后再生成清单');
  }

  // 状态回写（对齐 five_leg.py 的 _post：在最小交易额降级之后计算，避免把未成交的 switch 记成 lastSwitch）
  const post = {
    lastSwitch: mode === 'switch' ? reviewMonth : portfolio.lastSwitch,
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

function formatEmail(result: FiveEtfResult, reviewMonth: string): string {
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

// ---------------------------------------------------------------- 运行

function peDateOf(item: PEItem): string {
  return /^\d{8}$/.test(item.d)
    ? `${item.d.slice(0, 4)}-${item.d.slice(4, 6)}-${item.d.slice(6, 8)}`
    : item.d.slice(0, 10);
}

async function saveLatest(env: FiveEtfEnv, result: FiveEtfResult): Promise<void> {
  await env.MONITOR_KV.put(KEY_LATEST, JSON.stringify(result));
}

/** P1-6：行情快照，事后可凭它复算当天档位、溢价、清单。TTL 400 天。 */
async function saveQuotesSnapshot(
  env: FiveEtfEnv, quote: QuoteSnapshot, pe: number, peDate: string, tencentRef: number | null,
): Promise<void> {
  const legs: Record<string, { code: string; price: number; iopv: number | null; ts: string | null }> = {};
  for (const leg of LEG_ORDER) {
    legs[leg] = {
      code: LEG_INFO[leg].code, price: quote.prices[leg],
      iopv: leg === 'SPX' ? quote.iopvSPX : null, ts: quote.timestamps[leg] ?? null,
    };
  }
  const snapshot = {
    date: quote.asOf,
    fetchedAt: new Date().toISOString(),
    premiumSPX: quote.iopvSPX && quote.iopvSPX > 0 ? quote.prices.SPX / quote.iopvSPX - 1 : null,
    pe: { csindex: pe, csindexDate: peDate, tencentRef },
    legs,
    parserVersion: 1,
  };
  await env.MONITOR_KV.put(`${KEY_QUOTES}${quote.asOf}`, JSON.stringify(snapshot), { expirationTtl: 400 * 86400 });
}

async function markDataIssue(env: FiveEtfEnv, message: string): Promise<void> {
  let runtime = await readJson<RuntimeState>(env.MONITOR_KV, KEY_STATE, emptyState());
  if (!runtime.dataIssueOpen) {
    runtime.dataIssueOpen = true;
    await env.MONITOR_KV.put(KEY_STATE, JSON.stringify(runtime));
    await sendOrQueue(env, `data:${chinaDate()}`, '五腿组合｜数据不可用，本次不判断',
      `五腿策略本次没有生成买卖信号。\n${message}\n\n数据恢复后会在下一次 Worker 运行中重新检查并通知。`);
  }
}

function dataErrorResult(message: string, quote: QuoteSnapshot | null, pe: number | null, peDate: string | null): FiveEtfResult {
  return {
    status: 'data_error', updatedAt: new Date().toISOString(), quoteDate: quote?.asOf ?? null,
    peDate, pe, candidateBand: null, activeBand: null, bandName: '数据异常', bandReason: message,
    targetWeights: {}, currentWeights: {}, totalValue: 0, premium: null, mode: null,
    orders: [], notes: [], error: message,
  };
}

export async function runFiveEtf(env: FiveEtfEnv): Promise<FiveEtfResult> {
  const kv = env.MONITOR_KV;
  await flushEmailOutbox(env);

  // ── 取数（腾讯为主、东财兜底），失败即告警、不判断
  let history: PEItem[];
  let quote: QuoteSnapshot;
  try {
    history = await refreshAndGet(env.PE_HISTORY, '000300');
    if (!history.length) throw new Error('PE_HISTORY 中没有沪深300 PE 数据');
    quote = await fetchQuotes();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[five-etf] market data unavailable:', message);
    await markDataIssue(env, message);
    const failed = dataErrorResult(message, null, null, null);
    await saveLatest(env, failed);
    await flushEmailOutbox(env);
    return failed;
  }

  const latestPE = history[history.length - 1];
  const peDate = peDateOf(latestPE);
  const currentDate = chinaDate();
  if (peDate > quote.asOf || dateDiffDays(quote.asOf, currentDate) > 7 || dateDiffDays(peDate, currentDate) > 7) {
    const message = `PE 日期 ${peDate}、ETF 行情日期 ${quote.asOf}；数据过旧或日期错位`;
    await markDataIssue(env, message);
    const stale = dataErrorResult(message, quote, latestPE.p, peDate);
    await saveLatest(env, stale);
    await flushEmailOutbox(env);
    return stale;
  }

  const tencentRef = await fetchTencentPERef();
  await saveQuotesSnapshot(env, quote, latestPE.p, peDate, tencentRef);

  const portfolio = await readJson<FiveEtfPortfolio>(kv, KEY_PORTFOLIO, DEFAULT_PORTFOLIO);
  let runtime = await readJson<RuntimeState>(kv, KEY_STATE, emptyState());

  // 数据恢复通知（故障状态标记只在这里翻转）
  if (runtime.dataIssueOpen) {
    runtime.dataIssueOpen = false;
    await kv.put(KEY_STATE, JSON.stringify(runtime));
    await sendOrQueue(env, `data-recovered:${quote.asOf}`, '五腿组合｜数据已恢复',
      `行情数据已恢复。PE 日期 ${peDate}（${latestPE.p.toFixed(2)}），ETF 行情日期 ${quote.asOf}。\n本邮件仅确认数据恢复，不代表买卖信号。`);
  }

  // 待确认档位自愈：用户在页面把 activeBand 改成与建议一致 → 视为已确认
  if (runtime.pendingBand && portfolio.activeBand === runtime.pendingBand) {
    runtime.pendingBand = null;
    runtime.pendingSince = null;
    await kv.put(KEY_STATE, JSON.stringify(runtime));
  }

  // P2-7：首次运行自动初始化档位（PE 不在缓冲带时按数值判档，持仓缺失也写档位）
  if (!portfolio.activeBand) {
    const initial = classifyPE(latestPE.p, null);
    if (initial.band) {
      portfolio.activeBand = initial.band;
      await kv.put(KEY_PORTFOLIO, JSON.stringify(portfolio));
      await sendOrQueue(env, `initial:${peDate}`, '五腿组合｜策略初始化',
        `首次运行已按当前 PE 初始化执行档位。\n` +
        `中证指数 PE-TTM：${latestPE.p.toFixed(2)}（数据日期 ${peDate}）\n` +
        `判定档位：${BAND_NAMES[initial.band]}（${initial.reason}）\n` +
        `说明：首月无历史档位，未启用 9.90–10.00 / 13.00–13.10 缓冲带，按数值判档。\n` +
        `请到 /five-etf 页面录入实际持仓份额和现金；持仓录入前不会生成下单清单。`);
    }
  }

  const currentMonth = monthOf(peDate);
  if (!runtime.lastReviewMonth) {
    runtime.lastReviewMonth = addMonth(currentMonth, -1);
    await kv.put(KEY_STATE, JSON.stringify(runtime));
  }

  let result: FiveEtfResult;
  const candidateReview = addMonth(runtime.lastReviewMonth, 1);
  const latestPEMonth = monthOf(peDate);
  if (portfolio.activeBand && latestPEMonth > candidateReview) {
    // 月检：下月 PE 已出现，用上月最后一个 PE 完成上月判断
    const monthlyPE = history
      .filter((item) => monthOf(peDateOf(item)) === candidateReview)
      .at(-1);
    if (!monthlyPE) {
      const message = `PE_HISTORY 中找不到 ${candidateReview} 月末 PE，月检暂缓`;
      console.log(`[five-etf] ${message}`);
      const snapshotView = buildDecision(portfolio, quote, latestPE.p, peDate, currentMonth, true).result;
      await saveLatest(env, snapshotView);
      await flushEmailOutbox(env);
      return snapshotView;
    }
    const monthlyPEDate = peDateOf(monthlyPE);
    const decision = buildDecision(portfolio, quote, monthlyPE.p, monthlyPEDate, candidateReview);
    result = decision.result;
    result.reviewMonth = candidateReview;
    runtime.lastReviewMonth = candidateReview;

    // P0-4：状态回写（对齐 five_leg.py 的 post 契约）。只 patch 引擎维护的三个字段，
    // 重新读 KV 再写，避免覆盖用户刚在页面改过的份额/现金/档位。
    const latestPortfolio = await readJson<FiveEtfPortfolio>(kv, KEY_PORTFOLIO, DEFAULT_PORTFOLIO);
    latestPortfolio.lastSwitch = decision.post.lastSwitch;
    latestPortfolio.lastRebalance = decision.post.lastRebalance;
    latestPortfolio.spxGapSince = decision.post.spxGapSince;
    await kv.put(KEY_PORTFOLIO, JSON.stringify(latestPortfolio));

    if (decision.changedBand && !decision.blocked && result.mode === 'switch') {
      runtime.pendingBand = result.activeBand;
      runtime.pendingSince = candidateReview;
    }
    await kv.put(KEY_STATE, JSON.stringify(runtime));
    await kv.put(KEY_LAST_REVIEW, JSON.stringify(result)); // P1-4：月检清单不被次日覆盖

    const historyLog = await readJson<FiveEtfResult[]>(kv, KEY_HISTORY, []);
    historyLog.unshift(result);
    await kv.put(KEY_HISTORY, JSON.stringify(historyLog.slice(0, 50)));

    const shouldEmail = decision.changedBand || decision.blocked || !!result.mode || result.notes.some((note) => note.includes('513500'));
    if (shouldEmail) {
      await sendOrQueue(env, `monthly:${candidateReview}`, `五腿组合｜${candidateReview} 月检｜${result.bandName}`, formatEmail(result, candidateReview));
    }
  } else {
    // 日常：仅展示 + 非月末单腿偏离例外（pendingBand 待确认期间抑制）
    const display = buildDecision(portfolio, quote, latestPE.p, peDate, currentMonth, true).result;
    result = display;

    if (portfolio.activeBand && !runtime.pendingBand) {
      const emergency = buildDecision(portfolio, quote, latestPE.p, peDate, currentMonth, true);
      const deviated = Object.keys(emergency.result.targetWeights).filter((leg) =>
        Math.abs((emergency.result.currentWeights[leg as Leg] ?? 0) - (emergency.result.targetWeights[leg as Leg] ?? 0)) >= 0.10,
      );
      if (emergency.result.totalValue >= MIN_TOTAL_FOR_REBALANCE && deviated.length > 0 && emergency.result.mode) {
        result = emergency.result;
        const signature = deviated.sort().join(',');
        if (signature !== runtime.lastEmergencySignature) {
          await sendOrQueue(env, `emergency:${quote.asOf}:${signature}`, '五腿组合｜非月末单腿偏离预警', formatEmail(result, currentMonth));
        }
        runtime.lastEmergencySignature = signature;
        await kv.put(KEY_STATE, JSON.stringify(runtime));
      } else if (runtime.lastEmergencySignature) {
        runtime.lastEmergencySignature = null;
        await kv.put(KEY_STATE, JSON.stringify(runtime));
      }
    }
  }

  result.updatedAt = new Date().toISOString();
  await saveLatest(env, result);

  // 建仓期间周五检查标普溢价：有缺口且溢价档位变化才发信
  if (portfolio.activeBand && quote.asOf && new Date(`${quote.asOf}T00:00:00Z`).getUTCDay() === 5) {
    const spxTarget = (result.targetWeights.SPX ?? 0) * result.totalValue;
    const spxCurrent = (result.currentWeights.SPX ?? 0) * result.totalValue;
    const hasGap = spxTarget - spxCurrent >= quote.prices.SPX * LOT;
    if (!hasGap) {
      if (runtime.lastPremiumClass) {
        runtime.lastPremiumClass = null;
        await kv.put(KEY_STATE, JSON.stringify(runtime));
      }
    } else if (result.premium != null) {
      const premiumClass = result.premium <= PREM_BUY ? 'direct'
        : result.premium <= PREM_LIMIT ? 'limited' : 'blocked';
      if (premiumClass !== runtime.lastPremiumClass) {
        await sendOrQueue(env, `premium:${quote.asOf}:${premiumClass}`, `标普溢价检查｜${(result.premium * 100).toFixed(2)}%`,
          `513500 溢价 ${(result.premium * 100).toFixed(2)}%（行情 ${quote.asOf}），缺口约 ${Math.round(spxTarget - spxCurrent)} 元。\n` +
          (premiumClass === 'direct' ? '≤2%：可按策略补足标普腿。' :
            premiumClass === 'limited' ? '2–4%：场内单次限额为缺口 1/3；场外仅在恢复申购时考虑。' :
              '>4%：不买，缺口资金按等待时长停放短融/国债。'));
        runtime.lastPremiumClass = premiumClass;
        await kv.put(KEY_STATE, JSON.stringify(runtime));
      }
    }
  }
  await flushEmailOutbox(env);
  return result;
}

export async function getFiveEtfView(kv: KVNamespace): Promise<{
  latest: FiveEtfResult | null;
  lastReview: FiveEtfResult | null;
  portfolio: FiveEtfPortfolio;
  history: FiveEtfResult[];
  state: RuntimeState;
}> {
  const [latest, lastReview, portfolio, history, state] = await Promise.all([
    readJson<FiveEtfResult | null>(kv, KEY_LATEST, null),
    readJson<FiveEtfResult | null>(kv, KEY_LAST_REVIEW, null),
    readJson<FiveEtfPortfolio>(kv, KEY_PORTFOLIO, DEFAULT_PORTFOLIO),
    readJson<FiveEtfResult[]>(kv, KEY_HISTORY, []),
    readJson<RuntimeState>(kv, KEY_STATE, emptyState()),
  ]);
  return { latest, lastReview, portfolio, history, state };
}

export function validatePortfolio(value: any): FiveEtfPortfolio | null {
  if (!value || typeof value !== 'object' || !value.positions || typeof value.positions !== 'object') return null;
  if (!Number.isFinite(Number(value.cash)) || Number(value.cash) < 0) return null;
  if (value.activeBand !== null && !['B', 'N', 'S'].includes(value.activeBand)) return null;
  const positions = {} as Record<Leg, number>;
  for (const leg of LEG_ORDER) {
    const shares = Number(value.positions[leg]);
    if (!Number.isFinite(shares) || shares < 0) return null;
    positions[leg] = shares;
  }
  const validMonth = (x: unknown) => x == null || (typeof x === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(x));
  if (!validMonth(value.lastSwitch) || !validMonth(value.lastRebalance) || !validMonth(value.spxGapSince)) return null;
  return {
    positions, cash: Number(value.cash), activeBand: value.activeBand,
    lastSwitch: value.lastSwitch ?? null,
    lastRebalance: value.lastRebalance ?? null,
    spxGapSince: value.spxGapSince ?? null,
  };
}

export async function savePortfolio(kv: KVNamespace, portfolio: FiveEtfPortfolio): Promise<void> {
  await kv.put(KEY_PORTFOLIO, JSON.stringify(portfolio));
  const runtime = await readJson<RuntimeState>(kv, KEY_STATE, emptyState());
  runtime.pendingBand = null;
  runtime.pendingSince = null;
  runtime.lastEmergencySignature = null;
  runtime.lastPremiumClass = null;
  await kv.put(KEY_STATE, JSON.stringify(runtime));
}

// ---------------------------------------------------------------- 探活

/** P2-8：/__probe 用。返回腾讯批量接口状态 + 前 200 字节 + GBK 解码结果。 */
export async function probeTencent(): Promise<Record<string, unknown>> {
  const symbols = LEG_ORDER.map((leg) => `sh${LEG_INFO[leg].code}`).join(',');
  const response = await fetch(`https://qt.gtimg.cn/q=${symbols}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
      Referer: 'https://finance.qq.com/',
    },
  });
  const buffer = await response.arrayBuffer();
  const head = new TextDecoder('ascii').decode(new Uint8Array(buffer).slice(0, 200));
  let gbkDecoded = false;
  try {
    new TextDecoder('gbk').decode(buffer);
    gbkDecoded = true;
  } catch {
    gbkDecoded = false;
  }
  return { ok: response.ok, status: response.status, head, gbkDecoded };
}
