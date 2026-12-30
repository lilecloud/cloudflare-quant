// 信号监控 API 共享：结果/日志 KV key、JSON 响应与 CORS。
// 规则已代码内置（@quant/core 的 RULES），本文件不再转发规则或 RULES_KEY。
import { MONITOR_KEYS } from '@quant/core';

export const RESULTS_KEY = MONITOR_KEYS.results;
export const SIGNAL_LOG_KEY = MONITOR_KEYS.signalLog;

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export async function getJson<T>(kv: KVNamespace, key: string, fallback: T): Promise<T> {
  const raw = await kv.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', ...headers },
  });
}
