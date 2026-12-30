import { fetchCached } from '@quant/core';

// 东方财富-数据中心-中美国债收益率（akshare bond_zh_us_rate 的数据源）
// 10 年期中国国债收益率 = 字段 EMM00166466（单位：%）
const TREASURY_URL = 'https://datacenter.eastmoney.com/api/data/get';

export async function fetchTreasury10Y(): Promise<number | null> {
  const params = new URLSearchParams({
    type: 'RPTA_WEB_TREASURYYIELD',
    sty: 'ALL',
    st: 'SOLAR_DATE',
    sr: '-1',
    token: '894050c76af8597a853f5b408b759f5d',
    p: '1',
    ps: '500',
    pageNo: '1',
    pageNum: '1',
  });
  try {
    const res = await fetchCached(`${TREASURY_URL}?${params.toString()}`, 3600);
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
 * 拉取 10 年期中国国债收益率的日频历史（用于计算股债利差的 10 年分位）。
 * 东财接口单页上限 500 条，按日期倒序分页。pages=6 ≈ 12 年；pages=1 ≈ 近 2 年。
 * 返回 Map<日期"YYYYMMDD", 10Y收益率(%)>
 */
export async function fetchTreasury10YHistory(pages: number = 6): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  for (let p = 1; p <= pages; p++) {
    const params = new URLSearchParams({
      type: 'RPTA_WEB_TREASURYYIELD',
      sty: 'ALL',
      st: 'SOLAR_DATE',
      sr: '-1',
      token: '894050c76af8597a853f5b408b759f5d',
      p: String(p),
      ps: '500',
      pageNo: String(p),
      pageNum: String(p),
    });
    try {
      const res = await fetchCached(`${TREASURY_URL}?${params.toString()}`, 86400);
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

export interface TreasuryItem {
  d: string; // "20250101"
  y: number; // 10Y 收益率(%)
}

const TY_PREFIX = 'ty:10y';

async function loadTreasuryHistory(kv: KVNamespace): Promise<TreasuryItem[]> {
  const raw = await kv.get(TY_PREFIX);
  return raw ? JSON.parse(raw) : [];
}

/**
 * 增量刷新并持久化 10Y 国债日频历史到 KV：
 * 首次（KV 空）拉约 12 年全量；之后每次只拉近 1 页（约 2 年）增量合并。
 */
export async function refreshTreasuryHistory(kv: KVNamespace): Promise<TreasuryItem[]> {
  const existing = await loadTreasuryHistory(kv);
  const full = existing.length === 0;
  const map = await fetchTreasury10YHistory(full ? 6 : 1);

  const mergedMap = new Map<string, number>();
  for (const it of existing) mergedMap.set(it.d, it.y);
  for (const [d, y] of map) mergedMap.set(d, y);
  const merged = Array.from(mergedMap.entries())
    .map(([d, y]) => ({ d, y }))
    .sort((a, b) => a.d.localeCompare(b.d));

  if (merged.length > existing.length) {
    await kv.put(TY_PREFIX, JSON.stringify(merged));
  }
  return merged;
}
