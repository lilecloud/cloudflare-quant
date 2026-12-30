// 规则唯一真相（架构方案 C2 / §5）：阈值只允许来自代码，
// 不读 KV、不接受页面 PUT、不做在线配置。复杂策略（五腿）在 strategy 层内置，
// 这里只承载信号监控的阈值规则与指标科普文案。

export type Signal = 'BUY' | 'HOLD' | 'SELL';

export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  indicator: string;
  direction: 'high' | 'low';
  buyThreshold: number;
  sellThreshold: number;
}

// 中证红利相关规则。
// 注：div_spread_000922 阈值按 2016-2026 回测优化（2.5/1.0 → 1.0/0.5，约 7.6%/年）；
// 股息率已内嵌于利差(=股息率−国债)与利差分位，故不单列股息率规则。
export const RULES: Rule[] = [
  { id: 'div_spread_000922', name: '中证红利股息率−10Y国债利差', enabled: true, indicator: 'dividend_spread_000922', direction: 'high', buyThreshold: 1.0, sellThreshold: 0.5 },
  { id: 'div_spread_pct_000922', name: '中证红利股债利差10年分位', enabled: true, indicator: 'dividend_spread_percentile_000922', direction: 'high', buyThreshold: 60, sellThreshold: 40 },
];

/**
 * 按阈值把指标值映射为 BUY / HOLD / SELL。
 * direction=high：值越高越买（股息率、股债利差）；
 * direction=low ：值越低越买（PE 百分位）。
 */
export function applyRule(rule: Rule, value: number): Signal {
  const { buyThreshold: buy, sellThreshold: sell, direction } = rule;
  if (direction === 'high') {
    if (value >= buy) return 'BUY';
    if (value <= sell) return 'SELL';
  } else {
    if (value <= buy) return 'BUY';
    if (value >= sell) return 'SELL';
  }
  return 'HOLD';
}

/** 指标科普文案（页面规则说明弹窗使用，经只读 API 下发；浏览器端不直接引用本包）。 */
export interface IndicatorDoc {
  category: string;
  what: string;
  formula: string;
  howto: string;
  threshold: string;
  caution: string;
}

export const INDICATOR_DOCS: Record<string, IndicatorDoc> = {
  erp: {
    category: '股债性价比',
    what: '股权风险溢价（ERP），俗称「股债利差」。衡量投资沪深300相对无风险国债能多拿到的额外补偿，数值越高代表股票相对债券越便宜、越有配置价值。',
    formula: 'ERP = (1 ÷ 沪深300 市盈率) × 100 − 中国 10 年期国债收益率(%)',
    howto: '把沪深300的「盈利收益率」(1/PE) 减去「10年国债收益率」。当前值越大越该买入。',
    threshold: '经验参考：ERP ≥ 6% 偏吸引，≤ 4% 偏昂贵，中间视为中性（该指标当前未启用自动信号）。',
    caution: 'ERP 是相对指标，极端高/低常伴随市场情绪；建议结合 PE 水平与国债利率一起判断。',
  },
  dividend_spread: {
    category: '红利 / 股债性价比',
    what: '中证红利指数的股息率减去 10 年期国债收益率（无风险利率）的差值，衡量红利股「分红回报」相对无风险债券的吸引力。',
    formula: '差值 = 中证红利股息率(%) − 中国 10 年期国债收益率(%)',
    howto: '差值越大越该买入。本质是「股息率溢价」——买红利股比买国债多拿到的分红补偿。',
    threshold: '硬门槛：股息率必须高于国债（利差 > 0）才允许买入。利差 ≥ 1.0 个百分点 → BUY；≤ 0.5 → SELL；之间 HOLD。',
    caution: '国债收益率极低时比值易失真，以绝对差值为主；高股息率也可能来自股价下跌，需结合分红持续性判断。',
  },
  dividend: {
    category: '红利 / 股息',
    what: '指数成分股的现金分红相对指数点位的比率，反映持有该指数的分红回报水平。数值越高，通常估值越低、股息吸引力越强。',
    formula: '股息率 = 近 12 个月现金分红 ÷ 指数点位 × 100%（数据来源：中证指数）',
    howto: '当前值越大越有吸引力。红利类策略常把股息率与同期国债收益率对比，衡量「股息 − 无风险利率」的相对吸引力。',
    threshold: '一般股息率 > 4% 被认为有配置价值；< 3% 时吸引力明显下降（该指标当前未单独启用信号）。',
    caution: '高股息率可能来自股价下跌（价值陷阱），需结合盈利稳定性与分红持续性判断。',
  },
  dividend_spread_percentile: {
    category: '红利 / 股债性价比',
    what: '中证红利「股债利差」（股息率 − 10Y国债收益率）在过去约 10 年历史中的百分位，衡量红利相对历史是贵还是便宜。',
    formula: '利差 = 中证红利股息率(%) − 中国10年期国债收益率(%)；分位 = 历史中 ≤ 当前利差的天数 ÷ 总天数 × 100',
    howto: '分位越高越该买入（红利相对债券越便宜）。',
    threshold: '分位 ≥ 60% → BUY；≤ 40% → SELL；之间 HOLD。结果中的目标红利仓位仅为参考映射。',
    caution: '分位低≠一定涨，只是「相对历史便宜」；这是慢变量，适合月频调仓，不适合预测短期涨跌。',
  },
  pe_percentile: {
    category: '估值',
    what: '当前市盈率（PE）在过去约 10 年历史中所处的百分位，反映相对历史是贵还是便宜。',
    formula: '百分位 = (历史中 ≤ 当前 PE 的交易日数 ÷ 总交易日数) × 100',
    howto: '当前值越低越该买入（历史便宜）；越高越贵。',
    threshold: '常见口径：分位 < 20% 视为低估，> 80% 视为高估（该指标当前未启用自动信号）。',
    caution: '百分位低不等于一定上涨，只是「相对历史便宜」；若盈利正在下滑，低 PE 也可能继续走低。',
  },
};
