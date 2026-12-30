// 标的清单唯一真相（架构方案 C3）。页面行业指数估值表、采集与策略都从这里取，
// 不再在 pages API 与 _lib 各维护一份。
import type { Leg, ValuationMethod } from './types';

export interface IndexInstrument {
  name: string;
  code: string;
  valuation: ValuationMethod;
}

// 行业/宽基指数池（原 pages/functions/api/indexes.ts 的 INDEX_POOL）。
export const INDEX_POOL: IndexInstrument[] = [
  { name: '红利低波', code: 'H30269', valuation: 'DIVIDEND' },
  { name: '中证传媒', code: '399971', valuation: 'PE' },
  { name: '中国互联网50', code: 'H30533', valuation: 'PE' },
  { name: '中证红利', code: '000922', valuation: 'DIVIDEND' },
  { name: '全指医药', code: '000991', valuation: 'PE' },
  { name: '中证消费', code: '000932', valuation: 'PE' },
  { name: '中证500', code: '000905', valuation: 'PE' },
  { name: '沪深300', code: '000300', valuation: 'PE' },
  { name: '沪深300价值', code: '000921', valuation: 'PE' },
  { name: '全指信息', code: '000993', valuation: 'PE' },
  { name: '中证医疗', code: '399989', valuation: 'PE' },
  { name: '证券公司', code: '399975', valuation: 'PB' },
  { name: '中证酒', code: '399987', valuation: 'PE' },
  { name: '中证军工', code: '399967', valuation: 'PE' },
  { name: '中证环保', code: '000827', valuation: 'PE' },
  { name: '全指金融', code: '932075', valuation: 'PB' },
];

export const VALUATION_LABELS: Record<ValuationMethod, string> = {
  PE: '市盈率',
  DIVIDEND: '股息率',
  PB: '市净率',
};

export const NON_PE_NOTES: Partial<Record<ValuationMethod, string>> = {
  DIVIDEND: '红利类指数，市场通用以股息率评估，市盈率参考意义有限',
  PB: '金融/证券行业盈利波动大，市场通用以市净率评估，市盈率参考意义有限',
};

// ---------------------------------------------------------------- 五腿组合标的

/** 买卖优先级与遍历顺序（卖：按此顺序；买：BUY_PRIORITY）。 */
export const LEG_ORDER: Leg[] = ['RED', 'A500', 'SPX', 'GOLD', 'BOND', 'PARK'];

export const LEG_INFO: Record<Leg, { code: string; name: string }> = {
  RED: { code: '515180', name: '红利ETF' },
  A500: { code: '563360', name: 'A500ETF' },
  SPX: { code: '513500', name: '标普500ETF' },
  GOLD: { code: '518880', name: '黄金ETF' },
  BOND: { code: '511260', name: '十年国债ETF' },
  PARK: { code: '511360', name: '短融ETF' },
};
