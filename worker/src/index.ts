// 定时计算 Worker（只跑 cron；用户访问走 Pages 的 pages.dev）
import { runMonitor } from './lib/monitoring';

interface Env {
  PE_HISTORY: KVNamespace;
  MONITOR_KV: KVNamespace;
  RESEND_API_KEY?: string;
  ALERT_TO?: string;
  ALERT_FROM?: string;
}

export default {
  /** cron 定时任务：UTC 07:45 = 北京 15:45 工作日 */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      const { items, changedEvents } = await runMonitor(env);
      const summary = items.map((i) => `${i.name}: ${i.value} -> ${i.signal}`).join('; ');
      console.log(`[monitor] ${items.length} rules; changed=${changedEvents.length}; ${summary}`);
    } catch (e: any) {
      console.error('[monitor] scheduled run failed:', e.message);
    }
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
    return new Response('quant cron worker ok', { status: 200 });
  },
};
