// 指数估值页：加载 /api/indexes 并渲染估值卡片。

/** 复用 <head> 里的预取（同路径、只取一次）；已用过或路径不符则返回 null。
 *  预取 promise 失败时 resolve 成 null，调用方要回退自己再发一次。 */
function takeBoot(path) {
  const b = window.__boot;
  if (!b || b.path !== path) return null;
  window.__boot = null;
  return b.res;
}

function loadIndexes() {
  const loadingEl = document.getElementById('idxLoading');
  const errorEl = document.getElementById('idxError');
  loadingEl.style.display = 'block';
  errorEl.style.display = 'none';

  (takeBoot('/api/indexes') || fetch('/api/indexes'))
    .then(res => {
      if (!res) throw new Error('预取失败，请刷新重试');
      return res.json();
    })
    .then(data => {
      if (data.error) {
        errorEl.textContent = data.error;
        errorEl.style.display = 'block';
        return;
      }
      renderIndexes(data.items);
      const updText = data.updated === 'refreshed' ? '数据已更新' : '来自缓存';
      document.getElementById('idxUpdated').textContent = updText + ' · ' + new Date().toLocaleDateString();
    })
    .catch(e => {
      errorEl.textContent = '加载失败：' + (e.message || '请检查网络');
      errorEl.style.display = 'block';
    })
    .finally(() => {
      loadingEl.style.display = 'none';
    });
}

function renderIndexes(items) {
  const peItems = items.filter(i => i.valuation === 'PE');
  const nonPeItems = items.filter(i => i.valuation !== 'PE');

  const peTitle = document.getElementById('idxPeTitle');
  const nonPeTitle = document.getElementById('idxNonPeTitle');

  if (peItems.length) {
    peTitle.style.display = 'block';
    document.getElementById('idxList').innerHTML = peItems.map((item, i) => renderIndexCard(item, i)).join('');
  } else {
    peTitle.style.display = 'none';
    document.getElementById('idxList').innerHTML = '';
  }

  if (nonPeItems.length) {
    nonPeTitle.style.display = 'block';
    document.getElementById('idxNonPeList').innerHTML = nonPeItems.map((item, i) => renderIndexCard(item, i)).join('');
  } else {
    nonPeTitle.style.display = 'none';
    document.getElementById('idxNonPeList').innerHTML = '';
  }
}

function renderIndexCard(item) {
  const isPE = item.valuation === 'PE';
  const pct = item.percentile;
  let lvClass = 'est';
  if (!isPE) lvClass = 'na';
  else if (pct <= 10) lvClass = 'est';
  else if (pct <= 30) lvClass = 'under';
  else if (pct <= 70) lvClass = 'normal';
  else if (pct <= 90) lvClass = 'over';
  else lvClass = 'hot';

  // 非 PE 估值：不显示市盈率百分位条，改为显示估值方式标记
  if (!isPE) {
    const isDividend = item.valuation === 'DIVIDEND';
    const dy = isDividend ? item.dividendYield : null;
    const dyHtml = dy != null ? `<div class="i-stats"><span>股息率: <strong>${dy.toFixed(2)}%</strong></span></div>` : '';
    return `
    <div class="index-card">
      <div class="i-top">
        <span class="i-name">${item.name}</span>
        <span class="i-code">${item.code}</span>
        <span class="i-val-badge">${item.valuationLabel}估值</span>
      </div>
      ${dyHtml}
      <div class="i-note">${item.action}</div>
      <div class="i-footer">
        <span class="i-level ${lvClass}">${item.level}</span>
        <span class="i-action">不适用市盈率</span>
      </div>
    </div>`;
  }

  let deltaHtml = '';
  if (item.peDelta != null) {
    const sign = item.peDelta > 0 ? '+' : '';
    const color = item.peDelta > 0 ? '#f85149' : item.peDelta < 0 ? '#22c55e' : '#8b949e';
    deltaHtml = `<span style="color:${color};font-weight:bold">${sign}${item.peDelta}</span>`;
  }

  // Find marker position on gradient:
  // 0-10: green, 10-30: light green, 30-70: yellow, 70-90: orange, 90-100: red
  const markerPct = Math.min(98, Math.max(2, pct));

  return `
  <div class="index-card">
    <div class="i-top">
      <span class="i-name">${item.name}</span>
      <span class="i-code">${item.code}</span>
    </div>
    <div class="i-stats">
      <span>PE: <strong>${item.pe}</strong></span>
      <span>月变化: ${deltaHtml}</span>
    </div>
    <div class="i-bar-wrap">
      <div class="i-bar-bg"></div>
      <div class="i-bar-marker" style="left:${markerPct}%"></div>
      <div class="i-bar-val" style="left:${markerPct}%;color:${levelColor(lvClass)}">${pct}%</div>
    </div>
    <div class="i-footer">
      <span class="i-level ${lvClass}">${item.level}</span>
      <span class="i-action">${item.action} · ${item.multiple}x</span>
    </div>
  </div>`;
}

function levelColor(cls) {
  const map = {
    est: '#22c55e', under: '#4ade80', normal: '#eab308', over: '#f97316', hot: '#ef4444', na: '#8b949e'
  };
  return map[cls] || '#8b949e';
}

loadIndexes();
