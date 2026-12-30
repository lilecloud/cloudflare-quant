// 五腿组合的持久化（存储层）：所有 five_etf:* 读写都经过本文件，key 只来自 keys.ts 注册表。
// 写者约定：portfolio/state/latest/lastReview/history 由 Worker 引擎维护；
// Pages /api/five-etf 只按用户操作写 portfolio（并清理待确认标记）。quotes 快照只由 Worker 写。
import { MONITOR_KEYS } from '../keys';
import { LEG_INFO, LEG_ORDER } from '../instruments';
import type { Leg } from '../types';
import { readJson, writeJson } from './store';
import {
  DEFAULT_PORTFOLIO, emptyState,
  type FiveEtfPortfolio, type FiveEtfResult, type RuntimeState,
} from '../strategy/five-etf';
import type { QuoteSnapshot } from './sources/quotes';

const K = MONITOR_KEYS.fiveEtf;

export const PORTFOLIO_KEY = K.portfolio;
export const STATE_KEY = K.state;
export const LATEST_KEY = K.latest;
export const HISTORY_KEY = K.history;
export const LAST_REVIEW_KEY = K.lastReview;
export const QUOTES_PREFIX = K.quotesPrefix;
export const MAIL_PENDING = K.mailPendingPrefix;
export const MAIL_SENT = K.mailSentPrefix;

export function readPortfolio(kv: KVNamespace): Promise<FiveEtfPortfolio> {
  return readJson<FiveEtfPortfolio>(kv, PORTFOLIO_KEY, DEFAULT_PORTFOLIO);
}

export function writePortfolio(kv: KVNamespace, portfolio: FiveEtfPortfolio): Promise<void> {
  return writeJson(kv, PORTFOLIO_KEY, portfolio);
}

export function readState(kv: KVNamespace): Promise<RuntimeState> {
  return readJson<RuntimeState>(kv, STATE_KEY, emptyState());
}

export function writeState(kv: KVNamespace, state: RuntimeState): Promise<void> {
  return writeJson(kv, STATE_KEY, state);
}

export function writeLatest(kv: KVNamespace, result: FiveEtfResult): Promise<void> {
  return writeJson(kv, LATEST_KEY, result);
}

export function writeLastReview(kv: KVNamespace, result: FiveEtfResult): Promise<void> {
  return writeJson(kv, LAST_REVIEW_KEY, result);
}

/** 月检历史：最新在前，保留近 50 次。 */
export async function appendHistory(kv: KVNamespace, result: FiveEtfResult): Promise<void> {
  const historyLog = await readJson<FiveEtfResult[]>(kv, HISTORY_KEY, []);
  historyLog.unshift(result);
  await writeJson(kv, HISTORY_KEY, historyLog.slice(0, 50));
}

/** 页面/脚本统一读视图。 */
export async function getFiveEtfView(kv: KVNamespace): Promise<{
  latest: FiveEtfResult | null;
  lastReview: FiveEtfResult | null;
  portfolio: FiveEtfPortfolio;
  history: FiveEtfResult[];
  state: RuntimeState;
}> {
  const [latest, lastReview, portfolio, history, state] = await Promise.all([
    readJson<FiveEtfResult | null>(kv, LATEST_KEY, null),
    readJson<FiveEtfResult | null>(kv, LAST_REVIEW_KEY, null),
    readPortfolio(kv),
    readJson<FiveEtfResult[]>(kv, HISTORY_KEY, []),
    readState(kv),
  ]);
  return { latest, lastReview, portfolio, history, state };
}

/** 校验用户提交的持仓配置；不合法返回 null。 */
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
    positions,
    cash: Number(value.cash),
    activeBand: value.activeBand,
    lastSwitch: value.lastSwitch ?? null,
    lastRebalance: value.lastRebalance ?? null,
    spxGapSince: value.spxGapSince ?? null,
  };
}

/** 保存持仓并清空待确认/提醒签名（用户手动改过配置后，旧的建议不再成立）。 */
export async function savePortfolio(kv: KVNamespace, portfolio: FiveEtfPortfolio): Promise<void> {
  await writePortfolio(kv, portfolio);
  const runtime = await readState(kv);
  runtime.pendingBand = null;
  runtime.pendingSince = null;
  runtime.lastEmergencySignature = null;
  runtime.lastPremiumClass = null;
  await writeState(kv, runtime);
}

/** 行情快照，事后可凭它复算当天档位/溢价/清单。TTL 400 天。 */
export async function saveQuotesSnapshot(
  kv: KVNamespace, quote: QuoteSnapshot, pe: number, peDate: string, tencentRef: number | null,
): Promise<void> {
  const legs: Record<string, { code: string; price: number; iopv: number | null; ts: string | null }> = {};
  for (const leg of LEG_ORDER) {
    legs[leg] = {
      code: LEG_INFO[leg].code,
      price: quote.prices[leg],
      iopv: leg === 'SPX' ? quote.iopvSPX : null,
      ts: quote.timestamps[leg] ?? null,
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
  await writeJson(kv, `${QUOTES_PREFIX}${quote.asOf}`, snapshot, { ttlSeconds: 400 * 86400 });
}
