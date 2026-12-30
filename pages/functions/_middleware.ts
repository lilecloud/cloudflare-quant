// 站点口令门：整站（静态页面 + /api/*）都要先过一次口令校验。
// 口令存在 Pages secret SITE_KEY；未配置时 fail-open（避免把自己锁在门外）。
// 通过后写 1 年有效的 HttpOnly cookie，之后浏览器无需再输。
// 脚本/自检可以带 `x-quant-key: <SITE_KEY>` 头直接过。

interface Env {
  SITE_KEY?: string;
}

const COOKIE = 'qk';
const ONE_YEAR = 31536000;

function readCookie(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === COOKIE) return part.slice(idx + 1).trim();
  }
  return null;
}

function loginPage(message = ''): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>需要口令</title>
<style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#0f1115;color:#e6e6e6}
  form{background:#171a21;padding:28px 24px;border-radius:14px;width:min(88vw,320px);
       box-shadow:0 10px 40px rgba(0,0,0,.45)}
  h1{font-size:16px;margin:0 0 16px;font-weight:600}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid #2c313c;
        background:#0f1115;color:#e6e6e6;font-size:15px}
  button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:9px;background:#2f6fed;
         color:#fff;font-size:15px;font-weight:600}
  p{color:#ff6b6b;font-size:13px;margin:10px 0 0;min-height:16px}
</style></head>
<body><form method="POST">
  <h1>输入访问口令</h1>
  <input name="k" type="password" autocomplete="current-password" autofocus placeholder="口令">
  <button type="submit">进入</button>
  <p>${message}</p>
</form></body></html>`;
  return new Response(html, {
    status: 401,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function pass(key: string, location = '/'): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      'set-cookie': `${COOKIE}=${encodeURIComponent(key)}; Path=/; Max-Age=${ONE_YEAR}; HttpOnly; Secure; SameSite=Lax`,
      'cache-control': 'no-store',
    },
  });
}

export const onRequest: PagesFunction<Env> = async (context) => {
  const key = context.env.SITE_KEY;
  if (!key) return context.next();

  const request = context.request;
  const url = new URL(request.url);

  // 1) 已经在 cookie / 请求头里带着口令
  if (readCookie(request.headers.get('cookie')) === key) return context.next();
  if (request.headers.get('x-quant-key') === key) return context.next();

  // 2) 用 ?k=... 进来（首次打开方便，处理完就把口令从地址栏去掉）
  const fromQuery = url.searchParams.get('k');
  if (fromQuery === key) {
    const clean = new URL(url);
    clean.searchParams.delete('k');
    return pass(key, clean.pathname + clean.search);
  }

  // 3) 登录框提交
  if (request.method === 'POST') {
    const form = await request.formData().catch(() => null);
    const submitted = form?.get('k');
    if (typeof submitted === 'string' && submitted === key) return pass(key, url.pathname);
    return loginPage('口令不对，再试一次。');
  }

  return loginPage();
};
