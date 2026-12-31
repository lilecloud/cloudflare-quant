const $ = (id) => document.getElementById(id);
const LEG_INFO = {
  RED: { code: '515180', name: '红利ETF' },
  A500: { code: '563360', name: 'A500ETF' },
  SPX: { code: '513500', name: '标普500ETF' },
  GOLD: { code: '518880', name: '黄金ETF' },
  BOND: { code: '511260', name: '十年国债ETF' },
  PARK: { code: '511360', name: '短融ETF' },
};
const BAND_CN = { B: '买入档', N: '中性档', S: '卖出档' };
const LEG_ORDER = ['RED', 'A500', 'SPX', 'GOLD', 'BOND', 'PARK'];
const MODE_CN = { switch: '档位切换', rebalance: '季末权重带再平衡', emergency: '非月末偏离预警', deploy: '建仓期补齐' };
// 短融（511360）与券商余额理财都是现金，展示上合并成一条「现金」
const CASH_LABEL = '现金';

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** 复用 <head> 里的预取（同路径、只取一次）；已用过或路径不符返回 null。 */
function takeBoot(path) {
  const b = window.__boot;
  if (!b || b.path !== path) return null;
  window.__boot = null;
  return b.res;
}

async function api(path, opts) {
  let res = null;
  // 只对首屏那次 GET 复用 <head> 的预取；带 opts（PUT）或路径不符一律自己发
  if (!opts) {
    const boot = takeBoot(path);
    if (boot) res = await boot;
  }
  if (!res) res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function fmtPct(x) {
  if (x === null || x === undefined) return '—';
  return (x * 100).toFixed(1) + '%';
}

function fmtNum(x, digits = 2) {
  if (x === null || x === undefined) return '—';
  return Number(x).toFixed(digits);
}

function fmtSigned(n) {
  if (!n) return '—';
  return (n > 0 ? '+' : '') + n;
}

function showError(msg) {
  const el = $('error');
  el.textContent = msg;
  el.style.display = msg ? 'block' : 'none';
}

/* ── 卡片1：本月执行清单（占比 + 份额调整合并成一张表） ── */
function renderLatest(latest, portfolio) {
  const meta = $('latest-meta');
  const stats = $('stats');
  const notes = $('latest-notes');
  const tbody = $('plan-tbody');
  const head = $('plan-head');
  notes.innerHTML = '';
  tbody.innerHTML = '';
  head.innerHTML = '';

  if (!latest) {
    meta.textContent = '尚无计算结果，等待 Worker 定时任务运行。';
    stats.innerHTML = '';
    return;
  }

  const statusText = { ready: '正常', needs_setup: '待初始化', data_error: '数据异常' }[latest.status] || latest.status;
  meta.textContent = `状态：${statusText} · 行情日期 ${latest.quoteDate ?? '—'} · 计算时间 ${latest.updatedAt ? new Date(latest.updatedAt).toLocaleString() : '—'}`;

  const bandClass = latest.activeBand ? `band-${latest.activeBand}` : '';
  const premiumText = latest.premium == null ? '无法判断' : (latest.premium * 100).toFixed(2) + '%';
  stats.innerHTML = [
    { k: '沪深300 PE-TTM', v: fmtNum(latest.pe), sub: `数据日期 ${latest.peDate ?? '—'}` },
    { k: '执行档位', v: `<span class="${bandClass}">${esc(latest.bandName)}</span>`, sub: latest.bandReason },
    { k: '513500 溢价', v: premiumText, sub: '溢价 >4% 本月不买标普' },
    { k: '总市值', v: `${fmtNum(latest.totalValue, 0)} 元`, sub: `快照 ${latest.quoteDate ?? '—'}（含短融与现金）；改份额/现金后见下方「我的持仓」实时值` },
  ].map((s) => `<div class="stat"><div class="k">${s.k}</div><div class="v small">${s.v}</div><div class="hint">${esc(s.sub ?? '')}</div></div>`).join('');

  const hasOrder = latest.orders && latest.orders.length > 0;
  head.innerHTML = hasOrder
    ? `本月指令：<span style="color:var(--accent)">${esc(MODE_CN[latest.mode] || latest.mode)}</span>，按「${esc(latest.bandName)}」执行下面 ${latest.orders.length} 笔调整`
    : `本月指令：<span style="color:var(--dim)">不动</span>，当前持仓已符合「${esc(latest.bandName)}」的目标结构`;

  const orderMap = new Map((latest.orders || []).map((o) => [o.leg, o]));
  const total = latest.totalValue ?? 0;
  // 快照里「现金」（券商余额理财）没有单独一行，从权重缺口反推：Σ权重 < 1 的差额就是它。
  // 展示上把「短融 + 余额理财」并成一条「现金」，否则各行占比加起来不到 100%、看着像丢了钱。
  const snapCashWeight = total > 0
    ? Math.max(0, 1 - LEG_ORDER.reduce((sum, leg) => sum + Number(latest.currentWeights?.[leg] ?? 0), 0))
    : 0;
  for (const leg of LEG_ORDER) {
    const info = LEG_INFO[leg];
    const o = orderMap.get(leg);
    const now = Number(portfolio?.positions?.[leg] ?? 0);
    const signed = o ? (o.side === '买入' ? o.shares : -o.shares) : 0;
    const after = now + signed;
    const adjCls = o ? (o.side === '买入' ? 'adj-buy' : 'adj-sell') : '';
    const adjTxt = o ? `${o.side === '买入' ? '买' : '卖'}${o.shares}` : '—';
    const tr = document.createElement('tr');
    // 短融＝现金池，不是第六条目标腿：目标占比恒 0%（这笔钱要按买入优先级逐步投出去）
    const targetCell = leg === 'PARK'
      ? '<span class="muted">0.0%</span>'
      : fmtPct(latest.targetWeights?.[leg]);
    const nowPct = leg === 'PARK'
      ? latest.currentWeights?.[leg] == null ? null : latest.currentWeights[leg] + snapCashWeight
      : latest.currentWeights?.[leg];
    const label = leg === 'PARK'
      ? `${esc(CASH_LABEL)}<span class="hide-sm">（短融＋余额理财）</span>`
      : esc(info.name);
    tr.innerHTML = `<td>${label}</td>
      <td class="num-r num hide-sm">${leg === 'PARK' ? '短融+现金' : info.code}</td>
      <td class="num-r num">${fmtPct(nowPct)}</td>
      <td class="num-r num">${targetCell}</td>
      <td class="num-r num">${fmtNum(now, 0)}${leg === 'PARK' ? '<small class="muted">短融</small>' : ''}</td>
      <td class="num-r num ${adjCls}">${adjTxt}</td>
      <td class="num-r num">${fmtNum(o ? after : now, 0)}${leg === 'PARK' ? '<small class="muted">短融</small>' : ''}</td>
      <td class="num-r num hide-sm">${o ? fmtNum(o.price, 3) : '—'}</td>
      <td class="num-r num hide-sm">${o ? fmtNum(o.amount, 0) : '—'}</td>`;
    tbody.appendChild(tr);
  }

  const foot = $('plan-foot');
  if (foot) {
    const parkPct = latest.currentWeights?.PARK;
    const cashPct = parkPct == null ? null : parkPct + snapCashWeight;
    foot.innerHTML = `占比分母＝五腿市值 ＋ 短融 ＋ 券商余额理财的<strong>总资产</strong>（目标占比合计 100%，按同一分母算，可直接和现状比）。`
      + `短融是现金池、没有目标权重，所以它的钱会按买入优先级（红利→黄金→标普→A500→国债）逐步投出`
      + (cashPct != null && cashPct > 0.01 ? `；当前 ${fmtPct(cashPct)} 属待投资金，不是超配` : '')
      + `。现金行的「份额」只指场内短融 511360，券商余额理财没有份额，市值与占比是两者合计。`;
  }

  if (latest.notes && latest.notes.length) {
    notes.innerHTML = latest.notes.map((n) => `<div class="note">• ${esc(n)}</div>`).join('');
  }
}

// 待执行换档建议：份额没变就不算调仓，这条会一直保留（Worker 每月重提，挂满 3 个月恢复偏离预警）
function renderPending(state, portfolio) {
  const el = $('pending-line');
  if (!el) return;
  const band = state?.pendingBand;
  if (!band || band === portfolio?.activeBand) {
    el.innerHTML = '';
    return;
  }
  const since = state?.pendingSince ? `（自 ${state.pendingSince} 起）` : '';
  el.innerHTML = `<div class="warn" style="background:rgba(181,71,8,.12);border-color:rgba(181,71,8,.45);color:#fbbf24">
    ⏳ <strong>待执行：建议换档「${esc(BAND_CN[band] ?? band)}」${esc(since)}</strong><br>
    照上表在券商成交后回填份额，才算真正调仓；不更新份额视为未调仓，本建议会每月重提。</div>`;
}

/* ── 卡片3：最近一次月检 ── */
function renderLastReview(lastReview) {
  const meta = $('last-review-meta');
  const wrap = $('last-review-orders-wrap');
  const tbody = $('last-review-orders-tbody');
  const notes = $('last-review-notes');
  tbody.innerHTML = '';
  notes.innerHTML = '';
  if (!lastReview) {
    meta.textContent = '暂无月检记录';
    wrap.hidden = true;
    return;
  }
  meta.textContent = `月检月份 ${lastReview.reviewMonth ?? '—'} · PE 日期 ${lastReview.peDate ?? '—'} · 档位「${lastReview.bandName ?? '—'}」· 动作 ${MODE_CN[lastReview.mode] || '不动'}`;
  if (lastReview.orders && lastReview.orders.length) {
    wrap.hidden = false;
    for (const o of lastReview.orders) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${esc(o.side)}</td><td>${esc(o.name)}</td><td>${o.shares}</td><td>${fmtNum(o.price, 3)}</td><td>${fmtNum(o.amount, 0)}</td>`;
      tbody.appendChild(tr);
    }
  } else {
    wrap.hidden = true;
  }
  if (lastReview.notes && lastReview.notes.length) {
    notes.innerHTML = lastReview.notes.map((n) => `<div class="note">• ${esc(n)}</div>`).join('');
  }
}

function renderHistory(history) {
  const tbody = $('history-tbody');
  tbody.innerHTML = '';
  if (!history || !history.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">暂无历史月检记录</td></tr>';
    return;
  }
  for (const h of history) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${esc(h.reviewMonth ?? h.quoteDate ?? '—')}</td><td>${esc(h.peDate ?? '—')}</td><td>${fmtNum(h.pe)}</td><td>${esc(h.bandName ?? '—')}</td><td>${esc(MODE_CN[h.mode] || h.mode || '无')}</td><td>${h.orders?.length ?? 0}</td>`;
    tbody.appendChild(tr);
  }
}

/* ── 卡片2：我的持仓（只读展示 / 编辑份额） ── */
function fillForm(portfolio) {
  if (!portfolio) return;
  for (const leg of LEG_ORDER) {
    $('pos-' + leg).value = portfolio.positions?.[leg] ?? 0;
  }
  $('cash').value = portfolio.cash ?? 0;
}

// 页面只提交「实际份额 + 现金」，档位与进度字段由引擎维护，见 pages/functions/api/five-etf.ts
function collectForm() {
  const positions = {};
  for (const leg of LEG_ORDER) positions[leg] = Number($('pos-' + leg).value || 0);
  return { positions, cash: Number($('cash').value || 0) };
}

let lastPortfolio = null;
let lastLatest = null;

function bandTag(band) {
  if (!band) return '<span class="tag none">未初始化</span>';
  return `<span class="tag ${esc(band)}">${esc(BAND_CN[band] ?? band)}</span>`;
}

// 「我的持仓」用实时口径：拿 latest 快照里的单价（currentWeights × totalValue ÷ 快照份额）
// 乘当前填的份额，再加 portfolio.cash，得到「当前总资产 / 占比」。
// 这样刚改完现金或份额就能看到它被算进去，不用等下一次日更重算。
function liveAssets(portfolio, latest) {
  const baseTotal = Number(latest?.totalValue ?? 0);
  const cw = latest?.currentWeights ?? {};
  const price = {};
  for (const leg of LEG_ORDER) {
    const shares = Number(portfolio?.positions?.[leg] ?? 0);
    const mv = (cw[leg] ?? 0) * baseTotal;
    price[leg] = shares > 0 && mv > 0 ? mv / shares : null;
  }
  const marketValue = {};
  let sum = 0;
  for (const leg of LEG_ORDER) {
    const shares = Number(portfolio?.positions?.[leg] ?? 0);
    const mv = price[leg] != null ? price[leg] * shares : 0;
    marketValue[leg] = mv;
    sum += mv;
  }
  const total = sum + Number(portfolio?.cash ?? 0);
  const weights = {};
  for (const leg of LEG_ORDER) weights[leg] = total > 0 ? marketValue[leg] / total : 0;
  return { marketValue, total, weights, price };
}

function renderView(portfolio) {
  if (!portfolio) return;
  const tbody = $('portfolio-view-tbody');
  const live = liveAssets(portfolio, lastLatest);
  tbody.innerHTML = '';
  const cashVal = Number(portfolio.cash ?? 0);
  const parkVal = live.marketValue.PARK;
  const cashAll = parkVal + cashVal;
  const cashAllW = live.total > 0 ? cashAll / live.total : 0;
  for (const leg of LEG_ORDER) {
    const shares = Number(portfolio.positions?.[leg] ?? 0);
    const tr = document.createElement('tr');
    if (leg === 'PARK') {
      // 短融与券商余额理财都是现金，合成一条展示（拆分明细放在下面的 meta 里）
      tr.innerHTML = `<td>${esc(CASH_LABEL)}<span class="hide-sm">（短融＋余额理财）</span></td>
        <td class="num-r num hide-sm">短融+现金</td>
        <td class="num-r num">${fmtNum(shares, 0)}</td>
        <td class="num-r num">${fmtNum(cashAll, 0)}</td>
        <td class="num-r num">${fmtPct(cashAllW)}</td>`;
    } else {
      tr.innerHTML = `<td>${esc(LEG_INFO[leg].name)}</td><td class="num-r num hide-sm">${LEG_INFO[leg].code}</td>
        <td class="num-r num">${fmtNum(shares, 0)}</td>
        <td class="num-r num">${fmtNum(live.marketValue[leg], 0)}</td>
        <td class="num-r num">${fmtPct(live.weights[leg])}</td>`;
    }
    tbody.appendChild(tr);
  }
  const snapDiff = Math.abs(live.total - Number(lastLatest?.totalValue ?? 0));
  $('portfolio-view-meta').innerHTML = `<div class="meta-row">
    <span><span class="k">现金合计</span> ${fmtNum(cashAll, 2)} 元<small class="muted">（短融 ${fmtNum(parkVal, 0)} ＋ 余额理财 ${fmtNum(cashVal, 2)}）</small></span>
    <span><span class="k">总资产</span> ${fmtNum(live.total, 0)} 元<small class="muted">（五腿市值＋现金，按 ${esc(lastLatest?.quoteDate ?? '最新行情')} 价估算）</small></span>
    <span><span class="k">当前执行档位</span> ${bandTag(portfolio.activeBand)}</span>
    <span><span class="k">最近换档</span> ${esc(portfolio.lastSwitch ?? '—')}</span>
    <span><span class="k">季末再平衡</span> ${esc(portfolio.lastRebalance ?? '—')}</span>
    <span><span class="k">标普缺口起算</span> ${esc(portfolio.spxGapSince ?? '—')}</span>
  </div>
  ${snapDiff > 1 ? `<div class="hint">⚠️ 当前份额/现金与「本月执行清单」用的快照不一致（差 ${fmtNum(snapDiff, 0)} 元）。清单按 ${esc(lastLatest?.quoteDate ?? '上次')} 的持仓算，下次日更（工作日 20:00）按新持仓重算；上面的总资产与占比已是实时值。</div>` : ''}`;
}

// 查看态 / 编辑态互斥；表单元素始终在 DOM 里，只是 hidden，所以 collectForm 照常读值。
function setMode(mode) {
  const editing = mode === 'edit';
  $('portfolio-view').hidden = editing;
  $('portfolio-form').hidden = !editing;
  $('btn-edit').hidden = editing;
  if (lastPortfolio) {
    fillForm(lastPortfolio);
    renderView(lastPortfolio);
  }
  if (editing) $('pos-RED').focus();
}

/* ── 二次确认弹窗 ── */
let confirmResolve = null;

function askConfirm(title, html) {
  $('confirm-title').textContent = title;
  $('confirm-body').innerHTML = html;
  $('confirm-mask').hidden = false;
  return new Promise((resolve) => { confirmResolve = resolve; });
}

function closeConfirm(val) {
  $('confirm-mask').hidden = true;
  const fn = confirmResolve;
  confirmResolve = null;
  if (fn) fn(val);
}

$('btn-confirm-cancel').addEventListener('click', () => closeConfirm(false));
$('btn-confirm-ok').addEventListener('click', () => closeConfirm(true));
$('confirm-mask').addEventListener('click', (e) => { if (e.target.id === 'confirm-mask') closeConfirm(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('confirm-mask').hidden) closeConfirm(false); });

/* ── 变更对比（只比份额与现金；档位由引擎写，页面不改） ── */
function collectDiffs(prev, next) {
  const rows = [];
  for (const leg of LEG_ORDER) {
    const a = Number(prev?.positions?.[leg] ?? 0);
    const b = Number(next.positions?.[leg] ?? 0);
    if (a !== b) rows.push({ label: `${LEG_INFO[leg].name} ${LEG_INFO[leg].code}`, old: a, new: b, unit: '份' });
  }
  const ca = Number(prev?.cash ?? 0);
  const cb = Number(next.cash ?? 0);
  if (Math.abs(ca - cb) > 0.005) rows.push({ label: '账户现金', old: ca, new: cb, unit: '元' });
  return rows;
}

function diffTable(rows) {
  const body = rows.map((r) => {
    const oldTxt = fmtNum(r.old, r.unit === '元' ? 2 : 0);
    const newTxt = fmtNum(r.new, r.unit === '元' ? 2 : 0);
    const dir = r.new > r.old ? 'up' : 'down';
    return `<tr><td>${esc(r.label)}</td><td class="old num">${oldTxt}</td><td class="new num ${dir}">${newTxt}</td><td class="num">${esc(r.unit)}</td></tr>`;
  }).join('');
  return `<table class="diff"><thead><tr><th>项目</th><th>当前</th><th>改为</th><th></th></tr></thead><tbody>${body}</tbody></table>`;
}

async function refresh() {
  showError('');
  try {
    const data = await api('/api/five-etf');
    lastPortfolio = data.portfolio;
    lastLatest = data.latest;
    renderPending(data.state, data.portfolio);
    renderLatest(data.latest, data.portfolio);
    renderLastReview(data.lastReview);
    renderHistory(data.history);
    fillForm(data.portfolio);
    renderView(data.portfolio);
    setMode($('portfolio-form').hidden ? 'view' : 'edit');
  } catch (e) {
    showError('加载失败：' + e.message);
  }
}

async function savePortfolio() {
  const btn = $('btn-save');
  const hint = $('save-hint');
  btn.disabled = true;
  try {
    const res = await api('/api/five-etf', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(collectForm()),
    });
    await refresh();
    setMode('view');
    const ex = res.execution || {};
    if (ex.diffs && ex.diffs.length) {
      const parts = ex.diffs.map((d) => `${LEG_INFO[d.leg]?.name ?? d.leg} ${d.delta > 0 ? '+' : ''}${d.delta} 份`);
      let msg = `已记录成交：${parts.join('、')}。`;
      if (ex.bandApplied) msg += ` 已确认换档至「${BAND_CN[ex.bandApplied]}」，冷却自 ${ex.month} 起算 6 个月。`;
      else msg += ' 未涉及档位变更。';
      hint.textContent = msg;
    } else {
      hint.textContent = `已保存：账户现金 ${fmtNum(collectForm().cash, 2)} 元，已计入总资产；份额无变化，视为未调仓，清单等下次日更按新持仓重算。`;
    }
  } catch (err) {
    showError('保存失败：' + err.message);
  } finally {
    btn.disabled = false;
  }
}

/* ── 交互 ── */
$('btn-edit').addEventListener('click', () => { $('save-hint').textContent = ''; setMode('edit'); });
$('btn-cancel').addEventListener('click', () => setMode('view'));

$('portfolio-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const next = collectForm();
  const rows = collectDiffs(lastPortfolio, next);
  if (!rows.length) {
    showError('');
    await askConfirm('没有改动', '<div>你提交的份额和当前保存值完全一致，无需保存。</div>');
    return;
  }
  const ok = await askConfirm('确认保存持仓', `${diffTable(rows)}<div style="margin-top:12px">保存后策略按新份额重算清单。份额一旦有变化即视为已按建议成交：建议档位落地、冷却从本月起算；份额不变则视为未调仓。</div>`);
  if (!ok) return;
  await savePortfolio();
});

refresh();
