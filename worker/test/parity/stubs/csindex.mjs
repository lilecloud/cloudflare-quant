// 桩：csindex.refreshAndGet 从全局 __peHistory 读 PE 序列（测试可控）
export async function refreshAndGet() {
  return globalThis.__peHistory ?? [];
}
