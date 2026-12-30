// 五腿组合：读取 Worker cron 写入的展示状态 / 保存持仓配置。
// 计算在 worker/src/lib/five-etf.ts（纯决策在 @quant/core）；Pages 只通过统一存储层读写 KV，
// key 常量与校验规则都来自 @quant/core，不再在本文件复制一份。
import { getFiveEtfView, validatePortfolio, savePortfolio, readPortfolio, writePortfolio } from '@quant/core';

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

  const stored = await readPortfolio(kv);
  // P1-11：spxGapSince 由 Worker 引擎维护；页面不提交时保留已存值。
  const merged = {
    ...body,
    spxGapSince: body?.spxGapSince !== undefined ? body.spxGapSince : (stored?.spxGapSince ?? null),
  };
  const portfolio = validatePortfolio(merged);
  if (!portfolio) {
    return json({ error: '持仓配置不合法：positions 各腿需为非负数、cash 非负、activeBand ∈ {B,N,S,null}、月份 YYYY-MM 或 null' }, 400);
  }

  // P1-10：只有档位真的变了、或用户明确点「确认已成交」时，才清空待确认与提醒签名；
  // 只改现金/份额不应默默取消“待确认切换”建议。
  const bandChanged = (stored.activeBand ?? null) !== (portfolio.activeBand ?? null);
  if (bandChanged || body.confirm === true) {
    await savePortfolio(kv, portfolio);
  } else {
    await writePortfolio(kv, portfolio);
  }

  return json({ ok: true, portfolio });
}
