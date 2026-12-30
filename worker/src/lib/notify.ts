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

/** 五腿组合邮件（纯文本）。返回是否发送成功，供 outbox 确认后落 sent 标记。 */
export async function sendFiveEtfEmail(subject: string, text: string, env: NotifyEnv): Promise<boolean> {
  return sendEmail({ subject, text }, env);
}
