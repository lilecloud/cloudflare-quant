// 基于 Cloudflare Cache API 的短 TTL HTTP 缓存（原 worker/pages 两份完全相同的 cache.ts）。
// 仅缓存 ok 响应；缓存键为请求 URL。注意：带逐日变化参数的增量接口 URL 每天不同，
// 本缓存对其不命中属预期，增量由存储层游标驱动（架构方案 A8）。
export async function fetchCached(
  url: string,
  ttlSeconds: number,
  init?: RequestInit,
): Promise<Response> {
  const cache = caches.default;
  const req = new Request(url);
  const hit = await cache.match(req);
  if (hit) return hit;

  const res = await fetch(url, init);
  if (res.ok) {
    const cached = new Response(res.clone().body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    cached.headers.set('Cache-Control', `public, max-age=${ttlSeconds}`);
    cache.put(req, cached);
  }
  return res;
}
