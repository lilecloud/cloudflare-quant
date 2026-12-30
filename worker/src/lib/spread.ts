// 股债利差分位：中证红利股息率 − 10Y国债收益率 的 10 年分位
// 股息率由「全收益指数 H00922 相对价格指数 000922 的 12 月累计差」反推（已对官方值校验）
import { refreshCloseHistory } from './csindex';
import { refreshTreasuryHistory } from './treasury';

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

export async function computeSpreadPercentile(kv: KVNamespace, code: string): Promise<SpreadPercentileResult> {
  // 中证红利价格指数 000922 的全收益指数为 H00922（去掉价格代码首个 0 再加 H）
  const trCode = 'H' + code.slice(1);
  const [priceItems, trItems, tyItems] = await Promise.all([
    refreshCloseHistory(kv, code),
    refreshCloseHistory(kv, trCode),
    refreshTreasuryHistory(kv),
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

  // 当前股息率与国债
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
