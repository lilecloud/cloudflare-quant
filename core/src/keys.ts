// KV key 注册表（架构方案 §4.3）：全项目 key 名与归属写者的唯一真相。
//
// 两个 namespace：
// - PE_HISTORY：长历史日频序列（pe/close/国债），归采集层 ingest 写；
// - MONITOR_KV：规则结果、信号日志、五腿状态与 outbox 等运行态。
//
// 硬约束 C1：一个 key 只有一个写者。five_etf:portfolio 归 Pages（用户保存），
// five_etf:state/latest/lastReview/history/quotes/mail 归 Worker；Pages 不直接改引擎状态。

export const KV_BINDING = {
  PE_HISTORY: 'PE_HISTORY',
  MONITOR: 'MONITOR_KV',
} as const;

/** PE_HISTORY 内的 key 前缀/常量。 */
export const PE_KEYS = {
  /** PE 日频序列：pe:<code> */
  pePrefix: 'pe:',
  /** 价格/全收益收盘序列：close:<code> */
  closePrefix: 'close:',
  /** 10Y 国债收益率日频。 */
  treasury10y: 'ty:10y',
  /** 行业指数每日刷新标记（yyyyMMdd）。 */
  metaLastUpdated: 'meta:last_updated',
  /** 行业指数估值表快照（{date, items}）：页面只读快照，避免每次 HTTP 请求现场拉数重算。 */
  indexesSnapshot: 'indexes:snapshot',
} as const;

/** MONITOR_KV 内的 key。 */
export const MONITOR_KEYS = {
  // 注：规则已代码内置（C2，core/src/rules.ts），不存在 `rules` key；
  // 历史线上该 key 已删除，任何代码都不得再读写它。
  results: 'results',
  signalLog: 'signal_log',

  /** cron 运行异常告警状态（单一写者：Worker 的 scheduled）：{ open, since, lastNotifiedOn }。 */
  cronAlert: 'cron:alert',

  fiveEtfPrefix: 'five_etf:',
  fiveEtf: {
    portfolio: 'five_etf:portfolio',
    state: 'five_etf:state',
    latest: 'five_etf:latest',
    lastReview: 'five_etf:lastReview',
    history: 'five_etf:history',
    /** 行情快照：five_etf:quotes:<yyyyMMdd>（Phase 1 升格为全局 quotes:<date>）。 */
    quotesPrefix: 'five_etf:quotes:',
    mailPendingPrefix: 'five_etf:mail:pending:',
    mailSentPrefix: 'five_etf:mail:sent:',
  },
} as const;
