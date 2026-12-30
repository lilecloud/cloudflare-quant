// 数据源：东方财富-数据中心-中美国债收益率（akshare bond_zh_us_rate 的数据源）
// 10 年期中国国债收益率 = 字段 EMM00166466（单位：%）。
import { fetchCached } from '../../cache';

export interface TreasuryItem {
  d: string; // "20250101"
  y: number; // 10Y 收益率(%)
}

const TREASURY_URL = 'https://datacenter.eastmoney.com/api/data/get';
const TOKEN = '894050c76af8597a853f5b408b759f5d';

function baseParams(page: number, ps: number): URLSearchParams {
  return new URLSearchParams({
    type: 'RPTA_WEB_TREASURYYIELD',
    sty: 'ALL',
    st: 'SOLAR_DATE',
    sr: '-1',
    token: TOKEN,
    p: String(page),
    ps: String(ps),
    pageNo: String(page),
    pageNum: String(page),
  });
}

/** 最新一条 10Y 国债收益率（%）。 */
export async function fetchTreasury10Y(): Promise<number | null> {
  try {
    const res = await fetchCached(`${TREASURY_URL}?${baseParams(1, 500).toString()}`, 3600);
    if (!res.ok) return null;
    const json: any = await res.json();
    const rows: any[] = json?.result?.data ?? [];
    if (!rows.length) return null;
    // sr=-1 表示按日期倒序，第一行即最新
    const v = parseFloat(rows[0]?.EMM00166466);
    return isNaN(v) ? null : v;
  } catch (e: any) {
    console.error('treasury fetch error:', e.message);
    return null;
  }
}

/**
 * 10Y 国债收益率日频历史（用于股债利差 10 年分位）。
 * 东财单页上限 500 条，按日期倒序分页；pages=6 ≈ 12 年，pages=1 ≈ 近 2 年。
 */
export async function fetchTreasury10YHistory(pages: number = 6): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  for (let p = 1; p <= pages; p++) {
    try {
      const res = await fetchCached(`${TREASURY_URL}?${baseParams(p, 500).toString()}`, 86400);
      if (!res.ok) break;
      const json: any = await res.json();
      const rows: any[] = json?.result?.data ?? [];
      for (const row of rows) {
        const d = String(row.SOLAR_DATE).slice(0, 10).replace(/-/g, '');
        const y = parseFloat(row.EMM00166466);
        if (!isNaN(y)) map.set(d, y);
      }
      if (rows.length < 500) break;
    } catch (e: any) {
      console.error('treasury history error:', e.message);
      break;
    }
  }
  return map;
}
