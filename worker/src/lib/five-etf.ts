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
  // 通知（统一 outbox）
  queueOnce, flushOutbox, MAIL_PENDING, MAIL_SENT,
  // 纯决策层常量与函数
  DEFAULT_PORTFOLIO, BAND_NAMES, TARGETS, LEG_ORDER, LEG_INFO,
  MIN_TOTAL_FOR_REBALANCE, PREM_BUY, PREM_LIMIT, LOT,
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

function peDateOf(item: PEItem): string {
  return /^\d{8}$/.test(item.d)
    ? `${item.d.slice(0, 4)}-${item.d.slice(4, 6)}-${item.d.slice(6, 8)}`
    : item.d.slice(0, 10);
}

/** 排一封五腿邮件进 outbox（同 eventKey 幂等）。 */
function sendOrQueue(env: FiveEtfEnv, eventKey: string, subject: string, text: string): Promise<void> {
  return queueOnce(env.MONITOR_KV, OUTBOX, eventKey, { subject, text });
}

/** 清空待发箱：成功才落 sent 标记。 */
function flushEmailOutbox(env: FiveEtfEnv): Promise<void> {
  return flushOutbox(env.MONITOR_KV, OUTBOX, (message) =>
    sendFiveEtfEmail(message.subject, message.text ?? '', env),
  );
}

async function markDataIssue(env: FiveEtfEnv, message: string): Promise<void> {
  const runtime = await readState(env.MONITOR_KV);
  if (!runtime.dataIssueOpen) {
    runtime.dataIssueOpen = true;
    await writeState(env.MONITOR_KV, runtime);
    await sendOrQueue(env, `data:${chinaDateStr()}`, '五腿组合｜数据不可用，本次不判断',
      `五腿策略本次没有生成买卖信号。\n${message}\n\n数据恢复后会在下一次 Worker 运行中重新检查并通知。`);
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
      `行情数据已恢复。PE 日期 ${peDate}（${latestPE.p.toFixed(2)}），ETF 行情日期 ${quote.asOf}。\n本邮件仅确认数据恢复，不代表买卖信号。`);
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
        `请到 /five-etf 页面录入实际持仓份额和现金；持仓录入前不会生成下单清单。`);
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

    // P0-4：状态回写（对齐 five_leg.py 的 post 契约）。只 patch 引擎维护的三个字段，
    // 重新读 KV 再写，避免覆盖用户刚在页面改过的份额/现金/档位。
    const latestPortfolio = await readPortfolio(kv);
    latestPortfolio.lastSwitch = decision.post.lastSwitch;
    latestPortfolio.lastRebalance = decision.post.lastRebalance;
    latestPortfolio.spxGapSince = decision.post.spxGapSince;
    await writePortfolio(kv, latestPortfolio);

    if (decision.changedBand && !decision.blocked && result.mode === 'switch') {
      runtime.pendingBand = result.activeBand;
      runtime.pendingSince = candidateReview;
    }
    await writeState(kv, runtime);
    await writeLastReview(kv, result); // P1-4：月检清单不被次日覆盖
    await appendHistory(kv, result);

    const shouldEmail = decision.changedBand || decision.blocked || !!result.mode || result.notes.some((note) => note.includes('513500'));
    if (shouldEmail) {
      await sendOrQueue(env, `monthly:${candidateReview}`, `五腿组合｜${candidateReview} 月检｜${result.bandName}`, formatEmail(result, candidateReview));
    }
  } else {
    // 日常：仅展示 + 非月末单腿偏离例外（pendingBand 待确认期间抑制）
    const display = buildDecision(portfolio, quote, latestPE.p, peDate, currentMonth, true).result;
    result = display;

    if (portfolio.activeBand && !runtime.pendingBand) {
      const emergency = buildDecision(portfolio, quote, latestPE.p, peDate, currentMonth, true);
      const deviated = Object.keys(emergency.result.targetWeights).filter((leg) =>
        Math.abs((emergency.result.currentWeights[leg as Leg] ?? 0) - (emergency.result.targetWeights[leg as Leg] ?? 0)) >= 0.10,
      );
      if (emergency.result.totalValue >= MIN_TOTAL_FOR_REBALANCE && deviated.length > 0 && emergency.result.mode) {
        result = emergency.result;
        const signature = deviated.sort().join(',');
        if (signature !== runtime.lastEmergencySignature) {
          await sendOrQueue(env, `emergency:${quote.asOf}:${signature}`, '五腿组合｜非月末单腿偏离预警', formatEmail(result, currentMonth));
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
        await sendOrQueue(env, `premium:${quote.asOf}:${premiumClass}`, `标普溢价检查｜${(result.premium * 100).toFixed(2)}%`,
          `513500 溢价 ${(result.premium * 100).toFixed(2)}%（行情 ${quote.asOf}），缺口约 ${Math.round(spxTarget - spxCurrent)} 元。\n` +
          (premiumClass === 'direct' ? '≤2%：可按策略补足标普腿。' :
            premiumClass === 'limited' ? '2–4%：场内单次限额为缺口 1/3；场外仅在恢复申购时考虑。' :
              '>4%：不买，缺口资金按等待时长停放短融/国债。'));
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
