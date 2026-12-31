// 数据源：ETF 实时行情。腾讯为主、东财兜底，两条源的差异在归一后对调用方透明。
// 只负责「取」+ 归一成 QuoteSnapshot，不负责存储（存储见 data/read.ts 的行情快照）。
import { LEG_INFO, LEG_ORDER } from '../../instruments';
import type { Leg } from '../../types';
import { chinaDateStr } from '../../time';

export interface QuoteSnapshot {
  asOf: string;
  prices: Record<Leg, number>;
  iopvSPX: number | null;
  timestamps: Record<Leg, string | null>;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';

/**
 * 腾讯行情字段解析（与 5-etf/fetch_quotes.py 逐位一致，勿“优化”）：
 * 现价 fields[3]、14 位时间戳 fields[30]、"CNY" 往前第 4 位 IOPV、0.7–1.3 倍校验。
 */
function decodeTencentLine(line: string, leg: Leg): { price: number; date: string; ts: string; iopv: number | null } {
  const match = line.match(/="([^"]+)"/);
  if (!match) throw new Error(`${leg} 行情格式不正确`);
  const fields = match[1].split('~');
  if (fields.length < 40) throw new Error(`${leg} 行情字段不足`);
  const price = Number(fields[3]);
  if (!Number.isFinite(price) || price <= 0 || price >= 10000) throw new Error(`${leg} 现价异常`);
  const ts = fields[30];
  if (!/^\d{14}$/.test(ts)) throw new Error(`${leg} 时间戳异常`);
  let iopv: number | null = null;
  const cny = fields.indexOf('CNY');
  if (cny >= 4) {
    const parsed = Number(fields[cny - 4]);
    if (Number.isFinite(parsed) && parsed > price * 0.7 && parsed < price * 1.3) iopv = parsed;
  }
  return { price, date: `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`, ts, iopv };
}

async function fetchTencentQuotes(): Promise<QuoteSnapshot> {
  const symbols = LEG_ORDER.map((leg) => `sh${LEG_INFO[leg].code}`).join(',');
  const response = await fetch(`https://qt.gtimg.cn/q=${symbols}`, {
    headers: { 'User-Agent': UA, Referer: 'https://finance.qq.com/' },
  });
  if (!response.ok) throw new Error(`腾讯行情 HTTP ${response.status}`);
  const text = new TextDecoder('gbk').decode(await response.arrayBuffer());
  const bySymbol = new Map<string, string>();
  for (const line of text.split(';')) {
    const match = line.match(/v_(sh\d+)=/);
    if (match) bySymbol.set(match[1], line);
  }
  const prices = {} as Record<Leg, number>;
  const timestamps = {} as Record<Leg, string | null>;
  const dates = new Set<string>();
  let iopvSPX: number | null = null;
  for (const leg of LEG_ORDER) {
    const symbol = `sh${LEG_INFO[leg].code}`;
    const line = bySymbol.get(symbol);
    if (!line) throw new Error(`腾讯行情缺少 ${LEG_INFO[leg].name}`);
    const parsed = decodeTencentLine(line, leg);
    prices[leg] = parsed.price;
    timestamps[leg] = parsed.ts;
    dates.add(parsed.date);
    if (leg === 'SPX') iopvSPX = parsed.iopv;
  }
  if (dates.size !== 1) throw new Error(`ETF 行情日期不一致：${[...dates].join(', ')}`);
  return { asOf: [...dates][0], prices, iopvSPX, timestamps };
}

/**
 * 东财兜底（腾讯失败时用）。UTF-8 JSON，无 IOPV 字段 → 溢价置 null，
 * 由下游按「无法判定 → 不买标普」处理，绝不拿价格猜溢价。
 */
async function fetchEastmoneyQuotes(): Promise<QuoteSnapshot> {
  const secids = LEG_ORDER.map((leg) => `1.${LEG_INFO[leg].code}`).join(',');
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${secids}&fields=f2,f12,f14,f86`;
  const response = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://quote.eastmoney.com/' },
  });
  if (!response.ok) throw new Error(`东财行情 HTTP ${response.status}`);
  const data: any = await response.json();
  const rows: any[] = data?.data?.diff ?? [];
  const byCode = new Map<string, any>();
  for (const row of rows) byCode.set(String(row.f12), row);

  const prices = {} as Record<Leg, number>;
  const timestamps = {} as Record<Leg, string | null>;
  let latestTs: number | null = null;
  for (const leg of LEG_ORDER) {
    const row = byCode.get(LEG_INFO[leg].code);
    if (!row || !Number.isFinite(Number(row.f2)) || Number(row.f2) <= 0) {
      throw new Error(`东财行情缺少 ${LEG_INFO[leg].name}`);
    }
    prices[leg] = Number(row.f2);
    timestamps[leg] = null;
    if (Number.isFinite(Number(row.f86))) latestTs = Math.max(latestTs ?? 0, Number(row.f86));
  }
  const asOf = latestTs
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(latestTs * 1000))
    : chinaDateStr();
  return { asOf, prices, iopvSPX: null, timestamps };
}

/** 统一行情读入口：腾讯优先，失败降级东财；两者都失败才抛错。 */
export async function fetchQuotes(): Promise<QuoteSnapshot> {
  try {
    return await fetchTencentQuotes();
  } catch (tencentError) {
    console.error('[data] 腾讯行情失败，降级东财:', tencentError instanceof Error ? tencentError.message : tencentError);
    try {
      return await fetchEastmoneyQuotes();
    } catch (eastmoneyError) {
      throw new Error(`腾讯与东财行情均失败（腾讯: ${tencentError instanceof Error ? tencentError.message : '—'}；东财: ${eastmoneyError instanceof Error ? eastmoneyError.message : '—'}）`);
    }
  }
}

/** 腾讯 sh000300 的 PE 参考值（parts[39]），仅作快照对照，不参与判档。 */
export async function fetchTencentPERef(): Promise<number | null> {
  try {
    const response = await fetch('https://qt.gtimg.cn/q=sh000300', {
      headers: { 'User-Agent': UA, Referer: 'https://finance.qq.com/' },
    });
    if (!response.ok) return null;
    const text = new TextDecoder('gbk').decode(await response.arrayBuffer());
    const match = text.match(/="([^"]+)"/);
    if (!match) return null;
    const fields = match[1].split('~');
    if (fields.length < 40) return null;
    const pe = Number(fields[39]);
    return Number.isFinite(pe) && pe > 5 && pe < 80 ? pe : null;
  } catch {
    return null;
  }
}

/** /__probe 用：返回腾讯批量接口状态 + 前 200 字节 + GBK 解码结果。 */
export async function probeTencent(): Promise<Record<string, unknown>> {
  const symbols = LEG_ORDER.map((leg) => `sh${LEG_INFO[leg].code}`).join(',');
  const response = await fetch(`https://qt.gtimg.cn/q=${symbols}`, {
    headers: { 'User-Agent': UA, Referer: 'https://finance.qq.com/' },
  });
  const buffer = await response.arrayBuffer();
  const head = new TextDecoder('ascii').decode(new Uint8Array(buffer).slice(0, 200));
  let gbkDecoded = false;
  try {
    new TextDecoder('gbk').decode(buffer);
    gbkDecoded = true;
  } catch {
    gbkDecoded = false;
  }
  return { ok: response.ok, status: response.status, head, gbkDecoded };
}
