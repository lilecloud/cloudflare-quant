// 定时计算 Worker（只跑 cron；用户访问走 Pages 的 pages.dev）
import { runMonitor } from './lib/monitoring';
import { runFiveEtf, probeTencent } from './lib/five-etf';
// 临时试发入口用（验收后连同 sendTestMail / __test-mail 一起删除）
import { refreshAndGet } from './lib/csindex';
import { sendFiveEtfEmail } from './lib/notify';
import {
  fetchQuotes, readPortfolio, buildDecision, formatEmail, monthOf,
  renderFiveEtfEmail, renderSignalEmail, signalSubject,
} from '@quant/core';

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

// ── 临时：邮件排版试发（走真实 Resend 出口，不写 outbox、不改持仓）。验收后整段删除。──
const TEST_MAIL_TOKEN = 'preview-7b21e4';

async function sendTestMail(env: Env, kind: string): Promise<Record<string, unknown>> {
  if (kind === 'signal') {
    const { items } = await runMonitor(env);
    const events = items.map((it: any) => ({
      at: new Date().toISOString(), ruleId: it.ruleId, indicator: it.indicator, name: it.name,
      value: it.value, from: 'HOLD', to: it.signal, detail: it.detail, reason: it.reason,
    }));
    const sent = await sendFiveEtfEmail(
      '【测试】' + signalSubject(events), '邮件排版测试：信号变化样式。', env, renderSignalEmail(events),
    );
    return { sent, events: events.length };
  }
  const history = await refreshAndGet(env.PE_HISTORY, '000300');
  const latest = history[history.length - 1];
  const peDate = `${latest.d.slice(0, 4)}-${latest.d.slice(4, 6)}-${latest.d.slice(6, 8)}`;
  const quote = await fetchQuotes();
  const portfolio = await readPortfolio(env.MONITOR_KV);
  const month = monthOf(peDate);
  // orders 样式：合成把短融加到 400 份，总市值撑过 6 万调仓门槛才会出清单（不落盘）
  if (kind === 'orders') portfolio.positions.PARK = 400;
  const { result } = buildDecision(portfolio, quote, latest.p, peDate, month, true);
  const html = renderFiveEtfEmail(result, month, kind === 'orders' ? 'emergency' : 'review');
  const subject = kind === 'orders'
    ? '【测试·合成数据】五腿组合｜偏离预警（有清单样式）'
    : '【测试】五腿组合｜当前真实状态（无清单样式）';
  const sent = await sendFiveEtfEmail(subject, formatEmail(result, month), env, html);
  return {
    sent, orders: result.orders.length, total: result.totalValue,
    band: result.bandName, pe: latest.p, peDate, quoteDate: quote.asOf,
  };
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
    // 临时：邮件试发（验收后删除）
    if (url.pathname === '/__test-mail') {
      if (url.searchParams.get('t') !== TEST_MAIL_TOKEN) return new Response('forbidden', { status: 403 });
      const kind = url.searchParams.get('kind') ?? 'real';
      try {
        const out = await sendTestMail(env, kind);
        return new Response(JSON.stringify({ ok: true, kind, ...out }), { headers: { 'Content-Type': 'application/json' } });
      } catch (e: any) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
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
