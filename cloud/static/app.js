'use strict';

/* ── theme ─────────────────────────────────────────────────
   The saved theme is applied by an inline script in index.html before first
   paint; this only handles the toggle. Presentation only — nothing here
   touches data. Storage is wrapped because it throws in some privacy modes,
   where the theme simply does not persist between visits. */
function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}
function setTheme(t) {
  if (t === 'dark') document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('lg_theme', t); } catch (e) {}
  // Unibox renders in an iframe on this page; tell it so the two panes match.
  const uf = $('unibox-frame');
  try { if (uf && uf.contentWindow) uf.contentWindow.postMessage({ type: 'lg-theme', theme: t }, '*'); } catch (e) {}
}

// The Unibox shows its own sidebar (with a CRM ｜ Unibox switch) while it is
// open; its CRM button asks this page to come back. Same origin only.
addEventListener('message', e => {
  const d = e && e.data;
  if (e.origin === location.origin && d && d.type === 'lg-view' && d.view === 'crm') switchView('crm');
});

// The Unibox pane has its own switch; a toggle there should move this page too.
addEventListener('message', e => {
  const d = e && e.data;
  if (!d || d.type !== 'lg-theme' || (d.theme !== 'dark' && d.theme !== 'light')) return;
  if (d.theme === 'dark') document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('lg_theme', d.theme); } catch (e2) {}
});

/* The iframe needs the theme on its very first paint, before any message can
   reach it — otherwise it flashes light inside a dark page. */
function uniboxSrc(deep) {
  const base = '/unibox/' + (deep || '');
  return base + (base.includes('?') ? '&' : '?') + 'theme=' + currentTheme();
}

/* ── tiny helpers ──────────────────────────────────────────── */
const $ = id => document.getElementById(id);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, opts = {}) {
  const method = opts.method || 'GET';
  // Only GETs are safe to auto-retry (mutations could double-apply). The worker
  // occasionally returns a transient 502/503/504/429 under cron load — retry
  // those a couple of times with a short backoff so the UI doesn't flash an error.
  const retriable = method === 'GET';
  const TRANSIENT = [429, 502, 503, 504];
  let lastErr;
  for (let attempt = 0; attempt < (retriable ? 3 : 1); attempt++) {
    if (attempt) await new Promise(res => setTimeout(res, 400 * attempt));
    let r;
    try {
      r = await fetch(path, {
        method,
        headers: opts.body ? { 'Content-Type': 'application/json' } : {},
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: opts.signal,
      });
    } catch (e) { if (e.name === 'AbortError') throw e; lastErr = e; continue; }          // network hiccup → retry
    if (retriable && TRANSIENT.includes(r.status)) { lastErr = new Error('HTTP ' + r.status); continue; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.detail || ('HTTP ' + r.status));
    return data;
  }
  throw lastErr || new Error('Request failed');
}

let toastTimer;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso); if (isNaN(d)) return '';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

/* ── state ─────────────────────────────────────────────────── */
const state = { me: null, crmUrl: '', lookupConfigured: false, entries: [], videos: [], version: -1, categories: [], team: [], stats: null, tab: 'leads',
  // Virtualised grid bookkeeping (see renderEntries).
  grid: { colW: null, rowH: 26, sig: '', tbody: null, win: null, cols: null, head: '', note: '' },
  page: 1, pageSize: 100, lastQs: null, loadSeq: 0, loadedPage: 0,
  // Grid sort. key '' = the server's default order (data-rich first, newest first).
  sort: { key: '', dir: 'desc' },
  linkDomains: [],
  // The platform tab. Remembered per machine; 'all' shows every platform.
  platform: (() => { try { return localStorage.getItem('lg_platform') || 'instagram'; } catch (e) { return 'instagram'; } })(),
  platforms: [], platformCounts: {}, dupOnly: false,
  pipeline: { stages: ['Leads', 'Responses', 'Closed', 'Failed'], nodes: [], byKey: {}, children: {} } };

/* ── auth / boot ───────────────────────────────────────────── */
async function boot() {
  const me = await api('/api/me');
  state.crmUrl = me.crm_url || '';
  state.lookupConfigured = !!me.lookup_configured;
  if (me.user) { state.me = me.user; showApp(); return; }
  showLogin(me.needs_setup);
}

function showLogin(needsSetup) {
  $('login-view').style.display = 'flex';
  $('app').style.display = 'none';
  const btn = $('login-btn');
  if (needsSetup) {
    $('login-title').textContent = 'Create the first account';
    $('login-sub').textContent = 'This account will be the admin.';
    $('login-display').style.display = 'block';
    btn.textContent = 'Create account'; btn.dataset.mode = 'setup';
  } else {
    $('login-title').textContent = 'Sign in';
    $('login-sub').textContent = 'SuperProfile Lead-Gen';
    $('login-display').style.display = 'none';
    btn.textContent = 'Sign in'; btn.dataset.mode = 'login';
  }
}

async function doLogin() {
  const mode = $('login-btn').dataset.mode;
  const username = $('login-user').value.trim();
  const password = $('login-pass').value;
  const err = $('login-error'); err.textContent = '';
  try {
    if (mode === 'setup') {
      await api('/api/setup', { method: 'POST', body: { username, password, display_name: $('login-display').value.trim() } });
    } else {
      await api('/api/login', { method: 'POST', body: { username, password } });
    }
    await boot();
  } catch (e) { err.textContent = e.message; }
}

function showApp() {
  $('login-view').style.display = 'none';
  $('app').style.display = 'flex';
  $('sidebar').style.display = 'flex';
  document.body.classList.add('has-sidebar');
  $('who').textContent = state.me.display_name || state.me.username;
  $('g-av').textContent = String(state.me.display_name || state.me.username || '?').trim().charAt(0).toUpperCase();
  // The sidebar can be hidden for a wider table; remembered per machine.
  try { document.body.classList.toggle('sb-hidden', localStorage.getItem('lg_sb') === 'hidden'); } catch (e) {}
  $('owner-name').textContent = state.me.display_name || state.me.username;
  if (state.me.is_admin) $('team-btn').style.display = '';
  loadCategories();
  loadTeam();
  loadPlatforms().then(loadPipeline).then(() => (deepLink ? runDeepLink() : switchTab('leads')));
  injectCountries();
  startPolling();
  // Warm the Unibox iframe in the background (hidden) so it's already booted
  // and authed via the shared lg_session before the first switch — no flash,
  // no perceived second login. switchView only toggles its visibility after.
  const uf = $('unibox-frame');
  if (uf && !uf.getAttribute('src')) uf.setAttribute('src', uniboxSrc(''));
}

/* ── pipeline classification tree ──────────────────────────── */
async function loadPipeline() {
  try {
    const r = await api('/api/pipeline');
    const p = { stages: r.stages || ['Leads', 'Responses', 'Closed', 'Failed'], nodes: r.nodes || [], byKey: {}, children: {} };
    for (const n of p.nodes) {
      p.byKey[n.key] = n;
      (p.children[n.parent || n.stage] = p.children[n.parent || n.stage] || []).push(n);
    }
    for (const k in p.children) p.children[k].sort((a, b) => a.sort - b.sort || a.label.localeCompare(b.label));
    state.pipeline = p;
  } catch { /* keep whatever we have */ }
}
// Top-level nodes of a stage, in order.
function pipeRoots(stage) { return state.pipeline.children[stage] || []; }
function pipeKids(key) { return state.pipeline.children[key] || []; }
// Breadcrumb of labels for a position key, e.g. "Interested › Relevant › Call Booked".
function pipeCrumb(key) {
  const out = [];
  let n = state.pipeline.byKey[key];
  let guard = 0;
  while (n && guard++ < 12) { out.unshift(n.label); n = n.parent ? state.pipeline.byKey[n.parent] : null; }
  return out.join(' › ');
}
// Indented <option> list of a stage's whole sub-tree (value = node key).
function pipeOptionsHtml(stage, cur) {
  let html = '<option value="">— set position —</option>';
  const walk = (nodes, depth) => nodes.forEach(n => {
    const pad = '  '.repeat(depth) + (depth ? '└ ' : '');
    html += `<option value="${esc(n.key)}"${n.key === cur ? ' selected' : ''}>${pad}${esc(n.label)}</option>`;
    walk(pipeKids(n.key), depth + 1);
  });
  walk(pipeRoots(stage), 0);
  // Keep an unknown/stale key visible so it isn't silently lost.
  if (cur && !state.pipeline.byKey[cur]) html += `<option value="${esc(cur)}" selected>${esc(cur)} (removed)</option>`;
  return html;
}

async function loadTeam() {
  try { const r = await api('/api/team'); state.team = r.team || []; } catch { state.team = []; }
}

/* ── categories (shared, editable) ─────────────────────────── */
async function loadCategories() {
  try { const r = await api('/api/categories'); state.categories = r.categories || []; }
  catch { state.categories = []; }
  fillCategorySelects();
}

function fillCategorySelects() {
  const opts = '<option value="">— none —</option>' + state.categories.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  for (const id of ['f-category', 'e-category']) {
    const s = $(id); if (!s) continue; const cur = s.value; s.innerHTML = opts; s.value = cur;
  }
  const cf = $('cat-filter'); if (cf) {
    const cur = cf.value;
    /* Only the curated list — one short, deliberate set of categories rather
       than every value that has ever been typed. The last entry opens the
       manage modal, so anything missing is one click from being added (and
       then it is both assignable and filterable). */
    cf.innerHTML = '<option value="">Any category</option>'
      + (state.categories || []).map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('')
      + '<option value="__add__">+ Add category…</option>';
    cf.value = cur;
  }
}

function openCat() {
  $('cat-bg').classList.add('open'); $('cat-msg').textContent = ''; renderCatList();
}
function renderCatList() {
  $('cat-list').innerHTML = state.categories.length
    ? state.categories.map(c => `<div class="cat-item"><span>${esc(c)}</span><button data-cat="${esc(c)}" title="Delete">🗑</button></div>`).join('')
    : '<div class="foot-hint">No categories yet.</div>';
  $('cat-list').querySelectorAll('button[data-cat]').forEach(b => { b.onclick = () => deleteCat(b.dataset.cat); });
}
async function addCat() {
  const name = $('cat-new').value.trim();
  const msg = $('cat-msg'); msg.className = 'add-msg'; msg.textContent = '';
  if (!name) return;
  try { await api('/api/categories', { method: 'POST', body: { name } }); $('cat-new').value = ''; await loadCategories(); renderCatList(); renderCatListIn('cl-cat-list'); }
  catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
}
async function deleteCat(name) {
  try {
    await api('/api/categories', { method: 'DELETE', body: { name } });
    await loadCategories();
    renderCatList();
    renderCatListIn('cl-cat-list');
  } catch (e) { toast(e.message); }
}

/* ── manage statuses & labels (add / delete, anyone) ───────────── */
function openClassify() {
  $('classify-bg').classList.add('open'); $('cl-msg').textContent = ''; loadClassify();
}
async function loadClassify() {
  try {
    const [st, lb] = await Promise.all([api('/api/statuses'), api('/api/labels')]);
    state.classify = { statuses: st.statuses || [], labels: lb.labels || [] };
    renderClassifyLists();
  } catch (e) { $('cl-msg').className = 'add-msg err'; $('cl-msg').textContent = e.message; }
}
function renderClassifyLists() {
  const c = state.classify || { statuses: [], labels: [] };
  const item = (text, delAttr, builtin) => `<div class="cat-item"><span>${esc(text)}</span>${builtin ? '<span class="foot-hint">built-in</span>' : `<button ${delAttr} title="Delete">🗑</button>`}</div>`;
  $('cl-status-list').innerHTML = c.statuses.length
    ? c.statuses.map(s => item(s.label, `data-skey="${esc(s.key)}"`, s.builtin)).join('')
    : '<div class="foot-hint">No statuses yet.</div>';
  $('cl-label-list').innerHTML = c.labels.length
    ? c.labels.map(l => item(l.name, `data-lname="${esc(l.name)}"`, l.builtin)).join('')
    : '<div class="foot-hint">No labels yet.</div>';
  $('cl-status-list').querySelectorAll('button[data-skey]').forEach(b => { b.onclick = () => deleteStatus(b.dataset.skey); });
  $('cl-label-list').querySelectorAll('button[data-lname]').forEach(b => { b.onclick = () => deleteLabel(b.dataset.lname); });
  renderCatListIn('cl-cat-list');
  renderNodeLists();
}

/* The Categories list appears in two places — the Manage modal and the small
   gear beside the Category dropdown — so the rendering is shared. */
function renderCatListIn(id) {
  const el = $(id); if (!el) return;
  el.innerHTML = (state.categories || []).length
    ? state.categories.map(c => `<div class="cat-item"><span>${esc(c)}</span><button data-cat="${esc(c)}" title="Delete">\u{1F5D1}</button></div>`).join('')
    : '<div class="foot-hint">No categories yet.</div>';
  el.querySelectorAll('button[data-cat]').forEach(b => { b.onclick = () => deleteCat(b.dataset.cat); });
}
// Delivery statuses (Closed) + Failure reasons (Failed) are pipeline sub-nodes.
function renderNodeLists() {
  const item = n => `<div class="cat-item"><span>${esc(n.label)}</span><span><button data-rn="${esc(n.key)}" title="Rename">✎</button> <button data-dn="${esc(n.key)}" title="Delete">🗑</button></span></div>`;
  const fill = (id, stage) => {
    const el = $(id); if (!el) return;
    const roots = pipeRoots(stage);
    el.innerHTML = roots.length ? roots.map(item).join('') : '<div class="foot-hint">None yet.</div>';
  };
  fill('cl-deliv-list', 'Closed');
  fill('cl-reason-list', 'Failed');
  document.querySelectorAll('#cl-deliv-list button[data-rn], #cl-reason-list button[data-rn]').forEach(b => { b.onclick = () => renameNode(b.dataset.rn); });
  document.querySelectorAll('#cl-deliv-list button[data-dn], #cl-reason-list button[data-dn]').forEach(b => { b.onclick = () => deleteNode(b.dataset.dn); });
}
async function addNode(stage, inputId) {
  const label = $(inputId).value.trim();
  const msg = $('cl-msg'); msg.className = 'add-msg'; msg.textContent = '';
  if (!label) return;
  try { await api('/api/pipeline', { method: 'POST', body: { stage, parent: '', label } }); $(inputId).value = ''; await pipeReload(); renderNodeLists(); loadEntries(); }
  catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
}
async function renameNode(key) {
  const label = prompt('Rename to:', subNodeLabel(key));
  if (label == null || !label.trim()) return;
  try { await api('/api/pipeline', { method: 'PATCH', body: { key, label: label.trim() } }); await pipeReload(); renderNodeLists(); loadEntries(); }
  catch (e) { toast(e.message); }
}
async function deleteNode(key) {
  if (!confirm(`Delete "${subNodeLabel(key)}"? Leads tagged with it move up to the stage.`)) return;
  try { await api('/api/pipeline', { method: 'DELETE', body: { key } }); await pipeReload(); renderNodeLists(); loadEntries(); }
  catch (e) { toast(e.message); }
}
async function addStatus() {
  const label = $('cl-status-new').value.trim();
  const msg = $('cl-msg'); msg.className = 'add-msg'; msg.textContent = '';
  if (!label) return;
  try { await api('/api/statuses', { method: 'POST', body: { label } }); $('cl-status-new').value = ''; await loadClassify(); await loadEntries(); }
  catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
}
async function deleteStatus(key) {
  try { await api('/api/statuses', { method: 'DELETE', body: { key } }); await loadClassify(); await loadEntries(); }
  catch (e) { toast(e.message); }
}
async function addLabel() {
  const name = $('cl-label-new').value.trim();
  const msg = $('cl-msg'); msg.className = 'add-msg'; msg.textContent = '';
  if (!name) return;
  try { await api('/api/labels', { method: 'POST', body: { name } }); $('cl-label-new').value = ''; await loadClassify(); await loadEntries(); }
  catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
}
async function deleteLabel(name) {
  try { await api('/api/labels', { method: 'DELETE', body: { name } }); await loadClassify(); await loadEntries(); }
  catch (e) { toast(e.message); }
}

/* ── manage pipeline tree (add / rename / delete nodes, anyone) ─ */
function openPipeline() {
  $('pipe-bg').classList.add('open'); $('pipe-msg').textContent = '';
  renderPipeTree();
  $('pipe-stage-sel').innerHTML = state.pipeline.stages.map(s => `<option>${esc(s)}</option>`).join('');
  updatePipeParents();
}
function renderPipeTree() {
  let html = '';
  for (const stage of state.pipeline.stages) {
    html += `<div class="pipe-stage">${esc(stage)}</div>`;
    const walk = (nodes, depth) => nodes.forEach(n => {
      html += `<div class="pipe-node" style="padding-left:${6 + depth * 18}px">` +
        `<span class="pn-label">${esc(n.label)}</span>` +
        `<span class="pn-acts">` +
        `<button data-add="${esc(n.key)}" title="Add sub-label">＋</button>` +
        `<button data-ren="${esc(n.key)}" data-cur="${esc(n.label)}" title="Rename">✎</button>` +
        `<button data-del="${esc(n.key)}" title="Delete">🗑</button></span></div>`;
      walk(pipeKids(n.key), depth + 1);
    });
    walk(pipeRoots(stage), 0);
  }
  const box = $('pipe-tree'); box.innerHTML = html || '<div class="foot-hint">No nodes.</div>';
  box.querySelectorAll('button[data-add]').forEach(b => b.onclick = () => quickAddChild(b.dataset.add));
  box.querySelectorAll('button[data-ren]').forEach(b => b.onclick = () => renamePipeNode(b.dataset.ren, b.dataset.cur));
  box.querySelectorAll('button[data-del]').forEach(b => b.onclick = () => deletePipeNode(b.dataset.del));
}
function updatePipeParents() {
  const stage = $('pipe-stage-sel').value;
  let html = `<option value="">(top level of ${esc(stage)})</option>`;
  const walk = (nodes, depth) => nodes.forEach(n => { html += `<option value="${esc(n.key)}">${'— '.repeat(depth + 1)}${esc(n.label)}</option>`; walk(pipeKids(n.key), depth + 1); });
  walk(pipeRoots(stage), 0);
  $('pipe-parent-sel').innerHTML = html;
}
async function pipeReload() { await loadPipeline(); renderPipeTree(); updatePipeParents(); refreshPositionFilter(); }
async function addPipeNode() {
  const stage = $('pipe-stage-sel').value, parent = $('pipe-parent-sel').value, label = $('pipe-new').value.trim();
  const msg = $('pipe-msg'); msg.className = 'add-msg'; msg.textContent = '';
  if (!label) return;
  try { await api('/api/pipeline', { method: 'POST', body: { stage, parent, label } }); $('pipe-new').value = ''; await pipeReload(); msg.className = 'add-msg ok'; msg.textContent = '✓ Added.'; }
  catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
}
async function quickAddChild(parentKey) {
  const node = state.pipeline.byKey[parentKey]; if (!node) return;
  const label = prompt(`New sub-label under "${pipeCrumb(parentKey)}":`);
  if (!label || !label.trim()) return;
  try { await api('/api/pipeline', { method: 'POST', body: { stage: node.stage, parent: parentKey, label: label.trim() } }); await pipeReload(); toast('Added'); }
  catch (e) { toast(e.message); }
}
async function renamePipeNode(key, cur) {
  const label = prompt('Rename:', cur);
  if (!label || !label.trim() || label.trim() === cur) return;
  try { await api('/api/pipeline', { method: 'PATCH', body: { key, label: label.trim() } }); await pipeReload(); loadEntries(); toast('Renamed'); }
  catch (e) { toast(e.message); }
}
async function deletePipeNode(key) {
  const kids = pipeKids(key).length;
  if (!confirm(`Delete "${pipeCrumb(key)}"${kids ? ` and its ${kids} sub-label(s)` : ''}?\nLeads sitting here move up to the parent.`)) return;
  try { await api('/api/pipeline', { method: 'DELETE', body: { key } }); await pipeReload(); loadEntries(); toast('Deleted'); }
  catch (e) { toast(e.message); }
}

/* ── add-a-lead form + live preview ────────────────────────── */
function currentForm() {
  return {
    platform: $('f-platform') ? ($('f-platform').value || 'instagram') : 'instagram',
    p_display: $('f-pdisplay') ? $('f-pdisplay').value.trim() : '',
    p_audience: $('f-paud') ? $('f-paud').value.trim() : '',
    p_last_activity: $('f-plast') ? $('f-plast').value.trim() : '',
    p_price: $('f-pprice') ? $('f-pprice').value.trim() : '',
    social_url: $('f-social').value.trim(),
    email: $('f-email').value.trim(),
    first_name: $('f-firstname').value.trim(),
    notes: $('f-notes').value.trim(),
    category: $('f-category').value,
    country: $('f-country') ? $('f-country').value.trim() : '',
  };
}

const runPreview = debounce(async () => {
  const f = currentForm();
  const box = $('preview');
  if (!f.social_url && !f.email) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="spin">Checking…</div>';
  let res;
  try { res = await api('/api/check', { method: 'POST', body: f }); }
  catch (e) { box.innerHTML = `<div class="sig red"><span class="ic">⚠️</span><span class="tx">${esc(e.message)}</span></div>`; return; }
  renderSignals(box, res);
}, 350);

function renderSignals(box, res) {
  box.innerHTML = '';
  // Signal 1 — duplicate by username (our own dedup).
  if (res.handle) {
    if (res.dup && res.dup.source === 'master') {
      box.appendChild(sig('blue', '📄',
        `<b>Already in the master sheet.</b> Owner: <b>${esc(res.dup.owner || '—')}</b>` +
        `<small>${res.dup.email ? esc(res.dup.email) + ' · ' : ''}open it in the list to edit — no need to re-add.</small>`));
    } else if (res.dup) {
      box.appendChild(sig('red', '🚫',
        `<b>Duplicate username.</b> Already added by <b>${esc(res.dup.owner || res.dup.created_by)}</b>` +
        `<small>on ${esc(fmtDate(res.dup.created_at))}${res.dup.email ? ' · ' + esc(res.dup.email) : ''}</small>`));
    } else if (!res.email_dup) {
      box.appendChild(sig('green', '✨', `<b>New username.</b> Not in the master sheet or prior entries.`));
    }
  }
  // Signal 1b — same email already a lead in our DB (independent of username).
  if (res.email_dup) {
    const e = res.email_dup;
    box.appendChild(sig(e.source === 'master' ? 'blue' : 'red', '📧',
      `<b>Email already in our database.</b> This lead already exists on this platform` +
      (e.owner || e.created_by ? ` — added by <b>${esc(e.owner || e.created_by)}</b>` : '') + '.' +
      `<small>${e.handle && !/:email:/.test(e.handle) ? esc(e.handle.includes(':') ? e.handle.replace(/^[a-z0-9]+:/, '') : '@' + e.handle) + ' · ' : ''}${e.created_at ? esc(fmtDate(e.created_at)) : ''}${e.source === 'master' ? ' · master sheet' : ''}</small>`));
  }
  // Signal 2 — prior Instantly conversation (via the CRM), independent of #1.
  renderCrmSignal(box, res.crm, res.email);
}

function renderCrmSignal(box, crm, email) {
  if (!crm) return;
  if (crm.error) { box.appendChild(sig('muted', '⚠️', `Prior-conversation check unavailable<small>${esc(crm.error)}</small>`)); return; }
  const s = crm.signal;
  if (!s || !s.known) {
    box.appendChild(sig('green', '📭', `<b>No prior conversation.</b> No replies from this lead in our records — safe to pursue.`));
    return;
  }
  const camps = (s.campaigns || []).join(', ');
  if (s.replied) {
    box.appendChild(sig('red', '💬',
      `<b>Prior conversation — do NOT re-pitch.</b>` +
      `<small>${s.status ? 'Status: ' + esc(s.status) + ' · ' : ''}${s.poc ? 'POC: ' + esc(s.poc) + ' · ' : ''}` +
      `${s.last_reply_at ? 'Last reply ' + esc(fmtDate(s.last_reply_at)) : ''}${camps ? ' · ' + esc(camps) : ''}</small>`));
  } else {
    box.appendChild(sig('orange', '📨',
      `<b>Contacted before, never replied.</b> Still OK to reach out.` +
      `<small>${s.status ? 'Status: ' + esc(s.status) + ' · ' : ''}${camps ? esc(camps) : ''}` +
      `${s.last_contact_at ? ' · Last contact ' + esc(fmtDate(s.last_contact_at)) : ''}</small>`));
  }
}

/* ── read-only conversation popup (Responses tab) ─────────────── */
function convDateTime(ts) {
  if (!ts) return '';
  try { const d = new Date(ts); return isNaN(d) ? esc(ts) : esc(d.toLocaleString()); } catch (e) { return esc(ts); }
}
// Trim the trailing quoted reply-chain ("On <date> … wrote:", ">" lines,
// original-message headers) — it just repeats the previous message, which is
// already shown as its own bubble. Falls back to full text if it strips all.
function convStripQuoted(t) {
  if (!t) return t;
  const lines = t.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const nextTwo = lines.slice(i, i + 3).join(' ');
    if (/^\s*>/.test(ln)) break;
    if (/^\s*-{2,}\s*Original Message\s*-{2,}/i.test(ln)) break;
    if (/^\s*From:\s?.+/i.test(ln) && /\b(Sent|To|Date):/i.test(nextTwo)) break;
    if (/^\s*On\b.+/i.test(ln) && /(wrote:|<[^\s>]+@[^\s>]+>)/i.test(nextTwo)) break;
    out.push(ln);
  }
  const r = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return r || t.trim();
}
function convMsgHtml(m) {
  const them = m.ue_type === 2;                 // 2 = lead reply; 1/3 = our send
  const who = them ? (m.from_email || 'Lead') : 'You';
  let text = (m.body_text || '').trim();
  if (!text && m.body_html) text = m.body_html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim();
  if (!text) text = m.preview || '';
  text = convStripQuoted(text);
  const body = esc(text) || '<i>(no content)</i>';
  return `<div class="cmsg ${them ? 'them' : 'us'}">`
    + `<div class="cmsg-h"><b>${esc(who)}</b> · ${convDateTime(m.timestamp_email)}${m.campaign_name ? ' · ' + esc(m.campaign_name) : ''}</div>`
    + `<div class="cmsg-b">${body}</div></div>`;
}
async function openConvModal(e) {
  const bg = $('conv-bg'); bg.classList.add('open');
  if (!bg._wired) {
    bg._wired = true;
    $('conv-close').onclick = () => bg.classList.remove('open');
    bg.addEventListener('click', ev => { if (ev.target === bg) bg.classList.remove('open'); });
    document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && bg.classList.contains('open')) bg.classList.remove('open'); });
  }
  $('conv-title').textContent = (e.first_name ? e.first_name + ' · ' : '') + leadName(e)
    + (e.platform && e.platform !== 'instagram' ? ' · ' + platName(e.platform) : '');
  $('conv-body').innerHTML = '<div class="empty">Loading conversation…</div>';
  let d;
  try { d = await api('/api/lead/detail?entry_id=' + encodeURIComponent(e.id)); }
  catch (err) { $('conv-body').innerHTML = `<div class="empty">${esc(err.message)}</div>`; return; }
  const en = d.entry || e, dl = en.deal || {};
  const det = [];
  const row = (k, v) => { if (v) det.push(`<span class="cd"><span class="k">${esc(k)}</span> <span class="v">${v}</span></span>`); };
  row('Email', en.email ? esc(en.email) : '');
  row(en.platform && en.platform !== 'instagram' ? platName(en.platform) : 'Handle', en.social_url
    ? `<a href="${esc(en.social_url)}" target="_blank" rel="noopener">${esc(leadName(en))}</a>`
    : (en.profile ? esc(leadName(en)) : '<span class="muted">no profile link yet</span>'));
  row('Stage', [en.stage, en.position].filter(Boolean).map(esc).join(' › '));
  row('Status', en.status ? esc(en.status) : '');
  row('Label', en.label ? esc(en.label) : '');
  row('POC', (en.crm && en.crm.poc) ? esc(en.crm.poc) : '');
  row('Added by', en.lead_owner ? esc(en.lead_owner) : '');
  row('Category', en.category ? esc(en.category) : '');
  row('Quoted rate', (dl.final_rate || dl.initial_rate) ? esc(dl.final_rate || dl.initial_rate) : '');
  row('Deliverables', dl.deliverables ? esc(dl.deliverables) : '');
  row('Notes', en.notes ? esc(en.notes).replace(/\n/g, '<br>') : '');
  const emails = d.emails || [];
  /* A lead can sit in Responses because Instantly counted a reply while we hold
     none of that thread's messages — the bodies were never ingested, and for old
     threads Instantly no longer serves them at all. Without this the popup showed
     only our outbound mail and looked broken. Say what is actually going on. */
  const convs = d.conversations || [];
  const claimed = convs.reduce((t, c) => t + (c.lead_reply_count || 0), 0);
  const held = emails.filter(m => Number(m.ue_type) === 2).length;
  let gap = '';
  if (claimed > held) {
    const missing = claimed - held;
    const otherAddr = convs
      .filter(c => (c.lead_reply_count || 0) > 0 && c.email && c.email.toLowerCase() !== String(en.email || '').toLowerCase())
      .map(c => c.email);
    const when = convs.map(c => c.last_lead_msg_at).filter(Boolean).sort().pop();
    gap = '<div class="conv-gap">⚠️ <b>' + missing + ' repl' + (missing === 1 ? 'y' : 'ies')
      + ' on record' + (when ? ' (last ' + esc(fmtDate(when)) + ')' : '')
      + ', but the message text is not stored.</b>'
      + (otherAddr.length ? '<br>The reply came from <b>' + esc(otherAddr.join(', ')) + '</b>, a different address to the one on this lead.' : '')
      + '<br><span class="muted">Instantly no longer returns that thread, so it cannot be re-fetched. The lead is correctly in Responses.</span></div>';
  }
  const thread = emails.length ? emails.slice().reverse().map(convMsgHtml).join('') : '<div class="empty">No emails on record for this lead.</div>';
  const sec = (title, items, fn) => items && items.length ? `<div class="conv-sec"><h4>${esc(title)} (${items.length})</h4>${items.map(fn).join('')}</div>` : '';
  const vids = sec('Videos', d.videos, v => `<div>${v.url ? `<a href="${esc(v.url)}" target="_blank" rel="noopener">${esc((v.url || '').replace(/^https?:\/\//, '').slice(0, 55))}</a>` : esc(v.lead_name || '—')}${v.budget ? ' · ' + esc(v.budget) : ''}${v.date_posted ? ' · ' + esc(fmtDate(v.date_posted)) : ''}</div>`);
  const notes = sec('Notes', d.notes, n => `<div><b>${esc(n.author || '')}</b> <span class="muted">${esc(fmtDate(n.created_at))}</span><br>${esc(n.text || '').replace(/\n/g, '<br>')}</div>`);
  const act = sec('Activity', d.activity, a => `<div class="muted small">${esc(fmtDate(a.created_at))} · ${esc(a.author || '')} · ${esc(a.kind || '')}${a.detail ? ': ' + esc(a.detail) : ''}</div>`);
  const xp = d.other_platforms || [];
  const xplat = xp.length ? `<div class="conv-sec xplat-sec"><h4>Same email on other platforms (${xp.length})</h4><div class="xplat">${xp.map(o =>
    `<div class="xplat-row"><span class="pn" style="--pc:${platVar(o.platform)}">${esc(platName(o.platform))}</span>`
    + `<span class="muted">${esc(o.profile || o.p_display || '—')}</span><span>${esc(o.stage || '—')}</span>`
    + `<span class="muted">${esc(o.status || '—')} · ${esc(o.lead_manager || o.lead_owner || '—')}</span>`
    + `<button class="hbtn" data-xopen="${o.id}">Open</button></div>`).join('')}</div></div>` : '';
  const cv = d.conversations || [];
  const camps = cv.length ? sec('Campaigns with this email', cv, c =>
    `<div>${esc(c.campaign_name || '(no campaign)')} <span class="pn conv-plat" style="--pc:${platVar(c.platform)}">${esc(platName(c.platform))}</span>`
    + ` <span class="muted small">${esc(c.status || '')}${c.lead_reply_count ? ' · ' + c.lead_reply_count + (c.lead_reply_count === 1 ? ' reply' : ' replies') : ''}</span></div>`) : '';
  const extras = [camps, vids, notes, act].filter(Boolean).join('');
  $('conv-body').innerHTML =
    `<div class="conv-top">${det.join('') || '<span class="muted">—</span>'}</div>`
    + xplat
    + (extras ? `<div class="conv-extras">${extras}</div>` : '')
    + `<div class="conv-thread full"><div class="conv-thread-h">Conversation (${emails.length})</div>${gap}${thread}</div>`;
  $('conv-body').querySelectorAll('[data-xopen]').forEach(b => b.onclick = () => {
    const o = xp.find(x => String(x.id) === b.dataset.xopen);
    if (o) openConvModal(o);
  });
}

function sig(tone, ic, html) {
  const e = el('div', 'sig ' + tone);
  e.innerHTML = `<span class="ic">${ic}</span><span class="tx">${html}</span>`;
  return e;
}

async function addLead() {
  const f = currentForm();
  const msg = $('add-msg'); msg.className = 'add-msg'; msg.textContent = '';
  if (!f.social_url) { msg.className = 'add-msg err'; msg.textContent = 'Enter the ' + platName(f.platform) + ' profile link or handle.'; return; }
  $('add-btn').disabled = true;
  try {
    const res = await api('/api/entries', { method: 'POST', body: f });
    if (res.saved) {
      msg.className = 'add-msg ok'; msg.textContent = '✓ Lead added.';
      $('f-social').value = ''; $('f-email').value = ''; $('f-firstname').value = ''; $('f-notes').value = ''; $('f-category').value = ''; $('preview').innerHTML = '';
      updateAddForm();   // clears the platform fields and the "Also on" note
      toast('Lead added to ' + platName(res.entry.platform) + ' — ' + (res.entry.profile || res.entry.handle));
      await loadEntries();
    } else {
      const d = res.duplicate || {};
      msg.className = 'add-msg err';
      msg.textContent = d.source === 'master'
        ? `Already in the master sheet (owner ${d.owner || '—'}). Find ${String(d.handle || '').replace(/^[a-z0-9]+:(email:)?/, '')} in the list to edit it.`
        : d.matched_on === 'email'
          ? `Not added — this email is already a ${platName(f.platform)} lead${d.handle ? ` (${String(d.handle || '').replace(/^[a-z0-9]+:(email:)?/, '')})` : ''}, added by ${d.owner || d.created_by || 'someone'} on ${fmtDate(d.created_at)}.`
          : `Not added — ${String(d.handle || '').replace(/^[a-z0-9]+:(email:)?/, '')} is already a ${platName(f.platform)} lead, added by ${d.owner || d.created_by || 'someone'} on ${fmtDate(d.created_at)}.`;
    }
  } catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
  finally { $('add-btn').disabled = false; }
}

/* ── entries list ──────────────────────────────────────────── */
function filterParams() {
  const p = new URLSearchParams();
  const q = $('search').value.trim(); if (q) p.set('q', q);
  const of = $('owner-filter').value; if (of) p.set('owner', of);
  const mf = $('manager-filter') ? $('manager-filter').value : ''; if (mf) p.set('manager', mf);
  const lf = $('link-filter') ? $('link-filter').value : ''; if (lf) p.set('link_domain', lf);
  const cf = $('cat-filter').value; if (cf) p.set('category', cf);
  const ct = $('country-filter') ? $('country-filter').value : ''; if (ct) p.set('country', ct);
  const stt = $('status-filter') ? $('status-filter').value : ''; if (stt) p.set('status', stt);
  const lbl = $('label-filter') ? $('label-filter').value : ''; if (lbl) p.set('label', lbl);
  const otr = $('outreach-filter') ? $('outreach-filter').value : ''; if (otr) p.set('outreach', otr);
  const hm = $('email-filter') ? $('email-filter').value : ''; if (hm) p.set('email', hm);
  const cpf = $('campaign-filter') ? $('campaign-filter').value : ''; if (cpf) p.set('campaign', cpf);
  // Delivery-status filter applies only on the Closed tab (it's the lead's
  // Closed sub-node / position).
  if (state.tab === 'closed') { const dv = $('delivery-filter') ? $('delivery-filter').value : ''; if (dv) p.set('position', dv); }
  if (state.tab === 'failed') { const rv = $('reason-filter') ? $('reason-filter').value : ''; if (rv) p.set('position', rv); }
  if (state.tab && state.tab !== 'all' && state.tab !== 'videos' && state.tab !== 'partners') p.set('tab', state.tab);
  const bio = $('bio-search') ? $('bio-search').value.trim() : '';
  if (bio) p.set('bio', bio);
  if ($('active30') && $('active30').classList.contains('active')) p.set('active30', '1');
  const from = $('date-from').value; if (from) p.set('from', from);
  const to = $('date-to').value; if (to) p.set('to', to);
  if (state.platform) p.set('platform', state.platform);
  if (state.dupOnly) p.set('dup', '1');
  return p;
}

async function loadEntries(opts) {
  if (state.tab === 'videos' || state.tab === 'partners') {
    state.loadSeq++; setGridBusy('');   // drop any lead page still in flight
    if (state.loadAbort) { state.loadAbort.abort(); state.loadAbort = null; }
    return state.tab === 'videos' ? loadVideos() : loadPartners();
  }
  const quiet = !!(opts && opts.quiet);   // background refresh: no dimming
  let data;
  // Only the page on screen is fetched (server-side paging). Sending the whole
  // filtered set — ~28k rows, ~40 MB — made every tab switch take minutes on a
  // slow route and ran the worker out of memory (2026-12-10).
  const qs = filterParams();
  if (state.sort.key) { qs.set('sort', state.sort.key); qs.set('dir', state.sort.dir); }
  // A changed filter / tab / search / sort is a new result set, so jump back to
  // page 1. The 12s background refresh sends the SAME query, so it keeps your page.
  const qsKey = qs.toString();
  if (state.lastQs !== null && qsKey !== state.lastQs) state.page = 1;
  // loadedPage 0 = nothing on screen yet: that's a first load, not a flip.
  const pageFlip = state.loadedPage > 0 && qsKey === state.lastQs && state.page !== state.loadedPage;
  state.lastQs = qsKey;
  qs.set('limit', String(state.pageSize));
  qs.set('offset', String((state.page - 1) * state.pageSize));
  // A page flip reuses the dropdown vocabularies already loaded (owners,
  // campaigns, countries…) — about half of each response — so ask without them.
  if (pageFlip) qs.set('lite', '1');
  const seq = ++state.loadSeq;
  // Cancel the request this one supersedes: on a slow route it would otherwise
  // keep downloading and compete with the one that matters.
  if (state.loadAbort) state.loadAbort.abort();
  const ctl = state.loadAbort = new AbortController();
  // On a slow route a page can take 10 s+; without this a click looks ignored.
  if (!quiet) setGridBusy(pageFlip ? `Loading page ${state.page.toLocaleString()}…` : 'Loading leads…');
  try { data = await api('/api/entries?' + qs.toString(), { signal: ctl.signal }); }
  catch (e) { if (e.name === 'AbortError') return; if (seq === state.loadSeq) { setGridBusy(''); $('list').innerHTML = `<div class="empty">${esc(e.message)}</div>`; } return; }
  if (seq !== state.loadSeq) return;   // a newer page / filter request has superseded this one
  state.loadAbort = null;
  setGridBusy('');
  state.entries = data.entries; state.version = data.version; state.loadedPage = state.page;
  state.grandTotal = data.grand_total;
  // Exact count matching the current filter.
  state.filteredTotal = data.filtered_total != null ? data.filtered_total : data.grand_total;
  if (data.lite) {
    if (!state.entries.length && state.page > 1 && state.page > pageCount()) { state.page = pageCount(); return loadEntries(); }
    return renderEntries();
  }
  if (data.platform_counts) { state.platformCounts = data.platform_counts; renderPlatBar(); }
  state.owners = data.owners || [];
  if (data.campaigns) { state.campaignList = data.campaigns; refreshCampaignFilter(); }
  state.statuses = data.statuses || [];
  state.labels = data.labels || [];
  // Rows were deleted or re-filtered under us and this page is now past the end.
  if (!state.entries.length && state.page > 1 && state.page > pageCount()) { state.page = pageCount(); return loadEntries(); }
  renderEntries();
  fillCategorySelects();
  state.countries = data.countries || [];
  refreshCountryFilter();
  // Suggestions for the two free-text country inputs, so people converge on
  // one spelling instead of inventing "USA" beside "United States".
  const dl = $('country-list');
  if (dl) dl.innerHTML = state.countries.map(c => `<option value="${esc(c.name)}">`).join('');
  refreshOwnerFilter();
  refreshManagerFilter();
  refreshClassifyFilters();
  // These two are their own requests and don't depend on which page you're on.
  if (!pageFlip) { refreshLinkFilter(); loadStats(); }
}

// Dims the grid and shows a pill while a request is in flight; '' clears it.
function setGridBusy(label) {
  let pill = $('grid-busy');
  if (!pill) { pill = document.createElement('div'); pill.id = 'grid-busy'; pill.setAttribute('role', 'status'); document.body.appendChild(pill); }
  pill.textContent = label;
  pill.style.display = label ? '' : 'none';
  $('list').classList.toggle('busy', !!label);
}

// The Position filter lists the current tab's stage sub-tree (all stages on the
// All/Videos tabs). Rolls up: picking a node also matches everything under it.
function refreshPositionFilter() {
  const sel = $('pos-filter'); if (!sel) return;
  const cur = sel.value;
  const stage = STAGE_OF_TAB[state.tab];
  let html = '<option value="">Any position</option>';
  const walk = (nodes, depth) => nodes.forEach(n => {
    html += `<option value="${esc(n.key)}">${'  '.repeat(depth) + (depth ? '└ ' : '')}${esc(n.label)}</option>`;
    walk(pipeKids(n.key), depth + 1);
  });
  if (stage) { walk(pipeRoots(stage), 0); }
  else { state.pipeline.stages.forEach(s => { html += `<option value="" disabled>── ${esc(s)} ──</option>`; walk(pipeRoots(s), 0); }); }
  sel.innerHTML = html; sel.value = cur;
}
const STAGE_OF_TAB = { leads: 'Leads', responses: 'Responses', closed: 'Closed', failed: 'Failed' };

// Delivery status (Closed sub-nodes) and Reason for failure (Failed sub-nodes)
// are both stored as the lead's `position`. One label lookup covers both.
function subNodeLabel(pos) {
  if (!pos) return '';
  const n = pipeRoots('Closed').concat(pipeRoots('Failed')).find(x => x.key === pos);
  return n ? n.label : (pipeCrumb(pos) || pos);
}
// Fill a stage-scoped sub-node filter (delivery on Closed, reason on Failed).
function fillSubFilter(selId, stage, anyLabel) {
  const sel = $(selId); if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = `<option value="">${esc(anyLabel)}</option>`
    + pipeRoots(stage).map(n => `<option value="${esc(n.key)}">${esc(n.label)}</option>`).join('')
    + '<option value="__unset">— not set —</option>';
  sel.value = cur;
}
function fillDeliveryFilter() { fillSubFilter('delivery-filter', 'Closed', 'Any delivery status'); }
function fillReasonFilter() { fillSubFilter('reason-filter', 'Failed', 'Any reason'); }

// Fill the Stage / Status / Label filter dropdowns from the loaded vocabulary.
// Stage mirrors the active tab (picking it switches tab); Status/Label narrow
// the current view. Existing Status/Label selections survive a reload.
function refreshClassifyFilters() {
  // (The Stage dropdown was removed — the tab bar already selects the stage.)
  const stSel = $('status-filter');
  if (stSel) {
    const cur = stSel.value;
    stSel.innerHTML = '<option value="">Any status</option>'
      + (state.statuses || []).map(o => `<option value="${esc(o.key)}">${esc(o.label)}</option>`).join('');
    stSel.value = cur;
  }
  const lbSel = $('label-filter');
  if (lbSel) {
    const cur = lbSel.value;
    lbSel.innerHTML = '<option value="">Any label</option>'
      + (state.labels || []).map(o => `<option value="${esc(o)}">${esc(o)}</option>`).join('')
      ;  // Outreach and Email have their own dropdowns now.
    lbSel.value = cur;
  }
}

// Summary line for the current date range (authoritative counts, not capped by
// the list limit).
async function loadStats() {
  const p = new URLSearchParams();
  const from = $('date-from').value; if (from) p.set('from', from);
  const to = $('date-to').value; if (to) p.set('to', to);
  if (state.platform) p.set('platform', state.platform);
  try {
    const s = await api('/api/stats?' + p.toString());
    state.stats = s;
    const span = (from || to) ? `${from || '…'} → ${to || '…'}` : 'all time';
    $('date-summary').innerHTML =
      `<b>${s.totals.leads}</b> leads · <b>${s.totals.with_email}</b> with email · <span class="foot-hint">${esc(span)}</span>`;
  } catch (e) { $('date-summary').textContent = ''; }
}

// The link-in-bio dropdown lists the platforms actually present in the data,
// with counts, so you pick rather than guess at spellings.
async function refreshLinkFilter() {
  const sel = $('link-filter'); if (!sel) return;
  let d;
  try { d = await api('/api/entries/ig-domains'); } catch { return; }
  state.linkDomains = d.domains || [];
  const cur = sel.value;
  sel.innerHTML = '<option value="">Any link in bio</option>'
    + (d.with_link ? `<option value="__any__">— Has a link (${d.with_link.toLocaleString()}) —</option>` : '')
    + (d.without_link ? `<option value="__none__">— No link (${d.without_link.toLocaleString()}) —</option>` : '')
    + state.linkDomains.map(x => `<option value="${esc(x.domain)}">${esc(x.domain)} (${x.n.toLocaleString()})</option>`).join('');
  sel.value = cur;
}

// A Lead Owner is always a CRM teammate, so this list comes from the team
// rather than from whatever names happen to be in the data. (The field is
// still lead_manager in the database and API — this is a label change only.)
function refreshManagerFilter() {
  const sel = $('manager-filter'); if (!sel || !sel.setOptions) return;
  const team = (state.team || []).slice().sort((a, b) => a.localeCompare(b));
  sel.setOptions([{ value: '__none__', label: '— No lead owner —' }, ...team.map(n => ({ value: n, label: n }))]);
}

/* Countries actually present, commonest first — there is no curated list to
   draw on, and ordering by volume puts the four that matter at the top.
   Coverage is partial (7,168 of 24,444), so "No country" is offered too. */
function refreshCountryFilter() {
  const sel = $('country-filter'); if (!sel) return;
  const cur = sel.value;
  const list = state.countries || [];
  sel.innerHTML = '<option value="">Any country</option>'
    + '<option value="__none__">— No country —</option>'
    + list.map(c => `<option value="${esc(c.name)}">${esc(c.name)} (${c.n})</option>`).join('');
  sel.value = cur;
}

// Campaign names, with the workspace for the ones outside the main workspace
// (two workspaces can hold campaigns with the same name).
function refreshCampaignFilter() {
  const sel = $('campaign-filter'); if (!sel || !sel.setOptions) return;
  sel.setOptions((state.campaignList || []).map(c => ({ value: c.id, label: c.name + (c.ws && c.ws !== 1 && c.ws_name ? ` · ${c.ws_name}` : '') })));
}

function refreshOwnerFilter() {
  const sel = $('owner-filter'); if (!sel || !sel.setOptions) return;
  const owners = (state.owners && state.owners.length)
    ? state.owners
    : [...new Set(state.entries.map(e => e.lead_owner).filter(Boolean))].sort();
  sel.setOptions(owners.map(o => ({ value: o, label: o })));
}

/* A searchable, multi-pick dropdown standing in for a <select>. Same surface
   the rest of the code already uses: .value (comma-joined picks; '' = any),
   .onchange, and setOptions([{value,label}]). Picks survive an options
   refresh, so the background reload never drops what you chose. */
function mselInit(el) {
  const label = el.dataset.label || '';
  el._sel = new Set(); el._opts = [];
  el.innerHTML = '<button type="button" class="msel-btn"></button>'
    + '<div class="msel-pop" hidden><input class="msel-q" placeholder="Search…" autocomplete="off">'
    + '<div class="msel-list"></div><div class="msel-foot"><button type="button" class="msel-clear">Clear</button></div></div>';
  const btn = el.querySelector('.msel-btn'), pop = el.querySelector('.msel-pop'), q = el.querySelector('.msel-q'), list = el.querySelector('.msel-list');
  const fire = () => { if (typeof el.onchange === 'function') el.onchange(); };
  const render = () => {
    const picked = el._opts.filter(o => el._sel.has(o.value)).map(o => o.label);
    btn.textContent = `${label}: ` + (!picked.length ? (el.dataset.any || 'anyone') : picked.length <= 2 ? picked.join(', ') : `${picked.length} selected`);
    btn.classList.toggle('on', picked.length > 0);
    const t = q.value.trim().toLowerCase();
    const shown = el._opts.filter(o => !t || o.label.toLowerCase().includes(t));
    list.innerHTML = shown.map(o => `<label class="msel-row"><input type="checkbox" value="${esc(o.value)}"${el._sel.has(o.value) ? ' checked' : ''}><span>${esc(o.label)}</span></label>`).join('')
      || '<div class="msel-none">No match</div>';
  };
  Object.defineProperty(el, 'value', {
    get: () => [...el._sel].join(','),
    set: v => { el._sel = new Set(String(v || '').split(',').filter(Boolean)); render(); },
  });
  el.setOptions = opts => { el._opts = opts; render(); };
  const close = () => { pop.hidden = true; };
  btn.onclick = () => {
    document.querySelectorAll('.msel-pop').forEach(p => { if (p !== pop) p.hidden = true; });
    pop.hidden = !pop.hidden;
    if (!pop.hidden) { q.value = ''; render(); setTimeout(() => q.focus(), 0); }
  };
  q.oninput = render;
  list.onchange = e => { const v = e.target.value; e.target.checked ? el._sel.add(v) : el._sel.delete(v); render(); fire(); };
  el.querySelector('.msel-clear').onclick = () => { el._sel.clear(); render(); fire(); };
  document.addEventListener('mousedown', e => { if (!el.contains(e.target)) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  render();
}

// IST calendar date (yyyy-mm-dd) of a UTC timestamp — used for the Date cell.
function istYmd(iso) { const t = Date.parse(iso); return isNaN(t) ? '' : new Date(t + 330 * 60000).toISOString().slice(0, 10); }
function fmtDay(iso) { const y = istYmd(iso); if (!y) return ''; const [Y, M, D] = y.split('-'); return `${D}/${M}/${Y}`; }
// yyyy-mm-dd → dd/mm/yyyy (for date-field cells like closing_date, retainer_start, video date)
function fmtDMY(ymd) { const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}/${m[2]}/${m[1]}` : (ymd || ''); }
const ph = '<span class="ph">—</span>';
const cellTxt = v => v ? esc(v) : ph;

const VIDEO_TYPES = ['Reel', 'Story', 'Post', 'YouTube', 'Short', 'TikTok', 'Facebook Video'];

// Dropdown option lists, keyed by edit-type.
// Status is stored as a key (e.g. call_pitched); show its friendly label.
function statusLabel(key) {
  if (!key) return '';
  const s = (state.statuses || []).find(o => o.key === key);
  return s ? s.label : key;
}
const SELECT_OPTS = {
  category: () => state.categories,
  owner: () => ownerOptions(),
  // Owner can be anyone (contractors, agencies, ex-teammates). Manager is the
  // accountable person INSIDE the CRM, so it only ever offers actual users.
  manager: () => (state.team || []).slice().sort((a, b) => a.localeCompare(b)),
  stage: () => state.pipeline.stages,
  label: () => state.labels || [],
  video_type: () => VIDEO_TYPES,
  contract_signed: () => ['Yes', 'No', 'Pending'],
  on_retainer: () => ['Yes', 'No'],
  partnership_status: () => ['Active', 'Completed', 'Paused', 'Cancelled'],
  fail_reason: () => ['Poor Quality Lead', 'Out of budget', 'Ghosted', 'Not agreeing for deliverables'],
  retainer_months: () => Array.from({ length: 24 }, (_, i) => String(i + 1)),
  interested: () => ['Yes', 'No'],
  not_interested_reason: () => ['Competitor partner', 'Too busy', 'Content misaligned', 'Not specified'],
  outcome: () => ['Closed', 'Failed', 'In progress', 'No response'],
};

/* Outreach tag on every lead — the same four states as the Outreach filter:
   in an Instantly campaign or not, replied or not, or no email at all. */
const OUTREACH = { responded: ['Responded', 'green'], no_reply: ['Contacted, never replied', 'orange'], never: ['Never contacted', 'blue'], no_email: ['No email', 'gray'] };
const OUT_COL = { h: 'Outreach', outreach: true, cls: 'otr' };
const outreachTag = e => { const [l, t] = OUTREACH[e.outreach] || OUTREACH.never; return `<span class="otag ${t}">${l}</span>`; };

// Column model. `e` = edit type ('' / undefined = read-only cell).
const CORE_COLS = [
  { f: 'date',       h: 'Date',       e: 'date', cls: 'dt' },
  { f: 'first_name', h: 'First Name', e: 'text' },
  OUT_COL,
  { f: 'social_url', h: 'Username',   e: 'text', cls: 'uname', uname: true },
  { h: 'Primary Social Profile', link: true, cls: 'lnk' },
  { f: 'category',   h: 'Category',   e: 'category', cls: 'cat' },
  { f: 'country',    h: 'Country',    e: 'text', cls: 'ctry', sortable: true },
  { f: 'email',      h: 'Email',      e: 'text' },
  // Instagram figures the team scans while qualifying a lead, so they sit
  // next to the email rather than off at the far right. Not editable: they
  // are fetched from HikerAPI, so there is no `e:` and the grid renders them
  // read-only.
  { f: 'ig_bio',          h: 'Bio',              ig: 'text', cls: 'igbio' },
  { f: 'ig_avg_views_10', h: 'Avg Views (10)',   ig: 'num',  cls: 'ig', sortable: true },
  { f: 'ig_followers',    h: 'Followers',        ig: 'num',  cls: 'ig', sortable: true },
  { f: 'ig_last_post_at', h: 'Last Post',        ig: 'ago',  cls: 'ig igago', staleAfter: 30, agoOf: 'Last post' },
  { f: 'lead_owner', h: 'Added by', e: 'owner' },
  // Manager is a CRM teammate; owner often is not one, so the two are separate.
  { f: 'lead_manager', h: 'Lead Owner', e: 'manager' },
  { f: 'stage',      h: 'Stage',      e: 'stage', cls: 'stg' },
  { f: 'status',     h: 'Status',     e: 'status', cls: 'stt' },
  { f: 'label',      h: 'Label',      e: 'label', cls: 'lbl' },
  { f: 'notes',      h: 'Notes',      e: 'notes', cls: 'notes' },
  { h: 'CRM',        status: true, cls: 'st' },
  // The remaining HikerAPI fields, read-only for the same reason.
  { f: 'ig_link',         h: 'Link in bio',      ig: 'link', cls: 'iglink' },
  { f: 'ig_checked_at',   h: 'Last enriched',    ig: 'ago',  cls: 'ig igago', sortable: true },
];
// Extra columns per tab (appended to CORE).
const TAB_EXTRA = {
  leads: [],
  responses: [
    { f: 'interested', h: 'Interested in collab', e: 'interested' },
    { f: 'not_interested_reason', h: 'Reason for Not Interested', e: 'not_interested_reason' },
  ],
  all: [
    { f: 'interested',   h: 'Interested?',  e: 'interested' },
    { f: 'initial_rate', h: 'Initial Rate', e: 'text', deal: true },
    { f: 'outcome',      h: 'Outcome',      e: 'outcome' },
    { f: 'closing_rate', h: 'Closing Rate', e: 'text', deal: true },
    { f: 'fail_reason',  h: 'Fail Reason',  e: 'fail_reason' },
    { f: 'signups',      h: 'Signups',      e: 'text' },
    { f: 'saas',         h: 'SAAS',         e: 'text' },
  ],
  closed: [
    { f: 'position',            h: 'Delivery Status', e: 'delivery', cls: 'dlv' },
    { f: 'closing_rate',        h: 'Closing Rate',   e: 'text', deal: true },
    { f: 'closing_date',        h: 'Closing Date',   e: 'date' },
    { f: 'deliverables',        h: 'Deliverables',   e: 'text', deal: true },
    { f: 'referral_pct',        h: 'Referral %',     e: 'text', deal: true },
    { f: 'plan_access',         h: 'Plan access',    e: 'text', deal: true },
    { f: 'contract_signed',     h: 'Contract Signed', e: 'contract_signed' },
    { f: 'on_retainer',         h: 'On Retainer',    e: 'on_retainer' },
    { f: 'retainer_start_date', h: 'Retainer Start', e: 'date' },
    { f: 'retainer_months',     h: 'Retainer (mo)',  e: 'text' },
    { f: 'partnership_status',  h: 'Status',         e: 'partnership_status' },
  ],
  failed: [
    { f: 'position',     h: 'Reason for Failure', e: 'reason', cls: 'dlv' },
    { f: 'fail_details', h: 'Details', e: 'notes' },
  ],
};
/* ── per-platform columns ──────────────────────────────────
   Instagram keeps its full set. Every other platform shows the shared lead
   columns plus its own: Subscribers on YouTube, Followers on X, Members and
   Price on Skool — one p_audience field, labelled per platform. The shared
   columns are the very same objects as Instagram's, so they cannot drift. */
const colOf = key => CORE_COLS.find(c => (c.f || c.h) === key);
const ALSO_COL = { h: 'Also on', also: true, cls: 'also' };
const PLAT_COL = { h: 'Platform', platCol: true };
const profileCol = h => ({ f: 'social_url', h, e: 'text', profile: true, cls: 'lnk' });
const audCol = h => ({ f: 'p_audience', h, e: 'text', aud: true, cls: 'num', sortable: true });
const P_HEAD = [...['date', 'first_name'].map(colOf), OUT_COL];
const P_MID = ['category', 'country', 'email'].map(colOf);
const P_TAIL = ['lead_owner', 'lead_manager', 'stage', 'status', 'label', 'notes', 'CRM'].map(colOf);
const PLATFORM_COLS = {
  youtube: [...P_HEAD, profileCol('Channel'), { f: 'p_display', h: 'Channel name', e: 'text' }, ALSO_COL, ...P_MID,
            audCol('Subscribers'), { f: 'p_last_activity', h: 'Last upload', e: 'text' }, ...P_TAIL],
  x:       [...P_HEAD, profileCol('Handle'), ALSO_COL, ...P_MID, audCol('Followers'), ...P_TAIL],
  skool:   [colOf('date'), { ...colOf('first_name'), h: 'Owner' }, OUT_COL, profileCol('Community'),
            { f: 'p_display', h: 'Community name', e: 'text' }, ALSO_COL, ...P_MID,
            audCol('Members'), { f: 'p_price', h: 'Price', e: 'text' }, ...P_TAIL],
  all:     [colOf('date'), PLAT_COL, colOf('first_name'), OUT_COL, profileCol('Profile'), ALSO_COL, ...P_MID, ...P_TAIL],
};
// Instagram: the existing set, with "Also on" beside the profile link.
const IG_COLS = (() => { const out = []; for (const c of CORE_COLS) { out.push(c); if (c.link) out.push(ALSO_COL); } return out; })();
function platformCore() {
  if (!state.platform || state.platform === 'instagram') return IG_COLS;
  return PLATFORM_COLS[state.platform] || [...P_HEAD, profileCol('Profile'), ALSO_COL, ...P_MID, ...P_TAIL];
}
const activeCols = () => platformCore().concat(TAB_EXTRA[state.tab] || []);

function cellValue(e, c) {
  if (c.also) return (e.also_on || []).map(platName).join(', ');
  if (c.platCol) return platName(e.platform);
  if (c.uname) return e.handle || '';
  if (c.f === 'date') return istYmd(e.created_at);
  if (c.deal) return (e.deal && e.deal[c.f]) || '';
  return c.f && e[c.f] != null ? e[c.f] : '';
}
// Compact counts: 12,300 -> 12.3K. Keeps the columns narrow without hiding
// the real number, which stays in the title attribute.
function fmtCount(n) {
  if (n === null || n === undefined) return '';
  if (n < 1000) return String(n);
  if (n < 1e6) return (n / 1e3).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, '') + 'K';
  return (n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, '') + 'M';
}

// A never-fetched value is a dash, NOT a zero — the difference matters when
// you are judging a lead. A checked-but-empty value says why.
function igCell(e, c) {
  const v = e[c.f];
  if (v === null || v === undefined || v === '') {
    if (!e.ig_checked_at) return '<span class="ph" title="Not fetched yet">—</span>';
    const why = e.ig_status === 'private' ? 'Private account'
      : e.ig_status === 'notfound' ? 'Handle not found on Instagram'
      : e.ig_status === 'error' ? ('Fetch failed' + (e.ig_error ? ' — ' + e.ig_error : ' — try refreshing'))
      : c.f === 'ig_avg_views_10' ? 'No reels found'
      : c.f === 'ig_checked_at' ? 'Never enriched'
      : 'No data';
    return '<span class="ph" title="' + esc(why) + '">—</span>';
  }
  if (c.ig === 'text') {
    // One line + ellipsis like every other column; the full bio is the tooltip.
    return '<span class="igv" title="' + esc(v) + '">' + esc(v) + '</span>';
  }
  if (c.ig === 'link') {
    // Show it without the scheme so the platform reads first; the anchor keeps
    // the real URL. Not opened from the grid by accident — needs a click.
    const shown = String(v).replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    return '<a class="igv iglink-a" href="' + esc(v) + '" target="_blank" rel="noopener" title="' + esc(v) + '">' + esc(shown) + '</a>';
  }
  if (c.ig === 'ago') {
    const d = new Date(v); if (isNaN(d)) return ph;
    const days = Math.floor((Date.now() - d.getTime()) / 86400000);
    const label = days <= 0 ? 'today' : days === 1 ? '1d ago' : days + 'd ago';
    // Amber past the column's own threshold. For Last Post that is 30 days —
    // a lead who has gone quiet for a month is a different prospect, and
    // spotting that is the point of the column. For Last enriched it is 90,
    // by when followers and view counts have usually moved enough to refetch.
    const cls = days > (c.staleAfter || 90) ? ' stale' : '';
    const when = (c.agoOf || 'Enriched') + ' ' + fmtDMY(d.toISOString().slice(0, 10));
    return '<span class="igv' + cls + '" title="' + esc(when) + '">' + esc(label) + '</span>';
  }
  return '<span class="igv" title="' + esc(Number(v).toLocaleString()) + '">' + esc(fmtCount(Number(v))) + '</span>';
}

function cellDisplay(e, c) {
  // Platform names are coloured text — no dots, no pills.
  if (c.also) {
    const a = e.also_on || [];
    return a.length ? `<span class="also-on">${a.map(k => `<span class="pn" style="--pc:${platVar(k)}">${esc(platName(k))}</span>`).join('')}</span>` : '';
  }
  if (c.platCol) return `<span class="pn" style="--pc:${platVar(e.platform)}">${esc(platName(e.platform))}</span>`;
  if (c.profile) {
    return e.social_url
      ? `<a href="${esc(e.social_url)}" target="_blank" rel="noopener">${esc(e.profile || e.social_url.replace(/^https?:\/\//, ''))}</a>`
      // Leads created from an email reply have no profile link yet.
      : '<span class="ph" title="No profile link yet — click to add one">— add link —</span>';
  }
  if (c.aud) { const v = e[c.f]; return v === null || v === undefined || v === '' ? ph : esc(fmtCount(Number(v))); }
  if (c.link) return e.social_url ? `<a href="${esc(e.social_url)}" target="_blank" rel="noopener">${esc(e.social_url.replace(/^https?:\/\//, ''))}</a>` : ph;
  if (c.outreach) return outreachTag(e);
  if (c.status) return statusChipHtml(e);
  if (c.f === 'status') { const l = statusLabel(e.status); return l ? `<span class="crumb">${esc(l)}</span>` : '<span class="ph">— set —</span>'; }
  if (c.f === 'label') return e.label ? `<span class="crumb">${esc(e.label)}</span>` : '<span class="ph">— set —</span>';
  if (c.e === 'delivery' || c.e === 'reason') { const l = subNodeLabel(e.position); return l ? `<span class="crumb">${esc(l)}</span>` : '<span class="ph">— set —</span>'; }
  if (c.uname) {
    // Someone who has already made a video for us is a different kind of
    // contact from a cold lead, and that is worth seeing without opening
    // anything. Sits in the username cell rather than costing a column.
    const tag = e.partner ? ' <span class="ptag" title="Has posted a video for us">\u2605 Partner</span>' : '';
    return '@' + esc(e.handle) + tag;
  }
  if (c.ig) return igCell(e, c);
  if (c.f === 'date') { const d = fmtDay(e.created_at); return d ? esc(d) : ph; }
  if (c.e === 'date') { const v = cellValue(e, c); return v ? esc(fmtDMY(v)) : ph; }
  return cellTxt(cellValue(e, c));
}

function ownerOptions() {
  return [...new Set([...(state.owners || []), ...(state.team || [])])].filter(Boolean).sort((a, b) => a.localeCompare(b));
}

/* ── paged grid ─────────────────────────────────────
   The grid can match ~22k leads x 20 columns; rendering them all was ~568k
   DOM nodes and 5-11s of blocking layout, which is what made scrolling
   stutter. We now render one page at a time (100 rows by default), and since
   2026-12 the server sends only that page: state.entries IS the page, and
   state.filteredTotal is the size of the whole filtered set.
   Column widths are measured from the first page of a result set and pinned
   via <colgroup> + table-layout:fixed — otherwise every page would size its
   columns to its own content and they would jump around as you paged.      */
const PAGE_SIZES = [100, 250, 500, 1000];

function pageCount() {
  return Math.max(1, Math.ceil((state.filteredTotal || 0) / state.pageSize));
}

// Page numbers to show: always first and last, a run around the current page,
// and '…' for the gaps.
function pageNumbers(cur, total) {
  if (total <= 9) return Array.from({ length: total }, (_, i) => i + 1);
  const out = [1];
  let lo = Math.max(2, cur - 2), hi = Math.min(total - 1, cur + 2);
  if (cur <= 4) { lo = 2; hi = 6; }
  if (cur >= total - 3) { lo = total - 5; hi = total - 1; }
  if (lo > 2) out.push('...');
  for (let i = lo; i <= hi; i++) out.push(i);
  if (hi < total - 1) out.push('...');
  out.push(total);
  return out;
}

// Lay the rows on hand out with the normal auto-sizing table, and read back
// the column widths + row height.
function measureGrid(list, cols, head) {
  let sample = '';
  for (let i = 0; i < state.entries.length; i++) sample += rowHtml(state.entries[i], cols, i);
  // Measure against content width ONLY. The live rule is width:max-content +
  // min-width:100%, and that stretch dumps all the surplus into one column —
  // pinning those widths would give a 1600px Date column.
  list.innerHTML = `<table class="grid" style="width:max-content;min-width:0">${head}<tbody>${sample}</tbody></table>`;
  const tbl = list.querySelector('table');
  const w = [...tbl.querySelectorAll('thead th')].map(th => Math.max(1, Math.ceil(th.getBoundingClientRect().width)));
  const tr = tbl.querySelector('tbody tr');
  const rowH = tr ? tr.getBoundingClientRect().height : 0;
  return { w, rowH: rowH || 26 };
}

// (Re)build the table shell: colgroup + header + an empty tbody we then fill
// with the current page.
function buildGridShell(list, g) {
  const colg = '<colgroup>' + g.colW.map(w => `<col style="width:${w}px">`).join('') + '</colgroup>';
  const width = g.colW.reduce((a, b) => a + b, 0);
  list.innerHTML = g.note + `<table class="grid gfixed" style="width:${width}px">${colg}${g.head}<tbody></tbody></table>`;
  list.scrollTop = 0; list.scrollLeft = 0;
  g.tbody = list.querySelector('tbody');
  g.win = null;
  wireGrid();
  const thead = list.querySelector('thead');
  if (thead && !thead._sortWired) {
    thead._sortWired = true;
    thead.addEventListener('click', ev => {
      const th = ev.target.closest('th[data-sort]');
      if (th) toggleSort(th.dataset.sort);
    });
  }
}

// Render the current page into the existing tbody.
function paintPage() {
  const g = state.grid; if (!g.tbody) return;
  const rows = state.entries;
  let body = '';
  for (let i = 0; i < rows.length; i++) body += rowHtml(rows[i], g.cols, i);
  if (body === g.win) return;                              // nothing changed — leave the DOM alone
  const open = $('list').querySelector('.celled');         // an inline editor commits on blur
  if (open) { open.blur(); return; }                       // that commit repaints; don't fight it
  g.win = body;
  g.tbody.innerHTML = body;
}

function renderPager() {
  const bar = $('pager');
  const n = state.filteredTotal || 0;
  if (!n || !state.entries.length) { bar.style.display = 'none'; return; }
  const total = pageCount(), cur = state.page;
  const from = (cur - 1) * state.pageSize;
  const to = Math.min(n, from + state.entries.length);
  const btn = (act, label, dis, extra) =>
    `<button class="pg-btn${extra || ''}" data-pg="${act}"${dis ? ' disabled' : ''}>${label}</button>`;
  let nums = '';
  for (const x of pageNumbers(cur, total)) {
    nums += x === '...'
      ? '<span class="pg-gap">…</span>'
      : btn(String(x), String(x), false, x === cur ? ' cur' : '');
  }
  bar.innerHTML =
    `<div class="pg-info">Showing <b>${(from + 1).toLocaleString()}</b>–<b>${to.toLocaleString()}</b> of <b>${n.toLocaleString()}</b></div>` +
    '<div class="pg-nav">' +
      btn('first', '« First', cur === 1) + btn('prev', '‹ Prev', cur === 1) +
      nums +
      btn('next', 'Next ›', cur === total) + btn('last', 'Last »', cur === total) +
    '</div>' +
    `<div class="pg-tools"><span>Go to</span><input id="pg-jump" type="number" min="1" max="${total}" placeholder="${cur}"><span>of ${total.toLocaleString()}</span>` +
    `<select id="pg-size">${PAGE_SIZES.map(v => `<option value="${v}"${v === state.pageSize ? " selected" : ""}>${v} / page</option>`).join('')}</select></div>`;
  bar.style.display = 'flex';
}

function goToPage(n) {
  const total = pageCount();
  const next = Math.min(total, Math.max(1, n | 0));
  if (next === state.page) return;
  state.page = next;
  renderPager();             // show the new page number straight away
  $('list').scrollTop = 0;   // a new page always starts at the top
  loadEntries();
}

function wirePager() {
  const bar = $('pager');
  if (bar._wired) return;
  bar._wired = true;
  bar.addEventListener('click', ev => {
    const b = ev.target.closest('button[data-pg]'); if (!b || b.disabled) return;
    const a = b.dataset.pg;
    if (a === 'first') return goToPage(1);
    if (a === 'prev') return goToPage(state.page - 1);
    if (a === 'next') return goToPage(state.page + 1);
    if (a === 'last') return goToPage(pageCount());
    goToPage(parseInt(a, 10));
  });
  bar.addEventListener('change', ev => {
    if (ev.target.id !== 'pg-size') return;
    const size = parseInt(ev.target.value, 10) || 100;
    // Keep the first visible row visible when the page size changes.
    const anchor = (state.page - 1) * state.pageSize;
    state.pageSize = size;
    state.page = Math.floor(anchor / size) + 1;
    state.grid.win = null;
    $('list').scrollTop = 0;
    loadEntries();
  });
  const jump = ev => {
    if (ev.target.id !== 'pg-jump') return;
    if (ev.type === 'keydown' && ev.key !== 'Enter') return;
    const v = parseInt(ev.target.value, 10);
    if (v) { goToPage(v); ev.target.value = ''; }
  };
  bar.addEventListener('keydown', jump);
  bar.addEventListener('change', jump);
  // ←/→ page through the grid, but never while typing or editing a cell.
  document.addEventListener('keydown', ev => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    if (state.tab === 'videos' || state.tab === 'partners' || $('pager').style.display === 'none') return;
    const t = ev.target;
    if (t instanceof Element && (t.matches('input, select, textarea') || t.isContentEditable)) return;
    if (document.querySelector('.modal-bg.open')) return;
    ev.preventDefault();
    goToPage(state.page + (ev.key === 'ArrowRight' ? 1 : -1));
  });
}

/* Sorting happens on the server over the WHOLE filtered set (loadEntries sends
   sort + dir), so page 1 really is the top of the list. Leads with no value
   sink to the bottom in both directions — an un-enriched lead is not
   "0 followers". */
function toggleSort(key) {
  if (state.sort.key === key) {
    // desc -> asc -> off, so a third click restores the default order.
    if (state.sort.dir === 'desc') state.sort.dir = 'asc';
    else { state.sort.key = ''; state.sort.dir = 'desc'; }
  } else { state.sort.key = key; state.sort.dir = 'desc'; }
  state.grid.win = null;
  markSortHeaders();
  $('list').scrollTop = 0;
  loadEntries();                                   // a new order means a new page 1 (via lastQs)
}

// Toggle the header classes in place — rebuilding the shell would re-measure
// every column width and make them twitch on each sort click.
function markSortHeaders() {
  const ths = $('list').querySelectorAll('thead th[data-sort]');
  for (const th of ths) {
    const on = th.dataset.sort === state.sort.key;
    th.classList.toggle('sort-desc', on && state.sort.dir === 'desc');
    th.classList.toggle('sort-asc', on && state.sort.dir === 'asc');
  }
}

function renderEntries() {
  const list = $('list');
  const g = state.grid;
  const shown = state.entries.length;
  // The count = exact number matching the CURRENT filter (not just this page).
  const total = state.filteredTotal != null ? state.filteredTotal : shown;
  $('entry-count').textContent = total ? `(${total})` : '';
  if (!shown) {
    g.tbody = null; g.sig = ''; g.win = null; state.page = 1;
    $('pager').style.display = 'none';
    list.innerHTML = '<div class="empty">No leads match. Try clearing filters or a different search.</div>';
    return;
  }
  g.note = '';
  g.cols = activeCols();
  g.head = '<thead><tr>' + g.cols.map(c => `<th class="${c.cls || ''}${c.sortable ? " sortable" : ""}"${c.sortable ? ` data-sort="${c.f}"` : ""}>${esc(c.h)}</th>`).join('') + '<th class="act"></th></tr></thead>';
  // Re-measure only when the result set or the grid's shape changes (filter,
  // search, sort, tab, columns, page size) — not on a data refresh, and never
  // on a page flip.
  const sig = state.lastQs + '|' + state.pageSize + '|' + g.cols.length;
  if (sig !== g.sig || !g.colW || !g.tbody || !list.querySelector('table.grid')) {
    const m = measureGrid(list, g.cols, g.head);
    g.colW = m.w; g.rowH = m.rowH; g.sig = sig;
    buildGridShell(list, g);
  }
  paintPage();
  renderPager();
  wirePager();
  markSortHeaders();
}

function statusChipHtml(e) {
  const st =(e.crm && e.crm.status) ? ` <span class="stx" title="CRM status">${esc(e.crm.status)}</span>` : '';
  const poc = (e.crm && e.crm.poc) ? `<span class="pocmini">POC: ${esc(e.crm.poc)}</span>` : '';
  // The New / No reply chip is gone: the Outreach column says that now.
  return `${st}${poc}` || '<span class="ph">—</span>';
}

function rowHtml(e, cols, idx) {
  cols = cols || activeCols();
  const tds = cols.map(c => c.e
    ? `<td class="c ${c.cls || ''}" data-f="${c.f}" data-e="${c.e}" data-v="${esc(cellValue(e, c))}" title="${esc(cellValue(e, c))}">${cellDisplay(e, c)}</td>`
    : `<td class="${c.cls || ''}">${cellDisplay(e, c)}</td>`).join('');
  // Move-to-Closed / Move-to-Failed buttons on the movable lead tabs.
  const mv = ['leads', 'responses', 'all'].includes(state.tab)
    ? `<button class="mv close-btn" title="Mark Closed">✔</button><button class="mv fail-btn" title="Mark Failed">✘</button>` : '';
  // View-conversation popup — Responses tab only.
  const vc = state.tab === 'responses' ? `<button class="mv viewconv" title="View conversation">💬</button>` : '';
  // Zebra striping keys off the absolute row index: the virtual spacer rows
  // would otherwise flip :nth-child parity as you scroll.
  // NB: no generic class name here — .row is already a flex form-layout
  // utility in style.css and would turn every table row into a flex box.
  const stripe = (idx % 2) ? ' class="odd"' : '';
  return `<tr${stripe} data-id="${e.id}">${tds}<td class="act">${mv}${vc}<button class="exp" title="Open full editor">⤢</button><button class="del" title="Delete">×</button></td></tr>`;
}

function wireGrid() {
  const tb = $('list').querySelector('tbody');
  if (tb && !tb._wired) { tb.addEventListener('click', onGridClick); tb._wired = true; }
}

function onGridClick(ev) {
  const tr = ev.target.closest('tr[data-id]'); if (!tr) return;
  const id = +tr.dataset.id;
  const e = state.entries.find(x => x.id === id); if (!e) return;
  if (ev.target.closest('.del')) return deleteEntry(e);
  if (ev.target.closest('.close-btn')) return openClosePopup(e);
  if (ev.target.closest('.fail-btn')) return openFailPopup(e);
  if (ev.target.closest('.viewconv')) return openConvModal(e);
  if (ev.target.closest('.exp')) return openEdit(e);
  if (ev.target.closest('a')) return; // let links through
  // Bio is read-only but often several lines long; clicking it expands the cell
  // in place (preserving the line breaks Instagram actually stores) instead of
  // making you hover for a tooltip.
  const bioTd = ev.target.closest('td.igbio');
  if (bioTd) { if ((bioTd.textContent || '').trim() !== '—') bioTd.classList.toggle('open'); return; }
  const td = ev.target.closest('td.c'); if (!td || td.querySelector('input,select,textarea')) return;
  beginEdit(td, e);
}

// Build the right input element for an edit-type. Reused by leads + videos grids.
function makeCellInput(etype, cur) {
  let input;
  if (etype === 'status') {
    // Status options are {key,label}: show the label, keep the key as the value.
    const opts = state.statuses || [];
    const has = opts.some(o => o.key === cur);
    input = document.createElement('select');
    input.innerHTML = '<option value="">—</option>'
      + opts.map(o => `<option value="${esc(o.key)}">${esc(o.label)}</option>`).join('')
      + (cur && !has ? `<option value="${esc(cur)}">${esc(cur)}</option>` : '');
    input.value = cur; input.className = 'celled';
    return input;
  }
  if (etype === 'delivery' || etype === 'reason') {
    // Delivery status = Closed sub-nodes; Reason for failure = Failed sub-nodes
    // (value = node key, shown as its label).
    const opts = pipeRoots(etype === 'delivery' ? 'Closed' : 'Failed');
    const has = opts.some(o => o.key === cur);
    input = document.createElement('select');
    input.innerHTML = '<option value="">—</option>'
      + opts.map(o => `<option value="${esc(o.key)}">${esc(o.label)}</option>`).join('')
      + (cur && !has ? `<option value="${esc(cur)}">${esc(subNodeLabel(cur))}</option>` : '');
    input.value = cur; input.className = 'celled';
    return input;
  }
  if (SELECT_OPTS[etype]) {
    const opts = SELECT_OPTS[etype]() || [];
    input = document.createElement('select');
    const extra = (cur && !opts.includes(cur)) ? `<option value="${esc(cur)}">${esc(cur)}</option>` : '';
    input.innerHTML = '<option value="">—</option>' + opts.map(o => `<option value="${esc(o)}">${esc(o)}</option>`).join('') + extra;
    input.value = cur; input.className = 'celled';
  } else if (etype === 'date') {
    input = document.createElement('input'); input.type = 'date'; input.value = cur; input.className = 'celled';
  } else if (etype === 'country') {
    input = document.createElement('input'); input.type = 'text'; input.value = cur; input.className = 'celled'; input.setAttribute('list', 'country-list');
  } else if (etype === 'notes') {
    input = document.createElement('textarea'); input.value = cur; input.className = 'celled cellta';
    const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 240) + 'px'; };
    input.addEventListener('input', grow); setTimeout(grow, 0);
  } else {
    input = document.createElement('input'); input.type = 'text'; input.value = cur; input.className = 'celled';
  }
  return input;
}

// Generic inline cell editor. onSave(value) returns the updated row (or throws);
// reRender(row) repaints. cancels/no-change repaint from the original.
function editCell(td, etype, cur, original, onSave, reRender) {
  const input = makeCellInput(etype, cur);
  td.textContent = ''; td.appendChild(input); input.focus();
  if (input.select) { try { input.select(); } catch { /* selects can't */ } }
  let done = false;
  const commit = async () => {
    if (done) return;
    const val = input.value;
    if ((val || '').trim() === (cur || '').trim()) { done = true; return reRender(original); }
    done = true;
    try { const updated = await onSave(val.trim ? val.trim() : val); reRender(updated || original); toast('Saved'); }
    catch (err) { toast(err.message); reRender(original); }
  };
  input.addEventListener('keydown', k => {
    if (k.key === 'Enter' && !k.shiftKey) { k.preventDefault(); input.blur(); }
    else if (k.key === 'Escape') { done = true; reRender(original); }
  });
  input.addEventListener('blur', commit);
}

function beginEdit(td, e) {
  const field = td.dataset.f, etype = td.dataset.e, cur = td.dataset.v || '';
  editCell(td, etype, cur, e,
    async val => {
      const body = { id: e.id };
      if (field === 'social_url') { if (!val) throw new Error('Handle required'); body.social_url = val; }
      else if (field === 'date') body.date = val;
      else if (field === 'stage') { body.stage = val; body.position = ''; }   // new bucket → position resets
      else body[field] = val;
      const res = await api('/api/entries', { method: 'PATCH', body });
      const i = state.entries.findIndex(x => x.id === e.id); if (i >= 0 && res.entry) state.entries[i] = res.entry;
      return res.entry;
    },
    entry => replaceRow(e.id, entry || e));
}

// Dedicated inline editor for the Pipeline Position — a grouped picker of the
// lead's current-stage sub-tree, showing the breadcrumb once chosen.
function editPositionCell(td, e, cur) {
  const sel = document.createElement('select');
  sel.className = 'celled';
  sel.innerHTML = pipeOptionsHtml(e.stage, cur);
  td.textContent = ''; td.appendChild(sel); sel.focus();
  let done = false;
  const commit = async () => {
    if (done) return; done = true;
    const val = sel.value;
    if (val === cur) return replaceRow(e.id, e);
    try {
      const res = await api('/api/entries', { method: 'PATCH', body: { id: e.id, position: val } });
      const i = state.entries.findIndex(x => x.id === e.id); if (i >= 0 && res.entry) state.entries[i] = res.entry;
      toast('Saved'); replaceRow(e.id, res.entry || e);
    } catch (err) { toast(err.message); replaceRow(e.id, e); }
  };
  sel.addEventListener('change', commit);
  sel.addEventListener('blur', commit);
  sel.addEventListener('keydown', k => { if (k.key === 'Escape') { done = true; replaceRow(e.id, e); } });
}

function replaceRow(id, entry) {
  const tr = $('list').querySelector(`tr[data-id="${id}"]`);
  // Striping is page-relative, and state.entries is exactly this page.
  const i = state.entries.findIndex(x => x.id === id);
  if (tr) tr.outerHTML = rowHtml(entry, activeCols(), i);
  // The DOM no longer matches the cached window — force the next paint through.
  state.grid.win = null;
}

/* ── Instagram enrichment (HikerAPI) ─────────────────────────
   Every call costs credits (2 per lead), so nothing here runs on its own:
   the user picks a batch and watches it go.                              */
let igBusy = false;

async function openIgModal() {
  $('ig-bg').classList.add('open');
  $('ig-body').innerHTML = '<div class="spin">Checking…</div>';
  let st;
  try { st = await api('/api/entries/ig-status'); }
  catch (e) { $('ig-body').innerHTML = `<div class="sig red"><span class="ic">⚠️</span><span class="tx">${esc(e.message)}</span></div>`; return; }
  const pageIds = igPageIds();
  const keyWarn = st.key_set ? '' :
    '<div class="sig red"><span class="ic">⚠️</span><span class="tx"><b>No HikerAPI key set.</b>' +
    '<small>Run <code>wrangler secret put HIKER_API_KEY</code> on the leadgen worker first.</small></span></div>';
  $('ig-body').innerHTML = keyWarn +
    `<p class="ig-note">Each lead costs <b>2</b> HikerAPI calls (profile + reels). <b>${st.enriched.toLocaleString()}</b> leads already have data.</p>` +
    `<div class="ig-act"><div><b>This page</b><small>${pageIds.length} lead${pageIds.length === 1 ? "" : "s"} shown — about ${(pageIds.length * 2).toLocaleString()} calls</small></div>` +
    `<button class="hbtn" id="ig-page"${pageIds.length ? "" : " disabled"}>Fetch</button></div>` +
    (state.me && state.me.is_admin ?
      `<div class="ig-act"><div><b>All engaged leads</b><small>Responses + Closed · ${st.engaged_pending.toLocaleString()} still unfetched — about ${(st.engaged_pending * 2).toLocaleString()} calls</small></div>` +
      `<button class="hbtn" id="ig-engaged"${st.engaged_pending ? "" : " disabled"}>Backfill</button></div>` +
      `<div class="ig-act"><div><b>Every lead</b><small>${st.all_pending.toLocaleString()} still unfetched — about ${(st.all_pending * 2).toLocaleString()} calls</small></div>` +
      `<button class="hbtn" id="ig-all"${st.all_pending ? "" : " disabled"}>Backfill</button></div>` : '') +
    '<div id="ig-prog" class="ig-prog"></div>';
  if ($('ig-page')) $('ig-page').onclick = () => igRefreshPage();
  if ($('ig-engaged')) $('ig-engaged').onclick = () => igBackfill('engaged');
  if ($('ig-all')) $('ig-all').onclick = () => igBackfill('all');
}

// The leads currently rendered — the page is the unit of spend.
function igPageIds() {
  return [...$('list').querySelectorAll('tbody tr[data-id]')].map(tr => +tr.dataset.id);
}

async function igRefreshPage() {
  if (igBusy) return; igBusy = true;
  const ids = igPageIds();
  const prog = $('ig-prog');
  try {
    let done = 0, ok = 0, failed = 0, sample = '';
    // Chunked to the server's per-request cap.
    for (let i = 0; i < ids.length; i += 50) {
      prog.textContent = `Fetching ${done} / ${ids.length}…`;
      const r = await api('/api/entries/ig-refresh', { method: 'POST', body: { ids: ids.slice(i, i + 50) } });
      done += r.done || 0;
      if (r.summary) {
        ok += r.summary.ok; failed += r.summary.failed;
        if (!sample && r.summary.error_sample) sample = r.summary.error_sample;
      }
      for (const en of r.entries || []) {
        const k = state.entries.findIndex(x => x.id === en.id);
        if (k >= 0) { state.entries[k] = en; replaceRow(en.id, en); }
      }
    }
    /* Say what actually happened. The old line counted attempts and called
       them updates, so a batch where every single fetch failed still read
       "50 leads updated" — which is how a dead API key went unnoticed for
       six days and 180 failures. */
    if (failed) {
      prog.innerHTML = `<span class="pg-err">${ok} updated · <b>${failed} failed</b>`
        + (sample ? ` — ${esc(sample)}` : '') + '</span>';
      toast(`${failed} of ${done} failed to fetch`, true);
    } else {
      prog.textContent = `Done — ${ok} lead${ok === 1 ? '' : 's'} updated.`;
      toast('Instagram data updated');
    }
  } catch (e) { prog.innerHTML = `<span class="pg-err">${esc(e.message)}</span>`; }
  finally { igBusy = false; }
}

async function igBackfill(scope) {
  if (igBusy) return; igBusy = true;
  const prog = $('ig-prog');
  let done = 0, ok = 0, failed = 0, sample = '', stopped = false;
  try {
    for (;;) {
      const r = await api('/api/entries/ig-backfill', { method: 'POST', body: { scope } });
      done += r.done || 0;
      if (r.summary) {
        ok += r.summary.ok; failed += r.summary.failed;
        if (!sample && r.summary.error_sample) sample = r.summary.error_sample;
      }
      prog.textContent = `Fetched ${ok}` + (failed ? ` · ${failed} failed` : '')
        + `… ${r.remaining.toLocaleString()} left.`;
      /* Stop rather than burn the rest of the backlog against an API that is
         refusing everything — out of credit, bad key, outage. Each lead costs
         two calls, so a silent run through 8,000 of them is real money. */
      if (failed >= 20 && ok === 0) {
        stopped = true;
        prog.innerHTML = '<span class="pg-err">Stopped — every fetch is failing'
          + (sample ? ' — ' + esc(sample) : '') + '</span>';
        break;
      }
      if (r.finished || !r.done) break;
      if (!$('ig-bg').classList.contains('open')) break;   // closing the modal stops the spend
    }
    // The circuit-breaker already explained itself; don't overwrite that.
    if (stopped) { /* message already on screen */ }
    else if (failed) {
      prog.innerHTML = `<span class="pg-err">${ok} enriched · <b>${failed} failed</b>`
        + (sample ? ` — ${esc(sample)}` : '') + '</span>';
    } else {
      prog.textContent = `Done — ${ok} lead${ok === 1 ? '' : 's'} enriched.`;
    }
    await loadEntries();
  } catch (e) { prog.innerHTML = `<span class="pg-err">${esc(e.message)}</span>`; }
  finally { igBusy = false; }
}

/* ── top-level view switch (CRM pipeline ｜ Unibox email replies) ── */
function switchView(view, deepLink) {
  const frame = $('unibox-frame');
  document.querySelectorAll('#sidebar .sb-item').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  document.body.classList.toggle('view-unibox', view === 'unibox');
  if (view === 'unibox') {
    const target = uniboxSrc(deepLink || '');
    // (Re)point the frame if it's not loaded, or a specific lead was requested.
    if (!frame.getAttribute('src')) frame.setAttribute('src', target);
    else if (deepLink) frame.setAttribute('src', target);
    frame.style.display = 'block';
  } else {
    frame.style.display = 'none';
  }
}

/* ── tabs ──────────────────────────────────────────────────── */
const TABS = [
  { k: 'leads', h: 'Leads' }, { k: 'responses', h: 'Responses' },
  { k: 'closed', h: 'Closed' }, { k: 'failed', h: 'Failed' },
  { k: 'all', h: 'All Leads' }, { k: 'videos', h: 'Videos' }, { k: 'partners', h: 'Partners' },
];
/* ── platforms ─────────────────────────────────────────── */
const BUILTIN_PLATS = ['instagram', 'youtube', 'x', 'skool'];
/* How a lead is named in titles and prompts: @handle on Instagram and X, the
   channel or community as-is elsewhere, the email when there is no profile yet. */
function leadName(e) {
  const p = e.profile !== undefined ? e.profile : e.handle;
  if (!p) return e.email || 'this lead';
  return (!e.platform || e.platform === 'instagram' || e.platform === 'x') ? '@' + p : p;
}
function platName(k) {
  const p = (state.platforms || []).find(x => x.key === k);
  return p ? p.name : ({ instagram: 'Instagram', youtube: 'YouTube', x: 'X', skool: 'Skool' }[k] || k || '');
}
// Brand colour as a CSS value; platforms added from the UI share one.
function platVar(k) { return BUILTIN_PLATS.includes(k) ? `var(--plat-${k})` : 'var(--plat-custom)'; }
function addPlatform() { return state.platform && state.platform !== 'all' ? state.platform : 'instagram'; }
function platList() {
  return state.platforms.length ? state.platforms : BUILTIN_PLATS.map(k => ({ key: k, name: platName(k) }));
}

async function loadPlatforms() {
  try {
    const d = await api('/api/platforms');
    state.platforms = d.platforms || [];
    state.platformCounts = Object.fromEntries(state.platforms.map(p => [p.key, p.count]));
  } catch (e) { state.platforms = []; }
  if (state.platform !== 'all' && state.platforms.length && !state.platforms.some(p => p.key === state.platform)) state.platform = 'instagram';
  renderPlatBar(); applyPlatformUi();
}

function renderPlatBar() {
  const bar = $('plat-bar'); if (!bar) return;
  const counts = state.platformCounts || {};
  const total = Object.values(counts).reduce((a, b) => a + (+b || 0), 0);
  bar.innerHTML = platList().map(p =>
    `<button class="plat-tab ${state.platform === p.key ? 'active' : ''}" role="tab" aria-selected="${state.platform === p.key}"`
    + ` data-plat="${esc(p.key)}" style="--pc:${platVar(p.key)}">${esc(p.name)}<span class="n">${(+counts[p.key] || 0).toLocaleString()}</span></button>`).join('')
    + `<button class="plat-tab neutral ${state.platform === 'all' ? 'active' : ''}" role="tab" aria-selected="${state.platform === 'all'}" data-plat="all">`
    + `All platforms<span class="n">${total.toLocaleString()}</span></button>`
    + '<button class="plat-tab add" id="plat-add">+ Add platform</button>';
  bar.querySelectorAll('[data-plat]').forEach(b => b.onclick = () => switchPlatform(b.dataset.plat));
  $('plat-add').onclick = openAddPlatform;
}

function switchPlatform(k) {
  if (state.platform === k) return;
  state.platform = k;
  try { localStorage.setItem('lg_platform', k); } catch (e) {}
  state.page = 1; state.sort = { key: '', dir: 'desc' };
  renderPlatBar(); applyPlatformUi();
  if (state.tab !== 'videos' && state.tab !== 'partners') loadEntries();     // Videos and Partners are not per platform
}

/* Instagram-only controls (bio search, link-in-bio, active-in-30-days, IG
   data) mean nothing for a YouTube channel. Hidden off Instagram — and
   CLEARED, because a hidden bio filter would silently empty the YouTube list. */
function applyPlatformUi() {
  const igish = state.platform === 'instagram' || state.platform === 'all';
  for (const id of ['link-filter', 'bio-search', 'bio-help', 'active30']) {
    const e = $(id); if (!e) continue;
    e.style.display = igish ? '' : 'none';
    if (!igish) { if ('value' in e && e.tagName !== 'BUTTON') e.value = ''; e.classList.remove('active'); }
  }
  const ig = $('ig-btn'); if (ig) ig.style.display = state.platform === 'instagram' ? '' : 'none';
}

const ID_LABEL = {
  instagram: ['Instagram profile link or handle', 'instagram.com/theirhandle  ·  @theirhandle'],
  youtube: ['YouTube channel link or @handle', 'youtube.com/@channel  ·  @channel'],
  x: ['X profile link or @handle', 'x.com/handle  ·  @handle'],
  skool: ['Skool community link', 'skool.com/community-name'],
};
function prepareAddForm() {
  const sel = $('f-platform'); if (!sel) return;
  sel.innerHTML = platList().map(p => `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join('');
  sel.value = addPlatform();
  updateAddForm();
}
function updateAddForm() {
  const p = ($('f-platform') && $('f-platform').value) || 'instagram';
  const [lab, ph] = ID_LABEL[p] || [platName(p) + ' profile link', 'https://…'];
  $('f-social-label').textContent = lab; $('f-social').placeholder = ph;
  const fld = (id, label, placeholder) =>
    `<label class="fld">${label} <span class="opt">(optional)</span><input id="${id}" placeholder="${placeholder}" autocomplete="off"></label>`;
  $('f-pfields').innerHTML =
    p === 'youtube' ? fld('f-pdisplay', 'Channel name', 'e.g. Maya Makes UGC') + fld('f-paud', 'Subscribers', 'e.g. 48.2K') + fld('f-plast', 'Last upload', 'e.g. 5 days ago')
    : p === 'x' ? fld('f-paud', 'Followers', 'e.g. 12.4K')
    : p === 'skool' ? fld('f-pdisplay', 'Community name', 'e.g. UGC Launchpad') + fld('f-paud', 'Members', 'e.g. 1,240') + fld('f-pprice', 'Price', 'e.g. $39/mo')
    : '';
  $('preview').innerHTML = '';
  checkXplat();
}

/* Is this email already a lead somewhere? Same platform: it will be refused.
   Another platform: allowed, and both rows will show "Also on". */
async function checkXplat() {
  const box = $('f-xplat'); if (!box) return;
  const em = ($('f-email').value || '').trim().toLowerCase();
  box.className = 'add-msg'; box.textContent = '';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return;
  let d;
  try { d = await api('/api/entries?platform=all&limit=50&q=' + encodeURIComponent(em)); } catch (e) { return; }
  if (($('f-email').value || '').trim().toLowerCase() !== em) return;   // they kept typing
  const hits = (d.entries || []).filter(x => (x.email || '').trim().toLowerCase() === em);
  if (!hits.length) return;
  const p = $('f-platform').value;
  const same = hits.some(h => h.platform === p);
  const where = [...new Set(hits.map(h => platName(h.platform)))].join(', ');
  box.className = 'add-msg ' + (same ? 'err' : 'ok');
  box.innerHTML = same
    ? `Already a ${esc(platName(p))} lead with this email, so it won't be added twice.`
    : `Already a lead on <b>${esc(where)}</b>. Adding creates a separate ${esc(platName(p))} lead, and both will show “Also on”.`;
}

/* ── campaigns → platform ─────────────────────────────── */
async function openCampaignPlatforms() {
  let bg = $('cp-bg');
  if (!bg) {
    bg = document.createElement('div'); bg.id = 'cp-bg'; bg.className = 'modal-bg';
    bg.innerHTML = '<div class="modal" style="max-width:760px;width:100%"><h3>Campaigns → platform</h3>'
      + '<div class="foot-hint" style="margin-bottom:8px">A reply to a campaign updates the lead on that campaign\'s platform.</div>'
      + '<div id="cp-body"><div class="spin">Loading…</div></div>'
      + '<div class="row" style="margin-top:12px"><button class="note-btn" id="cp-close" style="flex:1">Close</button></div></div>';
    document.body.appendChild(bg);
    bg.addEventListener('click', e => { if (e.target === bg) bg.classList.remove('open'); });
    $('cp-close').onclick = () => bg.classList.remove('open');
  }
  bg.classList.add('open');
  let d;
  try { d = await api('/api/campaign-platforms'); }
  catch (e) { $('cp-body').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const camps = d.campaigns || [];
  const fromName = camps.filter(c => c.platform_src === 'name').length;
  const guessed = camps.filter(c => c.platform_src === 'default').length;
  const opts = k => platList().map(p => `<option value="${esc(p.key)}" ${p.key === k ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  const render = onlyGuessed => {
    const rows = camps.filter(c => !onlyGuessed || c.platform_src === 'default').map(c => `<tr>`
      + `<td>${esc(c.name)}</td><td class="num">${c.convs}</td>`
      + `<td><select data-cp="${esc(c.id)}">${opts(c.platform)}</select></td>`
      + `<td>${c.platform_src === 'default' ? '<span class="cp-flag">guessed — confirm</span>' : c.platform_src === 'manual' ? '<span class="cp-ok">set by hand</span>' : '<span class="cp-ok">from the name</span>'}</td></tr>`).join('');
    $('cp-rows').innerHTML = rows || '<tr><td colspan="4" class="muted">Nothing to confirm.</td></tr>';
    $('cp-rows').querySelectorAll('select[data-cp]').forEach(sel => sel.onchange = () => setCampaignPlatform(sel.dataset.cp, sel.value, sel));
  };
  $('cp-body').innerHTML = `<div class="cp-sum"><div><b>${camps.length}</b>campaigns</div><div><b>${fromName}</b>read from the name</div>`
    + `<div><b>${guessed}</b>no platform in the name</div></div>`
    + `<div class="cp-tools"><label class="foot-hint"><input type="checkbox" id="cp-only"> Only the ones that need confirming</label></div>`
    + `<div class="foot-hint" style="margin-bottom:8px">Campaigns with no platform in their name default to <b>Instagram</b>, which matches every lead from before platforms existed.</div>`
    + `<div class="cp-wrap"><table class="cp-table"><thead><tr><th>Campaign</th><th>Convos</th><th>Platform</th><th></th></tr></thead><tbody id="cp-rows"></tbody></table></div>`;
  $('cp-only').onchange = e => render(e.target.checked);
  render(false);
}

/* Change a campaign's platform, then move its conversations to leads on that
   platform. The move is paged on the server, so this loops until done. */
async function setCampaignPlatform(id, platform, sel) {
  sel.disabled = true;
  try {
    const r = await api('/api/campaign-platforms', { method: 'POST', body: { id, platform } });
    let moved = 0, after = 0;
    if (r.to_relink) {
      for (;;) {
        const p = await api('/api/campaign-platforms/relink', { method: 'POST', body: { id, after } });
        moved += p.processed || 0;
        toast(`Moving conversations to ${platName(platform)}… ${moved}/${r.to_relink}`);
        if (p.done || !p.processed) break;
        after = p.next;
      }
    }
    toast(`Set to ${platName(platform)}${moved ? ` · ${moved} conversations moved` : ''}`);
    const flag = sel.closest('tr').lastElementChild; if (flag) flag.innerHTML = '<span class="cp-ok">set by hand</span>';
    loadEntries();
  } catch (e) { toast(e.message, true); }
  finally { sel.disabled = false; }
}

/* ── add a platform ───────────────────────────────────── */
function openAddPlatform() {
  let bg = $('ap-bg');
  if (!bg) {
    bg = document.createElement('div'); bg.id = 'ap-bg'; bg.className = 'modal-bg';
    bg.innerHTML = '<div class="modal"><h3>Add a platform</h3>'
      + '<label class="fld">Platform name<input id="ap-name" placeholder="e.g. TikTok" maxlength="30" autocomplete="off"></label>'
      + '<div class="foot-hint">Leads on a new platform are identified by their profile link and get the shared fields: name, email, category, country, owner, stage and notes. Duplicates are matched by email, like everywhere else.</div>'
      + '<div class="add-msg" id="ap-msg"></div>'
      + '<div class="row" style="margin-top:12px"><button class="add-btn" id="ap-save" style="flex:1;margin:0">Add platform</button>'
      + '<button class="note-btn" id="ap-close">Cancel</button></div></div>';
    document.body.appendChild(bg);
    bg.addEventListener('click', e => { if (e.target === bg) bg.classList.remove('open'); });
    $('ap-close').onclick = () => bg.classList.remove('open');
    $('ap-name').addEventListener('keydown', e => { if (e.key === 'Enter') $('ap-save').click(); });
    $('ap-save').onclick = async () => {
      const name = $('ap-name').value.trim();
      if (!name) { $('ap-name').focus(); return; }
      $('ap-save').disabled = true; $('ap-msg').textContent = '';
      try {
        const r = await api('/api/platforms', { method: 'POST', body: { name } });
        bg.classList.remove('open'); $('ap-name').value = '';
        await loadPlatforms();
        switchPlatform(r.key);
        toast(name + ' added');
      } catch (e) { $('ap-msg').className = 'add-msg err'; $('ap-msg').textContent = e.message; }
      finally { $('ap-save').disabled = false; }
    };
  }
  bg.classList.add('open');
  setTimeout(() => $('ap-name').focus(), 60);
}

function renderTabs() {
  $('tab-bar').innerHTML = TABS.map(t => `<button class="tab ${state.tab === t.k ? 'active' : ''}" data-tab="${t.k}">${esc(t.h)}</button>`).join('');
}
/* ── deep links (the Chrome extension links straight into a lead) ──
   ?lead=<handle>   open that lead's conversation popup
   ?conv=<handle>   open that lead's email thread in the Unibox
   ?email=<handle>  open that lead's editor, focused on the email field
   ?add=<handle>    open the Add-lead modal with the username prefilled
   Parsed once at boot and HELD: if the user is logged out they hit the login
   screen first, and the intent has to survive that instead of being dropped. */
const deepLink = (() => {
  const q = new URLSearchParams(location.search);
  // &platform=youtube|skool… comes from the extension on those sites. Then the
  // value is the lead's stored key (or, for add, the page URL — kept as typed,
  // because YouTube channel ids are case-sensitive).
  const platform = (q.get('platform') || '').trim().toLowerCase();
  for (const kind of ['lead', 'conv', 'email', 'add', 'videos']) {
    const raw = (q.get(kind) || '').trim();
    const v = platform && platform !== 'instagram' ? (kind === 'add' ? raw : raw.toLowerCase()) : raw.toLowerCase().replace(/^@+/, '');
    if (v) return { kind, handle: v, platform: platform === 'instagram' ? '' : platform };
  }
  return null;
})();

async function runDeepLink() {
  const { kind, handle } = deepLink;
  const plat = deepLink.platform || '';
  // A YouTube/Skool lead lives in its own tab: go there first.
  if (plat && plat !== state.platform) { state.platform = plat; renderPlatBar(); applyPlatformUi(); }
  const who = plat ? handle.replace(/^[a-z0-9]+:(email:)?/, '') : '@' + handle;
  // One-shot: drop the query string so a refresh doesn't reopen the modal.
  history.replaceState({}, '', location.pathname);

  /* Straight to this creator's posts. The Videos tab filters client-side on
     its own search box, and handle is one of the fields it matches, so
     seeding it is all that is needed — and it stays visible, so it is obvious
     why the list is short and how to clear it. */
  if (kind === 'videos') {
    $('video-search').value = handle;
    await switchTab('videos');
    return;
  }

  if (kind === 'add') {
    await switchTab('leads');
    prepareAddForm();
    if (plat) { $('f-platform').value = plat; updateAddForm(); }
    $('add-bg').classList.add('open');
    $('f-social').value = plat ? handle : 'https://instagram.com/' + handle;
    // Fire the live duplicate/CRM preview the form does as you type.
    $('f-social').dispatchEvent(new Event('input', { bubbles: true }));
    setTimeout(() => $('f-email').focus(), 60);
    return;
  }

  // Surface the row behind the modal, so closing it leaves you on that lead
  // rather than back in a list of 23k.
  $('search').value = handle;
  await switchTab('all');
  const e = state.entries.find(x => String(x.handle || '').toLowerCase() === handle);
  if (!e) { toast(who + ' is not in the CRM'); return; }
  /* The reply thread lives in the Unibox, and the Unibox looks a conversation
     up by email address, not by handle — so the translation happens here,
     where the CRM row that holds both is already in hand. The lead stays
     searched behind the frame, so closing the Unibox leaves you on them. */
  if (kind === 'conv') {
    /* Ask for the thread itself, not the thread "for this email": the reply
       often sits under another address than the row's, matched by handle. */
    let convKey = '';
    try { convKey = (await api('/api/conv/for-entry?id=' + e.id)).key || ''; } catch (err) {}
    if (convKey) { switchView('unibox', '?key=' + encodeURIComponent(convKey)); return; }
    if (!e.email) { toast(who + ' has no email address, so there is no thread to open'); return; }
    switchView('unibox', '?lead=' + encodeURIComponent(e.email));
    return;
  }

  if (kind === 'email') {
    openEdit(e);
    setTimeout(() => { const f = $('e-email'); if (f) { f.focus(); f.select(); } }, 80);
  } else {
    openConvModal(e);
  }
}

function switchTab(k) {
  state.tab = k;
  renderTabs();
  // Partners shares the Videos search box; neither uses the lead filters.
  const isVideos = k === 'videos' || k === 'partners';
  $('lead-controls').style.display = isVideos ? 'none' : '';
  // Search and Add lead live on the tab line now, but they are still lead
  // controls — Videos has its own search and its own add button.
  $('tab-tools').style.display = isVideos ? 'none' : '';
  // It left #lead-controls, so it no longer hides with that group.
  $('open-add-btn').style.display = isVideos ? 'none' : '';
  $('video-controls').style.display = isVideos ? '' : 'none';
  for (const id of ['import-video-btn', 'add-video-btn']) { const b = $(id); if (b) b.style.display = k === 'partners' ? 'none' : ''; }
  $('video-search').placeholder = k === 'partners' ? 'Search partners (name, handle, email, country…)' : 'Search videos (lead, country, type…)';
  const db = document.querySelector('.date-bar'); if (db) db.style.display = isVideos ? 'none' : '';
  const t = TABS.find(x => x.k === k);
  $('list-title').innerHTML = esc(t.h) + ' <span class="count" id="entry-count"></span>';

  // Delivery-status filter shows only on the Closed tab.
  const dfEl = $('delivery-filter');
  if (dfEl) { dfEl.style.display = (k === 'closed') ? '' : 'none'; if (k === 'closed') fillDeliveryFilter(); else dfEl.value = ''; }
  const rfEl = $('reason-filter');
  if (rfEl) { rfEl.style.display = (k === 'failed') ? '' : 'none'; if (k === 'failed') fillReasonFilter(); else rfEl.value = ''; }
  // Returned so a deep link can wait for the rows before opening a modal on one.
  return loadEntries();
}

/* ── move to Closed / Failed (popup forms) ─────────────────── */
function openClosePopup(e) {
  $('close-bg').classList.add('open'); $('close-msg').textContent = '';
  $('cl-id').value = e.id; $('close-who').textContent = leadName(e);
  // Delivery status = the Closed-stage sub-nodes (Deliverables Met / Partially… etc.).
  const ds = $('cl-delivstatus');
  ds.innerHTML = '<option value="">— select —</option>' +
    pipeRoots('Closed').map(n => `<option value="${esc(n.key)}">${esc(n.label)}</option>`).join('');
  ds.value = (e.stage === 'Closed' && e.position) ? e.position : '';
  $('cl-date').value = e.closing_date || '';
  $('cl-rate').value = (e.deal && e.deal.closing_rate) || '';
  $('cl-retainer').value = e.on_retainer || '';
  $('cl-rstart').value = e.retainer_start_date || '';
  $('cl-rmonths').value = e.retainer_months || '';
  $('cl-deliv').value = (e.deal && e.deal.deliverables) || '';
}
async function saveClose() {
  const msg = $('close-msg'); msg.className = 'add-msg'; msg.textContent = '';
  const body = {
    id: parseInt($('cl-id').value, 10), stage: 'Closed', position: $('cl-delivstatus').value,
    closing_date: $('cl-date').value, closing_rate: $('cl-rate').value.trim(),
    on_retainer: $('cl-retainer').value, retainer_start_date: $('cl-rstart').value,
    retainer_months: $('cl-rmonths').value, deliverables: $('cl-deliv').value.trim(),
  };
  const btn = $('cl-save'); btn.disabled = true;
  try { await api('/api/entries', { method: 'PATCH', body }); $('close-bg').classList.remove('open'); toast('Lead marked Closed'); await loadEntries(); }
  catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
  finally { btn.disabled = false; }
}
function openFailPopup(e) {
  $('fail-bg').classList.add('open'); $('fail-msg').textContent = '';
  $('fl-id').value = e.id; $('fail-who').textContent = leadName(e);
  // Reason for failure = the Failed-stage sub-nodes (editable in Statuses & Labels).
  const rs = $('fl-reason');
  rs.innerHTML = '<option value="">— select —</option>' +
    pipeRoots('Failed').map(n => `<option value="${esc(n.key)}">${esc(n.label)}</option>`).join('');
  rs.value = (e.stage === 'Failed' && e.position) ? e.position : '';
  $('fl-tinit').value = (e.deal && e.deal.initial_rate) || '';
  $('fl-tfinal').value = (e.deal && e.deal.final_rate) || '';
  $('fl-ofinal').value = (e.deal && e.deal.our_final_offer) || '';
  $('fl-details').value = e.fail_details || '';
  updateFailBudget();
}
function updateFailBudget() { $('fl-budget').style.display = ($('fl-reason').value === 'Failed/out_of_budget') ? '' : 'none'; }
async function saveFail() {
  const msg = $('fail-msg'); msg.className = 'add-msg'; msg.textContent = '';
  const position = $('fl-reason').value;
  if (!position) { msg.className = 'add-msg err'; msg.textContent = 'Pick a reason for failure.'; return; }
  const body = { id: parseInt($('fl-id').value, 10), stage: 'Failed', position, fail_details: $('fl-details').value.trim() };
  if (position === 'Failed/out_of_budget') {
    body.initial_rate = $('fl-tinit').value.trim();
    body.final_rate = $('fl-tfinal').value.trim();
    body.our_final_offer = $('fl-ofinal').value.trim();
  }
  const btn = $('fl-save'); btn.disabled = true;
  try { await api('/api/entries', { method: 'PATCH', body }); $('fail-bg').classList.remove('open'); toast('Lead marked Failed'); await loadEntries(); }
  catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
  finally { btn.disabled = false; }
}

/* ── videos view ───────────────────────────────────────────── */
/* Order follows the export: who posted it, then the post and its numbers.
   The collaboration fields we fill in ourselves (country, budget, referral…)
   keep their place after those, so nothing that was editable stops being so.
   'Type' is the Instagram format from the export; 'Video type' below is our
   own categorisation — different questions, so both are shown. */
const VIDEO_COLS = [
  { f: 'date_posted', h: 'Date', e: 'date', cls: 'dt' },
  { f: 'handle', h: 'Username', leadlink: true, cls: 'uname' },
  { f: 'lead_name', h: 'First name', e: 'text' },
  { f: 'url', h: 'Video URL', e: 'text', cls: 'lnk' },
  { f: 'views', h: 'Views', e: 'text', cls: 'ig' },
  { f: 'comments', h: 'Comments', e: 'text', cls: 'ig' },
  { f: 'likes', h: 'Likes', e: 'text', cls: 'ig' },
  { f: 'post_type', h: 'Type', e: 'text' },
  { f: 'post_status', h: 'Status', e: 'text' },
  { f: 'country', h: 'Country', e: 'country' },
  { f: 'language', h: 'Language', e: 'text' },
  { f: 'video_type', h: 'Video type', e: 'video_type' },
  { f: 'budget', h: 'Budget', e: 'text' },
  { f: 'referral', h: 'Referral', e: 'text' },
  { f: 'saas', h: 'SAAS', e: 'text' },
  { f: 'notes', h: 'Notes', e: 'notes', cls: 'notes' },
];
/* ── Partners: one row per creator who has posted a video for us ──
   (the same rule as the ★ Partner tag). Totals are worked out here because
   the export's counts and our budgets are free text. */
async function loadPartners() {
  let d;
  try { d = await api('/api/partners'); } catch (e) { $('list').innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; return; }
  state.partners = d.partners || [];
  renderPartners();
}
const pNum = v => { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : 0; };
// "$250", "₹4k", "300 USD" → a number; anything unreadable counts as 0.
const pMoney = v => { const t = String(v || '').toLowerCase(); const n = pNum(t); return /\dk\b/.test(t) ? n * 1000 : n; };
function partnerRow(p) {
  const vids = p.videos;
  const dated = vids.map(v => v.date_posted).filter(Boolean).sort();
  const sum = f => vids.reduce((a, v) => a + pNum(v[f]), 0);
  const counted = vids.filter(v => v.views != null && v.views !== '');
  const views = sum('views');
  const budget = vids.reduce((a, v) => a + pMoney(v.budget), 0);
  const uniq = f => [...new Set(vids.map(v => String(v[f] || '').trim()).filter(Boolean))].join(', ');
  const h = String(p.handle || '').replace(/^@/, '');
  const handle = !h ? '' : p.social_url
    ? '<a href="' + esc(p.social_url) + '" target="_blank" rel="noopener">@' + esc(h) + '</a>' : '@' + esc(h);
  // Every video, numbered in date order (newest first, as the Videos tab lists them).
  const links = vids.filter(v => v.url).map((v, i) =>
    '<a href="' + esc(v.url) + '" target="_blank" rel="noopener" title="' + esc(v.url) + (v.date_posted ? ' · ' + esc(fmtDMY(v.date_posted)) : '') + '">' + (i + 1) + '</a>').join(' ');
  const td = (v, cls) => '<td class="' + (cls || '') + '">' + (v === '' || v == null ? ph : v) + '</td>';
  const n = x => counted.length ? esc(fmtCount(x)) : '';
  return '<tr>'
    + td(dated.length ? esc(fmtDMY(dated[dated.length - 1])) : '', 'dt')
    + td(handle, 'uname lnk') + td(esc(p.name)) + td(esc(p.email))
    + td('<span class="pn" style="--pc:' + platVar(p.platform) + '">' + esc(platName(p.platform)) + '</span>')
    + td(esc(p.country)) + td(esc(p.lead_manager || p.lead_owner))
    + td(vids.length, 'num') + td(n(views), 'num') + td(n(Math.round(views / Math.max(1, counted.length))), 'num')
    + td(n(sum('likes')), 'num') + td(n(sum('comments')), 'num')
    + td(dated.length ? esc(fmtDMY(dated[0])) : '', 'dt')
    + td(budget ? esc(budget.toLocaleString()) : esc(uniq('budget')), 'num')
    + td(esc(uniq('referral'))) + td(esc(uniq('saas')))
    + td(links, 'plinks') + td(esc(uniq('notes')), 'notes')
    + '</tr>';
}
function renderPartners() {
  const list = $('list');
  $('pager').style.display = 'none';
  state.grid.sig = ''; state.grid.tbody = null; state.grid.win = null;
  const q = ($('video-search').value || '').trim().toLowerCase();
  let ps = state.partners || [];
  if (q) ps = ps.filter(p => [p.handle, p.name, p.email, p.country, p.lead_owner, p.lead_manager, p.platform].join(' ').toLowerCase().includes(q));
  // Most recent partner first: whoever's latest video is newest.
  const last = p => p.videos.map(v => v.date_posted || '').sort().pop() || '';
  ps = ps.slice().sort((a, b) => last(b).localeCompare(last(a)) || b.videos.length - a.videos.length);
  $('entry-count').textContent = ps.length ? '(' + ps.length + ')' : '';
  if (!ps.length) { list.innerHTML = '<div class="empty">No partners yet — a creator becomes one when a video of theirs is in the Videos tab.</div>'; return; }
  const H = ['Latest video', 'Username', 'Name', 'Email', 'Platform', 'Country', 'Lead owner', 'Videos', 'Total views', 'Avg views',
    'Likes', 'Comments', 'First video', 'Total budget', 'Referral', 'SAAS', 'Video links', 'Notes'];
  list.innerHTML = '<table class="grid"><thead><tr>' + H.map(x => '<th>' + esc(x) + '</th>').join('') + '</tr></thead><tbody>'
    + ps.map(partnerRow).join('') + '</tbody></table>';
}

async function loadVideos() {
  let d;
  try { d = await api('/api/videos'); } catch (e) { $('list').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  state.videos = d.videos || [];
  renderVideos();
}
function vVal(v, c) { return v[c.f] != null ? v[c.f] : ''; }
function vDisplay(v, c) {
  if (c.leadlink) return v.handle ? '@' + esc(v.handle) : ph;
  if (c.f === 'url') return v.url ? `<a href="${esc(v.url)}" target="_blank" rel="noopener">${esc(v.url.replace(/^https?:\/\//, '').slice(0, 48))}</a>` : ph;
  if (c.e === 'date') return v[c.f] ? esc(fmtDMY(v[c.f])) : ph;
  return cellTxt(vVal(v, c));
}
function videoRowHtml(v) {
  const tds = VIDEO_COLS.map(c => (c.e && !c.leadlink)
    ? `<td class="c ${c.cls || ''}" data-f="${c.f}" data-e="${c.e}" data-v="${esc(vVal(v, c))}" title="${esc(vVal(v, c))}">${vDisplay(v, c)}</td>`
    : `<td class="${c.cls || ''}">${vDisplay(v, c)}</td>`).join('');
  return `<tr data-vid="${v.id}">${tds}<td class="act"><button class="del" title="Delete">×</button></td></tr>`;
}
function renderVideos() {
  const list = $('list');
  // The Videos grid is its own (unpaged) render path — hide the leads pager,
  // and drop the grid shell so the leads tabs re-measure on the way back.
  $('pager').style.display = 'none';
  state.grid.sig = ''; state.grid.tbody = null; state.grid.win = null;
  const sc = list.scrollTop, sl = list.scrollLeft;
  const q = ($('video-search').value || '').trim().toLowerCase();
  let vids = state.videos;
  if (q) vids = vids.filter(v => `${v.handle} ${v.lead_name || ''} ${v.country} ${v.video_type} ${v.language} ${v.url} ${v.referral || ''} ${v.saas || ''} ${v.post_type || ''} ${v.post_status || ''}`.toLowerCase().includes(q));
  $('entry-count').textContent = vids.length ? `(${vids.length})` : '';
  if (!vids.length) { list.innerHTML = '<div class="empty">No videos yet. Click ＋ Add video.</div>'; return; }
  const head = '<thead><tr>' + VIDEO_COLS.map(c => `<th class="${c.cls || ''}">${esc(c.h)}</th>`).join('') + '<th class="act"></th></tr></thead>';
  list.innerHTML = `<table class="grid">${head}<tbody>${vids.map(videoRowHtml).join('')}</tbody></table>`;
  list.scrollTop = sc; list.scrollLeft = sl;
  const tb = list.querySelector('tbody');
  if (tb && !tb._vwired) { tb.addEventListener('click', onVideoClick); tb._vwired = true; }
}
function onVideoClick(ev) {
  const tr = ev.target.closest('tr[data-vid]'); if (!tr) return;
  const v = state.videos.find(x => x.id === +tr.dataset.vid); if (!v) return;
  if (ev.target.closest('.del')) return deleteVideo(v);
  if (ev.target.closest('a')) return;
  const td = ev.target.closest('td.c'); if (!td || td.querySelector('input,select,textarea')) return;
  editCell(td, td.dataset.e, td.dataset.v || '', v,
    async val => { const res = await api('/api/videos', { method: 'PATCH', body: { id: v.id, [td.dataset.f]: val } }); const i = state.videos.findIndex(x => x.id === v.id); if (i >= 0 && res.video) state.videos[i] = res.video; return res.video; },
    vid => { const tr2 = $('list').querySelector(`tr[data-vid="${v.id}"]`); if (tr2) tr2.outerHTML = videoRowHtml(vid || v); });
}
async function deleteVideo(v) {
  if (!confirm('Delete this video?')) return;
  try { await api('/api/videos', { method: 'DELETE', body: { id: v.id } }); toast('Deleted'); await loadVideos(); }
  catch (e) { toast(e.message); }
}
function openAddVideo() {
  $('video-bg').classList.add('open'); $('video-msg').textContent = '';
  ['v-handle', 'v-lead-name', 'v-url', 'v-date', 'v-country', 'v-language', 'v-budget', 'v-referral', 'v-saas', 'v-notes'].forEach(id => $(id).value = '');
  $('v-type').innerHTML = '<option value="">—</option>' + VIDEO_TYPES.map(t => `<option>${esc(t)}</option>`).join('');
}
async function saveVideo() {
  const msg = $('video-msg'); msg.className = 'add-msg'; msg.textContent = '';
  const body = {
    handle: $('v-handle').value.trim(), lead_name: $('v-lead-name').value.trim(),
    url: $('v-url').value.trim(), date_posted: $('v-date').value,
    country: $('v-country').value.trim(), language: $('v-language').value.trim(), video_type: $('v-type').value,
    budget: $('v-budget').value.trim(), referral: $('v-referral').value.trim(), saas: $('v-saas').value.trim(),
    notes: $('v-notes').value.trim(),
  };
  if (!body.handle && !body.lead_name) { msg.className = 'add-msg err'; msg.textContent = 'Enter the lead handle or a lead name.'; return; }
  const btn = $('v-save'); btn.disabled = true;
  try { await api('/api/videos', { method: 'POST', body }); $('video-bg').classList.remove('open'); toast('Video added'); await loadVideos(); }
  catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
  finally { btn.disabled = false; }
}

/* ── videos CSV import ─────────────────────────────────────── */
// Header aliases → our fields. Any subset of columns is accepted.
const VIMPORT_COLS = {
  date_posted: ['date posted', 'date_posted', 'date', 'posted', 'posted on', 'post date'],
  lead_name:   ['lead name', 'lead_name', 'lead', 'name', 'creator', 'client'],
  url:         ['url', 'video url', 'video_url', 'link', 'video link', 'video'],
  budget:      ['budget', 'deal', 'amount', 'price', 'value'],
  referral:    ['referral', 'referral source', 'referred by', 'source', 'ref'],
  saas:        ['saas', 'saas product', 'software', 'tool', 'product'],
};
let parsedVideos = null;

function extractVideos(text) {
  const rows = parseDelimited(text);
  if (!rows.length) return { rows: [] };
  const header = rows[0].map(h => h.trim().toLowerCase());
  // A header is expected (six named columns). Map each of our fields to a column index.
  const idx = {};
  for (const [field, aliases] of Object.entries(VIMPORT_COLS)) {
    idx[field] = header.findIndex(h => aliases.includes(h));
  }
  const matched = Object.entries(idx).filter(([, i]) => i >= 0).map(([f]) => f);
  const body = rows.slice(1);
  const out = [];
  for (const r of body) {
    const rec = {};
    for (const [field, i] of Object.entries(idx)) rec[field] = i >= 0 ? (r[i] || '').trim() : '';
    if (Object.values(rec).some(v => v)) out.push(rec);
  }
  return { rows: out, matched };
}

function openVideoImport() {
  $('vimport-bg').classList.add('open');
  parsedVideos = null; $('vimport-run').disabled = true;
  $('vimport-file').value = ''; $('vimport-preview').innerHTML = ''; $('vimport-msg').textContent = '';
}
function handleVideoFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const res = extractVideos(String(reader.result || ''));
    parsedVideos = res.rows;
    if (!res.rows.length) {
      $('vimport-preview').innerHTML = '<span style="color:var(--red)">No rows found. Expected a header row with columns like: date posted, lead name, url, budget, referral, SAAS.</span>';
      $('vimport-run').disabled = true; return;
    }
    const first = res.rows[0];
    $('vimport-preview').innerHTML =
      `Parsed <b>${res.rows.length}</b> videos from <b>${esc(file.name)}</b>` +
      (res.matched.length ? ` · columns: <b>${res.matched.map(esc).join(', ')}</b>` : '') +
      `<br><span class="foot-hint">e.g. ${esc([first.lead_name, first.url, first.budget].filter(Boolean).join(' · ') || '(row 1)')}…</span>`;
    $('vimport-run').disabled = false;
  };
  reader.readAsText(file);
}
async function runVideoImport() {
  if (!parsedVideos || !parsedVideos.length) return;
  const btn = $('vimport-run'); btn.disabled = true; const old = btn.textContent; btn.textContent = 'Importing…';
  const msg = $('vimport-msg'); msg.className = 'add-msg'; msg.textContent = '';
  try {
    const r = await api('/api/videos/import', { method: 'POST', body: { rows: parsedVideos } });
    msg.className = 'add-msg ok';
    msg.textContent = `✓ Imported ${r.imported} videos${r.skipped ? ` (${r.skipped} empty rows skipped)` : ''}.`;
    toast('Videos imported');
    $('vimport-bg').classList.remove('open');
    await loadVideos();
  } catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; btn.disabled = false; }
  finally { btn.textContent = old; }
}

function injectCountries() {
  const dl = $('country-list'); if (!dl || dl.children.length) return;
  dl.innerHTML = COUNTRIES.map(c => `<option value="${esc(c)}"></option>`).join('');
}
const COUNTRIES = ['United States', 'United Kingdom', 'Canada', 'Australia', 'India', 'Germany', 'France', 'Spain', 'Italy', 'Netherlands', 'Ireland', 'New Zealand', 'Singapore', 'United Arab Emirates', 'Brazil', 'Mexico', 'Argentina', 'Portugal', 'Sweden', 'Norway', 'Denmark', 'Finland', 'Poland', 'Switzerland', 'Austria', 'Belgium', 'Greece', 'Turkey', 'Israel', 'South Africa', 'Nigeria', 'Kenya', 'Egypt', 'Saudi Arabia', 'Qatar', 'Japan', 'South Korea', 'China', 'Hong Kong', 'Taiwan', 'Thailand', 'Vietnam', 'Philippines', 'Indonesia', 'Malaysia', 'Pakistan', 'Bangladesh', 'Sri Lanka', 'Nepal', 'Colombia', 'Chile', 'Peru', 'Russia', 'Ukraine', 'Romania', 'Czech Republic', 'Hungary', 'Other'];

function openEdit(e) {
  $('edit-bg').classList.add('open');
  $('edit-msg').textContent = '';
  $('e-id').value = e.id;
  $('e-owner').value = e.lead_owner || '';
  $('e-crm-poc').textContent = (e.crm && e.crm.poc) ? e.crm.poc : '—';
  $('e-firstname').value = e.first_name || '';
  $('e-social').value = e.handle || '';
  $('e-email').value = e.email || '';
  $('e-notes').value = e.notes || '';
  fillCategorySelects();
  // If the lead's category isn't in the current list (deleted), keep showing it.
  const sel = $('e-category');
  if (e.category && !state.categories.includes(e.category)) {
    sel.insertAdjacentHTML('beforeend', `<option value="${esc(e.category)}">${esc(e.category)} (removed)</option>`);
  }
  sel.value = e.category || '';
  if ($('e-country')) $('e-country').value = e.country || '';
}

async function saveEdit() {
  const msg = $('edit-msg'); msg.className = 'add-msg'; msg.textContent = '';
  const body = {
    id: parseInt($('e-id').value, 10),
    social_url: $('e-social').value.trim(),
    email: $('e-email').value.trim(),
    first_name: $('e-firstname').value.trim(),
    notes: $('e-notes').value.trim(),
    category: $('e-category').value,
    country: $('e-country') ? $('e-country').value.trim() : '',
    lead_owner: $('e-owner').value.trim(),
  };
  const btn = $('edit-save'); btn.disabled = true;
  try {
    await api('/api/entries', { method: 'PATCH', body });
    $('edit-bg').classList.remove('open');
    toast('Lead updated');
    await loadEntries();
  } catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
  finally { btn.disabled = false; }
}

async function deleteEntry(e) {
  if (!confirm(`Delete ${leadName(e)}?`)) return;
  try { await api('/api/entries', { method: 'DELETE', body: { id: e.id } }); toast('Deleted'); await loadEntries(); }
  catch (err) { toast(err.message); }
}

async function refreshCrm() {
  // Prior-conversation data is now sourced from the local merged conversations —
  // no external CRM / LOOKUP_KEY needed, so no configuration gate here.
  const btn = $('refresh-crm-btn'); btn.disabled = true; const old = btn.textContent;
  let afterId = 0, processed = 0, matched = 0, total = 0, done = false, guard = 0;
  try {
    while (!done && guard++ < 300) {
      const r = await api('/api/entries/refresh-crm', { method: 'POST', body: { after_id: afterId } });
      processed += r.processed; matched += (r.matched || 0); total = r.total; afterId = r.after_id; done = r.done;
      btn.textContent = `Syncing ${processed}/${total}…`;
      if (r.processed === 0) break;
    }
    toast(`CRM sync complete — ${matched} matched of ${processed} checked`);
    await loadEntries();
  } catch (e) { toast('CRM sync stopped: ' + e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
}

/* ── real-time polling (dedup set is always current) ───────── */
let pollTimer;
/* Pick up changes made elsewhere (teammates, the per-minute sync). A full
   reload is the whole lead list, so: never from a tab nobody is looking at
   (it catches up the moment it is shown again), and at most once a minute
   from one that is. Background tabs reloading every minute were most of the
   database's load. */
let lastAutoReload = 0;
async function pollOnce() {
  if (document.hidden || state.tab === 'videos' || state.tab === 'partners') return;
  if (Date.now() - lastAutoReload < 60000) return;
  // A load is already on its way (or the first one hasn't landed): don't start
  // a second copy that would replace it and restart the wait.
  if (state.loadAbort || !state.loadedPage) return;
  try {
    const v = await api('/api/version');
    if (v.version !== state.version) { lastAutoReload = Date.now(); await loadEntries({ quiet: true }); }
  } catch { /* offline blip — try again next tick */ }
}
function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(pollOnce, 15000);
  if (!startPolling.wired) {
    startPolling.wired = true;
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { lastAutoReload = 0; pollOnce(); } });
  }
}

/* ── master list upload ────────────────────────────────────── */
let parsedMaster = null;

function openMaster() {
  $('master-bg').classList.add('open');
  parsedMaster = null; $('master-import').disabled = true;
  $('master-preview').innerHTML = ''; $('master-mode-row').style.display = 'none'; $('master-msg').textContent = '';
  api('/api/master/stats').then(s => {
    $('master-stats').innerHTML = `Currently <b>${s.count}</b> handles on record` +
      (s.last_upload ? ` · last upload ${esc(fmtDate(s.last_upload))}` : '');
  }).catch(() => { $('master-stats').textContent = ''; });
}

// Minimal CSV/TSV parser (handles quoted fields, commas/tabs, CRLF).
function parseDelimited(text) {
  const rows = []; let row = [], field = '', i = 0, inQ = false;
  const delim = (text.split('\t').length > text.split(',').length) ? '\t' : ',';
  const push = () => { row.push(field); field = ''; };
  const eol = () => { push(); rows.push(row); row = []; };
  while (i < text.length) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) push();
    else if (c === '\n') eol();
    else if (c === '\r') { /* skip */ }
    else field += c;
    i++;
  }
  if (field.length || row.length) eol();
  return rows.filter(r => r.some(c => c.trim() !== ''));
}

const HANDLE_COLS = ['username', 'handle', 'instagram', 'insta', 'ig', 'profile', 'social', 'url', 'link', 'account',
  'ig user name', 'ig username', 'instagram handle', 'instagram username', 'ig handle'];
const EMAIL_COLS = ['email', 'e-mail', 'mail'];
const NAME_COLS = ['first_name', 'firstname', 'first name', 'name', 'fname'];
const CAT_COLS = ['category', 'categories', 'type', 'segment', 'niche'];
const DATE_COLS = ['date', 'date added', 'date_added', 'added', 'added on', 'found', 'date found', 'created', 'created at'];

/* Sheets date leads two ways: 'DD/MM/YYYY' (our Instantly sheet) and
   'YYYY-MM-DD' (the exports). Returns YYYY-MM-DD, or '' if it is neither —
   the server falls back to the upload time only when this is blank.
   Day-first is not a guess: 7,593 rows in the Instantly sheet have a first
   field above 12 and not one row has a second field above 12. */
function normSheetDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[0];
  m = s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
  if (!m) return '';
  const d = +m[1], mo = +m[2];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return '';
  return m[3] + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}
const OWNER_COLS = ['lead owner', 'lead_owner', 'owner', 'poc', 'assigned to', 'assigned'];
const NOTE_COLS = ['notes', 'note', 'comment', 'comments'];

/* Reads a pasted/dropped master sheet.
   NB: this used to return only {handle, email} while declaring column lists for
   name and category — so owner, name and category were silently dropped on every
   upload even though /api/master/upload accepts all of them. That is what left
   ~10k leads with no owner and ~11.9k with no name or category. Send everything. */
function extractMaster(text) {
  const rows = parseDelimited(text);
  if (!rows.length) return { rows: [], note: 'Empty file.' };
  const header = rows[0].map(h => h.trim().toLowerCase());
  const looksHeader = header.some(h => HANDLE_COLS.includes(h) || EMAIL_COLS.includes(h));
  const find = list => header.findIndex(h => list.includes(h));
  let hIdx = -1, eIdx = -1, nIdx = -1, cIdx = -1, oIdx = -1, noIdx = -1, dIdx = -1, body = rows;
  if (looksHeader) {
    body = rows.slice(1);
    hIdx = find(HANDLE_COLS); eIdx = find(EMAIL_COLS);
    nIdx = find(NAME_COLS); cIdx = find(CAT_COLS); oIdx = find(OWNER_COLS); noIdx = find(NOTE_COLS);
    dIdx = find(DATE_COLS);
    // Prefer an explicit instagram/username/handle column over a generic url.
    const pref = header.findIndex(h => ['username', 'handle', 'instagram', 'insta', 'ig'].includes(h));
    if (pref >= 0) hIdx = pref;
  }
  const cell = (r, i) => (i >= 0 ? String(r[i] || '').trim() : '');
  const out = [];
  for (const r of body) {
    let handleCell = hIdx >= 0 ? r[hIdx] : '';
    if (!handleCell) {
      handleCell = r.find(c => /instagram\.com/i.test(c)) || r.find(c => c && c.trim()) || '';
    }
    if (!handleCell || !handleCell.trim()) continue;
    const email = eIdx >= 0 ? cell(r, eIdx) : (r.find(c => /@/.test(c) && !/instagram/i.test(c)) || '').trim();
    out.push({
      handle: handleCell.trim(),
      email,
      first_name: cell(r, nIdx),
      category: cell(r, cIdx),
      lead_owner: cell(r, oIdx),
      notes: cell(r, noIdx),
      date: normSheetDate(cell(r, dIdx)),
    });
  }
  return {
    rows: out, header: looksHeader ? header : null,
    handleCol: hIdx >= 0 ? header[hIdx] : '(auto)',
    emailCol: eIdx >= 0 ? header[eIdx] : '',
    ownerCol: oIdx >= 0 ? header[oIdx] : '',
    nameCol: nIdx >= 0 ? header[nIdx] : '',
    catCol: cIdx >= 0 ? header[cIdx] : '',
    dateCol: dIdx >= 0 ? header[dIdx] : '',
  };
}
function handleFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const res = extractMaster(String(reader.result || ''));
    parsedMaster = res.rows;
    if (!res.rows.length) { $('master-preview').innerHTML = '<span style="color:var(--red)">No handles found in that file.</span>'; $('master-import').disabled = true; return; }
    $('master-preview').innerHTML =
      `Parsed <b>${res.rows.length}</b> rows from <b>${esc(file.name)}</b>` +
      (res.handleCol ? ` · handle: <b>${esc(res.handleCol)}</b>` : '') +
      (res.emailCol ? ` · email: <b>${esc(res.emailCol)}</b>` : '') +
      (res.ownerCol ? ` · owner: <b>${esc(res.ownerCol)}</b>` : ' · <span style="color:var(--orange)">no owner column</span>') +
      (res.nameCol ? ` · name: <b>${esc(res.nameCol)}</b>` : '') +
      (res.catCol ? ` · category: <b>${esc(res.catCol)}</b>` : '') +
      (res.dateCol ? ` · date: <b>${esc(res.dateCol)}</b>` : ' · <span style="color:var(--orange)">no date column — today&rsquo;s date will be used</span>') +
      `<br><span class="foot-hint">e.g. ${res.rows.slice(0, 3).map(r => esc(r.handle)).join(', ')}…</span>`;
    $('master-mode-row').style.display = 'flex';
    $('master-import').disabled = false;
  };
  reader.readAsText(file);
}

async function importMaster() {
  if (!parsedMaster || !parsedMaster.length) return;
  const mode = document.querySelector('input[name=mmode]:checked').value;
  const btn = $('master-import'); btn.disabled = true; const old = btn.textContent; btn.textContent = 'Importing…';
  const msg = $('master-msg'); msg.className = 'add-msg'; msg.textContent = '';
  try {
    const r = await api('/api/master/upload', { method: 'POST', body: { rows: parsedMaster, mode } });
    msg.className = 'add-msg ok';
    msg.textContent = `✓ Imported ${r.imported} handles (${r.skipped} skipped). Master now has ${r.total}.`;
    toast('Master list updated');
    openMaster(); // refresh stats
    await loadEntries();
  } catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
  finally { btn.textContent = old; }
}

/* ── bulk add ──────────────────────────────────────────────── */
function openBulk() {
  $('bulk-bg').classList.add('open');
  $('bulk-owner').textContent = state.me.display_name || state.me.username;
  $('bulk-report').innerHTML = ''; $('bulk-parsed').textContent = '';
}

// Turn pasted text OR a CSV/TSV into [{social_url, email}]. Reuses the same
// column detection as the master upload, falling back to "handle[,email]" lines.
function parseBulk(text) {
  const rows = parseDelimited(text);
  if (!rows.length) return [];
  const header = rows[0].map(h => h.trim().toLowerCase());
  const looksHeader = header.some(h => HANDLE_COLS.includes(h) || EMAIL_COLS.includes(h) || NAME_COLS.includes(h) || CAT_COLS.includes(h) || h === 'notes');
  let hIdx = -1, eIdx = -1, nIdx = -1, noteIdx = -1, cIdx = -1, body = rows;
  if (looksHeader) {
    body = rows.slice(1);
    hIdx = header.findIndex(h => ['username', 'handle', 'instagram', 'insta', 'ig', 'profile', 'social', 'url', 'link', 'account'].includes(h));
    eIdx = header.findIndex(h => EMAIL_COLS.includes(h));
    nIdx = header.findIndex(h => NAME_COLS.includes(h));
    noteIdx = header.findIndex(h => h === 'notes' || h === 'note' || h === 'comment' || h === 'comments');
    cIdx = header.findIndex(h => CAT_COLS.includes(h));
    const pref = header.findIndex(h => ['username', 'handle', 'instagram', 'insta', 'ig'].includes(h));
    if (pref >= 0) hIdx = pref;
  }
  /* "contains an @" is not enough to call something an email — @megwilde has
     one. Require a dot-bearing domain after it. */
  const isEmail = c => /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(String(c || '').trim());
  const isHandleish = c => /instagram\.com/i.test(c) || /^@[A-Za-z0-9._]+$/.test(String(c || '').trim());

  const out = [];
  for (const r of body) {
    const cells = r.map(c => String(c || '').trim());
    let social = hIdx >= 0 ? cells[hIdx] : (cells.find(isHandleish) || cells.find(c => c && !isEmail(c)) || cells[0] || '');
    let email = eIdx >= 0 ? (cells[eIdx] || '') : (cells.find(isEmail) || '');
    social = (social || '').trim(); email = (email || '').trim();
    const row = { social_url: social, email };
    if (nIdx >= 0 && r[nIdx]) row.first_name = r[nIdx].trim();
    /* No header, but the row gave up a real email AND a handle — then the one
       cell left over is the name. Narrow on purpose: only when both of the
       other two were positively identified, so a "handle, notes" paste is
       never mistaken for a name. */
    if (!row.first_name && hIdx < 0 && email && social && cells.length >= 3) {
      const leftover = cells.filter(c => c && c !== social && c !== email && !isEmail(c) && !isHandleish(c));
      if (leftover.length === 1) row.first_name = leftover[0];
    }
    if (noteIdx >= 0 && r[noteIdx]) row.notes = r[noteIdx].trim();
    if (cIdx >= 0 && r[cIdx]) row.category = r[cIdx].trim();
    if (social) out.push(row);
  }
  return out;
}

let bulkRows = [];
function setBulkFromText() {
  bulkRows = parseBulk($('bulk-text').value);
  $('bulk-parsed').textContent = bulkRows.length ? `${bulkRows.length} rows parsed` : '';
}

async function runBulk() {
  setBulkFromText();
  if (!bulkRows.length) { $('bulk-parsed').textContent = 'Nothing to add.'; return; }
  const btn = $('bulk-run'); btn.disabled = true; const old = btn.textContent; btn.textContent = 'Checking…';
  try {
    const res = await api('/api/entries/bulk', { method: 'POST', body: { rows: bulkRows, platform: addPlatform() } });
    renderBulkReport(res);
    // Say how much Instagram data came back, and what is still outstanding —
    // a partial enrichment that nobody mentions is how the backlog grew.
    let msg = `Added ${res.added} to ${platName(addPlatform())} · ${res.duplicate} dupes`;
    if (res.enriched) msg += ` · IG data for ${res.enriched}`;
    if (res.enrich_pending) msg += ` · ${res.enrich_pending} awaiting IG data`;
    toast(msg);
    await loadEntries();
  } catch (e) { $('bulk-report').innerHTML = `<div style="color:var(--red)">${esc(e.message)}</div>`; }
  finally { btn.disabled = false; btn.textContent = old; }
}

function renderBulkReport(res) {
  const box = $('bulk-report');
  const summary = `<div class="bulk-summary">` +
    `<span class="badge green">${res.added} added</span>` +
    `<span class="badge orange">${res.duplicate} duplicate</span>` +
    (res.invalid ? `<span class="badge red">${res.invalid} invalid</span>` : '') +
    (res.crm_error ? `<span class="badge grey">CRM check unavailable</span>` : '') + `</div>`;
  const rows = res.report.map(r => {
    let note = '';
    if (r.status === 'duplicate' && r.dup) {
      note = r.dup.within_batch ? 'repeated in paste'
           : r.dup.owner ? `already added by ${esc(r.dup.owner)}${r.dup.created_at ? ' on ' + esc(fmtDate(r.dup.created_at)) : ''}`
           : 'already in records';
    } else if (r.status === 'added' && r.verdict) {
      note = esc(r.verdict.label);
    } else if (r.status === 'invalid') { note = 'no valid handle'; }
    return `<div class="br-row"><span class="h">${esc(r.handle || r.raw || '—')}${r.email ? ' · <span class="note">' + esc(r.email) + '</span>' : ''}</span>` +
           `<span class="note">${note}</span><span class="st ${r.status}">${r.status}</span></div>`;
  }).join('');
  box.innerHTML = summary + rows;
}

/* ── CSV export ─────────────────────────────────────────────
   Every lead the current filters select, not just the page on screen — one
   extra request for the whole filtered set (limit 100000), in grid order.
   Columns follow the tab, so the file matches what you were looking at. */
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  // Quote when the value could otherwise break the row, and double any quote.
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
async function exportCsv() {
  if (!state.filteredTotal) { toast('Nothing to export — no leads match these filters.'); return; }
  // The grid only holds the page on screen, so the export asks the server for
  // the whole filtered set in the current order.
  const qs = filterParams();
  if (state.sort.key) { qs.set('sort', state.sort.key); qs.set('dir', state.sort.dir); }
  qs.set('limit', '100000');
  toast(`Preparing ${state.filteredTotal.toLocaleString()} leads…`);
  let rows;
  try { rows = (await api('/api/entries?' + qs.toString())).entries || []; }
  catch (e) { toast('Export failed: ' + e.message); return; }
  const cols = activeCols();
  const head = cols.map(c => csvCell(c.h)).join(',');
  const body = rows.map(e => cols.map(c => {
    // The raw value, not the cell HTML: a spreadsheet wants the number and
    // the ISO date, not "12.3K" or a link.
    // The Primary Social Profile column carries no `f` — it renders from
    // social_url directly — so without this it exported as an empty column.
    if (c.link) return csvCell(e.social_url || '');
    if (c.uname) return csvCell(e.handle || '');
    if (c.outreach) return csvCell((OUTREACH[e.outreach] || OUTREACH.never)[0]);
    if (c.status) return csvCell((e.crm && e.crm.status) || '');
    if (c.f === 'date') return csvCell(istYmd(e.created_at));
    if (c.deal) return csvCell((e.deal && e.deal[c.f]) || '');
    if (c.f === 'status') return csvCell(statusLabel(e.status) || '');
    return csvCell(c.f ? (e[c.f] == null ? '' : e[c.f]) : '');
  }).join(','));
  // The BOM makes Excel read it as UTF-8; without it, accented names and
  // emoji in bios come out mangled.
  const csv = '\uFEFF' + [head, ...body].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `leads-${state.tab}-${istDateStr(0)}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Exported ${rows.length.toLocaleString()} lead${rows.length === 1 ? '' : 's'}`);
}

/* ── date presets (IST) ────────────────────────────────────── */
function istDateStr(daysBack) {
  return new Date(Date.now() + 330 * 60000 - (daysBack || 0) * 86400000).toISOString().slice(0, 10);
}
function setPreset(range) {
  const df = $('date-from'), dt = $('date-to');
  if (range === 'all') { df.value = ''; dt.value = ''; }
  else if (range === 'today') { df.value = istDateStr(0); dt.value = istDateStr(0); }
  else { df.value = istDateStr(parseInt(range, 10) - 1); dt.value = istDateStr(0); }
  markPreset(range);
  loadEntries();
}
function markPreset(range) {
  document.querySelectorAll('.date-presets .chip').forEach(c => c.classList.toggle('active', c.dataset.range === range));
}

/* ── activity dashboard ────────────────────────────────────── */
async function openActivity() {
  $('activity-bg').classList.add('open');
  // Seed the modal's own date range from the leads page the first time it opens;
  // after that the modal keeps whatever range the user last picked here.
  if (!$('act-from').value && !$('act-to').value) {
    $('act-from').value = $('date-from').value;
    $('act-to').value = $('date-to').value;
  }
  runActivity();
}

async function runActivity() {
  const from = $('act-from').value, to = $('act-to').value;
  $('act-range').textContent = (from || to) ? `${from || '…'} → ${to || '…'} (IST)` : 'all time';
  $('activity-body').innerHTML = '<div class="act-empty">Loading…</div>';
  $('activity-totals').innerHTML = '';
  const p = new URLSearchParams();
  if (from) p.set('from', from); if (to) p.set('to', to);
  let s;
  // /api/activity = teammate-ADDED leads only, attributed to the adder.
  if (state.platform) p.set('platform', state.platform);
  try { s = await api('/api/activity?' + p.toString()); }
  catch (e) { $('activity-body').innerHTML = `<div class="act-empty">${esc(e.message)}</div>`; return; }
  renderActivity(s);
}

function setActPreset(range) {
  const df = $('act-from'), dt = $('act-to');
  if (range === 'all') { df.value = ''; dt.value = ''; }
  else if (range === 'today') { df.value = istDateStr(0); dt.value = istDateStr(0); }
  else { df.value = istDateStr(parseInt(range, 10) - 1); dt.value = istDateStr(0); }
  document.querySelectorAll('.act-presets .chip').forEach(c => c.classList.toggle('active', c.dataset.arange === range));
  runActivity();
}

function renderActivity(s) {
  $('activity-totals').innerHTML =
    tile('blue', s.totals.leads, 'Total leads') +
    tile('green', s.totals.with_email, 'With email') +
    tile('', s.totals.without_email, 'No email');

  if (!s.by_day.length) { $('activity-body').innerHTML = '<div class="act-empty">No leads in this range.</div>'; return; }

  const md = {};
  for (const r of s.by_member_day) md[r.day + '|' + r.owner] = r;
  const memTot = {};
  s.members.forEach(m => memTot[m] = { leads: 0, with_email: 0 });
  for (const r of s.by_member_day) { memTot[r.owner].leads += r.leads; memTot[r.owner].with_email += r.with_email; }
  // Now that the master sheet feeds this, a wide range can list twenty-odd
  // people. Busiest first so the ones that matter are visible before the
  // table has to be scrolled sideways; alphabetical settles ties.
  const members = s.members.slice().sort((x, y) =>
    (memTot[y].leads - memTot[x].leads) || x.localeCompare(y));

  const cell = (o) => o && o.leads ? `${o.leads}<span class="we"> / ${o.with_email}</span>` : '<span class="we">–</span>';
  const head = `<tr><th>Day (IST)</th>${members.map(m => `<th>${esc(m)}</th>`).join('')}<th class="total-col">Total</th></tr>`;
  const rows = s.by_day.map(d => {
    const cells = members.map(m => `<td>${cell(md[d.day + '|' + m])}</td>`).join('');
    return `<tr><td>${esc(d.day || '(no date)')}</td>${cells}<td class="total-col">${d.leads}<span class="we"> / ${d.with_email}</span></td></tr>`;
  }).join('');
  const totalRow = `<tr class="total-row"><td>All</td>${members.map(m =>
    `<td>${memTot[m].leads}<span class="we"> / ${memTot[m].with_email}</span></td>`).join('')}` +
    `<td class="total-col">${s.totals.leads}<span class="we"> / ${s.totals.with_email}</span></td></tr>`;
  $('activity-body').innerHTML =
    `<div class="foot-hint" style="margin-bottom:8px">Each cell: <b>leads found</b> / <span class="we">with email</span></div>` +
    `<table class="act-table"><thead>${head}</thead><tbody>${rows}${totalRow}</tbody></table>`;
}
function tile(tone, n, label) {
  return `<div class="stat-tile ${tone}"><div class="n">${n}</div><div class="l">${esc(label)}</div></div>`;
}

/* ── funnel analytics ──────────────────────────────────────── */
const FUNNEL_STAGES = [
  { k: 'collected', label: 'Leads collected' },
  { k: 'reached', label: 'Reached out' },
  { k: 'replied', label: 'Replied' },
  { k: 'quoted', label: 'Price quoted' },
  { k: 'closed', label: 'Closed' },
];
const pct = (n, d) => d ? Math.round(n / d * 100) : 0;

async function openFunnel() {
  $('funnel-bg').classList.add('open');
  $('funnel-overall').innerHTML = '<div class="act-empty">Loading…</div>';
  $('funnel-campaigns').innerHTML = '';
  await loadFunnel();
}
async function loadFunnel() {
  const from = $('fn-from').value, to = $('fn-to').value;
  const p = new URLSearchParams();
  if (from) p.set('from', from); if (to) p.set('to', to);
  let d;
  if (state.platform) p.set('platform', state.platform);
  try { d = await api('/api/funnel?' + p.toString()); }
  catch (e) { $('funnel-overall').innerHTML = `<div class="act-empty">${esc(e.message)}</div>`; return; }
  $('fn-note').textContent = `${d.total_known.toLocaleString()} CRM-known leads` + ((from || to) ? ` · ${from || '…'} → ${to || '…'}` : ' · all time');
  $('funnel-overall').innerHTML = renderFunnelOverall(d.overall);
  $('funnel-categories').innerHTML = renderFunnelGroup(d.by_category || [], 'Category');
  $('funnel-campaigns').innerHTML = renderFunnelGroup(d.campaigns, 'Campaign');
}
function renderFunnelOverall(o) {
  const base = o.collected || 1;
  let html = '', prev = 0;
  FUNNEL_STAGES.forEach((s, i) => {
    const n = o[s.k] || 0;
    const w = pct(n, base);
    const conv = i === 0 ? '' : `<span class="fconv">${pct(n, prev)}% of prev</span>`;
    html += `<div class="frow"><div class="flabel">${s.label}</div>` +
      `<div class="fbar"><div class="ffill" style="width:${Math.max(w, 2)}%"></div><span class="fn">${n.toLocaleString()}</span><span class="fpct">${w}%</span></div>${conv}</div>`;
    if (s.k === 'replied') {
      const unc = n - o.positive - o.negative;
      html += `<div class="fsub"><span class="pchip pos">▲ Positive ${o.positive.toLocaleString()}</span>` +
        `<span class="pchip neg">▼ Negative ${o.negative.toLocaleString()}</span>` +
        (unc > 0 ? `<span class="foot-hint">${unc.toLocaleString()} unclassified</span>` : '') + `</div>`;
    }
    prev = n;
  });
  html += `<div class="fsummary">Close rate: <b>${pct(o.closed, o.collected)}%</b> · Reply rate: <b>${pct(o.replied, o.reached)}%</b> · Quote→Close: <b>${pct(o.closed, o.quoted)}%</b></div>`;
  return html;
}
function renderFunnelGroup(rows0, firstCol) {
  if (!rows0.length) return `<div class="act-empty">No ${esc(firstCol.toLowerCase())} data in range.</div>`;
  const head = `<tr><th>${esc(firstCol)}</th><th>Collected</th><th>Reached</th><th>Replied</th><th>+ve</th><th>−ve</th><th>Quoted</th><th>Closed</th><th>Reply%</th><th>Close%</th></tr>`;
  const rows = rows0.map(c => `<tr><td class="cname" title="${esc(c.name)}">${esc(c.name)}</td>` +
    `<td>${c.collected}</td><td>${c.reached}</td><td>${c.replied}</td>` +
    `<td class="pos">${c.positive}</td><td class="neg">${c.negative}</td>` +
    `<td>${c.quoted}</td><td>${c.closed}</td>` +
    `<td>${pct(c.replied, c.reached)}%</td><td class="total-col">${pct(c.closed, c.collected)}%</td></tr>`).join('');
  return `<table class="act-table funnel-table"><thead>${head}</thead><tbody>${rows}</tbody></table>`;
}

/* ── team management ───────────────────────────────────────── */
async function openTeam() {
  $('team-bg').classList.add('open');
  $('team-msg').textContent = '';
  try {
    const { users } = await api('/api/users');
    $('user-list').innerHTML = users.map(u =>
      `<div class="user-row"><span>${esc(u.display_name || u.username)} <span class="foot-hint">@${esc(u.username)}</span></span>` +
      `${u.is_admin ? '<span class="tag">admin</span>' : ''}</div>`).join('');
  } catch (e) { $('user-list').innerHTML = `<span style="color:var(--red)">${esc(e.message)}</span>`; }
}

async function addUser() {
  const msg = $('team-msg'); msg.className = 'add-msg'; msg.textContent = '';
  try {
    await api('/api/users', { method: 'POST', body: {
      username: $('nu-user').value.trim(), password: $('nu-pass').value,
      display_name: $('nu-display').value.trim(), is_admin: $('nu-admin').checked ? 1 : 0,
    } });
    $('nu-user').value = ''; $('nu-pass').value = ''; $('nu-display').value = ''; $('nu-admin').checked = false;
    msg.className = 'add-msg ok'; msg.textContent = '✓ Teammate added.';
    await openTeam();
  } catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
}

/* ── wiring ────────────────────────────────────────────────── */
function wire() {
  $('login-btn').onclick = doLogin;
  $('login-pass').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  $('login-user').addEventListener('keydown', e => { if (e.key === 'Enter') $('login-pass').focus(); });

  $('logout').onclick = async () => { await api('/api/logout', { method: 'POST', body: {} }); location.reload(); };
  $('refresh-crm-btn').onclick = refreshCrm;

  $('f-social').addEventListener('input', runPreview);
  $('f-email').addEventListener('input', runPreview);
  $('add-btn').onclick = addLead;
  $('f-email').addEventListener('keydown', e => { if (e.key === 'Enter') addLead(); });

  const relist = debounce(loadEntries, 250);
  $('search').addEventListener('input', relist);
  /* Reset everything that narrows the list — the selects, the search box and
     the date range — then reload. The tab (stage) is not a filter here: it is
     which list you are looking at, so it deliberately stays put. */
  $('clear-filters').onclick = () => {
    ['search', 'bio-search', 'status-filter', 'label-filter', 'outreach-filter', 'email-filter', 'campaign-filter', 'delivery-filter', 'reason-filter',
     'cat-filter', 'country-filter', 'owner-filter', 'manager-filter', 'link-filter',
     'date-from', 'date-to'].forEach(id => { const e = $(id); if (e) e.value = ''; });
    markPreset('all');
    if ($('active30')) $('active30').classList.remove('active');
    state.dupOnly = false; $('dup-only').classList.remove('toggle-on'); $('dup-only').setAttribute('aria-pressed', 'false');
    loadEntries();
  };
  document.querySelectorAll('.msel').forEach(mselInit);
  refreshOwnerFilter(); refreshManagerFilter(); refreshCampaignFilter();
  $('owner-filter').onchange = loadEntries;
  if ($('link-filter')) $('link-filter').onchange = loadEntries;
  $('bio-search').addEventListener('input', debounce(loadEntries, 350));
  $('bio-help').onclick = () => $('bio-help-bg').classList.add('open');
  $('bio-help-close').onclick = () => $('bio-help-bg').classList.remove('open');
  $('active30').onclick = () => { $('active30').classList.toggle('active'); loadEntries(); };
  $('export-csv').onclick = exportCsv;
  $('cat-filter').onchange = e => {
    if (e.target.value === '__add__') {
      e.target.value = '';      // never a real filter value
      openCat();
      setTimeout(() => { const f = $('cat-new'); if (f) f.focus(); }, 60);
      return;
    }
    loadEntries();
  };
  $('status-filter').onchange = loadEntries;
  $('label-filter').onchange = loadEntries;
  $('outreach-filter').onchange = loadEntries;
  $('email-filter').onchange = loadEntries;
  $('campaign-filter').onchange = loadEntries;
  $('delivery-filter').onchange = loadEntries;
  $('reason-filter').onchange = loadEntries;
  if ($('manager-filter')) $('manager-filter').onchange = loadEntries;
  if ($('country-filter')) $('country-filter').onchange = loadEntries;

  // Add-lead modal
  $('open-add-btn').onclick = () => { prepareAddForm(); $('add-bg').classList.add('open'); setTimeout(() => $('f-social').focus(), 60); };
  $('add-close').onclick = () => $('add-bg').classList.remove('open');
  $('push-open-btn').onclick = openPush;

  // Close / Fail popups
  $('cl-save').onclick = saveClose;
  $('cl-cancel').onclick = () => $('close-bg').classList.remove('open');
  $('fl-save').onclick = saveFail;
  $('fl-cancel').onclick = () => $('fail-bg').classList.remove('open');
  $('fl-reason').onchange = updateFailBudget;

  // Tabs
  $('tab-bar').onclick = e => { const b = e.target.closest('[data-tab]'); if (b) switchTab(b.dataset.tab); };

  // Sidebar: CRM ｜ Unibox
  $('sidebar').addEventListener('click', e => { const b = e.target.closest('.sb-item'); if (b) switchView(b.dataset.view); });

  // Videos
  $('add-video-btn').onclick = openAddVideo;
  $('video-search').addEventListener('input', debounce(() => { if (state.tab === 'videos') renderVideos(); else if (state.tab === 'partners') renderPartners(); }, 200));
  $('v-save').onclick = saveVideo;
  $('v-cancel').onclick = () => $('video-bg').classList.remove('open');
  // Videos CSV import
  $('import-video-btn').onclick = openVideoImport;
  $('vimport-file').onchange = () => { if ($('vimport-file').files[0]) handleVideoFile($('vimport-file').files[0]); };
  $('vimport-run').onclick = runVideoImport;
  $('vimport-close').onclick = () => $('vimport-bg').classList.remove('open');

  // Edit lead
  $('edit-save').onclick = saveEdit;
  $('edit-cancel').onclick = () => $('edit-bg').classList.remove('open');

  // Categories management
  $('cat-manage-btn').onclick = openCat;
  $('cl-cat-add').onclick = async () => {
    const name = $('cl-cat-new').value.trim(); if (!name) return;
    const msg = $('cl-msg'); msg.className = 'add-msg'; msg.textContent = '';
    try {
      await api('/api/categories', { method: 'POST', body: { name } });
      $('cl-cat-new').value = '';
      await loadCategories();
      renderCatListIn('cl-cat-list');
    } catch (e) { msg.className = 'add-msg err'; msg.textContent = e.message; }
  };
  $('e-cat-manage-btn').onclick = openCat;
  $('cat-add').onclick = addCat;
  $('cat-new').addEventListener('keydown', e => { if (e.key === 'Enter') addCat(); });
  $('cat-close').onclick = () => $('cat-bg').classList.remove('open');

  // Statuses & Labels management
  $('classify-btn').onclick = openClassify;
  $('cl-status-add').onclick = addStatus;
  $('cl-label-add').onclick = addLabel;
  $('cl-deliv-add').onclick = () => addNode('Closed', 'cl-deliv-new');
  $('cl-reason-add').onclick = () => addNode('Failed', 'cl-reason-new');
  $('cl-status-new').addEventListener('keydown', e => { if (e.key === 'Enter') addStatus(); });
  $('cl-label-new').addEventListener('keydown', e => { if (e.key === 'Enter') addLabel(); });
  $('cl-deliv-new').addEventListener('keydown', e => { if (e.key === 'Enter') addNode('Closed', 'cl-deliv-new'); });
  $('cl-reason-new').addEventListener('keydown', e => { if (e.key === 'Enter') addNode('Failed', 'cl-reason-new'); });
  $('cl-close').onclick = () => $('classify-bg').classList.remove('open');

  // Pipeline management
  $('pipe-btn').onclick = openPipeline;
  $('pipe-stage-sel').onchange = updatePipeParents;
  $('pipe-add').onclick = addPipeNode;
  $('pipe-new').addEventListener('keydown', e => { if (e.key === 'Enter') addPipeNode(); });
  $('pipe-close').onclick = () => $('pipe-bg').classList.remove('open');

  // Date range + presets
  $('date-from').onchange = () => { markPreset(''); loadEntries(); };
  $('date-to').onchange = () => { markPreset(''); loadEntries(); };
  document.querySelectorAll('.date-presets .chip').forEach(c => { c.onclick = () => setPreset(c.dataset.range); });

  // Activity
  $('activity-btn').onclick = openActivity;
  $('theme-btn').onclick = () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  $('sb-toggle').onclick = () => {
    const hidden = document.body.classList.toggle('sb-hidden');
    try { localStorage.setItem('lg_sb', hidden ? 'hidden' : 'shown'); } catch (e) {}
  };
  $('activity-close').onclick = () => $('activity-bg').classList.remove('open');
  // Activity modal's own date controls (independent of the leads-page filter).
  $('act-from').onchange = runActivity;
  $('act-to').onchange = runActivity;
  document.querySelectorAll('.act-presets .chip').forEach(c => { c.onclick = () => setActPreset(c.dataset.arange); });

  // Funnel
  $('funnel-btn').onclick = openFunnel;
  $('funnel-close').onclick = () => $('funnel-bg').classList.remove('open');
  $('fn-from').onchange = loadFunnel;
  $('fn-to').onchange = loadFunnel;
  $('fn-all').onclick = () => { $('fn-from').value = ''; $('fn-to').value = ''; loadFunnel(); };

  // Master modal
  $('master-btn').onclick = openMaster;
  $('master-close').onclick = () => $('master-bg').classList.remove('open');
  $('master-import').onclick = importMaster;
  const drop = $('drop'), fi = $('file-input');
  drop.onclick = () => fi.click();
  fi.onchange = () => { if (fi.files[0]) handleFile(fi.files[0]); };
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('hot'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('hot'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('hot'); if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); });

  // Bulk modal
  $('bulk-btn').onclick = openBulk;
  $('bulk-close').onclick = () => $('bulk-bg').classList.remove('open');
  $('bulk-text').addEventListener('input', debounce(setBulkFromText, 300));
  $('bulk-run').onclick = runBulk;
  $('bulk-file-btn').onclick = () => $('bulk-file').click();
  $('bulk-file').onchange = () => {
    const f = $('bulk-file').files[0]; if (!f) return;
    const reader = new FileReader();
    reader.onload = () => { $('bulk-text').value = String(reader.result || ''); setBulkFromText(); };
    reader.readAsText(f);
  };

  // Team modal
  $('ig-btn').onclick = openIgModal;
  $('campplat-btn').onclick = openCampaignPlatforms;
  $('dup-only').onclick = () => {
    state.dupOnly = !state.dupOnly;
    $('dup-only').classList.toggle('toggle-on', state.dupOnly);
    $('dup-only').setAttribute('aria-pressed', String(state.dupOnly));
    loadEntries();
  };
  $('f-platform').onchange = updateAddForm;
  $('f-email').addEventListener('input', debounce(checkXplat, 400));
  $('ig-close').onclick = () => $('ig-bg').classList.remove('open');
  $('team-btn').onclick = openTeam;
  $('team-close').onclick = () => $('team-bg').classList.remove('open');
  $('nu-add').onclick = addUser;

  // Close modals on backdrop click
  for (const id of ['master-bg', 'team-bg', 'bulk-bg', 'activity-bg', 'edit-bg', 'cat-bg', 'classify-bg', 'pipe-bg', 'funnel-bg', 'video-bg', 'add-bg', 'close-bg', 'fail-bg', 'ig-bg', 'bio-help-bg']) {
    $(id).addEventListener('click', e => { if (e.target.id === id) $(id).classList.remove('open'); });
  }
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') for (const id of ['master-bg', 'team-bg', 'bulk-bg', 'activity-bg', 'edit-bg', 'cat-bg', 'classify-bg', 'pipe-bg', 'funnel-bg', 'video-bg', 'add-bg', 'close-bg', 'fail-bg', 'ig-bg', 'bio-help-bg']) $(id).classList.remove('open');
  });
}

wire();
/* A failed start-up (dropped connection, server briefly out of memory) is
   retried a few times before the sign-in card shows the error. */
(function start(attempt) {
  boot().catch(e => {
    if (attempt < 3) { setTimeout(() => start(attempt + 1), 1200 * (attempt + 1)); return; }
    $('login-error').textContent = 'Could not reach the CRM — ' + e.message + '. Reload to try again.';
    $('login-view').style.display = 'flex';
  });
})(0);

/* ── Add to Instantly ──────────────────────────────────────────────
   The CRM's filters choose the leads — whatever the grid is showing, on
   whatever tab and platform. This screen is just: review the ones worth a
   second look (replied before / Failed / Closed / uploaded before), then pick
   a campaign. Right side: exactly who will be uploaded. */
const push = { opts: null, leads: [], pick: new Set(), camp: '', step: 2, qs: '' };

function pushStep(n) {
  push.step = n;
  for (const k of [2, 3, 4]) $('push-s' + k).hidden = k !== n;
  document.querySelectorAll('#push-steps span').forEach(s => {
    s.classList.toggle('on', +s.dataset.s === n); s.classList.toggle('done', +s.dataset.s < n);
  });
  renderPushRight();
}

async function openPush() {
  const btn = $('push-open-btn'), old = btn.textContent;
  btn.disabled = true; btn.textContent = 'Checking leads…';
  try {
    push.qs = filterParams().toString();
    const [d, o] = await Promise.all([
      api('/api/push/preview', { method: 'POST', body: { qs: push.qs } }),
      push.opts ? Promise.resolve(push.opts) : api('/api/push/options'),
    ]);
    push.opts = o;
    if (!d.leads.length) { toast(d.no_email ? `None of these ${d.no_email} leads has an email` : 'No leads match the current filters'); return; }
    push.leads = d.leads; push.noEmail = d.no_email; push.camp = '';
    push.pick = new Set(d.leads.filter(l => !l.flags.length).map(l => l.id));
    $('push-from-filters').textContent = `The ${(d.leads.length + d.no_email).toLocaleString()} leads matching the CRM's current filters${state.platform && state.platform !== 'all' ? ' on ' + platName(state.platform) : ''}. Change the filters to change who is in here.`;
    renderPushS2();
    $('push-bg').hidden = false;
    requestAnimationFrame(() => $('push-bg').classList.add('open'));
    pushStep(2);
  } catch (e) { toast(e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
}
function closePush() {
  $('push-bg').classList.remove('open');
  setTimeout(() => { $('push-bg').hidden = true; $('push-thread-bg').hidden = true; }, 220);
}

const whoOf = l => l.platform === 'instagram' ? '@' + l.handle : String(l.handle || '').replace(/^[a-z0-9]+:(email:)?/, '');
const profileLink = l => l.social_url
  ? `<a href="${esc(l.social_url)}" target="_blank" rel="noopener">${esc(l.social_url.replace(/^https?:\/\/(www\.)?/, ''))}</a>` : '';

function renderPushRight() {
  const sel = push.leads.filter(l => push.pick.has(l.id));
  $('push-rnum').textContent = sel.length.toLocaleString();
  $('push-rsub').textContent = sel.length === 1 ? 'lead' : 'leads';
  $('push-rlist').innerHTML = sel.slice(0, 300).map(l => `<div class="push-rrow"><div class="push-rname"><b>${esc(l.first_name || whoOf(l))}</b></div>
      <div class="push-hint">${esc(whoOf(l))}${l.category ? ' · ' + esc(l.category) : ''}</div></div>`).join('')
    + (sel.length > 300 ? `<div class="push-hint push-more">+ ${(sel.length - 300).toLocaleString()} more</div>` : '');
}

const FLAG_TXT = { replied: 'Replied before', failed: 'Failed', closed: 'Closed', pushed: 'Uploaded before' };
function pushRow(l) {
  const pills = l.flags.map(f => `<span class="push-flag ${f}">${FLAG_TXT[f]}</span>`).join('');
  const why = [
    l.conv_key ? `Last message ${fmtDate(l.conv_last)} · ${esc(l.conv_campaign || 'campaign')}`
      : l.flags.includes('replied') ? 'Replied in Instantly — that thread is not stored in the CRM' : '',
    l.flags.includes('pushed') ? `Uploaded to <b>${esc(l.pushed_detail)}</b> on ${fmtDate(l.pushed_at)}` : '',
    (l.flags.includes('failed') || l.flags.includes('closed')) && l.position ? esc(l.position.replace(/^[^/]+\//, '').replace(/_/g, ' ')) : '',
  ].filter(Boolean).join(' · ');
  return `<div class="push-row${l.flags.length ? ' flagged' : ''}" data-id="${l.id}">
    <label class="push-tick"><input type="checkbox" data-pick="${l.id}"${push.pick.has(l.id) ? ' checked' : ''}></label>
    <div class="push-who"><div><b>${esc(l.first_name || whoOf(l))}</b> <span class="push-hint">${esc(l.email)} · ${esc(l.manager || l.owner)}${l.category ? ' · ' + esc(l.category) : ''}</span></div>
      ${profileLink(l) ? `<div class="push-prof">${profileLink(l)}</div>` : ''}
      ${pills ? `<div class="push-pills">${pills}${why ? `<span class="push-hint">${why}</span>` : ''}</div>` : ''}
      ${l.conv_key ? `<button class="push-link" data-thread="${esc(l.conv_key)}" data-who="${esc(l.first_name || whoOf(l))}">View conversation</button>` : ''}
    </div></div>`;
}

/* Both lists fold away. Open state is kept across re-renders (ticking a box
   re-renders), so a list never snaps shut under your cursor. */
const pushOpen = { flagged: true, ready: false };
function pushSection(group, title, hint, list) {
  if (!list.length) return '';
  return `<details class="push-sec-box" data-group="${group}"${pushOpen[group] ? ' open' : ''}>
    <summary><span class="fsec-title">${title} · ${list.length.toLocaleString()}</span><span class="push-hint">${hint}</span>
      <button class="push-link push-tickall" data-tick="${group}"></button></summary>
    <div class="push-list">${list.slice(0, 500).map(pushRow).join('')}</div>
    ${list.length > 500 ? `<div class="push-hint push-more">Showing 500 of ${list.length.toLocaleString()} — Tick all / Untick all still apply to every one.</div>` : ''}
  </details>`;
}
function renderPushS2() {
  const L = push.leads, flagged = L.filter(l => l.flags.length), ready = L.filter(l => !l.flags.length);
  const n = f => L.filter(l => l.flags.includes(f)).length;
  const tile = (num, label, cls) => `<div class="stat-tile ${cls || ''}"><div class="n">${num.toLocaleString()}</div><div class="l">${label}</div></div>`;
  $('push-tiles').innerHTML = tile(ready.length, 'Ready to upload', 'green') + tile(n('replied'), 'Replied before')
    + tile(n('failed') + n('closed'), 'Failed / Closed') + tile(n('pushed'), 'Uploaded before')
    + (push.noEmail ? tile(push.noEmail, 'No email — left out') : '');
  $('push-flagged').innerHTML = flagged.length
    ? pushSection('flagged', 'Needs a decision', 'Unticked = not uploaded. Tick anyone who should go anyway.', flagged)
    : `<div class="push-ok">Nobody here has replied before, been closed or failed, or been uploaded already.</div>`;
  $('push-ready').innerHTML = pushSection('ready', 'Ready to upload', 'Ticked = uploaded.', ready);
  pushCounts();
}
const pushGroup = g => push.leads.filter(l => g === 'flagged' ? l.flags.length : !l.flags.length);
function pushCounts() {
  document.querySelectorAll('#push-s2 [data-tick]').forEach(b => {
    b.textContent = pushGroup(b.dataset.tick).every(l => push.pick.has(l.id)) ? 'Untick all' : 'Tick all';
  });
  const t = `${push.pick.size.toLocaleString()} selected`;
  $('push-count2').textContent = t; $('push-count3').textContent = t;
  $('push-next2').disabled = !push.pick.size;
  renderPushRight();
}

/* The whole thread in a pop-up: every message, oldest first, in full. The
   quoted history inside each reply folds away — those messages are already
   shown in their own right — but one click shows it. */
function threadText(m) {
  let t = String(m.body_text || '');
  if (!t.trim() && m.body_html) {
    const d = new DOMParser().parseFromString(String(m.body_html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr)>/gi, '\n'), 'text/html');
    t = d.body.textContent || '';
  }
  if (!t.trim()) t = m.preview || '';
  t = t.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  // "On <date> <name> <addr> wrote:" is often wrapped over two lines.
  const cut = t.search(/\n\s*(On [\s\S]{5,250}?wrote:|-{2,}\s*Original Message|From: .+\n\s*(Sent|Date):)/i);
  return cut > 0 ? [t.slice(0, cut).trim(), t.slice(cut).trim()] : [t, ''];
}
async function openThread(btn) {
  const box = $('push-thread-body');
  $('push-thread-title').textContent = btn.dataset.who || 'Conversation';
  $('push-thread-camp').textContent = '';
  box.innerHTML = '<div class="push-hint">Loading…</div>';
  $('push-thread-bg').hidden = false;
  try {
    const d = await api('/api/thread?key=' + encodeURIComponent(btn.dataset.thread));
    const msgs = d.emails || [];
    const camp = (push.opts.campaigns.find(c => c.id === btn.dataset.thread.split('|')[0]) || {}).name || '';
    $('push-thread-camp').textContent = `${camp ? camp + ' · ' : ''}${msgs.length} message${msgs.length === 1 ? '' : 's'}`;
    box.innerHTML = msgs.map(m => {
      const [main, quoted] = threadText(m);
      const them = m.ue_type === 2;
      return `<div class="push-msg ${them ? 'them' : 'us'}${m.offtopic ? ' off' : ''}">
        <div class="push-msg-head"><b>${them ? esc(m.from_email || 'Lead') : 'We wrote' + (m.from_email ? ' (' + esc(m.from_email) + ')' : '')}</b>
          <span class="push-hint">${fmtDate(m.timestamp_email)}${m.subject ? ' · ' + esc(m.subject) : ''}</span>
          ${m.offtopic ? '<span class="push-flag failed">Not part of this conversation</span>' : ''}</div>
        <div class="push-msg-text">${esc(main) || '<span class="push-hint">(empty)</span>'}</div>
        ${quoted ? `<details class="push-quoted"><summary>Show quoted text</summary><div class="push-msg-text">${esc(quoted)}</div></details>` : ''}
      </div>`;
    }).join('') || '<div class="push-hint">No messages stored for this conversation.</div>';
    box.scrollTop = box.scrollHeight;   // newest at the bottom, like a chat
  } catch (e) { box.innerHTML = `<div class="push-hint">${esc(e.message)}</div>`; }
}

const CAMP_STATUS = { '0': ['Draft', ''], '1': ['Active', 'on'], '2': ['Paused', ''], '3': ['Completed', 'off'], '-1': ['Accounts unhealthy', 'warn'], '-2': ['Bounce protect', 'warn'], '-99': ['Suspended', 'warn'] };
function renderPushS3() {
  const o = push.opts, q = $('push-camp-q').value.trim().toLowerCase();
  const ws = Object.fromEntries((o.workspaces || []).map(w => [w.id, w.name]));
  const rank = s => ({ '1': 0, '0': 1, '2': 2 }[String(s)] ?? 3);
  const list = o.campaigns.filter(c => !q || (c.name || '').toLowerCase().includes(q))
    .sort((a, b) => rank(a.status) - rank(b.status) || String(b.created || '').localeCompare(String(a.created || '')));
  $('push-camps').innerHTML = list.map(c => {
    const [st, cls] = CAMP_STATUS[String(c.status)] || [String(c.status), ''];
    return `<label class="push-camp${push.camp === c.id ? ' sel' : ''}"><input type="radio" name="push-camp" value="${esc(c.id)}"${push.camp === c.id ? ' checked' : ''}>
      <span class="push-cname">${esc(c.name)}</span><span class="push-st ${cls}">${st}</span>
      <span class="push-hint">${esc(ws[c.ws] || '')}${c.platform ? ' · ' + esc(platName(c.platform)) : ''}</span></label>`;
  }).join('') || '<div class="push-hint" style="padding:14px">No campaign matches.</div>';
  const c = o.campaigns.find(x => x.id === push.camp);
  $('push-go').disabled = !c || !push.pick.size;
  $('push-go').textContent = c ? `Upload ${push.pick.size.toLocaleString()} leads to “${c.name}”` : 'Pick a campaign';
}

async function pushGo() {
  const c = push.opts.campaigns.find(x => x.id === push.camp);
  if (!c) return;
  const btn = $('push-go'); btn.disabled = true; btn.textContent = 'Uploading…';
  try {
    const r = await api('/api/push/send', { method: 'POST', body: { campaign_id: c.id, ids: [...push.pick] } });
    $('push-result').innerHTML = `<div class="push-tiles">
      <div class="stat-tile green"><div class="n">${r.uploaded.toLocaleString()}</div><div class="l">added to ${esc(r.campaign)}</div></div>
      ${r.skipped ? `<div class="stat-tile"><div class="n">${r.skipped}</div><div class="l">already in it — skipped</div></div>` : ''}
      ${r.invalid ? `<div class="stat-tile"><div class="n">${r.invalid}</div><div class="l">invalid email</div></div>` : ''}
      ${r.blocklisted ? `<div class="stat-tile"><div class="n">${r.blocklisted}</div><div class="l">on the blocklist</div></div>` : ''}</div>
      <div class="push-hint">They start getting emails on the campaign's own schedule once it is active.</div>`;
    pushStep(4);
  } catch (e) { toast(e.message); renderPushS3(); }
}

document.addEventListener('click', e => {
  const t = e.target;
  if (!t.closest || !t.closest('#push-bg')) return;
  if (t.closest('[data-thread-close]') || t.id === 'push-thread-bg') { $('push-thread-bg').hidden = true; return; }
  if (t.closest('[data-push-close]')) return closePush();
  const tk = t.closest('[data-tick]');
  if (tk) {
    e.preventDefault();   // it sits inside a <summary>: tick, don't fold
    // One button per list: ticks everyone, or — once they all are — unticks everyone.
    const g = pushGroup(tk.dataset.tick), all = g.every(l => push.pick.has(l.id));
    g.forEach(l => all ? push.pick.delete(l.id) : push.pick.add(l.id));
    renderPushS2(); return;
  }
  const th = t.closest('[data-thread]'); if (th) { openThread(th); return; }
  if (t.id === 'push-next2') { renderPushS3(); pushStep(3); setTimeout(() => $('push-camp-q').focus(), 50); return; }
  if (t.id === 'push-back3') return pushStep(2);
  if (t.id === 'push-go') return pushGo();
});
document.addEventListener('toggle', e => {
  const d = e.target;
  if (d.classList && d.classList.contains('push-sec-box')) pushOpen[d.dataset.group] = d.open;
}, true);
document.addEventListener('change', e => {
  const t = e.target;
  if (t.dataset && t.dataset.pick) { const id = +t.dataset.pick; t.checked ? push.pick.add(id) : push.pick.delete(id); pushCounts(); return; }
  if (t.name === 'push-camp') { push.camp = t.value; renderPushS3(); }
});
document.addEventListener('input', e => { if (e.target.id === 'push-camp-q') renderPushS3(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || $('push-bg').hidden) return;
  if (!$('push-thread-bg').hidden) $('push-thread-bg').hidden = true; else closePush();
});
