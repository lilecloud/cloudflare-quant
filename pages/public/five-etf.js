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

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

async function api(path, opts) {
  const res = await fetch(path, opts);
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

function showError(msg) {
  const el = $('error');
  el.textContent = msg;
  el.style.display = msg ? 'block' : 'none';
}

function renderLatest(latest) {
  const meta = $('latest-meta');
  const stats = $('stats');
  const notes = $('latest-notes');
  const weightsTbody = $('weights-tbody');
  const ordersWrap = $('orders-wrap');
  const ordersTbody = $('orders-tbody');
  notes.innerHTML = '';
  weightsTbody.innerHTML = '';
  ordersTbody.innerHTML = '';

  if (!latest) {
    meta.textContent = '尚无计算结果，等待 Worker 定时任务运行。';
    stats.innerHTML = '';
    ordersWrap.hidden = true;
    return;
  }

  const statusText = { ready: '正常', needs_setup: '待初始化', data_error: '数据异常' }[latest.status] || latest.status;
  meta.textContent = `状态：${statusText} · 更新时间：${latest.updatedAt ? new Date(latest.updatedAt).toLocaleString() : '—'}`;

  const bandClass = latest.activeBand ? `band-${latest.activeBand}` : '';
  const premiumText = latest.premium == null ? '无法判断' : (latest.premium * 100).toFixed(2) + '%';
  const modeText = { switch: '档位切换', rebalance: '季末权重带', emergency: '非月末偏离预警' }[latest.mode] || '无';
  stats.innerHTML = [
    { k: '沪深300 PE-TTM', v: fmtNum(latest.pe), sub: `数据日期 ${latest.peDate ?? '—'}` },
    { k: '执行档位', v: `<span class="${bandClass}">${esc(latest.bandName)}</span>`, sub: latest.bandReason },
    { k: '513500 溢价', v: premiumText, sub: `行情日期 ${latest.quoteDate ?? '—'}` },
    { k: '建议动作', v: esc(modeText), sub: `总市值 ${fmtNum(latest.totalValue, 0)} 元` },
  ].map((s) => `<div class="stat"><div class="k">${s.k}</div><div class="v small">${s.v}</div><div class="hint">${esc(s.sub ?? '')}</div></div>`).join('');

  for (const leg of LEG_ORDER) {
    const info = LEG_INFO[leg];
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${info.name}${leg === 'PARK' ? '（蓄水池）' : ''}</td><td>${info.code}</td><td>${fmtPct(latest.currentWeights?.[leg])}</td><td>${fmtPct(latest.targetWeights?.[leg])}</td>`;
    weightsTbody.appendChild(tr);
  }

  if (latest.orders && latest.orders.length) {
    ordersWrap.hidden = false;
    for (const o of latest.orders) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${esc(o.side)}</td><td>${esc(o.name)}</td><td>${o.shares}</td><td>${fmtNum(o.price, 3)}</td><td>${fmtNum(o.amount, 0)}</td>`;
      ordersTbody.appendChild(tr);
    }
  } else {
    ordersWrap.hidden = true;
  }

  if (latest.notes && latest.notes.length) {
    notes.innerHTML = latest.notes.map((n) => `<div class="note">• ${esc(n)}</div>`).join('');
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
    tr.innerHTML = `<td>${esc(h.reviewMonth ?? h.quoteDate ?? '—')}</td><td>${esc(h.peDate ?? '—')}</td><td>${fmtNum(h.pe)}</td><td>${esc(h.bandName ?? '—')}</td><td>${esc(h.mode ?? '无')}</td><td>${h.orders?.length ?? 0}</td>`;
    tbody.appendChild(tr);
  }
}

function renderLastReview(lastReview, state) {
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
  const execStatus = state && state.pendingBand ? '待确认（请在成交后更新下方配置）' : '已确认 / 无待确认切换';
  meta.innerHTML = `月检月份：<strong>${esc(lastReview.reviewMonth ?? '—')}</strong> · PE 日期 ${esc(lastReview.peDate ?? '—')} · 档位 ${esc(lastReview.bandName ?? '—')} · 执行状态：${execStatus}`;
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

function fillForm(portfolio) {
  if (!portfolio) return;
  for (const leg of LEG_ORDER) {
    $('pos-' + leg).value = portfolio.positions?.[leg] ?? 0;
  }
  $('cash').value = portfolio.cash ?? 0;
  $('band').value = portfolio.activeBand ?? '';
  $('last-switch').value = portfolio.lastSwitch ?? '';
  $('last-rebalance').value = portfolio.lastRebalance ?? '';
  $('spx-gap-since').value = portfolio.spxGapSince ?? '';
}

function collectForm() {
  const positions = {};
  for (const leg of LEG_ORDER) positions[leg] = Number($('pos-' + leg).value || 0);
  return {
    positions,
    cash: Number($('cash').value || 0),
    activeBand: $('band').value || null,
    lastSwitch: $('last-switch').value.trim() || null,
    lastRebalance: $('last-rebalance').value.trim() || null,
    // spxGapSince 引擎自动维护，页面不提交（后端保留已存值）
  };
}

let pendingState = null;

async function refresh() {
  showError('');
  try {
    const data = await api('/api/five-etf');
    pendingState = data.state;
    renderLatest(data.latest);
    renderLastReview(data.lastReview, data.state);
    renderHistory(data.history);
    fillForm(data.portfolio);
    const confirmBtn = $('btn-confirm');
    confirmBtn.hidden = !(data.state && data.state.pendingBand);
  } catch (e) {
    showError('加载失败：' + e.message);
  }
}

async function savePortfolio(extra) {
  const btn = $('btn-save');
  const hint = $('save-hint');
  btn.disabled = true;
  hint.textContent = '保存中…';
  try {
    await api('/api/five-etf', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...collectForm(), ...extra }),
    });
    hint.textContent = '已保存。若你已按建议成交：点击「确认已按建议成交」一键写入档位与切换月份（或手动修改后保存）。';
    await refresh();
  } catch (err) {
    hint.textContent = '';
    showError('保存失败：' + err.message);
  } finally {
    btn.disabled = false;
  }
}

$('portfolio-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await savePortfolio({});
});

$('btn-confirm').addEventListener('click', async () => {
  if (!pendingState || !pendingState.pendingBand) return;
  await savePortfolio({
    activeBand: pendingState.pendingBand,
    lastSwitch: pendingState.pendingSince,
    confirm: true,
  });
});

refresh();
