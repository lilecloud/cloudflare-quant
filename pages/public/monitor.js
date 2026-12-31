const $ = (s) => document.querySelector(s);

let rules = [];
// 指标科普文案由 /api/rules 随规则一起下发（唯一来源 @quant/core 的 INDICATOR_DOCS）。
let docs = {};

/** 复用 <head> 里的预取（同路径、只取一次）；已用过或路径不符返回 null。 */
function takeBoot(path) {
  const b = window.__boot;
  if (!b || b.path !== path) return null;
  window.__boot = null;
  return b.res;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

async function api(path, opts) {
  let res = null;
  // 只对首屏那次 GET 复用 <head> 的预取；带 opts（POST/PUT）或路径不符一律自己发
  if (!opts) {
    const boot = takeBoot(path);
    if (boot) res = await boot;
  }
  if (!res) res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function fmtVal(v) {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'number') return String(Math.round(v * 1000) / 1000);
  return String(v);
}

/** 把底层数据格式化成可读文本，如「股息率 4.19% · 国债 1.64% · 利差 2.55」 */
function formatDetail(it) {
  const d = it.detail || {};
  const p = [];
  if (d.dividendYield != null) p.push(`股息率 ${d.dividendYield}%`);
  if (d.treasuryYield != null) p.push(`国债 ${d.treasuryYield}%`);
  if (d.spread != null) p.push(`利差 ${d.spread}`);
  if (d.percentile != null) p.push(`分位 ${d.percentile}%`);
  if (d.targetWeight != null) p.push(`目标红利仓位 ${Math.round(d.targetWeight * 100)}%`);
  if (d.erp != null) p.push(`ERP ${d.erp}%`);
  if (d.pe != null) p.push(`PE ${d.pe}`);
  if (d.historyDays != null) p.push(`${d.historyDays}天样本`);
  return p.length ? p.join(' · ') : '—';
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function signalBadge(s) {
  const cls = { BUY: 'b-BUY', SELL: 'b-SELL', HOLD: 'b-HOLD', ERROR: 'b-ERROR' }[s] || 'b-HOLD';
  return `<span class="badge ${cls}">${esc(s)}</span>`;
}

// ---------------- 指标说明 ----------------
// 按 indicator 前缀匹配科普文档（与后端指标命名保持一致）；文案本身来自接口。
function docKeyForIndicator(indicator) {
  const ind = String(indicator || '');
  if (ind.startsWith('dividend_spread_percentile')) return 'dividend_spread_percentile';
  if (ind.startsWith('dividend_spread')) return 'dividend_spread';
  if (ind === 'erp_csi300' || ind.startsWith('erp')) return 'erp';
  if (ind.startsWith('dividend_yield')) return 'dividend';
  if (ind.startsWith('pe_percentile')) return 'pe_percentile';
  return null;
}

function getRuleDoc(rule) {
  const key = docKeyForIndicator(rule && rule.indicator);
  return (key && docs[key]) || null;
}

function showRuleDoc(rule) {
  const doc = getRuleDoc(rule);
  $('#docTitle').textContent = rule.name || '(未命名规则)';
  $('#docCat').textContent = (doc ? doc.category + ' · ' : '') + '指标：' + (rule.indicator || '—');

  if (!doc) {
    $('#docBody').innerHTML = `<div class="doc-section"><div class="doc-value">暂无该指标的详细说明（指标：${esc(rule.indicator || '未设置')}）。</div></div>`;
    $('#docOverlay').hidden = false;
    return;
  }

  const dirText = rule.direction === 'low' ? '值越低越买' : '值越高越买';
  const th = (rule.buyThreshold != null && rule.sellThreshold != null)
    ? `方向「${dirText}」；BUY 阈值 ${rule.buyThreshold}，SELL 阈值 ${rule.sellThreshold}`
    : '（尚未计算，暂无阈值）';

  $('#docBody').innerHTML = `
    <div class="doc-section"><div class="doc-label">这是什么</div><div class="doc-value">${doc.what}</div></div>
    <div class="doc-section"><div class="doc-label">计算公式</div><div class="doc-formula">${esc(doc.formula)}</div></div>
    <div class="doc-section"><div class="doc-label">怎么读</div><div class="doc-value">${doc.howto}</div></div>
    <div class="doc-section"><div class="doc-label">阈值参考</div><div class="doc-value">${doc.threshold}</div></div>
    <div class="doc-section"><div class="doc-label">⚠️ 注意</div><div class="doc-value">${doc.caution}</div></div>
    <div class="doc-section"><div class="doc-label">当前规则设置</div><div class="doc-value">${esc(th)}</div></div>
  `;
  $('#docOverlay').hidden = false;
}

function closeDoc() {
  $('#docOverlay').hidden = true;
}

// ---------------- 规则展示（只读；阈值代码内置，不支持页面编辑） ----------------
async function loadRules() {
  const data = await api('/api/rules');
  rules = data.rules || [];
  docs = data.docs || {};
  renderRules();
}

function renderRules() {
  const tbody = $('#rules-tbody');
  tbody.innerHTML = '';
  if (rules.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">暂无启用规则</td></tr>';
    return;
  }
  rules.forEach((r) => {
    const dir = r.direction === 'high' ? '越高越买' : '越低越买';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="name-cell" data-label="名称">${esc(r.name)}<button class="info-btn" data-doc="${esc(r.id)}" title="规则说明">!</button></td>
      <td data-label="指标"><code>${esc(r.indicator)}</code></td>
      <td data-label="方向">${dir}</td>
      <td data-label="BUY 阈值">${r.buyThreshold}</td>
      <td data-label="SELL 阈值">${r.sellThreshold}</td>
      <td data-label="状态">${r.enabled ? '✅ 启用' : '⏸ 停用'}</td>`;
    tbody.appendChild(tr);
  });
}

function handleRulesClick(e) {
  const infoBtn = e.target.closest('.info-btn');
  if (!infoBtn) return;
  const rule = rules.find((r) => r.id === infoBtn.dataset.doc);
  if (rule) showRuleDoc(rule);
}

// ---------------- 运行状态 ----------------
async function loadStatus() {
  const data = await api('/api/results');
  const { results, signalLog } = data;
  $('#last-run').textContent = results.updatedAt ? `最近计算：${fmtTime(results.updatedAt)}` : '尚未运行';

  const rt = $('#results-tbody');
  rt.innerHTML = '';
  (results.items || []).forEach((it) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="name-cell" data-label="规则">${esc(it.name)}<button class="info-btn" data-doc="${esc(it.ruleId)}" title="规则说明">!</button></td>
      <td data-label="当前值">${fmtVal(it.value)}</td>
      <td data-label="底层数据" class="muted">${formatDetail(it)}</td>
      <td data-label="信号">${signalBadge(it.signal)}</td>
      <td data-label="命中原因" class="muted">${esc(it.reason || it.message || '—')}</td>
      <td data-label="更新时间">${fmtTime(it.updatedAt)}</td>`;
    rt.appendChild(tr);
  });

  const lt = $('#log-tbody');
  lt.innerHTML = '';
  (signalLog || []).forEach((e) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td data-label="时间">${fmtTime(e.at)}</td>
      <td data-label="规则">${esc(e.name)}</td>
      <td data-label="变化">${signalBadge(e.from)} <span class="arrow">→</span> ${signalBadge(e.to)}</td>
      <td data-label="值">${fmtVal(e.value)}</td>`;
    lt.appendChild(tr);
  });
  if (!signalLog || signalLog.length === 0) {
    lt.innerHTML = '<tr><td colspan="4" class="muted">暂无信号变化记录</td></tr>';
  }
}

function handleResultsClick(e) {
  const infoBtn = e.target.closest('.info-btn');
  if (!infoBtn) return;
  const rule = rules.find((r) => r.id === infoBtn.dataset.doc);
  if (rule) return showRuleDoc(rule);
  // 结果里的规则可能已不在内置表中，退化为仅按 indicator 展示
  const nameCell = infoBtn.closest('td');
  showRuleDoc({
    id: infoBtn.dataset.doc,
    name: nameCell ? nameCell.childNodes[0].textContent : '',
    indicator: infoBtn.dataset.doc,
  });
}

// ---------------- tab 切换 ----------------
function switchTab(tab) {
  $('#panel-rules').classList.toggle('active', tab === 'rules');
  $('#panel-status').classList.toggle('active', tab === 'status');
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  if (tab === 'rules') loadRules().catch((e) => alert('加载失败: ' + e.message));
  if (tab === 'status') loadStatus().catch((e) => alert('加载失败: ' + e.message));
}

// ---------------- 初始化 ----------------
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('#btn-refresh').addEventListener('click', () => loadStatus().catch((e) => alert('加载失败: ' + e.message)));
$('#rules-tbody').addEventListener('click', handleRulesClick);
$('#results-tbody').addEventListener('click', handleResultsClick);

// 弹窗关闭
$('#docClose').addEventListener('click', closeDoc);
$('#docOverlay').addEventListener('click', (e) => { if (e.target === $('#docOverlay')) closeDoc(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDoc(); });

loadRules().catch((e) => alert('加载失败: ' + e.message));
