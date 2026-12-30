// 统一领域模型（架构方案 §4.2）。Phase 1 数据层与 Phase 4 五腿拆分后，
// 各策略/页面都依赖这些类型，不再各自声明结构不同的返回对象。

export type DataSource = 'tencent' | 'eastmoney' | 'csindex';

/** 五腿/组合的腿标识；PARK 为现金管理（短融/国债蓄水池）。 */
export type Leg = 'RED' | 'A500' | 'SPX' | 'GOLD' | 'BOND' | 'PARK';

/** 五腿档位：B=买入档，N=中性档，S=卖出档。 */
export type Band = 'B' | 'N' | 'S';

/** 估值方法：PE=市盈率；DIVIDEND=股息率（红利类）；PB=市净率（盈利波动大的行业）。 */
export type ValuationMethod = 'PE' | 'DIVIDEND' | 'PB';

/** 单个标的某一交易日的行情（多源归一后）。 */
export interface Quote {
  code: string;
  price: number;
  /** IOPV（仅腾讯源可得）；缺失为 null，溢价不可判时策略不得猜测。 */
  iopv?: number | null;
  /** 北京交易日 yyyy-MM-dd。 */
  date: string;
  /** 实际采集时间（UTC ISO）。 */
  fetchedAt: string;
  /** 实际提供者。 */
  source: DataSource;
  /** 是否使用了备源降级。 */
  degraded: boolean;
  /** date 是否不是最近交易日（数据陈旧）。 */
  stale: boolean;
}

/** 指标最新快照（供策略与页面同源读取）。 */
export interface IndicatorSnapshot {
  key: string;
  value: number | null;
  detail: Record<string, number | null>;
  /** 数据自身日期。 */
  asOf: string | null;
  source: DataSource;
  degraded?: boolean;
  historyDays?: number;
}

/** 日频序列（PE / 收盘 / 国债收益率等）。 */
export interface Series {
  key: string;
  points: { d: string; v: number }[];
  source: DataSource;
  updatedAt: string;
  /** schema 版本，结构变更时迁移用。 */
  v: 1;
}

/** 行业指数估值表的一行（页面 /api/indexes 返回）。 */
export interface IndexRank {
  name: string;
  code: string;
  valuation: ValuationMethod;
  valuationLabel: string;
  pe: number | null;
  prevPe: number | null;
  peDelta: number | null;
  percentile: number;
  score: number;
  level: string;
  action: string;
  multiple: number;
  dividendYield?: number | null;
}
