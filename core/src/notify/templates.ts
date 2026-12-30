// 信号邮件模板：只做「数据 → 排版」，不发信（发信见 notify/send.ts）。
import { escHtml, formatDetailText } from './send';

export interface SignalEvent {
  at: string;
  name: string;
  value: number;
  from: string;
  to: string;
  detail?: Record<string, number | null>;
  reason?: string;
}

export function signalSubject(events: SignalEvent[]): string {
  return `【量化信号】${events.length} 个信号变化`;
}

export function renderSignalEmail(events: SignalEvent[]): string {
  const rows = events
    .map(
      (e) => `
      <tr>
        <td style="padding:10px 12px;border-bottom:1px solid #eef1f5;font-size:14px;font-weight:600;vertical-align:top">${escHtml(e.name)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #eef1f5;font-size:13px;color:#475569;vertical-align:top">
          ${escHtml(formatDetailText(e.detail))}
          <div style="color:#94a3b8;font-size:12px;margin-top:3px">${escHtml(e.reason || '')}</div>
        </td>
        <td style="padding:10px 12px;border-bottom:1px solid #eef1f5;font-size:14px;text-align:center;white-space:nowrap;vertical-align:top">${escHtml(e.from)} <span style="color:#94a3b8">→</span> <b style="color:#16a34a">${escHtml(e.to)}</b></td>
      </tr>`,
    )
    .join('');
  return `<!DOCTYPE html><html><body style="margin:0;padding:20px;background:#f6f8fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif">
    <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:14px;padding:24px;border:1px solid #e8edf3">
      <h2 style="margin:0 0 6px;font-size:18px;color:#0f172a">📊 量化信号变化</h2>
      <p style="margin:0 0 18px;font-size:13px;color:#64748b">共 ${events.length} 条信号发生切换 · ${escHtml(events[0]?.at ?? '')}</p>
      <table style="width:100%;border-collapse:collapse">
        <thead><tr style="background:#f1f5f9">
          <th style="padding:9px 12px;text-align:left;font-size:12px;color:#64748b;font-weight:600">规则</th>
          <th style="padding:9px 12px;text-align:left;font-size:12px;color:#64748b;font-weight:600">数据 / 命中原因</th>
          <th style="padding:9px 12px;text-align:center;font-size:12px;color:#64748b;font-weight:600">信号</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="margin:18px 0 0;font-size:12px;color:#94a3b8">Quant Signal Monitor · 自动通知</p>
    </div>
  </body></html>`;
}
