// 信号监控邮件：模板 + 发送的组合入口（业务侧只调 sendSignalEmail）。
import { sendEmail, type NotifyEnv } from './send';
import { renderSignalEmail, signalSubject, type SignalEvent } from './templates';

/** 发一封「量化信号变化」汇总邮件；无事件直接返回 true。 */
export async function sendAlertEmail(events: SignalEvent[], env: NotifyEnv): Promise<boolean> {
  if (!events.length) return true;
  return sendEmail({ subject: signalSubject(events), html: renderSignalEmail(events) }, env);
}
