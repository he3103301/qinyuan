'use strict';

/* ============================================================
   清源 QINGYUAN — 前端交互
   纯原生 JS，无构建步骤。数据全部来自本地 /api。
   ============================================================ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const VERDICT_LABEL = { refuted: '不实', supported: '属实', misleading: '误导', insufficient: '证据不足' };
const VERDICT_TONE = { refuted: 'bad', supported: 'good', misleading: 'warn', insufficient: 'muted' };

const SAMPLES = [
  '隔夜水会致癌，是真的吗？',
  '手机放床头充电会致癌',
  '每天必须喝够八杯水',
  '微波炉加热的食物会致癌'
];

const ROUTES = {
  workbench: { section: '核查工作台', sub: '实时核查', doc: '核查台' },
  archive: { section: '核实档案', sub: '本地证据库', doc: '核实档案' },
  history: { section: '核查记录', sub: '本地留档', doc: '核查记录' },
  method: { section: '方法与边界', sub: '引擎说明', doc: '它是怎么想的' }
};

const state = {
  stats: null,
  testSummary: null,
  filters: { q: '', category: '', verdict: '' },
  archiveSeq: 0,
  history: [],
  historyLoaded: false,
  busy: false,
  lastResult: null,
  statsWarned: false
};

/* ---------- 基础请求 ---------- */
async function api(path, options) {
  let res;
  try {
    res = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, options || {}));
  } catch (e) {
    throw new Error('无法连接本地服务，请确认已在项目目录运行 npm start。');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* 非 JSON 响应 */ }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error((data && data.error) || ('请求失败（HTTP ' + res.status + '）'));
    err.code = data && data.code;
    throw err;
  }
  return data;
}

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function safeUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(String(url).trim());
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '';
  } catch (e) { return ''; }
}

function fmtDateTime(iso) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return {
    time: p(d.getHours()) + ':' + p(d.getMinutes()),
    date: d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
  };
}

/* ---------- 路由 ---------- */
function currentRoute() {
  const m = String(location.hash || '').match(/^#\/([a-z]+)/);
  return (m && ROUTES[m[1]]) ? m[1] : 'workbench';
}

function showRoute() {
  const route = currentRoute();
  $$('.view').forEach((v) => v.classList.toggle('is-active', v.id === 'view-' + route));
  $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.route === route));
  $('#crumbSection').textContent = ROUTES[route].section;
  $('#crumbSub').textContent = ROUTES[route].sub;
  document.title = ROUTES[route].doc + ' · 清源';
  if (route === 'archive') {
    if (!state.archiveRendered) { state.archiveRendered = true; renderArchiveFilters(); }
    loadArchive();
  }
  if (route === 'history') loadHistory();
  if (route === 'method' || route === 'workbench') {
    if (!state.stats) loadStats();
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
}

/* ---------- 统计信息 ---------- */
async function loadStats() {
  try {
    const data = await api('/api/stats');
    const st = data.stats || {};
    const ts = data.testSummary || null;
    state.stats = st;
    state.testSummary = ts;

    $('#sideKb').textContent = st.total != null ? st.total : '—';
    $('#sideLatency').textContent = ts && ts.avgLatencyMs != null ? Number(ts.avgLatencyMs).toFixed(1) + ' ms' : '—';
    $('#archiveTotal').textContent = st.total != null ? st.total : '—';
    $('#archiveSources').textContent = st.sourceOrgs != null ? st.sourceOrgs : '—';
    $('#methodKb').textContent = st.total != null ? st.total : '—';
    $('#methodCv').textContent = st.topicCvAccuracy != null ? (st.topicCvAccuracy * 100).toFixed(1) + '%' : '—';
    $('#methodVerdict').textContent = ts && ts.verdictAccuracy != null ? (ts.verdictAccuracy * 100).toFixed(1) + '%' : '—';
    $('#methodLatency').textContent = ts && ts.avgLatencyMs != null ? Number(ts.avgLatencyMs).toFixed(1) : '—';
    $('#historyTotal').textContent = data.historyCount != null ? data.historyCount : state.history.length;

    const th = (st.config && st.config.thresholds) || {};
    if (th.minCoverage != null) $('#ruleCov').textContent = th.minCoverage;
    if (th.minScore != null) $('#ruleScore').textContent = th.minScore;
    if (th.minConfidence != null) $('#ruleConf').textContent = Math.round(th.minConfidence * 100) + '%';

    renderArchiveFilters();
    state.statsWarned = false;
  } catch (e) {
    if (!state.statsWarned) {
      state.statsWarned = true;
      toast(e.message);
    }
  }
}

/* ---------- 核查台：示例 ---------- */
function renderSamples() {
  const wrap = $('#sampleChips');
  if (!wrap) return;
  $$('.chip', wrap).forEach((n) => n.remove());
  SAMPLES.forEach((text) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = text;
    b.addEventListener('click', () => {
      $('#claimInput').value = text;
      runCheck();
    });
    wrap.appendChild(b);
  });
}

/* ---------- 核查台：流程动画 ---------- */
let pipeTimer = null;
function pipeStart() {
  const steps = $$('#pipeline .pipe-step');
  clearInterval(pipeTimer);
  let i = 0;
  steps.forEach((s) => s.classList.remove('done', 'running'));
  steps[0].classList.add('running');
  pipeTimer = setInterval(() => {
    if (i >= steps.length - 1) return;
    i++;
    steps.forEach((s, k) => {
      s.classList.toggle('done', k < i);
      s.classList.toggle('running', k === i);
    });
  }, 150);
}
function pipeFinish() {
  clearInterval(pipeTimer);
  pipeTimer = null;
  $$('#pipeline .pipe-step').forEach((s) => {
    s.classList.remove('running');
    s.classList.add('done');
  });
}
function pipeReset() {
  clearInterval(pipeTimer);
  pipeTimer = null;
  $$('#pipeline .pipe-step').forEach((s) => s.classList.remove('done', 'running'));
}

function showCheckError(message) {
  const box = $('#checkError');
  box.textContent = message;
  box.hidden = false;
}

/* ---------- 核查台：发起核查 ---------- */
async function runCheck() {
  if (state.busy) return;
  const input = $('#claimInput');
  const text = input.value.trim();
  const errBox = $('#checkError');
  errBox.hidden = true;

  if (!text) {
    showCheckError('请先输入一段需要核查的文本，例如“隔夜水会致癌，是真的吗？”。');
    input.focus();
    return;
  }

  state.busy = true;
  const btn = $('#checkBtn');
  const label = $('.btn-label', btn);
  const area = $('#resultArea');
  btn.disabled = true;
  if (label) label.textContent = '核查中…';
  area.hidden = false;
  area.setAttribute('aria-busy', 'true');
  area.innerHTML = '<div class="loading-card"><span class="spinner"></span><span>正在抽取声明、检索证据并比对结论…</span></div>';
  area.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  pipeStart();

  try {
    const [data] = await Promise.all([
      api('/api/check', { method: 'POST', body: JSON.stringify({ text }) }),
      sleep(760)
    ]);
    pipeFinish();
    area.setAttribute('aria-busy', 'false');
    renderResult(data.result, { recordId: data.recordId, createdAt: data.createdAt });
    state.historyLoaded = false;
    loadStats();
    setTimeout(() => { area.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 80);
  } catch (e) {
    pipeReset();
    area.hidden = true;
    area.removeAttribute('aria-busy');
    area.innerHTML = '';
    showCheckError(e.message);
  } finally {
    state.busy = false;
    btn.disabled = false;
    if (label) label.textContent = '开始核查';
  }
}

function renderResult(res, meta) {
  const area = $('#resultArea');
  meta = meta || {};
  const tone = res.tone || 'muted';
  const allEv = res.evidence || [];
  const accepted = !!res.accepted;
  // 已给出结论时展示证据匹配度；拒答时展示最高关键词覆盖率，避免把匹配打分误读为“74% 可信”。
  const matchPct = res.confidencePercent != null ? res.confidencePercent : Math.round((res.confidence || 0) * 100);
  const coveragePct = Math.round(Number((res.diagnostics || {}).topCoverage || 0) * 100);
  const pct = accepted ? matchPct : coveragePct;
  // 已给结论时，只展示与待核查说法高度相关的证据；覆盖率偏低的长尾候选不进入卡片，避免误导。
  // 证据不足时仍保留最相近的候选线索，供用户了解检索到了什么、为何不判定。
  const ev = accepted ? allEv.filter((it, i) => i === 0 || Number(it.coverage || 0) >= 0.3) : allEv;
  const top = allEv[0] || null;
  const diag = res.diagnostics || {};
  const topic = res.topic || {};
  const terms = (res.matchedKeywords && res.matchedKeywords.length) ? res.matchedKeywords : (res.topMatchedTerms || []);
  const verdictText = res.verdictLabel || VERDICT_LABEL[res.verdict] || '证据不足';
  const id = meta.recordId || ('qy' + Date.now().toString(36));

  const evidenceHtml = ev.map((item, idx) => {
    const u = safeUrl(item.sourceUrl);
    const vtone = VERDICT_TONE[item.verdict] || 'muted';
    const points = (item.evidence || []).map((p) => '<li>' + esc(p) + '</li>').join('');
    const link = u
      ? '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">查看原始来源 ↗</a>'
      : '<span class="ev-score">原始链接待补充</span>';
    return '<article class="evidence-card tone-' + vtone + (item.isTop ? ' top' : '') + '">' +
      '<div class="ev-top"><span class="rank">' + String(idx + 1).padStart(2, '0') + '</span>' +
      '<span class="ev-source">' + esc(item.sourceOrg || '') + '</span>' +
      '<span class="ev-date">' + esc(item.publishDate || '') + '</span>' +
      '<span class="tag tag-' + esc(item.verdict || 'insufficient') + '">' + esc(item.verdictLabel || VERDICT_LABEL[item.verdict] || '') + '</span></div>' +
      '<h4>' + esc(item.sourceTitle || '') + '</h4>' +
      '<p class="ev-claim"><b>档案说法</b>' + esc(item.claim || '') + '</p>' +
      '<p class="ev-quote">' + esc(item.explanation || '') + '</p>' +
      (points ? '<ul class="ev-points">' + points + '</ul>' : '') +
      '<div class="ev-foot">' + link +
      '<span class="ev-score">BM25 ' + Number(item.score || 0).toFixed(1) + ' · 覆盖 ' + Math.round((item.coverage || 0) * 100) + '%</span></div>' +
      '</article>';
  }).join('');

  let decisionText;
  let decisionNote;
  if (accepted) {
    decisionText = '采用最相近证据';
    decisionNote = '覆盖率、检索得分与证据匹配度均达到阈值，采用最相近一条证据的结论。';
  } else if (res.conflict) {
    decisionText = '证据结论冲突，拒答';
    decisionNote = '最相近的两条证据结论不同且得分接近，为避免以偏概全，不给出真伪结论。';
  } else {
    decisionText = '未达阈值，拒答';
    decisionNote = '候选证据没有同时通过覆盖率、得分与匹配度门槛，因此返回“证据不足”。';
  }

  const gap = res.margin != null ? Math.round(res.margin * 100) + '%' : '—';
  const risk = res.risk || { score: 0, level: '低', tone: 'good', signals: [], note: '' };
  const signals = risk.signals || [];
  const signalsHtml = signals.length
    ? signals.map((s) => '<span class="signal">' + esc(s.name) + ' ×' + ((s.hits && s.hits.length) || 1) + '</span>').join('')
    : '<span class="signal">未发现明显信号</span>';
  const adviceHtml = (res.advice || []).map((a, i) =>
    '<li><span class="advice-no">' + (i + 1) + '</span><p>' + esc(a) + '</p></li>').join('');

  const evidenceTitle = accepted ? '权威证据' : '相关线索';
  const evidenceDesc = accepted
    ? '从 ' + allEv.length + ' 条候选中精选 ' + ev.length + ' 条高相关证据'
    : '以下为最相近的 ' + ev.length + ' 条线索，仅作参考，不作为判定依据';
  const explanation = res.explanation || '暂未获取到足够的证据支持判断。';

  area.innerHTML =
    '<div class="result-head">' +
      '<div class="result-heading"><span class="step-no">02</span><h2>核查结果</h2><span class="result-id">#' + esc(String(id).toUpperCase()) + '</span></div>' +
      '<div class="result-actions">' +
        '<button type="button" class="btn-ghost" data-action="copy">复制核查卡片</button>' +
        '<button type="button" class="btn-ghost" data-action="new">再查一条</button>' +
      '</div>' +
    '</div>' +
    '<div class="result-grid">' +
      '<div class="result-main">' +
        '<article class="verdict-card tone-' + esc(tone) + '">' +
          '<div class="verdict-seal"><span class="' + (verdictText.length > 2 ? 'long' : '') + '">' + esc(verdictText) + '</span><small>VERDICT</small></div>' +
          '<div class="verdict-body">' +
            '<div class="verdict-kicker">核查结论</div>' +
            '<h3>' + esc(verdictText) + '<span class="verdict-sub">' + esc(res.conclusion || '') + '</span></h3>' +
            '<p>' + esc(explanation) + '</p>' +
          '</div>' +
          '<div class="confidence">' +
            '<div class="conf-ring" style="--p:' + Number(pct) + '"><div><strong>' + Number(pct) + '</strong><small>%</small></div></div>' +
            '<span>' + (accepted ? '证据匹配度' : '最高覆盖率') + '</span>' +
          '</div>' +
        '</article>' +
        '<div class="claim-block">' +
          '<div class="label-row"><span class="label">待核查说法</span><span class="tag tag-neut">抽取结果</span></div>' +
          '<p class="claim-text">' + esc(res.claim || '') + '</p>' +
          '<div class="claim-meta">' +
            '<span><b>主题</b>' + esc(topic.category || '未分类') + '</span>' +
            '<span><b>命中词</b>' + esc(terms.slice(0, 6).join(' / ') || '—') + '</span>' +
            '<span><b>用时</b>' + esc(String(res.latencyMs != null ? res.latencyMs : '—')) + ' ms</span>' +
          '</div>' +
        '</div>' +
        '<div class="evidence-head"><h3>' + evidenceTitle + '</h3><span>' + esc(evidenceDesc) + '</span></div>' +
        '<div class="evidence-list">' + evidenceHtml + '</div>' +
      '</div>' +
      '<aside class="result-side">' +
        '<div class="side-card">' +
          '<div class="side-card-head"><h4>判定依据</h4><span class="side-no">01</span></div>' +
          '<dl class="basis-list">' +
            '<div><dt>最相近档案</dt><dd>' + (top ? esc(top.id + ' · ' + (top.sourceOrg || '')) : '无') + '</dd></div>' +
            '<div><dt>检索得分</dt><dd>' + (diag.topScore != null ? Number(diag.topScore).toFixed(1) : '—') + '</dd></div>' +
            '<div><dt>关键词覆盖率</dt><dd>' + (diag.topCoverage != null ? Math.round(diag.topCoverage * 100) + '%' : '—') + '</dd></div>' +
            '<div><dt>与次优差距</dt><dd>' + gap + '</dd></div>' +
            '<div><dt>主题分类</dt><dd>' + esc(topic.category || '未分类') + '</dd></div>' +
            '<div><dt>判定路径</dt><dd>' + esc(decisionText) + '</dd></div>' +
          '</dl>' +
          '<p class="basis-note">' + decisionNote + '</p>' +
        '</div>' +
        '<div class="side-card risk-card tone-' + esc(risk.tone || 'good') + '">' +
          '<div class="side-card-head"><h4>传播风险</h4><span class="side-no">02</span></div>' +
          '<div class="risk-top"><span class="risk-level">' + esc((risk.level || '低') + '风险') + '</span><strong>' + esc(String(risk.score != null ? risk.score : 0)) + '<small>/100</small></strong></div>' +
          '<div class="risk-meter"><i style="width:' + Math.max(0, Math.min(100, Number(risk.score || 0))) + '%"></i></div>' +
          '<div class="risk-signals">' + signalsHtml + '</div>' +
          '<p class="risk-note">' + esc(risk.note || '') + '</p>' +
        '</div>' +
        '<div class="side-card advice-card">' +
          '<div class="side-card-head"><h4>行动建议</h4><span class="side-no">03</span></div>' +
          '<ol class="advice-list">' + adviceHtml + '</ol>' +
        '</div>' +
      '</aside>' +
    '</div>' +
    '<p class="result-disclaimer">' + esc(res.disclaimer || '结果基于本地知识库的检索证据生成，仅供核查参考。') + '</p>';

  state.lastResult = { result: res, recordId: id, createdAt: meta.createdAt || new Date().toISOString() };
}

/* ---------- 核查台：复制 / 重置 ---------- */
function buildCopyText() {
  const cur = state.lastResult;
  if (!cur) return '';
  const r = cur.result;
  const ev = r.evidence || [];
  const top = ev[0];
  const lines = [];
  lines.push('【清源核查】' + (r.verdictLabel || '') + ' — ' + (r.conclusion || ''));
  lines.push('待核查说法：' + (r.claim || ''));
  if (r.accepted) lines.push('证据匹配度：' + (r.confidencePercent != null ? r.confidencePercent : 0) + '%');
  else lines.push('最高关键词覆盖率：' + Math.round(Number((r.diagnostics || {}).topCoverage || 0) * 100) + '%（未达判定门槛）');
  lines.push('');
  lines.push('说明：' + (r.explanation || ''));
  if (top) {
    lines.push('');
    lines.push('最相近证据：' + (top.sourceOrg || '') + '《' + (top.sourceTitle || '') + '》');
    lines.push('原始来源：' + (top.sourceUrl || ''));
    const pts = top.evidence || [];
    if (pts.length) lines.push('证据要点：' + pts.join('；'));
  }
  lines.push('');
  lines.push('传播风险：' + ((r.risk && r.risk.level) || '低') + '（' + ((r.risk && r.risk.score) || 0) + '/100）');
  lines.push('提示：' + (r.disclaimer || ''));
  lines.push('—— 清源 · 网络信息核查智能体（本地原型）');
  return lines.join('\n');
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return; } catch (e) { /* 退回到 execCommand */ }
  }
  const previous = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  document.body.appendChild(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  ta.setSelectionRange(0, ta.value.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  ta.remove();
  if (previous && previous.focus) { try { previous.focus({ preventScroll: true }); } catch (e) { /* 忽略焦点恢复失败 */ } }
  if (!ok) throw new Error('复制失败，请手动选择结果文本复制。');
}

function handleResultAction(action) {
  if (action === 'copy') {
    const text = buildCopyText();
    if (!text) return;
    copyText(text).then(() => toast('核查卡片已复制，可直接粘贴到文档或群聊中。')).catch((e) => toast(e.message));
  } else if (action === 'new') {
    const input = $('#claimInput');
    input.value = '';
    $('#resultArea').hidden = true;
    $('#resultArea').innerHTML = '';
    $('#checkError').hidden = true;
    state.lastResult = null;
    pipeReset();
    input.focus();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function checkFromAnywhere(text) {
  $('#claimInput').value = text;
  const go = () => {
    runCheck();
    setTimeout(() => { $('#claimInput').focus(); }, 30);
  };
  if (currentRoute() !== 'workbench') {
    location.hash = '#/workbench';
    setTimeout(go, 90);
  } else {
    go();
  }
}

/* ---------- 核实档案 ---------- */
function renderArchiveFilters() {
  const wrap = $('#archiveFilters');
  if (!wrap) return;
  const verdicts = [['', '全部'], ['refuted', '不实'], ['supported', '属实'], ['misleading', '误导']];
  const cats = Object.keys((state.stats && state.stats.byCategory) || {});
  const chips = verdicts.map(([v, label]) =>
    '<button type="button" class="filter-chip' + (state.filters.verdict === v ? ' active' : '') + '" data-verdict="' + v + '">' + label + '</button>'
  ).join('');
  const opts = ['<option value="">全部主题</option>'].concat(cats.map((c) =>
    '<option value="' + esc(c) + '"' + (state.filters.category === c ? ' selected' : '') + '>' + esc(c) + '</option>'
  )).join('');
  wrap.innerHTML = chips + '<select class="category-select" id="archiveCategory" aria-label="按主题筛选">' + opts + '</select>';
}

let archiveDebounce = null;
async function loadArchive() {
  const seq = ++state.archiveSeq;
  const f = state.filters;
  const params = new URLSearchParams();
  if (f.q) params.set('q', f.q);
  if (f.category) params.set('category', f.category);
  if (f.verdict) params.set('verdict', f.verdict);
  try {
    const data = await api('/api/factbase' + (params.toString() ? '?' + params.toString() : ''));
    if (seq !== state.archiveSeq) return;
    renderArchive(data.items || [], data.total != null ? data.total : (data.items || []).length);
  } catch (e) {
    if (seq !== state.archiveSeq) return;
    $('#archiveGrid').innerHTML = '';
    $('#archiveEmpty').hidden = false;
    $('#archiveEmpty p').innerHTML = '档案加载失败。请确认本地服务正在运行，然后重试。<br><span class="subtle">' + esc(e.message) + '</span>';
    $('#archiveCount').textContent = '';
  }
}

function renderArchive(items, total) {
  const grid = $('#archiveGrid');
  const empty = $('#archiveEmpty');
  $('#archiveCount').textContent = total ? '共 ' + total + ' 条档案' + (state.filters.q || state.filters.category || state.filters.verdict ? ' · 当前为筛选结果' : ' · 按发布时间倒序整理') : '';
  if (!items.length) {
    grid.innerHTML = '';
    empty.hidden = false;
    empty.querySelector('p').innerHTML = '没有找到匹配的档案。<br>试试更短的关键词，或切换筛选条件。';
    return;
  }
  empty.hidden = true;
  grid.innerHTML = items.map((it) => {
    const tone = VERDICT_TONE[it.verdict] || 'muted';
    const url = safeUrl(it.sourceUrl);
    const org = it.sourceOrg || '';
    const date = String(it.publishDate || '').slice(0, 10);
    return '<article class="archive-card tone-' + esc(tone) + '">' +
      '<div class="archive-top"><span class="archive-id">' + esc(it.id || '') + ' · ' + esc(it.category || '') + '</span>' +
      '<span class="tag tag-' + esc(it.verdict || 'insufficient') + '">' + esc(VERDICT_LABEL[it.verdict] || '') + '</span></div>' +
      '<p class="archive-claim">' + esc(it.claim || '') + '</p>' +
      '<p class="archive-exp">' + esc(it.explanation || '') + '</p>' +
      '<div class="archive-meta"><span>' + esc(org) + '</span>' + (date ? '<span>' + esc(date) + '</span>' : '') + '</div>' +
      '<div class="archive-foot">' +
        (url ? '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">原始来源 ↗</a>' : '<span></span>') +
        '<button type="button" class="link-btn" data-check-claim="' + esc(it.claim || '') + '">核查相似说法 →</button>' +
      '</div>' +
    '</article>';
  }).join('');
}

/* ---------- 核查记录 ---------- */
async function loadHistory() {
  try {
    const data = await api('/api/history');
    state.history = data.items || [];
    state.historyLoaded = true;
    renderHistory();
    $('#historyTotal').textContent = state.history.length;
  } catch (e) {
    toast(e.message);
  }
}

function renderHistory() {
  const list = state.history;
  $('#historyTotal').textContent = list.length;
  $('#historyEmpty').hidden = list.length > 0;
  const clearBtn = $('#clearHistory');
  if (clearBtn) clearBtn.disabled = list.length === 0;
  $('#historyList').innerHTML = list.map((rec) => {
    const tone = VERDICT_TONE[rec.verdict] || 'muted';
    const d = fmtDateTime(rec.createdAt);
    return '<article class="history-item tone-' + esc(tone) + '">' +
      '<div class="history-when"><strong>' + esc(d.time) + '</strong><span>' + esc(d.date) + '</span></div>' +
      '<div class="history-main">' +
        '<p class="history-claim">' + esc(rec.input || rec.claim || '') + '</p>' +
        '<div class="history-tags"><span class="tag tag-' + esc(rec.verdict || 'insufficient') + '">' + esc(rec.verdictLabel || VERDICT_LABEL[rec.verdict] || '') + '</span>' +
          (rec.verdict === 'insufficient' || rec.verdict === 'conflict' ? '<span>证据不足 · 未作真伪判定</span>' : '<span>匹配度 ' + Number(rec.confidencePercent || 0) + '%</span>') +
          '<span>用时 ' + Number(rec.latencyMs || 0).toFixed(1) + ' ms</span>' +
        '</div>' +
      '</div>' +
      '<button type="button" class="btn-ghost" data-history-id="' + esc(rec.id) + '">查看结果 →</button>' +
    '</article>';
  }).join('');
}

function viewHistoryRecord(id) {
  const rec = state.history.find((x) => x.id === id);
  if (!rec) return;
  $('#claimInput').value = rec.input || rec.claim || '';
  $('#checkError').hidden = true;
  state.lastResult = null;
  const reveal = () => {
    pipeReset();
    renderResult(rec.result, { recordId: rec.id, createdAt: rec.createdAt });
    $('#resultArea').hidden = false;
    setTimeout(() => { $('#resultArea').scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 80);
  };
  if (currentRoute() !== 'workbench') {
    location.hash = '#/workbench';
    setTimeout(reveal, 80);
  } else {
    reveal();
  }
}

/* ---------- 事件绑定与启动 ---------- */
function bindEvents() {
  const input = $('#claimInput');
  $('#checkBtn').addEventListener('click', runCheck);
  input.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runCheck();
    }
  });
  input.addEventListener('input', () => { $('#checkError').hidden = true; });

  window.addEventListener('hashchange', showRoute);

  $('#resultArea').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (btn) handleResultAction(btn.dataset.action);
  });

  $('#archiveSearch').addEventListener('input', (e) => {
    state.filters.q = e.target.value.trim();
    clearTimeout(archiveDebounce);
    archiveDebounce = setTimeout(loadArchive, 180);
  });
  $('#archiveFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-verdict]');
    if (!btn) return;
    state.filters.verdict = btn.dataset.verdict;
    renderArchiveFilters();
    loadArchive();
  });
  $('#archiveFilters').addEventListener('change', (e) => {
    if (e.target && e.target.id === 'archiveCategory') {
      state.filters.category = e.target.value;
      loadArchive();
    }
  });
  $('#archiveGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-check-claim]');
    if (btn) checkFromAnywhere(btn.dataset.checkClaim);
  });
  $('#historyList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-history-id]');
    if (btn) viewHistoryRecord(btn.dataset.historyId);
  });
  $('#clearHistory').addEventListener('click', async () => {
    if (!state.history.length) return;
    if (!window.confirm('确定清空全部核查记录吗？此操作不可恢复。')) return;
    try {
      await api('/api/history', { method: 'DELETE' });
      state.history = [];
      renderHistory();
      loadStats();
      toast('核查记录已清空。');
    } catch (e) { toast(e.message); }
  });
}

function init() {
  const now = new Date();
  const week = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()];
  const dateEl = $('#topbarDate');
  if (dateEl) dateEl.textContent = now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日 · 星期' + week;
  renderSamples();
  bindEvents();
  if (!location.hash || !ROUTES[currentRoute()] || !/^#\/[a-z]+$/.test(location.hash)) {
    history.replaceState(null, '', '#/workbench');
  }
  showRoute();
  loadStats();
}

init();
