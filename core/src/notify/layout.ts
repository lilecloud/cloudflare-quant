// 邮件排版底座：只做「结构 → HTML」，不含业务语义，不发信。
// 邮件客户端约束（126 / QQ / Gmail / Apple Mail / Outlook 都要能看）：
//   - 布局一律用 table，不用 flex / grid / position
//   - 样式一律内联，<style> 只放移动端微调（Outlook 忽略也不影响可读）
//   - 不引外部字体、不引图片，避免默认拦截外链后排版塌掉
//   - 显式声明 light color-scheme，避免深色模式自动反色把红绿语义弄反

export const C = {
  ink: '#0f172a',
  sub: '#475569',
  faint: '#94a3b8',
  line: '#e8edf3',
  page: '#eef2f7',
  card: '#ffffff',
  head: '#0f172a',
  buy: '#d92d20',
  buyBg: '#fef3f2',
  sell: '#067647',
  sellBg: '#ecfdf3',
  calm: '#475569',
  calmBg: '#f1f5f9',
  warn: '#b54708',
  warnBg: '#fffaeb',
  info: '#175cd3',
  infoBg: '#eff8ff',
} as const;

export type Tone = 'buy' | 'sell' | 'calm' | 'warn' | 'info';

const TONE: Record<Tone, { fg: string; bg: string }> = {
  buy: { fg: C.buy, bg: C.buyBg },
  sell: { fg: C.sell, bg: C.sellBg },
  calm: { fg: C.calm, bg: C.calmBg },
  warn: { fg: C.warn, bg: C.warnBg },
  info: { fg: C.info, bg: C.infoBg },
};

export function toneFg(t: Tone): string { return TONE[t].fg; }
export function toneBg(t: Tone): string { return TONE[t].bg; }

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ESC[c] ?? c);
}

const FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif`;
const NUM = `'SF Mono',SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace`;

/** 数字列统一样式：等宽 + 右对齐，金额位数对齐后好比对。 */
export const numStyle = `font-family:${NUM};font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap`;

export function money(v: number): string {
  return Math.round(v).toLocaleString('en-US');
}
export function pct(v: number | null | undefined, digits = 1): string {
  return v == null ? '—' : `${(v * 100).toFixed(digits)}%`;
}

/** ISO 时间 → 北京可读时间（邮件里不出现 UTC，避免用户误读）。 */
export function beijingTime(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d).replace(/\//g, '-');
}

/** 小徽标（档位 / 方向 / 状态）。 */
export function pill(text: string, tone: Tone, small = false): string {
  const t = TONE[tone];
  return `<span style="display:inline-block;padding:${small ? '2px 7px' : '4px 10px'};border-radius:999px;background:${t.bg};color:${t.fg};font-size:${small ? 11 : 12}px;font-weight:700;letter-spacing:.2px;white-space:nowrap">${esc(text)}</span>`;
}

/** 整封外壳：深色标题条 + 白卡正文 + 页脚。 */
export function emailShell(opts: {
  title: string;
  subtitle?: string;
  badge?: string;
  body: string;
  footer?: string;
}): string {
  const { title, subtitle, badge, body, footer } = opts;
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="zh-CN"><head>
<meta http-equiv="Content-Type" content="text/html; charset=utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
<title>${esc(title)}</title>
<style>
  body{margin:0;padding:0;-webkit-text-size-adjust:100%}
  table{border-collapse:collapse}
  img{border:0;line-height:100%}
  @media only screen and (max-width:520px){
    .wrap{width:100% !important}
    .pad{padding-left:14px !important;padding-right:14px !important}
    .stack{display:block !important;width:100% !important;box-sizing:border-box !important}
    .hstack{display:block !important;width:100% !important;text-align:left !important;padding-left:0 !important;padding-top:6px !important}
    .tight{padding:7px 6px !important;font-size:12px !important;white-space:normal !important}
    .h1{font-size:19px !important}
    .hide-sm{display:none !important}
    .num{font-size:12px !important}
  }
</style>
</head>
<body style="margin:0;padding:0;background:${C.page}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.page}">
<tr><td align="center" style="padding:22px 10px">
  <table role="presentation" class="wrap" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px;background:${C.card};border:1px solid ${C.line};border-radius:16px;overflow:hidden">
    <tr><td class="pad" style="background:${C.head};padding:20px 24px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td style="font-family:${FONT};color:#ffffff;font-size:16px;font-weight:700;line-height:1.4">${esc(title)}</td>
        <td align="right" class="hstack" style="font-family:${FONT};color:#cbd5e1;font-size:12px;white-space:nowrap;padding-left:12px">${badge ? esc(badge) : ''}</td>
      </tr></table>
      ${subtitle ? `<div style="font-family:${FONT};color:#94a3b8;font-size:12px;margin-top:6px;line-height:1.5">${esc(subtitle)}</div>` : ''}
    </td></tr>
    <tr><td class="pad" style="padding:22px 24px;font-family:${FONT};color:${C.ink}">${body}</td></tr>
    ${footer ? `<tr><td class="pad" style="padding:14px 24px 20px;border-top:1px solid ${C.line};background:#fbfcfe;font-family:${FONT};color:${C.faint};font-size:11px;line-height:1.7">${footer}</td></tr>` : ''}
  </table>
</td></tr></table>
</body></html>`;
}

/** 结论区：一句大字 + 一句解释。整封邮件最重要的部分，放最上面。 */
export function headline(text: string, explain: string, tone: Tone): string {
  const t = TONE[tone];
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${t.bg};border-radius:12px;margin:0 0 18px">
    <tr><td style="padding:16px 18px">
      <div style="font-size:21px;font-weight:800;color:${t.fg};line-height:1.35" class="h1">${esc(text)}</div>
      <div style="font-size:13px;color:${C.sub};margin-top:7px;line-height:1.65">${esc(explain)}</div>
    </td></tr>
  </table>`;
}

/** 小节标题。 */
export function sectionTitle(text: string, hint?: string): string {
  return `<div style="margin:22px 0 9px;font-size:13px;font-weight:700;color:${C.ink};letter-spacing:.2px">${esc(text)}${hint ? `<span style="font-weight:400;color:${C.faint};font-size:11px;margin-left:8px">${esc(hint)}</span>` : ''}</div>`;
}

/** 2 列指标卡（用 table 实现，Outlook 也不会散）。cells 传 [{label,value,note,tone}] */
export function statGrid(cells: Array<{ label: string; value: string; note?: string; tone?: Tone }>): string {
  const rows: string[] = [];
  for (let i = 0; i < cells.length; i += 2) {
    const pair = cells.slice(i, i + 2);
    rows.push(`<tr>${pair.map((c) => {
      const fg = c.tone ? TONE[c.tone].fg : C.ink;
      return `<td class="stack" width="50%" valign="top" style="padding:0 5px 10px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f8fafc;border:1px solid ${C.line};border-radius:10px">
          <tr><td style="padding:11px 13px">
            <div style="font-size:11px;color:${C.faint};letter-spacing:.3px">${esc(c.label)}</div>
            <div style="font-size:19px;font-weight:800;color:${fg};margin-top:4px;font-family:${NUM};line-height:1.2">${esc(c.value)}</div>
            ${c.note ? `<div style="font-size:11px;color:${C.sub};margin-top:4px;line-height:1.5">${esc(c.note)}</div>` : ''}
          </td></tr>
        </table>
      </td>`;
    }).join('')}${pair.length === 1 ? '<td class="stack" width="50%"></td>' : ''}</tr>`);
  }
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 -5px">${rows.join('')}</table>`;
}

/** 通用数据表。cols: 列定义；rows: 每列的 HTML 片段（调用方负责转义）。
 *  hideOnSmall: 窄屏隐藏该列（手机优先保留「当前 / 目标 / 偏离」这类决策列）。 */
export function dataTable(
  cols: Array<{ label: string; align?: 'left' | 'right' | 'center'; width?: string; hideOnSmall?: boolean }>,
  rows: string[][],
  opts?: { emptyText?: string },
): string {
  if (!rows.length) {
    return `<div style="padding:14px 16px;background:#f8fafc;border:1px dashed ${C.line};border-radius:10px;color:${C.sub};font-size:13px">${esc(opts?.emptyText ?? '无')}</div>`;
  }
  const head = cols.map((c) =>
    `<th class="tight${c.hideOnSmall ? ' hide-sm' : ''}" style="padding:9px 12px;text-align:${c.align ?? 'left'};font-size:11px;color:${C.sub};font-weight:700;background:#f1f5f9;border-bottom:1px solid ${C.line};white-space:nowrap${c.width ? `;width:${c.width}` : ''}">${esc(c.label)}</th>`,
  ).join('');
  const body = rows.map((cells, ri) =>
    `<tr>${cells.map((html, ci) =>
      `<td class="tight${cols[ci]?.hideOnSmall ? ' hide-sm' : ''}" valign="middle" style="padding:11px 12px;text-align:${cols[ci]?.align ?? 'left'};font-size:13px;color:${C.ink};border-bottom:1px solid ${ri === rows.length - 1 ? 'transparent' : C.line};line-height:1.5">${html}</td>`,
    ).join('')}</tr>`,
  ).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.line};border-radius:10px;overflow:hidden">
    <thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/** 偏离条：纯 table 实现的水平条，长度按 pp 相对刻度，超阈值换色。 */
export function deviationBar(devPp: number, overThreshold: boolean, scalePp = 20): string {
  const w = Math.max(2, Math.min(100, (devPp / scalePp) * 100));
  const fg = overThreshold ? C.buy : '#94a3b8';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:5px"><tr>
    <td style="background:#eef2f7;border-radius:3px;height:5px;line-height:5px;font-size:0">
      <table role="presentation" width="${w.toFixed(0)}%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td style="background:${fg};height:5px;line-height:5px;font-size:0;border-radius:3px">&nbsp;</td>
      </tr></table>
    </td></tr></table>`;
}

/** 提示块。 */
export function callout(title: string, text: string, tone: Tone): string {
  const t = TONE[tone];
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${t.bg};border-left:3px solid ${t.fg};border-radius:8px;margin:14px 0 0">
    <tr><td style="padding:12px 14px">
      <div style="font-size:12px;font-weight:700;color:${t.fg}">${esc(title)}</div>
      <div style="font-size:12px;color:${C.sub};margin-top:5px;line-height:1.7">${esc(text)}</div>
    </td></tr></table>`;
}

/** 要点列表。 */
export function bulletList(items: string[]): string {
  if (!items.length) return '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${items.map((s) =>
    `<tr><td width="14" valign="top" style="padding:5px 0;color:${C.faint};font-size:12px;line-height:1.7">•</td>
     <td valign="top" style="padding:5px 0;color:${C.sub};font-size:12px;line-height:1.7">${esc(s)}</td></tr>`,
  ).join('')}</table>`;
}

/** 页脚：数据口径 + 生成时间 + 入口 + 风险提示。 */
export function emailFooter(opts: { peDate?: string | null; quoteDate?: string | null; at?: string; link?: string; linkText?: string }): string {
  const parts: string[] = [];
  if (opts.peDate || opts.quoteDate) {
    parts.push(`数据口径：PE 日期 ${esc(opts.peDate ?? '—')} · ETF 行情日期 ${esc(opts.quoteDate ?? '—')}`);
  }
  parts.push(`生成时间：${esc(beijingTime(opts.at))}（北京时间）`);
  if (opts.link) {
    parts.push(`<a href="${esc(opts.link)}" style="color:#175cd3;text-decoration:none">${esc(opts.linkText ?? '打开组合页面')}</a>　·　本邮件由定时任务自动发出，不自动下单`);
  }
  parts.push('历史回测不代表未来收益；执行前请自行核对行情、持仓与交易限制。');
  return parts.join('<br />');
}
