// 统一消息发送（架构方案 §6 / Phase 3）：全项目唯一出口，业务侧只描述「发给谁、标题、正文」。
// 主通道：Resend HTTP API（免费额度 3000 封/月）；未配置 RESEND_API_KEY 时只记日志、不抛错。

export interface NotifyEnv {
  RESEND_API_KEY?: string;
  ALERT_TO?: string;
  ALERT_FROM?: string;
}

export interface EmailMessage {
  subject: string;
  /** HTML 正文；与 text 同时提供时按 multipart/alternative 一起发出 */
  html?: string;
  /** 纯文本正文（HTML 的兜底版本，建议始终提供） */
  text?: string;
}

export const DEFAULT_TO = 'lile_0126@126.com';
export const DEFAULT_FROM = 'onboarding@resend.dev';

/**
 * 发送一封邮件。返回是否送达成功（未配置 key 视为「未发送」但不算失败原因抛错）。
 */
export async function sendEmail(message: EmailMessage, env: NotifyEnv): Promise<boolean> {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    console.log('[notify] 未配置 RESEND_API_KEY，跳过邮件：', message.subject);
    return false;
  }
  const to = env.ALERT_TO || DEFAULT_TO;
  const from = env.ALERT_FROM || DEFAULT_FROM;
  const body: Record<string, unknown> = { from, to, subject: message.subject };
  // HTML 与纯文本同时给出（multipart/alternative）：支持 HTML 的客户端看排版，
  // 纯文本客户端与部分反垃圾策略仍能读到完整内容，不至于收到空信。
  if (message.html) body.html = message.html;
  if (message.text) body.text = message.text;
  if (!message.html && !message.text) body.text = '';
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.error('[notify] 邮件发送失败', res.status, await res.text());
      return false;
    }
    console.log('[notify] 邮件已发送到', to, '|', message.subject);
    return true;
  } catch (e: any) {
    console.error('[notify] 邮件发送异常:', e.message);
    return false;
  }
}

const ESC_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

export function escHtml(s: unknown): string {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ESC_MAP[c] ?? c);
}

/** 底层数据 → 一行可读文本（邮件与页面口径一致）。 */
export function formatDetailText(d?: Record<string, number | null>): string {
  if (!d) return '—';
  const p: string[] = [];
  if (d.dividendYield != null) p.push(`股息率 ${d.dividendYield}%`);
  if (d.treasuryYield != null) p.push(`国债 ${d.treasuryYield}%`);
  if (d.spread != null) p.push(`利差 ${d.spread}`);
  if (d.percentile != null) p.push(`百分位 ${d.percentile}%`);
  if (d.erp != null) p.push(`ERP ${d.erp}%`);
  if (d.pe != null) p.push(`PE ${d.pe}`);
  if (d.historyDays != null) p.push(`${d.historyDays}天样本`);
  return p.length ? p.join(' · ') : '—';
}
