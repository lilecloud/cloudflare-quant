// 标的清单唯一真相（架构方案 C3）。页面行业指数估值表、采集与策略都从这里取，
// 不再在 pages API 与 _lib 各维护一份。

/** 估值方法：PE=市盈率；DIVIDEND=股息率（红利类）；PB=市净率（盈利波动大的行业）。 */
export type ValuationMethod = 'PE' | 'DIVIDEND' | 'PB';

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
