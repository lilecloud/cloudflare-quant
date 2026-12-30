// 五腿组合：读取 Worker cron 写入的展示状态 / 保存持仓配置。
// 计算在 worker/src/lib/five-etf.ts，Pages 侧只读写 KV（key 常量与其保持一致）。

const PREFIX = 'five_etf:';
const KEY_PORTFOLIO = `${PREFIX}portfolio`;
const KEY_STATE = `${PREFIX}state`;
const KEY_LATEST = `${PREFIX}latest`;
const KEY_HISTORY = `${PREFIX}history`;
const KEY_LAST_REVIEW = `${PREFIX}lastReview`;
const LEGS = ['RED', 'A500', 'SPX', 'GOLD', 'BOND', 'PARK'] as const;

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

async function getJson<T>(kv: KVNamespace, key: string, fallback: T): Promise<T> {
  const raw = await kv.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function onRequestOptions(): Promise<Response> {
  return new Response(null, { headers: corsHeaders });
}

export async function onRequestGet(context: any): Promise<Response> {
  const kv: KVNamespace = context.env.MONITOR_KV;
  const [latest, lastReview, portfolio, history, state] = await Promise.all([
    getJson<any>(kv, KEY_LATEST, null),
    getJson<any>(kv, KEY_LAST_REVIEW, null),
    getJson<any>(kv, KEY_PORTFOLIO, null),
    getJson<any[]>(kv, KEY_HISTORY, []),
    getJson<any>(kv, KEY_STATE, null),
  ]);
  return json({ latest, lastReview, portfolio, history, state });
}

export async function onRequestPut(context: any): Promise<Response> {
  const kv: KVNamespace = context.env.MONITOR_KV;
  let body: any;
  try {
    body = await context.request.json();
  } catch {
    return json({ error: '请求体不是合法 JSON' }, 400);
  }

  if (!body || typeof body !== 'object' || !body.positions || typeof body.positions !== 'object') {
    return json({ error: '缺少 positions 字段' }, 400);
  }
  if (!Number.isFinite(Number(body.cash)) || Number(body.cash) < 0) {
    return json({ error: 'cash 必须是非负数字' }, 400);
  }
  if (body.activeBand !== null && !['B', 'N', 'S'].includes(body.activeBand)) {
    return json({ error: 'activeBand 必须是 B、N、S 或 null' }, 400);
  }
  const positions: Record<string, number> = {};
  for (const leg of LEGS) {
    const shares = Number(body.positions[leg]);
    if (!Number.isFinite(shares) || shares < 0) {
      return json({ error: `${leg} 持仓必须是有限非负数` }, 400);
    }
    positions[leg] = shares;
  }
  const validMonth = (x: unknown) => x == null || (typeof x === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(x));
  if (!validMonth(body.lastSwitch) || !validMonth(body.lastRebalance) || !validMonth(body.spxGapSince)) {
    return json({ error: 'lastSwitch / lastRebalance / spxGapSince 必须是 YYYY-MM 或 null' }, 400);
  }

  const stored = await getJson<any>(kv, KEY_PORTFOLIO, null);
  const portfolio = {
    positions,
    cash: Number(body.cash),
    activeBand: body.activeBand,
    lastSwitch: body.lastSwitch ?? null,
    lastRebalance: body.lastRebalance ?? null,
    // P1-11：spxGapSince 由 Worker 引擎维护；页面不再提交，保留已存值。
    spxGapSince: body.spxGapSince !== undefined ? body.spxGapSince : (stored?.spxGapSince ?? null),
  };
  await kv.put(KEY_PORTFOLIO, JSON.stringify(portfolio));

  // P1-10：只有档位真的变了、或用户明确点「确认已成交」时，才清空待确认与提醒签名。
  // 只改现金/份额不应默默取消“待确认切换”建议。
  const bandChanged = !stored || (stored.activeBand ?? null) !== (body.activeBand ?? null);
  if (bandChanged || body.confirm === true) {
    const state = await getJson<any>(kv, KEY_STATE, {});
    state.pendingBand = null;
    state.pendingSince = null;
    state.lastEmergencySignature = null;
    state.lastPremiumClass = null;
    await kv.put(KEY_STATE, JSON.stringify(state));
  }

  return json({ ok: true, portfolio });
}
