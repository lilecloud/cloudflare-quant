// 五腿组合：读取 Worker cron 写入的展示状态 / 保存持仓配置。
// 计算在 worker/src/lib/five-etf.ts（纯决策在 @quant/core）；Pages 只通过统一存储层读写 KV，
// key 常量与校验规则都来自 @quant/core，不再在本文件复制一份。
import { getFiveEtfView, validatePortfolio, readPortfolio, writePortfolio } from '@quant/core';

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

  // v3.15 起：档位（activeBand）与三个进度字段全部由策略引擎在 Worker 月检里维护，
  // 页面只负责「实际成交后的份额」与现金。即使 body 里带了这些字段也不采信，
  // 否则开着旧标签页保存就会把引擎刚判定的档位覆盖回去，冷却与缺口计时一起失真。
  const stored = await readPortfolio(kv);
  const merged = {
    positions: body?.positions ?? stored?.positions,
    cash: body?.cash ?? stored?.cash,
    activeBand: stored?.activeBand ?? null,
    lastSwitch: stored?.lastSwitch ?? null,
    lastRebalance: stored?.lastRebalance ?? null,
    spxGapSince: stored?.spxGapSince ?? null,
  };
  const portfolio = validatePortfolio(merged);
  if (!portfolio) {
    return json({ error: '持仓配置不合法：positions 各腿需为非负数、cash 非负' }, 400);
  }
  await writePortfolio(kv, portfolio);
  return json({ ok: true, portfolio });
}
