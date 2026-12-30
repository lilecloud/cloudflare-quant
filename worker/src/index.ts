// 定时计算 Worker（只跑 cron；用户访问走 Pages 的 pages.dev）
import { runMonitor } from './lib/monitoring';
import { runFiveEtf, probeTencent } from './lib/five-etf';

interface Env {
  PE_HISTORY: KVNamespace;
  MONITOR_KV: KVNamespace;
  RESEND_API_KEY?: string;
  ALERT_TO?: string;
  ALERT_FROM?: string;
  HEALTHCHECK_URL?: string;
}

async function pingHealthcheck(env: Env, ok: boolean): Promise<void> {
  if (!env.HEALTHCHECK_URL) return;
  try {
    await fetch(env.HEALTHCHECK_URL + (ok ? '' : '/fail'));
  } catch (e: any) {
    console.error('[healthcheck] ping failed:', e.message);
  }
}

export default {
  /** cron 定时任务：UTC 07:45 = 北京 15:45 工作日 */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    let ok = true;
    try {
      const { items, changedEvents } = await runMonitor(env);
      const summary = items.map((i) => `${i.name}: ${i.value} -> ${i.signal}`).join('; ');
      console.log(`[monitor] ${items.length} rules; changed=${changedEvents.length}; ${summary}`);
    } catch (e: any) {
      ok = false;
      console.error('[monitor] scheduled run failed:', e.message);
    }
    try {
      const five = await runFiveEtf(env);
      console.log(`[five-etf] status=${five.status} band=${five.activeBand ?? '—'} mode=${five.mode ?? '—'} orders=${five.orders.length}`);
    } catch (e: any) {
      ok = false;
      console.error('[five-etf] scheduled run failed:', e.message);
    }
    // 心跳：无论成败都要 ping（失败用 /fail），证明「跑过了」
    ctx.waitUntil(pingHealthcheck(env, ok));
  },

  /** 手动触发入口 + 健康检查 */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // 手动触发一次监控计算（等价于 cron；GET /__run）
    if (url.pathname === '/__run') {
      try {
        const { items, changedEvents } = await runMonitor(env);
        const summary = items.map((i) => ({ name: i.name, value: i.value, signal: i.signal, detail: i.detail, reason: i.reason }));
        return new Response(JSON.stringify({ ok: true, changed: changedEvents.length, items: summary }), {
          headers: { 'Content-Type': 'application/json' },
        });
      } catch (e: any) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    // 手动触发一次五腿策略计算（等价于 cron 中的五腿部分；GET /__run-five-etf）
    if (url.pathname === '/__run-five-etf') {
      try {
        const result = await runFiveEtf(env);
        return new Response(JSON.stringify({ ok: result.status !== 'data_error', result }), {
          headers: { 'Content-Type': 'application/json' },
        });
      } catch (e: any) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    // 数据源探活（GET /__probe）
    if (url.pathname === '/__probe') {
      try {
        const probe = await probeTencent();
        return new Response(JSON.stringify({ ok: true, ...probe }), {
          headers: { 'Content-Type': 'application/json' },
        });
      } catch (e: any) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    return new Response('quant cron worker ok', { status: 200 });
  },
};
