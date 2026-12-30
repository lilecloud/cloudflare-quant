// 桩：邮件直接记录到全局 __sentEmails，恒返回 true（送达成功）
export async function sendFiveEtfEmail(subject, text) {
  globalThis.__sentEmails.push({ subject, text });
  return true;
}

export async function sendAlertEmail() {}
