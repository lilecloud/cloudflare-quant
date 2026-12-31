// 邮件模板：只做「数据 → 排版」，不发信（发信见 notify/send.ts）。
// 排版原语在 notify/layout.ts；本文件只负责业务语义（结论怎么下、颜色给谁、列怎么摆）。
import { formatDetailText } from './send';
import { RULES } from '../rules';
import { LEG_INFO, LEG_ORDER } from '../instruments';
import type { Band, Leg } from '../types';
import type { FiveEtfResult } from '../strategy/five-etf';
import {
  C, bulletList, callout, dataTable, deviationBar, emailFooter, emailShell,
  esc, headline, money, numStyle, pct, pill, sectionTitle, statGrid, beijingTime, type Tone,
} from './layout';

const SITE = 'https://quant-el2.pages.dev';

// ---------------------------------------------------------------- 信号监控

export interface SignalEvent {
  at: string;
  name: string;
  value: number;
  from: string;
  to: string;
  detail?: Record<string, number | null>;
  reason?: string;
  ruleId?: string;
  indicator?: string;
}

const SIGNAL_TONE: Record<string, Tone> = { BUY: 'buy', SELL: 'sell', HOLD: 'calm', ERROR: 'warn' };
const SIGNAL_TEXT: Record<string, string> = { BUY: '买入', SELL: '卖出', HOLD: '持有', ERROR: '异常' };

function signalLabel(s: string): string { return SIGNAL_TEXT[s] ?? s; }

export function signalSubject(events: SignalEvent[]): string {
  return `【量化信号】${events.length} 个信号变化`;
}

/** 阈值区间文案：让人一眼看出「现在离买卖线还有多远」。 */
function thresholdText(e: SignalEvent): string {
  const rule = RULES.find((r) => r.id === e.ruleId || r.indicator === e.indicator);
  if (!rule) return '';
  const hi = rule.direction === 'high';
  return hi
    ? `买入线 ≥ ${rule.buyThreshold} · 卖出线 ≤ ${rule.sellThreshold}`
    : `买入线 ≤ ${rule.buyThreshold} · 卖出线 ≥ ${rule.sellThreshold}`;
}

export function renderSignalEmail(events: SignalEvent[]): string {
  // 按「切换后的信号」分组计数，标题必须与下方卡片一致，不能只报买入数
  const counts = new Map<string, number>();
  for (const e of events) counts.set(e.to, (counts.get(e.to) ?? 0) + 1);
  const order = ['BUY', 'SELL', 'HOLD', 'ERROR'];
  const leadText = order.filter((s) => counts.has(s))
    .map((s) => `${counts.get(s)} 条转${signalLabel(s)}`).join(' · ');
  const lead: Tone = counts.size === 1 ? (SIGNAL_TONE[[...counts.keys()][0]] ?? 'info') : 'info';

  const cards = events.map((e) => {
    const tone = SIGNAL_TONE[e.to] ?? 'calm';
    const th = thresholdText(e);
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.line};border-radius:12px;margin:0 0 12px">
      <tr><td style="padding:14px 16px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
          <td style="font-size:14px;font-weight:700;color:${C.ink};line-height:1.45">${esc(e.name)}</td>
          <td align="right" style="white-space:nowrap;padding-left:10px">
            <span style="color:${C.faint};font-size:12px">${esc(signalLabel(e.from))}</span>
            <span style="color:${C.faint};font-size:12px"> → </span>
            ${pill(signalLabel(e.to), tone, true)}
          </td>
        </tr></table>
        <div style="margin-top:10px;font-size:24px;font-weight:800;color:${C.ink};${numStyle};text-align:left">${esc(e.value)}</div>
        ${th ? `<div style="font-size:11px;color:${C.faint};margin-top:3px">${esc(th)}</div>` : ''}
        <div style="font-size:12px;color:${C.sub};margin-top:9px;line-height:1.7">${esc(formatDetailText(e.detail))}</div>
        ${e.reason ? `<div style="font-size:12px;color:${C.sub};margin-top:5px;line-height:1.7;padding-top:7px;border-top:1px dashed ${C.line}">${esc(e.reason)}</div>` : ''}
      </td></tr>
    </table>`;
  }).join('');

  return emailShell({
    title: '量化信号变化',
    badge: `${events.length} 条`,
    subtitle: `监控规则触发信号切换 · ${beijingTime(events[0]?.at)}（北京时间）`,
    body: headline(leadText, '下列规则的当前值已越过买入或卖出阈值。信号只提示方向，不代表自动下单。', lead)
      + cards,
    footer: emailFooter({ at: events[0]?.at, link: `${SITE}/monitor`, linkText: '打开信号监控页面' }),
  });
}

// ---------------------------------------------------------------- 五腿组合

const BAND_TONE: Record<Band, Tone> = { B: 'buy', N: 'calm', S: 'sell' };
const MODE_TEXT: Record<string, string> = {
  switch: '档位切换',
  rebalance: '季末权重带再平衡',
  emergency: '非月末单腿偏离例外',
};

/** 无清单时，给一句「为什么这次不动」的具体原因，而不是笼统的「本次没有可执行清单」。 */
function idleReason(r: FiveEtfResult): string {
  if (r.status === 'needs_setup') return '持仓尚未录入，先在页面填写实际份额后才会生成清单。';
  if (r.status === 'data_error') return r.error || '数据异常，本次不做判断。';
  const hit = (kw: string) => r.notes.find((n) => n.includes(kw));
  return hit('最小交易额') || hit('< 6 万') || hit('权重带未触发') || hit('冷却')
    || r.bandReason || '档位与权重均在容许范围内。';
}

/** 标普溢价档位的可执行结论。>4% 用中性灰而非绿色——「不买」是停作，不是好消息。 */
function premiumVerdict(p: number): { tone: Tone; text: string } {
  if (p <= 0.02) return { tone: 'buy', text: '溢价 ≤2%，可按策略直接补足标普腿。' };
  if (p <= 0.04) return { tone: 'warn', text: '溢价 2–4%，场内单次限额为缺口的 1/3，分批补。' };
  return { tone: 'calm', text: '溢价 >4%，本月不买标普；缺口资金按等待时长停放短融或国债，等溢价回落再补。' };
}

/**
 * 五腿组合邮件（月检 / 非月末偏离预警共用）。
 * 结构：结论 → 关键指标 → 下单清单 → 持仓与目标对照 → 说明 → 页脚。
 */
export function renderFiveEtfEmail(
  result: FiveEtfResult,
  reviewMonth: string,
  kind: 'review' | 'emergency' = 'review',
): string {
  const hasOrders = result.orders.length > 0;
  const band = result.activeBand;
  const bandTone: Tone = band ? BAND_TONE[band] : 'calm';
  const modeText = result.mode ? (MODE_TEXT[result.mode] ?? result.mode) : null;

  const lead = hasOrders
    ? headline(
        `建议执行 ${result.orders.length} 笔调仓`,
        `${modeText ? `触发原因：${modeText}。` : ''}当前执行「${result.bandName}」。清单只是建议，需你自己在券商下单。`,
        'info',
      )
    : headline('本次无需操作', idleReason(result), 'calm');

  const prem = result.premium;
  const stats = statGrid([
    { label: '沪深300 PE-TTM', value: result.pe == null ? '—' : result.pe.toFixed(2), note: `PE 日期 ${result.peDate ?? '—'}` },
    { label: '当前执行档位', value: result.bandName, tone: bandTone, note: band ? `${band} 档` : undefined },
    { label: '组合总市值', value: `¥${money(result.totalValue)}`, note: `行情 ${result.quoteDate ?? '—'}` },
    {
      label: '513500 溢价',
      value: prem == null ? '无法判断' : pct(prem, 2),
      tone: prem == null ? 'warn' : prem <= 0.02 ? 'buy' : prem <= 0.04 ? 'warn' : 'calm',
      note: prem == null ? '行情源缺 IOPV，按不买处理' : prem <= 0.02 ? '可直接买' : prem <= 0.04 ? '限额买' : '本月不买',
    },
  ]);

  // 下单清单
  const orderRows = result.orders.map((o) => [
    pill(o.side, o.side === '买入' ? 'buy' : 'sell', true),
    `<b>${esc(o.name)}</b><div style="color:${C.faint};font-size:11px;margin-top:2px">${esc(o.code)}</div>`,
    `<span style="${numStyle}">${o.shares.toLocaleString('en-US')}</span>`,
    `<span style="${numStyle}">¥${money(o.amount)}</span>`,
    `<span style="${numStyle};color:${C.sub}">${o.price.toFixed(3)}</span>`,
  ]);
  // 下单清单：无清单时整节省略（结论区已说明原因），邮件更短
  const ordersBlock = hasOrders
    ? sectionTitle('下单清单', '仅建议，不自动下单')
      + dataTable(
        [
          { label: '方向', align: 'center', width: '58px' },
          { label: '标的' },
          { label: '份数', align: 'right' },
          { label: '约金额', align: 'right' },
          { label: '参考价', align: 'right', hideOnSmall: true },
        ],
        orderRows,
      )
    : '';

  // 持仓与目标对照
  // 现金＝场内短融 511360 + 券商余额理财（cash 只进总市值分母、没有独立一行），
  // 用「Σ权重 < 1 的缺口」把现金并进 PARK 行，跟页面口径保持一致，六行占比才凑得满 100%。
  const impliedCash = Math.max(
    0,
    1 - LEG_ORDER.reduce((sum, leg) => sum + (result.currentWeights[leg] ?? 0), 0),
  );
  const weightRows = LEG_ORDER.map((leg) => {
    const cur = result.currentWeights[leg] ?? 0;
    const tgt = result.targetWeights[leg];
    const info = LEG_INFO[leg];
    const mv = cur * result.totalValue;
    if (tgt == null) {
      // PARK 行：现金池（短融＋余额理财），目标恒 0%——这笔钱会按买入优先级逐步投出去
      const cashW = cur + impliedCash;
      return [
        `<b>现金</b><div style="color:${C.faint};font-size:11px;margin-top:2px">${esc(info.code)} 短融 ＋ 余额理财</div>`,
        `<span style="${numStyle}">¥${money(cashW * result.totalValue)}</span>`,
        `<span style="${numStyle}">${pct(cashW)}</span>`,
        `<span style="${numStyle};color:${C.sub}">0%</span>`,
        `<span style="color:${C.faint}">待投出</span>`,
      ];
    }
    const devPp = Math.abs(cur - tgt) * 100;
    const over = devPp >= 10;
    return [
      `<b>${esc(info.name)}</b><div style="color:${C.faint};font-size:11px;margin-top:2px">${esc(info.code)}</div>`,
      `<span style="${numStyle}">¥${money(mv)}</span>`,
      `<span style="${numStyle}">${pct(cur)}</span>`,
      `<span style="${numStyle};color:${C.sub}">${pct(tgt, 0)}</span>`,
      `<span style="${numStyle};color:${over ? C.buy : C.sub};font-weight:${over ? 700 : 400}">${devPp.toFixed(1)}pp</span>${deviationBar(devPp, over)}`,
    ];
  });
  const weightsBlock = sectionTitle('持仓与目标对照', '偏离 ≥10pp 标红')
    + dataTable(
      [
        { label: '标的' },
        { label: '市值', align: 'right', hideOnSmall: true },
        { label: '当前', align: 'right' },
        { label: '目标', align: 'right' },
        { label: '偏离', align: 'right', width: '78px' },
      ],
      weightRows,
    );

  const premBlock = prem != null
    ? callout('标普 500（513500）溢价处理', premiumVerdict(prem).text, premiumVerdict(prem).tone)
    : callout('标普 500（513500）溢价无法判断', '行情源未返回 IOPV，按「溢价 >4%」处理，本月不买标普。', 'warn');

  const notesBlock = result.notes.length
    ? sectionTitle('判定说明') + bulletList(result.notes)
    : '';

  return emailShell({
    title: kind === 'review' ? `五腿组合月检 · ${reviewMonth}` : '五腿组合偏离预警',
    badge: result.bandName,
    subtitle: kind === 'review'
      ? `按上月最后一个 PE 完成 ${reviewMonth} 月度判断`
      : `非月末单腿偏离例外检查 · 行情 ${result.quoteDate ?? '—'}`,
    body: lead + stats + ordersBlock + weightsBlock + premBlock + notesBlock,
    footer: emailFooter({ peDate: result.peDate, quoteDate: result.quoteDate, at: result.updatedAt, link: `${SITE}/five-etf` }),
  });
}

// ---------------------------------------------------------------- 通知类（初始化 / 数据异常 / 恢复 / 溢价）

/** 通用通知邮件：一句结论 + 若干说明行。用于不需要清单的场景。 */
export function renderNoticeEmail(opts: {
  title: string;
  badge?: string;
  subtitle?: string;
  head: string;
  explain: string;
  tone: Tone;
  lines?: string[];
  peDate?: string | null;
  quoteDate?: string | null;
  at?: string;
}): string {
  return emailShell({
    title: opts.title,
    badge: opts.badge,
    subtitle: opts.subtitle,
    body: headline(opts.head, opts.explain, opts.tone)
      + (opts.lines?.length ? sectionTitle('详情') + bulletList(opts.lines) : ''),
    footer: emailFooter({ peDate: opts.peDate, quoteDate: opts.quoteDate, at: opts.at, link: `${SITE}/five-etf` }),
  });
}
