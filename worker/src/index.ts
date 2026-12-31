// 定时计算 Worker（只跑 cron；用户访问走 Pages 的 pages.dev）
import { MONITOR_KEYS, renderNoticeEmail } from '@quant/core';
import { runMonitor } from './lib/monitoring';
import { runFiveEtf, probeTencent } from './lib/five-etf';
import { sendOpsEmail } from './lib/notify';

interface Env {
  PE_HISTORY: KVNamespace;
  MONITOR_KV: KVNamespace;
  RESEND_API_KEY?: string;
  ALERT_TO?: string;
  MAIL_TO?: string;
  ALERT_FROM?: string;
  HEALTHCHECK_URL?: string;
}

/** cron 告警状态（MONITOR_KEYS.cronAlert，单一写者：本文件的 scheduled）。 */
interface CronAlertState {
  /** 是否处于异常期（true 时下次正常运行要发「已恢复」）。 */
  open: boolean;
  /** 首次异常的时间（北京时间，yyyy-MM-dd HH:mm）。 */
  since: string | null;
  /** 最近一次发出异常通知的日期（yyyy-MM-dd，北京时间）：同日只发一封，避免刷屏。 */
  lastNotifiedOn: string | null;
}

interface StageFailure {
  stage: string;
  message: string;
}

const EMPTY_ALERT: CronAlertState = { open: false, since: null, lastNotifiedOn: null };

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === 'string' ? e : JSON.stringify(e);
}

/** 北京时间的时间戳（cron 跑在北京 20:00，时间一律按北京时间显示）。 */
function beijingStamp(d = new Date()): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

async function readAlertState(kv: KVNamespace): Promise<CronAlertState> {
  try {
    const raw = await kv.get(MONITOR_KEYS.cronAlert);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CronAlertState>;
      return {
        open: parsed.open === true,
        since: parsed.since ?? null,
        lastNotifiedOn: parsed.lastNotifiedOn ?? null,
      };
    }
  } catch (e: unknown) {
    console.error('[cron-alert] 读取告警状态失败:', errText(e));
  }
  return { ...EMPTY_ALERT };
}

async function writeAlertState(kv: KVNamespace, state: CronAlertState): Promise<void> {
  try {
    await kv.put(MONITOR_KEYS.cronAlert, JSON.stringify(state));
  } catch (e: unknown) {
    console.error('[cron-alert] 写告警状态失败:', errText(e));
  }
}

/**
 * 运行异常告警：进入异常期发一封；异常期内每天最多一封。
 * 不走 outbox——告警要尽快到达，不该排在五腿邮件后面等下次 flush。
 */
async function notifyCronIssue(env: Env, failures: StageFailure[]): Promise<void> {
  const { date, time } = beijingStamp();
  const state = await readAlertState(env.MONITOR_KV);
  const since = state.since ?? `${date} ${time}`;
  const next: CronAlertState = { open: true, since, lastNotifiedOn: state.lastNotifiedOn };

  if (state.lastNotifiedOn !== date) {
    const lines = failures.map((f) => `${f.stage}：${f.message}`);
    const text = [
      '量化监控 Worker 本次运行出现异常。',
      `时间：${date} ${time}（北京时间）`,
      `异常起始：${since}`,
      '',
      '失败环节：',
      ...lines.map((l) => `· ${l}`),
      '',
      '影响：本次运行的部分结果没有更新，页面上的结果时间戳会停在上一交易日；排在待发的邮件会顺延到下一次运行。',
      '排查：打开 https://quant-el2.pages.dev 看结果与五腿页的时间戳；需要立刻重算可在 Worker 上手动触发 /__run 与 /__run-five-etf。',
      '恢复后会自动再发一封「已恢复」通知；异常期间每天最多一封提醒。',
      '',
      '此为系统自动告警，不代表任何买卖信号。',
    ].join('\n');
    const html = renderNoticeEmail({
      title: '监控异常｜cron 运行失败',
      badge: `${failures.length} 项失败`,
      subtitle: `${date} ${time}（北京时间）`,
      head: '本次 cron 运行出现异常',
      explain: '部分结果没有更新，页面时间戳会停在上一交易日；恢复后自动补算并通知。',
      tone: 'warn',
      lines: [...lines, `异常起始：${since}`, '手动重算入口：Worker 的 /__run 与 /__run-five-etf'],
      at: `${date} ${time}`,
    });
    const sent = await sendOpsEmail(`监控异常｜${date}｜${failures.length} 项失败`, text, env, html);
    if (sent) next.lastNotifiedOn = date;
    else console.error('[cron-alert] 异常通知发送失败，下次运行重试');
  }
  await writeAlertState(env.MONITOR_KV, next);
}

/** 异常期结束后发一封「已恢复」，避免只报坏消息、不知道什么时候好了。 */
async function notifyCronRecovered(env: Env, since: string): Promise<void> {
  const { date, time } = beijingStamp();
  const text = [
    '量化监控 Worker 已恢复正常。',
    `时间：${date} ${time}（北京时间）`,
    `上次异常起始：${since}`,
    '',
    '本次运行的两段任务（信号监控、五腿策略）均已完成，结果与邮件按正常流程写入。',
    '若之前有积压的待发邮件，会在本次运行一并发出，可能一次收到多封，属正常补发。',
    '',
    '此为系统自动通知，不代表任何买卖信号。',
  ].join('\n');
  const html = renderNoticeEmail({
    title: '监控已恢复',
    badge: '恢复正常',
    subtitle: `${date} ${time}（北京时间）`,
    head: 'Worker 运行已恢复正常',
    explain: '两段任务均已完成，结果与邮件按正常流程写入；积压的待发邮件会一并补发。',
    tone: 'info',
    lines: [`上次异常起始：${since}`, `恢复时间：${date} ${time}`],
    at: `${date} ${time}`,
  });
  const sent = await sendOpsEmail(`监控已恢复｜${date}`, text, env, html);
  if (!sent) {
    console.error('[cron-alert] 恢复通知发送失败，下次运行重试');
    return;
  }
  await writeAlertState(env.MONITOR_KV, { ...EMPTY_ALERT });
}

async function pingHealthcheck(env: Env, ok: boolean): Promise<void> {
  if (!env.HEALTHCHECK_URL) return;
  try {
    await fetch(env.HEALTHCHECK_URL + (ok ? '' : '/fail'));
  } catch (e: unknown) {
    console.error('[healthcheck] ping failed:', errText(e));
  }
}

/** cron 主体：两段任务各自兜错，最后统一决定发异常 / 恢复 / 不通知。 */
async function runScheduled(env: Env, ctx: ExecutionContext): Promise<void> {
  const failures: StageFailure[] = [];
  try {
    const { items, changedEvents } = await runMonitor(env);
    const summary = items.map((i) => `${i.name}: ${i.value} -> ${i.signal}`).join('; ');
    console.log(`[monitor] ${items.length} rules; changed=${changedEvents.length}; ${summary}`);
  } catch (e: unknown) {
    failures.push({ stage: '信号监控 runMonitor', message: errText(e) });
    console.error('[monitor] scheduled run failed:', errText(e));
  }
  try {
    const five = await runFiveEtf(env);
    console.log(`[five-etf] status=${five.status} band=${five.activeBand ?? '—'} mode=${five.mode ?? '—'} orders=${five.orders.length}`);
  } catch (e: unknown) {
    failures.push({ stage: '五腿策略 runFiveEtf', message: errText(e) });
    console.error('[five-etf] scheduled run failed:', errText(e));
  }

  // 告警处理本身不能再把 cron 搞挂
  try {
    if (failures.length > 0) {
      await notifyCronIssue(env, failures);
    } else {
      const state = await readAlertState(env.MONITOR_KV);
      if (state.open) await notifyCronRecovered(env, state.since ?? '—');
    }
  } catch (e: unknown) {
    console.error('[cron-alert] 告警处理失败:', errText(e));
  }

  // 心跳：无论成败都要 ping（失败用 /fail），证明「跑过了」
  ctx.waitUntil(pingHealthcheck(env, failures.length === 0));
}

export default {
  /** cron 定时任务：UTC 12:00 = 北京 20:00 工作日（晚于中证当日 PE 发布） */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      await runScheduled(env, ctx);
    } catch (e: unknown) {
      // 兜底：连分段 try 都没兜住的异常（例如 Env 绑定缺失），也尽量发一封告警
      console.error('[scheduled] uncaught:', errText(e));
      try {
        await notifyCronIssue(env, [{ stage: 'scheduled 整体', message: errText(e) }]);
      } catch (inner: unknown) {
        console.error('[cron-alert] 兜底告警也失败:', errText(inner));
      }
      ctx.waitUntil(pingHealthcheck(env, false));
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
