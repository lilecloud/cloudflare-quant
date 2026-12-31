// 行业指数估值表：只读统一数据基座的快照（架构方案 A8）。
// 计算（拉中证 PE / 算百分位）只在快照缺失或跨日时发生一次，其余请求直接读快照。
import {
  INDEX_POOL, VALUATION_LABELS, NON_PE_NOTES,
  loadPEHistory, getPEHistory, getLastUpdated, setLastUpdated,
  calcPercentile, scoreAndAction, fetchIndicator, utcCompactDate,
  readIndexesSnapshot, writeIndexesSnapshot,
} from '@quant/core';
import type { IndexRank } from '@quant/core';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export async function onRequestOptions(): Promise<Response> {
  return new Response(null, { headers: corsHeaders });
}

export async function onRequestGet(context: { env: { PE_HISTORY: KVNamespace } }): Promise<Response> {
  const kv: KVNamespace = context.env.PE_HISTORY;

  try {
    const today = utcCompactDate();

    // 快照命中：同一交易日且已有结果，直接返回，不再现场拉数
    const snapshot = await readIndexesSnapshot(kv);
    if (snapshot && snapshot.date === today && snapshot.items.length > 0) {
      return json({ items: snapshot.items, updated: 'cached' });
    }

    const lastUpdated = await getLastUpdated(kv);
    const needsFresh = lastUpdated !== today;

    const results = await Promise.all(INDEX_POOL.map(async (idx) => {
      const { name, code, valuation } = idx;

      if (valuation === 'PE') {
        let history = await loadPEHistory(kv, code);
        if (needsFresh || history.length === 0) {
          history = await getPEHistory(kv, code);
        }
        if (history.length === 0) return null;

        const { pe, percentile, prevPe, peDelta } = calcPercentile(history);
        const { score, level, action, multiple } = scoreAndAction(percentile);

        return {
          name, code, valuation,
          valuationLabel: VALUATION_LABELS[valuation],
          pe, prevPe, peDelta, percentile, score, level, action, multiple,
          dividendYield: null,
        } as IndexRank;
      }

      // 非 PE 估值：不计算市盈率百分位，改为展示对应指标（股息率/市净率）
      const indicator = await fetchIndicator(code);
      const rank: IndexRank = {
        name, code, valuation,
        valuationLabel: VALUATION_LABELS[valuation],
        pe: indicator?.pe ?? null,
        prevPe: null, peDelta: null,
        percentile: -1, score: -1,
        level: valuation === 'DIVIDEND' ? '股息率估值' : '市净率估值',
        action: NON_PE_NOTES[valuation] ?? '',
        multiple: 0,
        dividendYield: indicator?.dividendYield ?? null,
      };
      return rank;
    }));

    if (needsFresh) {
      await setLastUpdated(kv, today);
    }

    const valid = results.filter((r): r is IndexRank => r !== null);
    // PE 估值的按分数排序，非 PE 估值的排在其后
    valid.sort((a, b) => {
      const aPe = a.valuation === 'PE' ? a.score : -1;
      const bPe = b.valuation === 'PE' ? b.score : -1;
      if (a.valuation !== b.valuation) return a.valuation === 'PE' ? -1 : 1;
      return bPe - aPe;
    });

    if (valid.length > 0) {
      await writeIndexesSnapshot(kv, { date: today, items: valid });
    }

    return json({ items: valid, updated: needsFresh ? 'refreshed' : 'cached' });
  } catch (e: any) {
    return json({ error: e.message || '分析异常' }, 500);
  }
}
