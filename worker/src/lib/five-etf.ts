// 五腿组合的 I/O 编排层（架构方案 Phase 4）。
// 这里只做「取数 → 调纯决策 → 落状态/发通知 → 组装返回」；所有决策逻辑在
// @quant/core 的 strategy/five-etf.ts，取数在 data/，发送在 notify/。
// 纯决策函数仍从本文件再导出，保证既有调用方（对拍脚本、worker 入口）不变。
import { refreshAndGet } from './csindex';
import { sendFiveEtfEmail, NotifyEnv } from './notify';
import {
  // 时间
  monthOf, addMonth, monthDiff, chinaDateStr, dateDiffDays,
  // 数据基座（取数 + 持久化）
  fetchQuotes, fetchTencentPERef, probeTencent,
  readPortfolio, readState, writePortfolio, writeState,
  writeLatest, writeLastReview, appendHistory, saveQuotesSnapshot,
  getFiveEtfView as readView, validatePortfolio, savePortfolio,
  // 通知（统一 outbox + HTML 模板）
  queueOnce, flushOutbox, MAIL_PENDING, MAIL_SENT,
  renderFiveEtfEmail, renderNoticeEmail,
  // 纯决策层常量与函数
  DEFAULT_PORTFOLIO, BAND_NAMES, TARGETS, LEG_ORDER, LEG_INFO,
  MIN_TOTAL_FOR_DEPLOY, PREM_BUY, PREM_LIMIT, LOT, PENDING_ALERT_MONTHS, COOLDOWN_MONTHS,
  BUF_LO, BUF_HI,
  buildDecision, classifyPE, calcOrders, formatEmail,
  type Band, type FiveEtfPortfolio, type FiveEtfResult, type Order,
  type QuoteSnapshot, type Leg, type RuntimeState, type PEItem,
} from '@quant/core';

// 纯决策函数与类型对外转发：对拍脚本、worker 入口与既有调用方仍从本文件取，路径不变。
export {
  buildDecision, calcOrders, classifyPE, formatEmail, monthDiff,
  DEFAULT_PORTFOLIO, BAND_NAMES, TARGETS, LEG_ORDER, LEG_INFO,
  validatePortfolio, savePortfolio,
};
export type { Band, FiveEtfPortfolio, FiveEtfResult, Order, QuoteSnapshot, Leg };

export interface FiveEtfEnv extends NotifyEnv {
  PE_HISTORY: KVNamespace;
  MONITOR_KV: KVNamespace;
  HEALTHCHECK_URL?: string;
}

const OUTBOX = { pending: MAIL_PENDING, sent: MAIL_SENT };

/**
 * 挂起的切换建议是否已作废：按数值判档已回到当前执行档，**且不在临界缓冲带**。
 * 缓冲带（9.90–10.00 / 13.00–13.10）按手册是「本月不动作，等下月再看」，不是「建议作废」。
 * 月检与日更两条路径必须共用这一判据：早先月检只看 changedBand，PE 落在 13.0–13.1 时
 * 会把它当成「候选档回到当前档」而清空挂起建议，与此同日更路径的缓冲带守卫互相矛盾，
 * 结果是 PE 在临界带反复时挂起建议被反复作废重建、「已挂 N 个月」永远攒不到 3 个月。
 */
function suggestionVoided(pe: number, activeBand: Band | null): boolean {
  if (!activeBand) return false;
  const inBuffer = (pe >= BUF_LO[0] && pe <= BUF_LO[1]) || (pe >= BUF_HI[0] && pe <= BUF_HI[1]);
  return !inBuffer && classifyPE(pe, activeBand).band === activeBand;
}

function peDateOf(item: PEItem): string {
  return /^\d{8}$/.test(item.d)
    ? `${item.d.slice(0, 4)}-${item.d.slice(4, 6)}-${item.d.slice(6, 8)}`
    : item.d.slice(0, 10);
}

/** 排一封五腿邮件进 outbox（同 eventKey 幂等）。html 为排版正文，text 为兜底。 */
function sendOrQueue(env: FiveEtfEnv, eventKey: string, subject: string, text: string, html?: string): Promise<void> {
  return queueOnce(env.MONITOR_KV, OUTBOX, eventKey, { subject, text, html });
}

/** 清空待发箱：成功才落 sent 标记。 */
function flushEmailOutbox(env: FiveEtfEnv): Promise<void> {
  return flushOutbox(env.MONITOR_KV, OUTBOX, (message) =>
    sendFiveEtfEmail(message.subject, message.text ?? '', env, message.html),
  );
}

async function markDataIssue(env: FiveEtfEnv, message: string): Promise<void> {
  const runtime = await readState(env.MONITOR_KV);
  if (!runtime.dataIssueOpen) {
    runtime.dataIssueOpen = true;
    await writeState(env.MONITOR_KV, runtime);
    await sendOrQueue(env, `data:${chinaDateStr()}`, '五腿组合｜数据不可用，本次不判断',
      `五腿策略本次没有生成买卖信号。\n${message}\n\n数据恢复后会在下一次 Worker 运行中重新检查并通知。`,
      renderNoticeEmail({
        title: '五腿组合｜数据不可用',
        badge: '本次不判断',
        head: '本次未生成买卖信号',
        explain: '行情或 PE 数据缺失/过旧，策略主动跳过本次判断，避免用错数据下单。数据恢复后会自动重新检查并通知你。',
        tone: 'warn',
        lines: [message],
      }));
  }
}

function dataErrorResult(message: string, quote: QuoteSnapshot | null, pe: number | null, peDate: string | null): FiveEtfResult {
  return {
    status: 'data_error', updatedAt: new Date().toISOString(), quoteDate: quote?.asOf ?? null,
    peDate, pe, candidateBand: null, activeBand: null, bandName: '数据异常', bandReason: message,
    targetWeights: {}, currentWeights: {}, totalValue: 0, premium: null, mode: null,
    orders: [], notes: [], error: message,
  };
}

export async function runFiveEtf(env: FiveEtfEnv): Promise<FiveEtfResult> {
  const kv = env.MONITOR_KV;
  await flushEmailOutbox(env);

  // ── 取数（PE 走中证增量序列；ETF 行情腾讯为主、东财兜底），失败即告警、不判断
  let history: PEItem[];
  let quote: QuoteSnapshot;
  try {
    history = await refreshAndGet(env.PE_HISTORY, '000300');
    if (!history.length) throw new Error('PE_HISTORY 中没有沪深300 PE 数据');
    quote = await fetchQuotes();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[five-etf] market data unavailable:', message);
    await markDataIssue(env, message);
    const failed = dataErrorResult(message, null, null, null);
    await writeLatest(kv, failed);
    await flushEmailOutbox(env);
    return failed;
  }

  const latestPE = history[history.length - 1];
  const peDate = peDateOf(latestPE);
  const currentDate = chinaDateStr();
  if (peDate > quote.asOf || dateDiffDays(quote.asOf, currentDate) > 7 || dateDiffDays(peDate, currentDate) > 7) {
    const message = `PE 日期 ${peDate}、ETF 行情日期 ${quote.asOf}；数据过旧或日期错位`;
    await markDataIssue(env, message);
    const stale = dataErrorResult(message, quote, latestPE.p, peDate);
    await writeLatest(kv, stale);
    await flushEmailOutbox(env);
    return stale;
  }

  const tencentRef = await fetchTencentPERef();
  await saveQuotesSnapshot(kv, quote, latestPE.p, peDate, tencentRef);

  const portfolio = await readPortfolio(kv);
  const runtime: RuntimeState = await readState(kv);

  // 数据恢复通知（故障状态标记只在这里翻转）
  if (runtime.dataIssueOpen) {
    runtime.dataIssueOpen = false;
    await writeState(kv, runtime);
    await sendOrQueue(env, `data-recovered:${quote.asOf}`, '五腿组合｜数据已恢复',
      `行情数据已恢复。PE 日期 ${peDate}（${latestPE.p.toFixed(2)}），ETF 行情日期 ${quote.asOf}。\n本邮件仅确认数据恢复，不代表买卖信号。`,
      renderNoticeEmail({
        title: '五腿组合｜数据已恢复',
        badge: '恢复正常',
        head: '数据已恢复，监控继续',
        explain: '本邮件仅确认数据恢复正常，不代表任何买卖信号。买卖结论以月检或偏离预警邮件为准。',
        tone: 'sell',
        lines: [
          `沪深300 PE-TTM ${latestPE.p.toFixed(2)}（PE 日期 ${peDate}）`,
          `ETF 行情日期 ${quote.asOf}`,
        ],
        peDate, quoteDate: quote.asOf,
      }));
  }

  // 待确认档位自愈：用户在页面把 activeBand 改成与建议一致 → 视为已确认
  if (runtime.pendingBand && portfolio.activeBand === runtime.pendingBand) {
    runtime.pendingBand = null;
    runtime.pendingSince = null;
    await writeState(kv, runtime);
  }

  // P2-7：首次运行自动初始化档位（PE 不在缓冲带时按数值判档，持仓缺失也写档位）
  if (!portfolio.activeBand) {
    const initial = classifyPE(latestPE.p, null);
    if (initial.band) {
      portfolio.activeBand = initial.band;
      await writePortfolio(kv, portfolio);
      await sendOrQueue(env, `initial:${peDate}`, '五腿组合｜策略初始化',
        `首次运行已按当前 PE 初始化执行档位。\n` +
        `中证指数 PE-TTM：${latestPE.p.toFixed(2)}（数据日期 ${peDate}）\n` +
        `判定档位：${BAND_NAMES[initial.band]}（${initial.reason}）\n` +
        `说明：首月无历史档位，未启用 9.90–10.00 / 13.00–13.10 缓冲带，按数值判档。\n` +
        `请到 /five-etf 页面录入实际持仓份额和现金；持仓录入前不会生成下单清单。`,
        renderNoticeEmail({
          title: '五腿组合｜策略初始化',
          badge: BAND_NAMES[initial.band],
          subtitle: `首次运行按当前 PE 定档 · PE 日期 ${peDate}`,
          head: `已初始化为「${BAND_NAMES[initial.band]}」`,
          explain: '首次运行没有历史档位，因此不启用 9.90–10.00 / 13.00–13.10 缓冲带，直接按 PE 数值定档。此后档位只在月检时评估变更。',
          tone: initial.band === 'B' ? 'buy' : initial.band === 'S' ? 'sell' : 'calm',
          lines: [
            `沪深300 PE-TTM ${latestPE.p.toFixed(2)}（数据日期 ${peDate}）`,
            `定档依据：${initial.reason}`,
            '下一步：到组合页面录入实际持仓份额；现金若已全部停在短融，现金填 0。录入前不会生成下单清单。',
          ],
          peDate, quoteDate: quote.asOf,
        }));
    }
  }

  const currentMonth = monthOf(peDate);
  if (!runtime.lastReviewMonth) {
    runtime.lastReviewMonth = addMonth(currentMonth, -1);
    await writeState(kv, runtime);
  }

  let result: FiveEtfResult;
  const candidateReview = addMonth(runtime.lastReviewMonth, 1);
  const latestPEMonth = monthOf(peDate);
  if (portfolio.activeBand && latestPEMonth > candidateReview) {
    // 月检：下月 PE 已出现，用上月最后一个 PE 完成上月判断
    const monthlyPE = history
      .filter((item) => monthOf(peDateOf(item)) === candidateReview)
      .at(-1);
    if (!monthlyPE) {
      const message = `PE_HISTORY 中找不到 ${candidateReview} 月末 PE，月检暂缓`;
      console.log(`[five-etf] ${message}`);
      const snapshotView = buildDecision(portfolio, quote, latestPE.p, peDate, currentMonth, true).result;
      await writeLatest(kv, snapshotView);
      await flushEmailOutbox(env);
      return snapshotView;
    }
    const monthlyPEDate = peDateOf(monthlyPE);
    const decision = buildDecision(portfolio, quote, monthlyPE.p, monthlyPEDate, candidateReview);
    result = decision.result;
    result.reviewMonth = candidateReview;
    runtime.lastReviewMonth = candidateReview;

    // P1-13：lastSwitch 只记录「真的换了档」，不在这里写。
    // decision.post.lastSwitch 是「假设你照清单成交了」的投影（与 five_leg.py 的 _post 同义），
    // 自动落盘会把没执行的建议当成交，白占 6 个月冷却、往后半年不再重提。
    // 写入时机交给确认通道：页面「确认已按建议成交」或用户直接改 activeBand（Pages PUT）。
    // 未确认 → lastSwitch 保持不变 → cooldown 不成立 → 每月月检继续重提。
    const latestPortfolio = await readPortfolio(kv);
    latestPortfolio.lastRebalance = decision.post.lastRebalance;
    latestPortfolio.spxGapSince = decision.post.spxGapSince;
    await writePortfolio(kv, latestPortfolio);

    // N1②：候选档回到当前档（PE 反转、建议真正作废）→ 清空挂起状态。
    // 缓冲带不算作废，判据与日更路径共用 suggestionVoided()。
    if (runtime.pendingBand && suggestionVoided(monthlyPE.p, portfolio.activeBand)) {
      runtime.pendingBand = null;
      runtime.pendingSince = null;
    }

    // 建议挂起提示：让用户知道这条建议挂了多久、以及不确认不会占用冷却
    if (runtime.pendingBand && runtime.pendingSince) {
      const hung = monthDiff(runtime.pendingSince, candidateReview) ?? 0;
      if (hung > 0) {
        result.notes.push(
          `「${BAND_NAMES[runtime.pendingBand]}」切换建议已挂 ${hung} 个月未确认成交；未确认期间不计入 ${COOLDOWN_MONTHS} 个月冷却，月检会继续重提`,
        );
      }
    }

    if (decision.changedBand && !decision.blocked && result.mode === 'switch') {
      // N1①：pendingSince 只在「新的挂起建议」出现时置位（首月）；同一条建议每月重提时不刷新，
      // 否则每月重提都会把挂起月数归零，PENDING_ALERT_MONTHS 永远达不到、挂起提示恒显「已挂 1 个月」。
      if (runtime.pendingBand !== result.activeBand || !runtime.pendingSince) {
        runtime.pendingSince = candidateReview;
      }
      runtime.pendingBand = result.activeBand;
    }
    await writeState(kv, runtime);
    await writeLastReview(kv, result); // P1-4：月检清单不被次日覆盖
    await appendHistory(kv, result);

    const shouldEmail = decision.changedBand || decision.blocked || !!result.mode || result.notes.some((note) => note.includes('513500'));
    if (shouldEmail) {
      await sendOrQueue(env, `monthly:${candidateReview}`, `五腿组合｜${candidateReview} 月检｜${result.bandName}`,
        formatEmail(result, candidateReview), renderFiveEtfEmail(result, candidateReview, 'review'));
    }
  } else {
    // 日常：仅展示 + 非月末单腿偏离例外（pendingBand 待确认期间抑制，但挂太久要恢复提醒）
    const displayDecision = buildDecision(portfolio, quote, latestPE.p, peDate, currentMonth, true);
    const display = displayDecision.result;
    result = display;

    // P1-14：缺口计时在日更也要落盘。否则缺口若在月中出现，起算点要等到下次月检才写，
    // 最多晚一个月，期间「已停 N 个月」文案与停放档位都按 0 月算。
    // 只 patch spxGapSince 这一个字段，且重读 KV 再写，避免覆盖用户刚改的份额/现金/档位。
    if (displayDecision.post.spxGapSince !== portfolio.spxGapSince) {
      const fresh = await readPortfolio(kv);
      fresh.spxGapSince = displayDecision.post.spxGapSince;
      await writePortfolio(kv, fresh);
      portfolio.spxGapSince = displayDecision.post.spxGapSince;
    }

    // N1②（日更兜底）：PE 反转、按数值判档已回到当前档且不在缓冲带 → 挂起的切换建议作废。
    // 月检要到下月 PE 出现才审核上月，期间的日常运行靠这里及时清空，避免残留建议
    // 在「挂 ≥3 个月」后恢复偏离预警时给出已经过时的文案。判据与月检共用 suggestionVoided()。
    if (runtime.pendingBand && suggestionVoided(latestPE.p, portfolio.activeBand)) {
      runtime.pendingBand = null;
      runtime.pendingSince = null;
      await writeState(kv, runtime);
    }

    const pendingMonths = runtime.pendingSince ? monthDiff(runtime.pendingSince, currentMonth) : null;
    const pendingStale = pendingMonths !== null && pendingMonths >= PENDING_ALERT_MONTHS;
    if (portfolio.activeBand && (!runtime.pendingBand || pendingStale)) {
      const emergency = buildDecision(portfolio, quote, latestPE.p, peDate, currentMonth, true);
      const deviated = Object.keys(emergency.result.targetWeights).filter((leg) =>
        Math.abs((emergency.result.currentWeights[leg as Leg] ?? 0) - (emergency.result.targetWeights[leg as Leg] ?? 0)) >= 0.10,
      );
      if (emergency.result.totalValue >= MIN_TOTAL_FOR_DEPLOY && deviated.length > 0 && emergency.result.mode === 'emergency') {
        result = emergency.result;
        if (pendingStale) {
          result.notes.push(
            `切换建议已挂 ${pendingMonths} 个月未确认（≥ ${PENDING_ALERT_MONTHS} 个月），恢复非月末偏离预警；账户仍按「${BAND_NAMES[portfolio.activeBand]}」执行`,
          );
        }
        const signature = deviated.sort().join(',');
        if (signature !== runtime.lastEmergencySignature) {
          await sendOrQueue(env, `emergency:${quote.asOf}:${signature}`, '五腿组合｜非月末单腿偏离预警',
            formatEmail(result, currentMonth), renderFiveEtfEmail(result, currentMonth, 'emergency'));
        }
        runtime.lastEmergencySignature = signature;
        await writeState(kv, runtime);
      } else if (runtime.lastEmergencySignature) {
        runtime.lastEmergencySignature = null;
        await writeState(kv, runtime);
      }
    }
  }

  result.updatedAt = new Date().toISOString();
  await writeLatest(kv, result);

  // 建仓期间周五检查标普溢价：有缺口且溢价档位变化才发信
  if (portfolio.activeBand && quote.asOf && new Date(`${quote.asOf}T00:00:00Z`).getUTCDay() === 5) {
    const spxTarget = (result.targetWeights.SPX ?? 0) * result.totalValue;
    const spxCurrent = (result.currentWeights.SPX ?? 0) * result.totalValue;
    const hasGap = spxTarget - spxCurrent >= quote.prices.SPX * LOT;
    if (!hasGap) {
      if (runtime.lastPremiumClass) {
        runtime.lastPremiumClass = null;
        await writeState(kv, runtime);
      }
    } else if (result.premium != null) {
      const premiumClass = result.premium <= PREM_BUY ? 'direct'
        : result.premium <= PREM_LIMIT ? 'limited' : 'blocked';
      if (premiumClass !== runtime.lastPremiumClass) {
        const premPct = (result.premium * 100).toFixed(2);
        const gapAmount = Math.round(spxTarget - spxCurrent);
        const advice = premiumClass === 'direct' ? '≤2%：可按策略补足标普腿。'
          : premiumClass === 'limited' ? '2–4%：场内单次限额为缺口 1/3；场外仅在恢复申购时考虑。'
            : '>4%：不买，缺口资金按等待时长停放短融/国债。';
        await sendOrQueue(env, `premium:${quote.asOf}:${premiumClass}`, `标普溢价检查｜${premPct}%`,
          `513500 溢价 ${premPct}%（行情 ${quote.asOf}），缺口约 ${gapAmount} 元。\n${advice}`,
          renderNoticeEmail({
            title: '标普 500 溢价检查',
            badge: `${premPct}%`,
            subtitle: `建仓期每周五检查 · 行情 ${quote.asOf}`,
            head: premiumClass === 'direct' ? '溢价已回落，可以补标普'
              : premiumClass === 'limited' ? '溢价偏高，只能限额补'
                : '溢价过高，本月不买标普',
            explain: advice,
            tone: premiumClass === 'direct' ? 'buy' : premiumClass === 'limited' ? 'warn' : 'calm',
            lines: [
              `513500 场内溢价 ${premPct}%（相对 IOPV）`,
              `标普腿缺口约 ¥${gapAmount.toLocaleString('en-US')}`,
              '缺口资金停放规则：0–3 个月停短融 511360；满 3 个月转十年国债 511260 并一直停着（不做二次替代，每年 12 月重评）；每段都按一手金额降级——不足一手国债改停短融，不足一手短融则留现金。',
            ],
            peDate: result.peDate, quoteDate: quote.asOf,
          }));
        runtime.lastPremiumClass = premiumClass;
        await writeState(kv, runtime);
      }
    }
  }
  await flushEmailOutbox(env);
  return result;
}

/** 页面读视图（Pages 与本模块共用同一存储层实现）。 */
export const getFiveEtfView = readView;

/** 探活（腾讯接口）——实现已迁至 data/sources/quotes。 */
export { probeTencent };
