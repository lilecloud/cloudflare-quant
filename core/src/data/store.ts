// 统一存储层：所有日频序列与 JSON 状态都只经由本文件读写 KV。
// 硬约束（架构方案 C1）：一个 key 只有一个写者；读写形状保持历史既有格式，不做无声迁移。
//
// 两类存储：
// 1) 日频序列（pe:<code> / close:<code> / ty:10y）：按日期去重升序、增量刷新、只在变长时落盘；
// 2) JSON 文档（results / five_etf:* 等）：带 fallback 的安全解析 + 可选 TTL。

export interface Dated {
  d: string; // yyyyMMdd 或 yyyy-MM-dd，按字符串升序即时间序
}

/** 读日频序列；key 不存在或解析失败返回空数组。 */
export async function loadSeries<T extends Dated>(kv: KVNamespace, key: string): Promise<T[]> {
  const raw = await kv.get(key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** 写日频序列（全量覆盖，唯一写者语义）。 */
export async function saveSeries<T extends Dated>(kv: KVNamespace, key: string, items: T[]): Promise<void> {
  await kv.put(key, JSON.stringify(items));
}

/** 合并两段序列：同日期后来者覆盖，结果按 d 升序。 */
export function mergeSeries<T extends Dated>(existing: T[], incoming: T[]): T[] {
  const map = new Map<string, T>();
  for (const item of existing) map.set(item.d, item);
  for (const item of incoming) map.set(item.d, item);
  return Array.from(map.values()).sort((a, b) => a.d.localeCompare(b.d));
}

/**
 * 增量刷新：读已有 → 拉增量（fetchIncoming 可据 existing 决定全量/续拉）→ 合并 → 变长才落盘。
 * 首次（key 空）由 fetchIncoming 自行判断走全量拉取。
 */
export async function refreshSeries<T extends Dated>(
  kv: KVNamespace,
  key: string,
  fetchIncoming: (existing: T[]) => Promise<T[]>,
): Promise<T[]> {
  const existing = await loadSeries<T>(kv, key);
  const incoming = await fetchIncoming(existing);
  const merged = mergeSeries(existing, incoming);
  if (merged.length > existing.length) {
    await saveSeries(kv, key, merged);
  }
  return merged;
}

/** 安全读 JSON 文档（解析失败回落 fallback）。 */
export async function readJson<T>(kv: KVNamespace, key: string, fallback: T): Promise<T> {
  const raw = await kv.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 写 JSON 文档；ttlSeconds 用于行情快照 / 已发邮件标记这类可过期数据。 */
export async function writeJson(
  kv: KVNamespace,
  key: string,
  value: unknown,
  options?: { ttlSeconds?: number },
): Promise<void> {
  await kv.put(
    key,
    JSON.stringify(value),
    options?.ttlSeconds ? { expirationTtl: options.ttlSeconds } : undefined,
  );
}
