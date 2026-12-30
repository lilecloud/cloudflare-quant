// 数据源：中证指数官网（csindex.com.cn）
// 唯一实现，worker 与 Pages 都从这里取；不要在别处再复制一份。
// 只负责「取」，不负责「存」——存储统一走 core/src/data/store.ts。
import { fetchCached } from '../../cache';
import { utcCompactDate as todayStr, utcCompactDaysAgo as daysAgoStr } from '../../time';

export interface PEItem {
  d: string; // "2025-04-01"
  p: number; // PE 值
}

export interface CloseItem {
  d: string; // "20250101"
  c: number; // 收盘价
}

const CSINDEX_URL = 'https://www.csindex.com.cn/csindex-home/perf/index-perf';

/** 指数日频 PE-TTM 序列。fullHistory=true 拉约 10 年；否则从 startDate（默认近 7 天）做增量。 */
export async function fetchCSIndexData(code: string, fullHistory: boolean = false, startDate?: string): Promise<PEItem[]> {
  const start = fullHistory ? daysAgoStr(3650) : (startDate ?? daysAgoStr(7));
  const url = `${CSINDEX_URL}?indexCode=${code}&startDate=${start}&endDate=${todayStr()}`;
  try {
    const res = await fetchCached(url, 86400);
    if (!res.ok) return [];
    const json: any = await res.json();
    const items: PEItem[] = [];
    for (const row of json?.data ?? []) {
      const d = String(row.tradeDate);
      const p = parseFloat(row.peg);
      if (!isNaN(p) && p > 0) {
        items.push({ d, p });
      }
    }
    return items;
  } catch (e: any) {
    console.error(`csindex ${code} error:`, e.message);
    return [];
  }
}

/**
 * 指数日频收盘价（用于反推股息率：全收益指数相对价格指数的累计差）。
 * startDate 形如 "2024-01-01"。返回 Map<"YYYYMMDD", 收盘价>
 */
export async function fetchCSIndexCloseMapFrom(code: string, startDate: string): Promise<Map<string, number>> {
  const url = `${CSINDEX_URL}?indexCode=${code}&startDate=${startDate}&endDate=${todayStr()}`;
  try {
    const res = await fetchCached(url, 86400);
    if (!res.ok) return new Map();
    const json: any = await res.json();
    const map = new Map<string, number>();
    for (const row of json?.data ?? []) {
      const c = parseFloat(row.close);
      if (!isNaN(c) && c > 0) map.set(String(row.tradeDate), c);
    }
    return map;
  } catch (e: any) {
    console.error(`csindex close ${code} error:`, e.message);
    return new Map();
  }
}

/**
 * indicator.xls 里的最新估值（市盈率 / 股息率）。
 * 文件仅含最近 20 个交易日，只用于展示当前股息率等指标，不用于历史分位。
 */
export async function fetchIndicator(
  code: string,
): Promise<{ pe: number | null; dividendYield: number | null } | null> {
  const url = `https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/indicator/${code}indicator.xls`;
  try {
    const res = await fetchCached(url, 3600);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    // 动态 import xlsx，避免主包体积过大
    const XLSX = await import('xlsx');
    const wb = XLSX.read(buf, { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows: any[] = XLSX.utils.sheet_to_json(ws);
    if (!rows.length) return null;
    const latest = rows[0];
    const peVal = parseFloat(latest['市盈率1（总股本）P/E1']);
    const dpVal = parseFloat(latest['股息率1（总股本）D/P1']);
    return {
      pe: !isNaN(peVal) ? peVal : null,
      dividendYield: !isNaN(dpVal) ? dpVal : null,
    };
  } catch (e: any) {
    console.error(`csindex indicator ${code} error:`, e.message);
    return null;
  }
}
