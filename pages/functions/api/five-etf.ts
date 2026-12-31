// 五腿组合：读取 Worker cron 写入的展示状态 / 保存持仓配置。
// 计算在 worker/src/lib/five-etf.ts（纯决策在 @quant/core）；Pages 只通过统一存储层读写 KV，
// key 常量与校验规则都来自 @quant/core，不再在本文件复制一份。
import { getFiveEtfView, validatePortfolio, readPortfolio, writePortfolio, readState, writeState, LEG_ORDER, monthOf, chinaDateStr } from '@quant/core';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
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

export async function onRequestGet(context: any): Promise<Response> {
  const kv: KVNamespace = context.env.MONITOR_KV;
  return json(await getFiveEtfView(kv));
}

export async function onRequestPut(context: any): Promise<Response> {
  const kv: KVNamespace = context.env.MONITOR_KV;
  let body: any;
  try {
    body = await context.request.json();
  } catch {
    return json({ error: '请求体不是合法 JSON' }, 400);
  }

  // v3.16：页面只提交「实际份额 + 现金」；档位由策略判定，但**只有份额真的变了才算执行**。
  // 判断依据就是前后份额 diff：用户照清单成交后回填份额 → 这里据此确认换档并记 lastSwitch；
  // 没改份额 = 没调仓，待执行建议继续挂着（Worker 每月重提、挂满 3 个月恢复偏离预警）。
  const stored = await readPortfolio(kv);
  const positions = body?.positions ?? stored?.positions;
  const cash = body?.cash ?? stored?.cash;

  const diffs: Array<{ leg: string; from: number; to: number; delta: number }> = [];
  for (const leg of LEG_ORDER) {
    const from = Number(stored?.positions?.[leg] ?? 0);
    const to = Number(positions?.[leg] ?? 0);
    if (from !== to) diffs.push({ leg, from, to, delta: to - from });
  }

  const portfolio = validatePortfolio({
    positions,
    cash,
    activeBand: stored?.activeBand ?? null,
    lastSwitch: stored?.lastSwitch ?? null,
    lastRebalance: stored?.lastRebalance ?? null,
    spxGapSince: stored?.spxGapSince ?? null,
  });
  if (!portfolio) {
    return json({ error: '持仓配置不合法：positions 各腿需为非负数、cash 非负' }, 400);
  }

  const month = monthOf(chinaDateStr());
  let bandApplied: string | null = null;
  const runtime = await readState(kv);
  if (diffs.length > 0 && runtime.pendingBand && runtime.pendingBand !== portfolio.activeBand) {
    // 份额变了 → 认定已按建议成交：执行档位落到建议档，冷却从本月起算，清掉待执行建议
    portfolio.activeBand = runtime.pendingBand;
    portfolio.lastSwitch = month;
    bandApplied = runtime.pendingBand;
    runtime.pendingBand = null;
    runtime.pendingSince = null;
    await writeState(kv, runtime);
  }
  await writePortfolio(kv, portfolio);

  return json({ ok: true, portfolio, execution: { month, diffs, bandApplied } });
}
