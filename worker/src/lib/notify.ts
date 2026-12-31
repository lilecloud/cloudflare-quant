// worker 侧适配层：发送实现已迁至 @quant/core（notify/send + templates + signal）。
// 保留本文件路径，供对拍脚本按路径替换邮件桩（worker/test/parity/stubs/notify.mjs）。
import { sendEmail, sendAlertEmail as coreSendAlert, type NotifyEnv } from '@quant/core';

export type { NotifyEnv };

/** 信号监控汇总邮件（HTML）。 */
export async function sendAlertEmail(
  events: Parameters<typeof coreSendAlert>[0],
  env: NotifyEnv,
): Promise<void> {
  await coreSendAlert(events, env);
}

/** 五腿组合邮件：HTML 正文 + 纯文本兜底。返回是否发送成功，供 outbox 确认后落 sent 标记。
 *  参数顺序保持 (subject, text, env) 不变——对拍桩 worker/test/parity/stubs/notify.mjs 按此签名替换。 */
export async function sendFiveEtfEmail(
  subject: string,
  text: string,
  env: NotifyEnv,
  html?: string,
): Promise<boolean> {
  return sendEmail({ subject, text, html }, env);
}

/** 运维类通知（cron 异常 / 恢复）：走同一出口，不发 outbox，因为告警要尽快到达。 */
export async function sendOpsEmail(
  subject: string,
  text: string,
  env: NotifyEnv,
  html?: string,
): Promise<boolean> {
  return sendEmail({ subject, text, html }, env);
}
