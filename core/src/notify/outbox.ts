// 统一 outbox（架构方案 §6）：先落「待发」再发，发成功写「已发」标记并删待发。
// 好处：Worker 中途失败不丢消息；同一 eventKey 永不重复发送。
// 具体 key 前缀由调用方给（信号监控 / 五腿各自一段），本文件不关心业务。

export interface OutboxPrefixes {
  pending: string;
  sent: string;
}

export interface OutboxMessage {
  eventKey: string;
  subject: string;
  text?: string;
  html?: string;
  createdAt: string;
}

/** 已发标记保留 400 天（与行情快照同期），足以覆盖所有去重场景。 */
const SENT_TTL = 400 * 86400;

/** 排入待发队列：已发过或已在队列中则什么也不做（同 eventKey 幂等）。 */
export async function queueOnce(
  kv: KVNamespace,
  prefixes: OutboxPrefixes,
  eventKey: string,
  message: { subject: string; text?: string; html?: string },
): Promise<void> {
  const sentKey = `${prefixes.sent}${eventKey}`;
  const pendingKey = `${prefixes.pending}${eventKey}`;
  if (await kv.get(sentKey)) return;
  if (!(await kv.get(pendingKey))) {
    const payload: OutboxMessage = { eventKey, ...message, createdAt: new Date().toISOString() };
    await kv.put(pendingKey, JSON.stringify(payload));
  }
}

/** 清空待发队列（每次 Worker 运行调用）。send 返回 false 时保留待发，下次重试。 */
export async function flushOutbox(
  kv: KVNamespace,
  prefixes: OutboxPrefixes,
  send: (message: OutboxMessage) => Promise<boolean>,
): Promise<void> {
  const page = await kv.list({ prefix: prefixes.pending, limit: 20 });
  for (const key of page.keys) {
    const raw = await kv.get(key.name);
    if (!raw) continue;
    try {
      const message = JSON.parse(raw) as OutboxMessage;
      const ok = await send(message);
      if (ok) {
        await kv.put(`${prefixes.sent}${message.eventKey}`, '1', { expirationTtl: SENT_TTL });
        await kv.delete(key.name);
      }
    } catch (error) {
      console.error('[notify] outbox failed:', error);
    }
  }
}
