// 规则模型 + 信号判定（与 Python 版 monitor.py 保持一致）

export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  indicator: string;
  direction: 'high' | 'low';
  buyThreshold: number;
  sellThreshold: number;
}

// 默认规则（与 worker/src/lib/rules.ts 保持一致；仅保留中证红利相关）
// 注：div_spread_000922 阈值已按回测优化（2.5/1.0 → 1.0/0.5）
// 股息率已内嵌于利差(=股息率−国债)与利差分位，故不再单列股息率规则
export const DEFAULT_RULES: Rule[] = [
  { id: 'div_spread_000922', name: '中证红利股息率−10Y国债利差', enabled: true, indicator: 'dividend_spread_000922', direction: 'high', buyThreshold: 1.0, sellThreshold: 0.5 },
  { id: 'div_spread_pct_000922', name: '中证红利股债利差10年分位', enabled: true, indicator: 'dividend_spread_percentile_000922', direction: 'high', buyThreshold: 60, sellThreshold: 40 },
];

export type Signal = 'BUY' | 'HOLD' | 'SELL';

/**
 * 按规则阈值把指标值映射为 BUY / HOLD / SELL。
 * direction=high：值越高越买（股息率、股债利差）
 * direction=low ：值越低越买（PE 百分位）
 */
export function applyRule(rule: Rule, value: number): Signal {
  const buy = rule.buyThreshold;
  const sell = rule.sellThreshold;
  if (rule.direction === 'high') {
    if (value >= buy) return 'BUY';
    if (value <= sell) return 'SELL';
  } else {
    if (value <= buy) return 'BUY';
    if (value >= sell) return 'SELL';
  }
  return 'HOLD';
}
