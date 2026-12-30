// 统一时间口径（架构方案 §4.7）。
// 注意：当前并存两套日期语义，均为历史实现原样搬迁，Phase 1 数据层统一前不要擅自互换：
// - utcCompactDate / utcCompactDaysAgo：UTC 日期，用于中证接口的 yyyyMMdd 参数与增量游标；
// - chinaDateStr：北京交易日（yyyy-MM-dd），用于行情/月检等业务日期。
// 写入时间戳（UTC ISO）仍由各写入点生成；业务“今天”一律用北京日期。

/** UTC 当天，紧凑格式 yyyyMMdd（原 csindex.todayStr）。 */
export function utcCompactDate(d: Date = new Date()): string {
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

/** UTC 下 n 天前，紧凑格式 yyyyMMdd（原 csindex.daysAgoStr）。 */
export function utcCompactDaysAgo(n: number): string {
  return utcCompactDate(new Date(Date.now() - n * 86400000));
}

/** 紧凑日期 yyyyMMdd 往前推 n 天，仍返回紧凑格式（用于增量游标回退重叠）。 */
export function compactDaysBefore(compact: string, n: number): string {
  const iso = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
  return utcCompactDate(new Date(new Date(`${iso}T00:00:00Z`).getTime() - n * 86400000));
}

/** 北京日期 yyyy-MM-dd（原 five-etf.chinaDate）。 */
export function chinaDateStr(d: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** 把 yyyyMMdd 或 yyyy-MM-dd 归一为 yyyy-MM（原 five-etf.monthOf）。 */
export function monthOf(date: string): string {
  return /^\d{8}$/.test(date) ? `${date.slice(0, 4)}-${date.slice(4, 6)}` : date.slice(0, 7);
}

/** 月份 yyyy-MM 加减 delta 个月（原 five-etf.addMonth）。 */
export function addMonth(month: string, delta: number): string {
  const [year, value] = month.split('-').map(Number);
  const index = year * 12 + value - 1 + delta;
  return `${Math.floor(index / 12).toString().padStart(4, '0')}-${String(index % 12 + 1).padStart(2, '0')}`;
}

/** 两个 yyyy-MM 相差的月数（to - from）；from 为空返回 null（原 five-etf.monthDiff）。 */
export function monthDiff(from: string | null, to: string): number | null {
  if (!from) return null;
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  return (ty - fy) * 12 + tm - fm;
}

/** 是否季末月（3/6/9/12）。 */
export function isQuarterEnd(month: string): boolean {
  return ['03', '06', '09', '12'].includes(month.slice(5, 7));
}

/** 两个 yyyy-MM-dd 日期相差的天数（to - from，按 UTC 零点）。 */
export function dateDiffDays(from: string, to: string): number {
  return Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}
