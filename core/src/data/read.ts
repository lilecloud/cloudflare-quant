// 统一数据读取层（架构方案 §4）：策略与 API 只从这里取数，不允许自己去 fetch 或直读 KV。
// 数据源可以不同（中证 / 东财 / 腾讯），但对外只暴露本文件的函数；内部差异（增量游标、
// 腾讯→东财降级、xls 解析）在数据层消化干净。
import { PE_KEYS } from '../keys';
import { compactDaysBefore, utcCompactDaysAgo } from '../time';
import { loadSeries, mergeSeries, readJson, refreshSeries, writeJson } from './store';
import { fetchCSIndexData, fetchCSIndexCloseMapFrom, fetchIndicator } from './sources/csindex';
import type { CloseItem, PEItem } from './sources/csindex';
import { fetchTreasury10Y, fetchTreasury10YHistory } from './sources/treasury';
import type { TreasuryItem } from './sources/treasury';

export type { PEItem, CloseItem, TreasuryItem };
export { fetchIndicator };

// ---------------------------------------------------------------- 序列读写

/** 读 PE 序列（不刷新）。 */
export function loadPEHistory(kv: KVNamespace, code: string): Promise<PEItem[]> {
  return loadSeries<PEItem>(kv, PE_KEYS.pePrefix + code);
}

/** PE 序列：首次全量（约 10 年）、之后增量续拉；返回合并后的完整序列。
 *  增量起点取「最后一条日期回退 3 天」与「近 7 天」中更早者：
 *  日常保持重叠去重，停机超过 7 天时也能自动补齐空洞（固定 7 天回看会留永久断档）。
 */
export async function getPEHistory(kv: KVNamespace, code: string): Promise<PEItem[]> {
  return refreshSeries<PEItem>(kv, PE_KEYS.pePrefix + code, (existing) => {
    if (existing.length === 0) return fetchCSIndexData(code, true);
    const cursor = compactDaysBefore(existing[existing.length - 1].d, 3);
    const floor = utcCompactDaysAgo(7);
    return fetchCSIndexData(code, false, cursor < floor ? cursor : floor);
  });
}

/** 兼容别名（历史调用点与对拍桩沿用的名字）。 */
export const refreshAndGet = getPEHistory;

/** 收盘价序列：首次约 12 年全量、之后从最后一条日期续拉。 */
export async function getCloseHistory(kv: KVNamespace, code: string): Promise<CloseItem[]> {
  return refreshSeries<CloseItem>(kv, PE_KEYS.closePrefix + code, async (existing) => {
    // 与历史实现保持一致的参数形状：首次全量传紧凑日期，增量传带横线日期
    const startDate = existing.length === 0
      ? utcCompactDaysAgo(4380) // 约 12 年（留出 12 月股息率 warmup 后仍有约 11 年利差样本）
      : `${existing[existing.length - 1].d.slice(0, 4)}-${existing[existing.length - 1].d.slice(4, 6)}-${existing[existing.length - 1].d.slice(6, 8)}`;
    const map = await fetchCSIndexCloseMapFrom(code, startDate);
    return Array.from(map.entries()).map(([d, c]) => ({ d, c }));
  });
}

/** 兼容别名。 */
export const refreshCloseHistory = getCloseHistory;

/** 10Y 国债日频序列：首次 6 页（约 12 年）、之后只拉 1 页增量。 */
export async function getTreasuryHistory(kv: KVNamespace): Promise<TreasuryItem[]> {
  return refreshSeries<TreasuryItem>(kv, PE_KEYS.treasury10y, async (existing) => {
    const map = await fetchTreasury10YHistory(existing.length === 0 ? 6 : 1);
    return Array.from(map.entries()).map(([d, y]) => ({ d, y }));
  });
}

/** 兼容别名。 */
export const refreshTreasuryHistory = getTreasuryHistory;

/** 最新 10Y 国债收益率（%，直连东财最新一行）。 */
export { fetchTreasury10Y };

export function mergePEData(existing: PEItem[], incoming: PEItem[]): PEItem[] {
  return mergeSeries(existing, incoming);
}

// ---------------------------------------------------------------- 行业指数每日刷新标记

export async function getLastUpdated(kv: KVNamespace): Promise<string> {
  return (await kv.get(PE_KEYS.metaLastUpdated)) || '';
}

export async function setLastUpdated(kv: KVNamespace, value: string): Promise<void> {
  await kv.put(PE_KEYS.metaLastUpdated, value);
}

// ---------------------------------------------------------------- 计算型读取（纯函数 + 组合）

/** PE 序列 → 当前 PE / 历史百分位 / 30 天前 PE 与变化。 */
export function calcPercentile(history: PEItem[]): { pe: number; percentile: number; prevPe: number | null; peDelta: number | null } {
  if (history.length === 0) return { pe: 0, percentile: 0, prevPe: null, peDelta: null };
  const current = history[history.length - 1];
  const peValues = history.map((h) => h.p).sort((a, b) => a - b);
  const pos = peValues.filter((p) => p <= current.p).length;
  const percentile = Math.round((pos / peValues.length) * 100 * 100) / 100;

  // 取约 30 天前的 PE 作为对照
  let prevPe: number | null = null;
  let peDelta: number | null = null;
  const curDate = new Date(`${current.d.slice(0, 4)}-${current.d.slice(4, 6)}-${current.d.slice(6, 8)}`);
  curDate.setDate(curDate.getDate() - 30);
  const targetStr = curDate.toISOString().slice(0, 10).replace(/-/g, '');
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].d <= targetStr) {
      prevPe = history[i].p;
      peDelta = Math.round((current.p - prevPe) * 100) / 100;
      break;
    }
  }
  return { pe: current.p, percentile, prevPe, peDelta };
}

/** 百分位 → 分数 / 档位 / 动作 / 定投倍数。 */
export function scoreAndAction(percentile: number): { score: number; level: string; action: string; multiple: number } {
  const score = Math.round((100 - percentile) * 100) / 100;
  let level: string;
  if (percentile <= 10) level = '极度低估';
  else if (percentile <= 30) level = '低估';
  else if (percentile <= 70) level = '正常';
  else if (percentile <= 90) level = '高估';
  else level = '极度高估';

  let action: string, multiple: number;
  switch (level) {
    case '极度低估': action = '加倍定投'; multiple = 2.0; break;
    case '低估': action = '正常定投'; multiple = 1.5; break;
    case '正常': action = '坚持定投'; multiple = 1.0; break;
    case '高估': action = '停止定投'; multiple = 0; break;
    default: action = '分批卖出'; multiple = -1;
  }
  return { score, level, action, multiple };
}

export interface SpreadPercentileResult {
  /** 当前股债利差（百分点） */
  spread: number | null;
  /** 利差 10 年分位（0-100，越高越便宜） */
  percentile: number | null;
  /** 当前股息率（%） */
  dividendYield: number | null;
  /** 当前 10Y 国债收益率（%） */
  treasuryYield: number | null;
  /** 目标红利仓位（0.2-0.8，按分位映射） */
  targetWeight: number | null;
  /** 利差样本天数 */
  historyDays: number;
}

function round(n: number, digits = 3): number {
  return Math.round(n * 10 ** digits) / 10 ** digits;
}

/** 利差 10 年分位 → 红利目标仓位（夹心 20%~80%，与回测口径一致） */
export function targetWeight(percentile: number): number {
  if (percentile >= 80) return 0.80;
  if (percentile >= 60) return 0.65;
  if (percentile >= 40) return 0.50;
  if (percentile >= 20) return 0.35;
  return 0.20;
}

/**
 * 股债利差分位：中证红利股息率 − 10Y国债收益率 的 10 年分位。
 * 股息率由「全收益指数（H+code 去掉首位）相对价格指数的 12 月累计差」反推（已对官方值校验）。
 */
export async function computeSpreadPercentile(kv: KVNamespace, code: string): Promise<SpreadPercentileResult> {
  const trCode = 'H' + code.slice(1);
  const [priceItems, trItems, tyItems] = await Promise.all([
    getCloseHistory(kv, code),
    getCloseHistory(kv, trCode),
    getTreasuryHistory(kv),
  ]);

  const priceMap = new Map(priceItems.map((i) => [i.d, i.c] as [string, number]));
  const trMap = new Map(trItems.map((i) => [i.d, i.c] as [string, number]));
  const tyMap = new Map(tyItems.map((i) => [i.d, i.y] as [string, number]));

  const dates = Array.from(priceMap.keys()).sort();
  const n = dates.length;
  if (n < 253) {
    return { spread: null, percentile: null, dividendYield: null, treasuryYield: null, targetWeight: null, historyDays: n };
  }

  const price = dates.map((d) => priceMap.get(d)!);
  const tr = dates.map((d) => trMap.get(d) ?? null);
  const ty = dates.map((d) => tyMap.get(d) ?? null);

  // 滚动 12 月股息率 = 全收益12月累计 − 价格12月累计；利差 = 股息率 − 10Y国债
  const spreads: number[] = [];
  for (let i = 252; i < n; i++) {
    const trT = tr[i];
    const trP = tr[i - 252];
    const pT = price[i];
    const pP = price[i - 252];
    const y = ty[i];
    if (trT == null || trP == null || y == null || trP === 0 || pP === 0) continue;
    const dy = (trT / trP - pT / pP) * 100;
    spreads.push(round(dy - y, 3));
  }

  if (spreads.length < 120) {
    return { spread: null, percentile: null, dividendYield: null, treasuryYield: null, targetWeight: null, historyDays: spreads.length };
  }

  const curSpread = spreads[spreads.length - 1];
  const sorted = [...spreads].sort((a, b) => a - b);
  const pos = sorted.filter((v) => v <= curSpread).length;
  const percentile = round((pos / sorted.length) * 100, 1);

  const lastTr = tr[n - 1];
  const lastTrP = tr[n - 1 - 252];
  const lastP = price[n - 1];
  const lastPP = price[n - 1 - 252];
  const dividendYield = lastTr != null && lastTrP != null && lastTrP !== 0 && lastPP !== 0
    ? round((lastTr / lastTrP - lastP / lastPP) * 100, 2)
    : null;
  const treasuryYield = ty[n - 1] != null ? round(ty[n - 1]!, 2) : null;

  return {
    spread: round(curSpread, 2),
    percentile,
    dividendYield,
    treasuryYield,
    targetWeight: targetWeight(percentile),
    historyDays: spreads.length,
  };
}

// ---------------------------------------------------------------- 行业指数快照（避免每次 HTTP 请求现场拉数）

export interface IndexesSnapshot {
  date: string; // yyyyMMdd
  items: unknown[];
}

export function readIndexesSnapshot(kv: KVNamespace): Promise<IndexesSnapshot | null> {
  return readJson<IndexesSnapshot | null>(kv, PE_KEYS.indexesSnapshot, null);
}

export async function writeIndexesSnapshot(kv: KVNamespace, snapshot: IndexesSnapshot): Promise<void> {
  await writeJson(kv, PE_KEYS.indexesSnapshot, snapshot);
}
