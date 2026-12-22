import {
  LANGS, CATEGORIES, KIT_STATUS, CONTACTS, isMerch, MERCH_NOTE, setting, todayISO, daysBetween, minFor, qtyAt,
  kitStatus, indexState, activeItems, upcomingFairs, nextFair, langsFor, vanWeight, computeAlerts, vanShortList,
  RESTOCK_STATUS, OPEN_RESTOCK, odooLine, vanRoute, vanReadiness, hasOdooProduct, orderedInfo, ITEM_TYPES, typeOf, niceDate, niceRange, captainOf, closures, fairFactor, scopeState, visibleVanIds,
} from './logic.js?v=__BUILD__';

// ============================================================ state
let S = null;            // server state, indexed
let ALERTS = [];
let me = '';
// Personal link: https://app/?k=KEY. The key is kept on the phone and removed from the address bar.
{
  const k = new URLSearchParams(location.search).get('k');
  if (k) {
    if (k !== localStorage.getItem('fv_token')) for (const x of ['fv_state', 'fv_drafts']) localStorage.removeItem(x);
    localStorage.setItem('fv_token', k);
    history.replaceState(null, '', location.pathname + location.hash);
  }
}
let token = localStorage.getItem('fv_token') || '';
let needLogin = !token;
let PEOPLE = null;      // preview only: names for the "open as" picker
let sheetOpen = false;
const openCats = new Set(['bikes', 'stand', 'marketing', 'tools']);
const ui = { alertsFilter: 'all', fairsFilter: 'upcoming', fairsVan: 'all', adminTab: 'items', adminCat: 'all',
  stockCat: 'all', showNotNeeded: false, histType: 'all', histLoc: 'all', histQ: '', showSnoozed: false, showArchived: false };
let L = null;            // log wizard
let R = null;            // report form

const authHeader = (t = token) => ({ authorization: `Bearer ${t}` });
const isDesktop = () => window.matchMedia('(min-width: 960px)').matches;

// ---------- offline: queue of field entries, replayed in order when there is signal
const QUEUEABLE = ['/api/movement', '/api/report', '/api/kit', '/api/stockcheck'];
let QUEUE = safeParse(localStorage.getItem('fv_queue'), []);
let offline = !navigator.onLine;
let flushing = false;
function safeParse(s, d) { try { return s ? JSON.parse(s) : d; } catch { return d; } }
const saveQueue = () => localStorage.setItem('fv_queue', JSON.stringify(QUEUE));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

function rawFetch(path, method, body, t = token) {
  return fetch(path, { method, headers: { 'content-type': 'application/json', ...authHeader(t) }, body: body ? JSON.stringify(body) : undefined });
}

function enqueue(path, method, body) {
  QUEUE.push({ path, method, body, token });
  saveQueue();
  if (S) { applyLocal({ path, body }); ALERTS = myScopeAlerts(); }
  return { queued: true };
}

async function api(path, method = 'GET', body) {
  const queueable = method === 'POST' && QUEUEABLE.includes(path);
  if (queueable) body = { clientId: uuid(), at: new Date().toISOString(), ...body };
  if (queueable && (!navigator.onLine || QUEUE.length)) {
    const r = enqueue(path, method, body);
    flushQueue();
    return r;
  }
  let res;
  try {
    res = await rawFetch(path, method, body);
  } catch {
    offline = true;
    if (queueable) return enqueue(path, method, body);
    throw new Error('No connection. Try again when you have signal.');
  }
  offline = false;
  if (res.status === 401) { logout(); throw new Error('Please log in again'); }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data?.error || 'Request failed');
  return data;
}

async function flushQueue() {
  if (flushing || !QUEUE.length) return;
  flushing = true;
  let sent = 0;
  try {
    while (QUEUE.length) {
      const q = QUEUE[0];
      let res;
      try { res = await rawFetch(q.path, q.method, q.body, q.token || token); } catch { offline = true; break; }
      offline = false;
      if (res.status === 401 || res.status >= 500) break;
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast(`Could not sync one entry: ${err.error || res.status}`, true);
      }
      QUEUE.shift();
      saveQueue();
      sent++;
    }
  } finally {
    flushing = false;
  }
  if (sent) { toast(`Synced ${sent} entr${sent > 1 ? 'ies' : 'y'}`); await refresh(); } else render();
}

// Mirror a queued entry in the local state so the phone shows it straight away
function applyLocal({ path, body: b }) {
  const tracked = (id) => ['holder', 'van'].includes(S.loc[id]?.kind);
  const row = (loc, item, lang) => {
    const k = `${loc}|${item}|${lang || ''}`;
    if (!S.stockIndex[k]) { S.stockIndex[k] = { location_id: loc, item_id: item, lang: lang || '', qty: 0 }; S.stock.push(S.stockIndex[k]); }
    return S.stockIndex[k];
  };
  const bump = (loc, item, lang, d) => { if (loc && tracked(loc)) { const r = row(loc, item, lang); r.qty = Math.max(0, Number(r.qty) + d); } };
  const set = (loc, item, lang, q) => { row(loc, item, lang).qty = Math.max(0, q); };
  const log = (m) => S.movements.unshift({ at: b.at, person: b.by, pending: true, lang: '', ...m });
  if (path === '/api/movement') {
    if (b.type === 'swap') {
      bump(b.vanId, b.itemId, b.lang, -b.qty); bump(b.holderId, b.itemId, b.lang, b.qty);
      bump(b.holderId, b.itemId, b.inLang, -b.inQty); bump(b.vanId, b.itemId, b.inLang, b.inQty);
      log({ type: 'swap_out', item_id: b.itemId, lang: b.lang, qty: b.qty, from_id: b.vanId, to_id: b.holderId });
      log({ type: 'swap_in', item_id: b.itemId, lang: b.inLang, qty: b.inQty, from_id: b.holderId, to_id: b.vanId });
    } else {
      bump(b.from, b.itemId, b.lang, -b.qty); bump(b.to, b.itemId, b.lang, b.qty);
      log({ type: b.type, item_id: b.itemId, lang: b.lang, qty: b.qty, from_id: b.from, to_id: b.to, fair_id: b.fairId });
    }
  } else if (path === '/api/kit') {
    S.kitIndex[`${b.vanId}|${b.itemId}`] = { ...(S.kitIndex[`${b.vanId}|${b.itemId}`] || {}), van_id: b.vanId, item_id: b.itemId, status: b.status };
    S.vanKit = Object.values(S.kitIndex);
  } else if (path === '/api/ordered') {
    const k = `${b.vanId}|${b.itemId}|${b.lang || ''}`;
    S.ordered = (S.ordered || []).filter((r) => `${r.van_id}|${r.item_id}|${r.lang || ''}` !== k);
    if (b.ordered !== false) S.ordered.push({ van_id: b.vanId, item_id: b.itemId, lang: b.lang || '', at: b.at, by: b.by, note: b.note || null });
    S.orderedIndex = Object.fromEntries(S.ordered.map((r) => [`${r.van_id}|${r.item_id}|${r.lang || ''}`, r]));
  } else if (path === '/api/stockcheck') {
    for (const l of b.lines || []) if (!Number.isNaN(Number(l.qty))) set(b.locationId, l.itemId, l.lang, Number(l.qty));
    if (S.loc[b.locationId]) S.loc[b.locationId].last_checked = b.at;
  } else if (path === '/api/report') {
    for (const l of b.lines || []) {
      const it = S.item[l.itemId];
      if (!it) continue;
      const before = qtyAt(S, b.vanId, l.itemId, l.lang);
      const min = minFor(it, b.vanId).min || 0;
      set(b.vanId, l.itemId, l.lang, l.qty !== '' && l.qty != null ? Number(l.qty) : l.ok === false ? 0 : Math.max(before, min));
    }
    for (const k of b.kit || []) S.kitIndex[`${b.vanId}|${k.itemId}`] = { ...(S.kitIndex[`${b.vanId}|${k.itemId}`] || {}), van_id: b.vanId, item_id: k.itemId, status: k.status };
    S.vanKit = Object.values(S.kitIndex);
    S.reports.unshift({ at: b.at, van_id: b.vanId, fair_id: b.fairId, person: b.by, lines: b.lines, kit: b.kit, note: b.note, pending: true });
  }
}

// "View as": Julia and Alix can see the app exactly as a team member sees it, to help them.
// The view is built on this phone from the full data; anything saved still goes in under their own name.
let VIEWAS = (() => { try { return localStorage.getItem('fv_viewas') || ''; } catch { return ''; } })();
let REAL = null;   // the person who is actually logged in
let RAW = null;    // last full state from the server
const canViewAs = () => ['ops', 'admin'].includes(REAL?.role);
function viewAs(id) {
  VIEWAS = id || '';
  try { VIEWAS ? localStorage.setItem('fv_viewas', VIEWAS) : localStorage.removeItem('fv_viewas'); } catch { /* ignore */ }
  if (RAW) loadState(RAW);
  location.hash = '#/home';
  render();
  window.scrollTo(0, 0);
}

function loadState(raw) {
  RAW = raw;
  REAL = raw.me || null;
  const target = VIEWAS && canViewAs() && VIEWAS !== REAL?.id ? (raw.people || []).find((p) => p.id === VIEWAS) : null;
  if (VIEWAS && !target) { VIEWAS = ''; try { localStorage.removeItem('fv_viewas'); } catch { /* ignore */ } }
  if (target) {
    const scoped = target.role === 'rep' ? scopeState(raw, target) : raw;
    S = indexState({ ...scoped, me: { id: target.id, name: target.name, role: target.role, van_id: target.van_id, location_id: target.location_id, van_ids: visibleVanIds(raw.fairs || [], target) } });
  } else S = indexState(raw);
  me = S.me?.id || '';
  for (const q of QUEUE) if (!q.token || q.token === token) applyLocal(q);
  ALERTS = myScopeAlerts();
}

// Van responsibles only see alerts about their own van or addressed to them
function myScopeAlerts() {
  const all = computeAlerts(S);
  const p = S.me;
  if (!p || p.role !== 'rep') return all;
  const vans = p.van_ids?.length ? p.van_ids : [p.van_id].filter(Boolean);
  const mine = (a) => (a.vanId && vans.includes(a.vanId)) || a.who === p.name;
  const out = all.filter(mine);
  out.snoozed = (all.snoozed || []).filter(mine);
  return out;
}

async function loadPeople() {
  if (!window.__PREVIEW__) return render();
  try { PEOPLE = await (await fetch('/api/people-public')).json(); } catch { PEOPLE = null; }
  render();
}

function logout() {
  token = ''; me = ''; S = null; needLogin = true;
  for (const k of ['fv_token', 'fv_state', 'fv_drafts']) localStorage.removeItem(k);
  L = null; R = null;
  loadPeople();
}

async function refresh(quiet = true) {
  if (needLogin) { if (window.__PREVIEW__ && !PEOPLE) loadPeople(); else render(); return; }
  if (QUEUE.length && navigator.onLine) await flushQueue();
  try {
    const res = await rawFetch('/api/state', 'GET');
    if (res.status === 401) { logout(); return; }
    if (!res.ok) throw new Error('Could not load data');
    const text = await res.text();
    loadState(JSON.parse(text));
    try { localStorage.setItem('fv_state', text); } catch { /* storage full: offline copy skipped */ }
    offline = false;
    render();
  } catch (e) {
    offline = true;
    if (S) render();
    else renderError('No connection and no saved copy on this phone yet. Open the app once with signal.');
    if (!quiet) toast('No connection', true);
  }
}

async function act(fn, okMsg) {
  try {
    const r = await fn();
    if (r?.queued) {
      toast('Saved on this phone. Syncs when there is signal.');
      buzz();
      render();
      return true;
    }
    if (okMsg) toast(okMsg);
    buzz();
    await refresh();
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}
const buzz = () => { try { navigator.vibrate?.(25); } catch { /* not supported */ } };

// ============================================================ dom helpers
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.setAttribute('style', v);
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = !!v;
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}
const LOGO_PATHS = '<path d="M83.801 26.4094H84.0328C81.7726 26.4094 79.8602 24.5479 79.8602 22.2211C79.8602 19.9525 81.7147 18.0328 84.0328 18.0328H83.801C86.0612 18.0328 87.9737 19.8943 87.9737 22.2211C87.9157 24.5479 86.0612 26.4094 83.801 26.4094ZM83.9169 14.4263C79.6283 14.4263 76.1511 17.9165 76.1511 22.2211C76.1511 26.5257 79.6283 30.0159 83.9169 30.0159C88.2055 30.0159 91.6827 26.5257 91.6827 22.2211C91.6827 17.9165 88.2055 14.4263 83.9169 14.4263Z"/><path d="M60.2717 26.4094H60.5035C58.2433 26.4094 56.3309 24.5479 56.3309 22.2211C56.3309 19.9525 58.1854 18.0328 60.5035 18.0328H60.2717C62.5319 18.0328 64.4444 19.8943 64.4444 22.2211C64.3864 24.5479 62.5319 26.4094 60.2717 26.4094ZM60.3876 14.4263C56.099 14.4263 52.6218 17.9165 52.6218 22.2211C52.6218 26.5257 56.099 30.0159 60.3876 30.0159C64.6762 30.0159 68.1534 26.5257 68.1534 22.2211C68.1534 17.9165 64.6762 14.4263 60.3876 14.4263Z"/><path d="M6.72262 23.4427H12.9816L10.6055 18.091H9.15667L6.72262 23.4427ZM12.8657 14.4263L19.8201 30.0741H15.8793L14.2566 26.4094H5.38969L3.76699 30.0741H0L6.89648 14.4263H12.8657Z"/><path d="M131.903 23.4427H138.162L135.785 18.091H134.337L131.903 23.4427ZM138.046 14.4263L145 30.0741H141.059L139.437 26.4094H130.57L128.947 30.0741H125.18L132.076 14.4263H138.046Z"/><path d="M31.7585 14.4263V20.7087H40.6254V14.4263H44.5662V30.0741H40.6254V23.4427H31.7585V30.0741H27.8176V14.4263H31.7585Z"/><path d="M112.836 23.4428C113.183 23.9082 113.241 24.4899 112.952 24.9552C112.372 25.886 110.981 26.3513 108.779 26.3513H107.91H107.562C105.244 26.3513 103.389 24.4899 103.389 22.1631C103.389 19.8362 105.244 17.9748 107.562 17.9748H109.416C111.155 17.9748 112.662 19.08 113.299 20.5925H117.182C116.487 16.9859 113.357 14.3101 109.532 14.3101H107.62C103.389 14.3101 99.7961 17.6258 99.6802 21.814C99.5064 26.235 103.042 29.8997 107.446 29.8997H107.794H108.141C110.228 29.8997 112.024 29.2598 113.241 28.0383H113.995V29.7252H117.182V23.3265H112.836V23.4428Z"/><path d="M80.3237 8.26019L72.1523 0L63.9229 8.26019L66.7046 11.0524L72.1523 5.58435L77.542 11.0524L80.3237 8.26019Z"/>';
const logo = (cls = 'logo') => { const t = document.createElement('template'); t.innerHTML = `<svg class="${cls}" viewBox="0 0 145 31" fill="currentColor" role="img" aria-label="Ahooga">${LOGO_PATHS}</svg>`; return t.content.firstChild; };
// Photos from ahooga.bike (lifestyle only, no product shots)
const PHOTO = (f, w = 1200) => (f.startsWith('img/') ? f : `https://ahooga.bike/cdn/shop/files/${f}?width=${w}`);
// The wrapped vans (photos from Viaprintix). A van without a photo shows the plain navy card.
const VAN_PHOTO = { 'big-de': 'img/van-big-de.jpg', 'small-be': 'img/van-small-be.jpg' };
const vanPhoto = (id) => VAN_PHOTO[id] || null;
const PHOTOS = { ride: 'Copy_of_000044.jpg', trip: 'ZegerDoxAhooga-21.png', frame: 'Ahooga_final_4K02580178.mp4.14_20_07_46.Still002_2.png', city: '19122025-DSCF8213_Large_3db6ac0f-4dff-42ac-b079-289e81d3debf.jpg' };
const ICONS = {
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="m13.5 6.5 4 4"/>',
  help: '<circle cx="12" cy="12" r="9.5"/><path d="M9.3 9.2a2.8 2.8 0 0 1 5.4 1c0 1.9-2.7 2.5-2.7 4"/><circle cx="12" cy="17.3" r=".6" fill="currentColor"/>',
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  van: '<path d="M2 7h12v9H2zM14 10h4l4 4v2h-8z"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="18" r="2"/>',
  log: '<path d="M12 5v14M5 12h14"/>',
  report: '<path d="M9 4h6v3H9zM7 6H5v15h14V6h-2M9 13l2 2 4-4"/>',
  alert: '<path d="M12 3l10 18H2zM12 10v5M12 18v.5"/>',
  stock: '<path d="M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4"/>',
  fairs: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  dash: '<rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="5" rx="1"/><rect x="13" y="10" width="8" height="11" rx="1"/><rect x="3" y="13" width="8" height="8" rx="1"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 3"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6.5 8.5-6.5"/>',
  admin: '<circle cx="12" cy="12" r="3"/><path d="M19 12l2-1-2-4-2 1-2-1-1-2h-4l-1 2-2 1-2-1-2 4 2 1v0l-2 1 2 4 2-1 2 1 1 2h4l1-2 2-1 2 1 2-4z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/>',
  down: '<path d="M12 4v12M6 11l6 6 6-6M4 20h16"/>',
  low: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.5M4 12h.5M4 18h.5"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  truck: '<path d="M3 6h11v10H3zM14 9h4l3 3v4h-7"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/><path d="M6 10h5"/>',
};
function icon(name) {
  const t = document.createElement('template');
  t.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  return t.content.firstChild;
}

let toastTimer;
function toast(msg, err = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), 2600);
}

function openSheet(title, ...content) {
  const root = document.getElementById('sheet-root');
  const close = () => { root.replaceChildren(); sheetOpen = false; };
  const bg = h('div', { class: 'sheet-bg', onclick: (e) => { if (e.target === bg) close(); } },
    h('div', { class: 'sheet', role: 'dialog', 'aria-label': title },
      h('div', { class: 'grab' }),
      h('div', { class: 'row' }, h('h2', { class: 'grow' }, title), h('button', { class: 'btn sm ghost', onclick: close }, 'Close')),
      ...content));
  root.replaceChildren(bg);
  sheetOpen = true;
  const onKey = (e) => { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onKey); } };
  document.addEventListener('keydown', onKey);
  return close;
}

// ============================================================ formatting
function fmtDate(iso, withDay = true) { return niceDate(iso, { weekday: withDay }); }
function fmtRange(f) { return niceRange(f.start_date, f.end_date); }
function fmtWhen(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const days = daysBetween(iso.slice(0, 10), todayISO());
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  return `${fmtDate(iso, false)} ${time}`;
}
function inDays(iso) {
  const n = daysBetween(todayISO(), iso);
  if (n < 0) return 'ongoing';
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  return `in ${n} days`;
}
const unitLabel = (it, n) => (it.unit === 'box' ? (n === 1 ? 'box' : 'boxes') : it.unit === 'pcs' ? '' : it.unit);
const fmtQ = (it, n) => `${Math.round(Number(n) * 10) / 10}${unitLabel(it, n) ? ' ' + unitLabel(it, n) : ''}`;
const langPills = (langs) => (langs || []).map((l) => h('span', { class: 'pill lang' }, l));
const locName = (id) => (id ? S.loc[id]?.name || id : 'Supplier');
const person = () => (S?.me ? S.people.find((p) => p.id === S.me.id) || S.me : null);
// Vans this person is responsible for: their own van plus any van they drive at an upcoming fair
const myVanIds = () => { const p = person(); return S?.me?.van_ids?.length ? S.me.van_ids : p?.van_id ? [p.van_id] : []; };
const myVan = () => myVanIds()[0] || null;
const isMine = (vanId) => !!vanId && myVanIds().includes(vanId);
const role = () => person()?.role || 'rep';
const myName = () => person()?.name || 'Someone';
const sevPill = (s) => h('span', { class: `pill ${s}` }, s === 'red' ? 'Urgent' : s === 'amber' ? 'Soon' : 'Reminder');

// ============================================================ router + shell
function route() {
  const [, page = '', arg = ''] = (location.hash || '#/').split('/');
  return { page: page || (isDesktop() && ['ops', 'admin'].includes(person()?.role) ? 'dashboard' : 'home'), arg: decodeURIComponent(arg) };
}
const go = (hash) => { if (location.hash === hash) render(); else location.hash = hash; };
window.addEventListener('hashchange', () => { render(); window.scrollTo(0, 0); });
window.addEventListener('resize', () => { clearTimeout(window.__rz); window.__rz = setTimeout(render, 200); });

function render() {
  const app = document.getElementById('app');
  if (needLogin) return app.replaceChildren(window.__PREVIEW__ ? pickerView() : noLinkView());
  if (!S || !person()) return;
  const y = window.scrollY;
  const r = route();
  if (!allowedPages().includes(r.page === 'van' ? 'vans' : r.page)) r.page = 'home';
  const pages = { home: homeView, dashboard: dashboardView, van: vanView, vans: vanView, stock: stockView, log: logView,
    report: reportView, alerts: alertsView, fairs: fairsView, history: historyView, inbox: inboxView, admin: adminView, restocks: restocksView,
    lowstock: lowStockView, packing: packingView, ontheway: onTheWayView, garage: garageView, routes: routesView };
  const view = (pages[r.page] || homeView)(r.arg);
  const wide = ['dashboard', 'stock', 'history', 'admin', 'fairs', 'lowstock', 'packing', 'routes'].includes(r.page);
  app.replaceChildren(...[topbar(), viewAsBanner(), syncBanner(), h('div', { class: 'shell' }, sideNav(r.page), h('main', { class: wide ? '' : 'narrow' }, view)), bottomNav(r.page)].filter(Boolean));
  window.scrollTo(0, y);
  try { localStorage.setItem('fv_drafts', JSON.stringify({ L, R })); } catch { /* ignore */ }
}

function askLogout() {
  const n = REAL?.name || myName();
  if (confirm(`Log out ${n}? You'll need your personal link to get back in.${QUEUE.length ? ` ${QUEUE.length} entries still sync in the background.` : ''}`)) { logout(); render(); }
}

// Julia and Alix: pick a team member to see the app through their eyes
function userSheet() {
  const others = (RAW?.people || []).filter((p) => p.id !== REAL?.id);
  const roleName = { rep: 'Van responsible', ops: 'Operations', admin: 'Admin' };
  const what = (p) => [roleName[p.role] || p.role, p.van_id ? RAW.locations.find((l) => l.id === p.van_id)?.name : null,
    p.role === 'rep' && !p.van_id && !p.location_id ? 'occasional captain' : null].filter(Boolean).join(' · ');
  const close = openSheet('View as',
    h('p', { class: 'muted', style: 'margin-top:0' }, 'See the app exactly as a team member sees it, to help them out. Anything you change while viewing is saved under your own name.'),
    h('div', { class: 'list' }, others.map((p) => h('div', { class: `li tap ${VIEWAS === p.id ? 'on' : ''}`, onclick: () => { close(); viewAs(p.id); } },
      h('div', { class: 'grow' }, h('div', { class: 'name' }, p.name), h('div', { class: 'sub' }, what(p))),
      VIEWAS === p.id ? h('span', { class: 'pill green' }, 'Viewing') : h('span', { class: 'muted' }, '›')))),
    VIEWAS ? h('button', { class: 'btn block', style: 'margin-top:12px', onclick: () => { close(); viewAs(''); } }, `Back to my own view (${REAL?.name})`) : null,
    h('button', { class: 'btn ghost block', style: 'margin-top:8px', onclick: () => { close(); askLogout(); } }, 'Log out'));
}

function viewAsBanner() {
  if (!VIEWAS || !REAL || S?.me?.id !== VIEWAS) return null;
  return h('div', { class: 'viewas' }, icon('user'),
    h('span', { class: 'grow' }, h('strong', null, `Viewing as ${S.me.name}`), h('span', { class: 'hide-small' }, '. This is what they see. Anything you change is saved under your name.')),
    h('button', { class: 'btn sm', onclick: () => viewAs('') }, 'Back to me'));
}

function syncBanner() {
  if (!offline && !QUEUE.length) return null;
  const n = QUEUE.length;
  const parts = [offline ? 'No signal' : null, n ? `${n} entr${n > 1 ? 'ies' : 'y'} waiting to sync` : 'everything is saved',
    offline && S?.serverTime ? `data from ${fmtWhen(S.serverTime)}` : null].filter(Boolean);
  return h('div', { class: `syncbar ${offline ? 'off' : ''}` }, h('span', { class: 'grow' }, parts.join(' · ')),
    n && !offline ? h('button', { class: 'btn sm', onclick: () => flushQueue() }, 'Sync now') : null);
}

function renderError(msg) {
  document.getElementById('app').replaceChildren(h('div', { class: 'picker' },
    h('div', { class: 'brand' }, logo()),
    h('h1', null, 'Could not load data'), h('p', { class: 'muted' }, msg),
    h('button', { class: 'btn primary', onclick: () => refresh(false) }, 'Try again')));
}

function unread() {
  return (S.notifications || []).filter((n) => !n.read_by.includes(me)).length;
}
function myAlerts() {
  const p = person();
  if (p.role !== 'rep') return ALERTS.filter((a) => a.who === p.name || (p.name === 'Alix' && a.who === 'Alix'));
  return ALERTS.filter((a) => a.who === p.name || (isMine(a.vanId) && ['load', 'kit', 'weight', 'shipment_late'].includes(a.kind)));
}

function topbar() {
  const n = unread();
  return h('header', { class: 'topbar' },
    h('a', { class: 'brand', href: '#/', 'aria-label': 'Ahooga Fair vans, home' }, logo(), h('small', null, 'Fair vans')),
    h('div', { class: 'spacer' }),
    h('button', { class: 'iconbtn', 'aria-label': 'How to use the app', title: 'How to', onclick: helpSheet }, icon('help')),
    h('a', { class: 'iconbtn', href: '#/inbox', 'aria-label': `Inbox, ${n} unread` }, icon('mail'), n ? h('span', { class: 'badge' }, n) : null),
    h('button', { class: 'userbtn', onclick: () => (canViewAs() ? userSheet() : askLogout()) }, icon('user'), REAL?.name || myName()));
}

const NAV = [
  ['dashboard', 'Dashboard', 'dash'], ['lowstock', 'Low stock', 'low'], ['home', 'Home', 'home'], ['vans', 'Vans', 'van'], ['stock', 'Stock', 'stock'],
  ['log', 'Log movement', 'log'], ['report', 'After-fair report', 'report'], ['alerts', 'Alerts', 'alert'],
  ['restocks', 'Restocks', 'truck'], ['ontheway', 'On the way', 'truck'], ['garage', 'My garage', 'stock'], ['routes', 'Van routes', 'van'], ['fairs', 'Fairs', 'fairs'], ['history', 'History', 'history'], ['inbox', 'Inbox', 'mail'],
  ['packing', 'Packing list', 'list'], ['admin', 'Admin', 'admin'],
];
const ROLE_PAGES = {
  rep: ['home', 'vans', 'log', 'report', 'alerts', 'restocks', 'ontheway', 'garage', 'routes', 'history', 'inbox'],
  ops: ['dashboard', 'lowstock', 'home', 'vans', 'stock', 'log', 'report', 'alerts', 'restocks', 'ontheway', 'routes', 'fairs', 'history', 'inbox', 'packing', 'admin'],
  admin: ['dashboard', 'lowstock', 'home', 'vans', 'stock', 'log', 'report', 'alerts', 'restocks', 'ontheway', 'routes', 'fairs', 'history', 'inbox', 'packing', 'admin'],
};
// Occasional van responsible (e.g. Stuart): no van or garage of their own, only vans they are put on for a fair
const occasional = () => role() === 'rep' && !person()?.van_id && !person()?.location_id;
const OCCASIONAL_PAGES = ['home', 'vans', 'log', 'report', 'alerts', 'restocks', 'ontheway', 'routes', 'inbox'];
const allowedPages = () => {
  if (occasional()) return myVanIds().length ? OCCASIONAL_PAGES : ['home', 'inbox'];
  return (ROLE_PAGES[role()] || ROLE_PAGES.rep).filter((id) => id !== 'garage' || person()?.location_id);
};
function sideNav(page) {
  const cur = page === 'van' ? 'vans' : page;
  const ok = allowedPages();
  return h('nav', { class: 'side' }, NAV.filter(([id]) => ok.includes(id)).map(([id, label, ic]) => [
    ['log', 'restocks', 'packing'].includes(id) ? h('div', { class: 'sep' }) : null,
    h('a', { href: `#/${id}`, class: cur === id ? 'on' : '' }, icon(ic), id === 'vans' && role() === 'rep' ? 'My van' : label,
      id === 'alerts' && ALERTS.filter((a) => a.severity === 'red').length ? h('span', { class: 'count' }, ALERTS.filter((a) => a.severity === 'red').length) : null,
      id === 'inbox' && unread() ? h('span', { class: 'count' }, unread()) : null,
      id === 'restocks' && pendingRestocks().length ? h('span', { class: 'count' }, pendingRestocks().length) : null,
      id === 'ontheway' && incoming().length ? h('span', { class: 'count' }, incoming().length) : null),
  ]));
}
function bottomNav(page) {
  const cur = page === 'van' ? 'vans' : page;
  const mine = myAlerts().filter((a) => a.severity !== 'info').length;
  if (occasional() && !myVanIds().length) return null;
  const main = ['home', 'vans', 'log', 'report', 'alerts'];
  const more = NAV.filter(([id]) => allowedPages().includes(id) && !main.includes(id));
  const label = { home: 'Home', vans: role() === 'rep' ? 'My van' : 'Vans', log: 'Log', report: 'Report', alerts: 'Alerts' };
  const icons = { home: 'home', vans: 'van', log: 'log', report: 'report', alerts: 'alert' };
  return h('nav', { class: 'bottomnav' },
    main.map((id) => h('a', { href: `#/${id}`, class: cur === id ? 'on' : '' }, icon(icons[id]), label[id],
      id === 'alerts' && mine ? h('span', { class: 'count' }, mine) : null)),
    h('a', { href: '#', class: more.some(([id]) => id === cur) ? 'on' : '', onclick: (e) => {
      e.preventDefault();
      const close = openSheet('More', h('div', { class: 'list' }, more.map(([id, l, ic]) => h('a', { class: 'li tap', href: `#/${id}`, style: 'text-decoration:none', onclick: () => close() },
        icon(ic), h('span', { class: 'name grow' }, l),
        id === 'restocks' && pendingRestocks().length ? h('span', { class: 'pill red' }, pendingRestocks().length) : null,
        id === 'inbox' && unread() ? h('span', { class: 'pill red' }, unread()) : null,
        id === 'ontheway' && incoming().length ? h('span', { class: 'pill y' }, incoming().length) : null))));
    } }, icon('menu'), 'More', unread() || pendingRestocks().length || incoming().length ? h('span', { class: 'count' }, '•') : null));
}

// ============================================================ login: name, then personal PIN
const ROLE_LABEL = { rep: 'Van responsible', ops: 'Sales ops', admin: 'Admin' };
function brandBlock() { return h('div', { class: 'brand' }, logo(), h('small', null, 'Fair vans')); }

function noLinkView() {
  return h('div', { class: 'picker photo', style: `--photo:url("${PHOTO(PHOTOS.ride, 1600)}")` }, brandBlock(),
    h('h1', null, 'Open your personal link'),
    h('p', { class: 'muted' }, 'This app opens from the link Alix sent you. Tap it on this phone and you stay logged in.'),
    h('p', { class: 'muted' }, 'Lost it, or it stopped working? Ask Alix for a new one.'));
}

// Preview only: open the app as any person, to compare what each role sees
function pickerView() {
  if (!PEOPLE) return h('div', { class: 'picker' }, brandBlock(), h('h1', null, 'Loading…'));
  return h('div', { class: 'picker photo', style: `--photo:url("${PHOTO(PHOTOS.ride, 1600)}")` }, brandBlock(),
    h('h1', null, 'Open as…'),
    h('p', { class: 'muted' }, 'Preview: in the real app each person opens their own link and lands straight in their view.'),
    h('div', { class: 'people' }, PEOPLE.map((p) => h('button', { onclick: async () => {
      token = `preview.${p.id}`; localStorage.setItem('fv_token', token); needLogin = false; window.__H = '#/'; await refresh(false);
    } }, p.name, h('small', null, ROLE_LABEL[p.role] || p.role)))));
}

// ============================================================ home (mobile)
function homeView() {
  if (occasional()) return captainHome();
  const p = person();
  const mine = groupAlerts(myAlerts().filter((a) => a.severity !== 'info'));
  const vans = [...S.vans].sort((a, b) => (isMine(b.id) ? 1 : 0) - (isMine(a.id) ? 1 : 0));
  const ownVans = vans.filter((v) => isMine(v.id)), otherVans = vans.filter((v) => !isMine(v.id));
  const coming = incoming();
  return h('div', null,
    hero(`Hi ${p.name}`, ownVans.length ? `${ownVans.map((v) => v.name).join(' & ')}` : 'Fair vans', PHOTOS.ride),
    installHint(),
    closureBanner(),
    myRestocks().map(restockCard),
    coming.length ? [h('h2', null, `On the way to you (${coming.length})`), coming.map(shipmentCard)] : null,
    ownVans.length ? [h('h2', null, ownVans.length > 1 ? 'Your vans' : 'Your van'), ownVans.map(vanCard)] : null,
    h('div', { class: 'grid2', style: 'margin-top:12px' },
      h('button', { class: 'bigbtn y', onclick: () => { L = null; go('#/log'); } }, icon('log'), h('span', null, 'Log movement', h('br'), h('small', null, 'Received, loaded, returned'))),
      h('button', { class: 'bigbtn k', onclick: () => { R = null; go('#/report'); } }, icon('report'), h('span', null, 'After-fair report', h('br'), h('small', null, 'Under a minute')))),
    mine.length ? [h('h2', null, `For you (${mine.length})`), mine.slice(0, 3).map((a) => alertCard(a)),
      mine.length > 3 ? h('a', { class: 'btn ghost block', href: '#/alerts', style: 'margin-top:10px' }, `All ${mine.length} alerts`) : null]
      : h('div', { class: 'card', style: 'margin-top:16px' }, h('div', { class: 'name' }, 'Nothing for you right now. 👌'), h('div', { class: 'small muted' }, 'New alerts show up here and in your inbox.')),
    otherVans.length ? [h('h2', null, ownVans.length ? 'Other vans' : 'Vans'), otherVans.map(vanCard)] : null);
}

let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; render(); });
function installHint() {
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (window.__PREVIEW__ || standalone || localStorage.getItem('fv_hint_done') || isDesktop()) return null;
  const done = () => { localStorage.setItem('fv_hint_done', '1'); render(); };
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent), android = /android/i.test(navigator.userAgent);
  const step = (who, txt) => h('li', null, h('strong', null, who + ': '), txt);
  return h('div', { class: 'card', style: 'margin-bottom:12px;border-color:var(--navy)' },
    h('div', { class: 'row' }, h('img', { src: 'icon.svg', alt: '', width: 44, height: 44, style: 'border-radius:10px;flex:none' }),
      h('div', { class: 'grow' }, h('div', { class: 'name' }, 'Put the app on your home screen'), h('div', { class: 'small muted' }, 'One tap to open, also without signal.'))),
    h('ol', { class: 'helplist small', style: 'margin-top:10px' },
      !android ? step('iPhone', 'open this link in Safari, tap Share (square with arrow), then “Add to Home Screen”.') : null,
      !ios ? step('Android', 'open this link in Chrome, tap ⋮ (top right), then “Add to Home screen” or “Install app”.') : null),
    h('div', { class: 'row', style: 'margin-top:10px' },
      installEvt ? h('button', { class: 'btn sm primary', onclick: async () => { installEvt.prompt(); await installEvt.userChoice; installEvt = null; done(); } }, 'Install') : null,
      h('button', { class: 'btn sm ghost', onclick: done }, installEvt ? 'Not now' : 'Got it')));
}

function vanCard(van) {
  const f = nextFair(S, van.id);
  const short = vanShortList(ALERTS, van.id);
  const red = short.some((a) => a.severity === 'red');
  const w = vanWeight(S, van.id);
  return h('div', { class: 'card tap', onclick: () => go(`#/van/${van.id}`) },
    h('div', { class: 'row' }, h('h3', { class: 'grow', style: 'margin:0' }, van.name),
      readyPill(f, short, red)),
    vanGauge(van.id),
    f ? h('div', { style: 'margin-top:8px' },
      h('div', { class: 'name' }, f.name),
      h('div', { class: 'row wrap small muted', style: 'margin-top:4px' }, `${fmtRange(f)} · ${inDays(f.start_date)}`, ...langPills(f.languages)))
      : h('div', { class: 'small muted', style: 'margin-top:6px' }, 'No upcoming fair planned'),
    w.payload ? weightBar(w) : null);
}

function readyPill(f, short, red) {
  if (!f) return h('span', { class: 'pill info' }, 'No fair');
  if (short.length) return h('span', { class: `pill ${red ? 'red' : 'amber'}` }, `${short.length} to fix`);
  const until = daysBetween(todayISO(), f.start_date) - setting(S, 'horizon_days', 30);
  if (until > 0) return h('span', { class: 'pill info' }, `Checks start in ${until}d`);
  return h('span', { class: 'pill green' }, 'Ready');
}

function weightBar(w) {
  const cls = w.pct > 1 ? 'red' : w.pct >= setting(S, 'weight_warn_pct', 90) / 100 ? 'amber' : '';
  return h('div', { style: 'margin-top:10px' },
    h('div', { class: 'row small' }, h('span', { class: 'grow muted' }, 'Estimated load'), h('strong', null, `~${w.kg} / ${w.payload} kg`)),
    h('div', { class: `bar ${cls}` }, h('i', { style: `width:${Math.min(100, Math.round(w.pct * 100))}%` })));
}

// ============================================================ alerts
function alertCard(a, compact = false) {
  const actions = [];
  const it = a.itemId ? S.item[a.itemId] : null;
  if (a.kind === 'load') actions.push(h('button', { class: 'btn sm primary', onclick: () => startLog({ type: 'loaded', itemId: a.itemId, lang: a.lang, qty: a.short, from: S.loc[a.vanId].home_holder_id, to: a.vanId, fairId: a.fairId, step: 3 }) }, 'Log loading'));
  if (a.kind === 'ship') {
    const donor = S.holders.find((h_) => h_.id !== S.loc[a.vanId].home_holder_id && qtyAt(S, h_.id, a.itemId, a.lang) >= a.short);
    actions.push(h('button', { class: 'btn sm primary', onclick: () => startLog({ type: 'received', itemId: a.itemId, lang: a.lang, qty: a.short, from: donor?.id || 'brainlog', to: S.loc[a.vanId].home_holder_id || a.vanId, step: 3 }) }, 'Log shipment'));
  }
  const canSnooze = role() !== 'rep';
  if (['reorder', 'ship'].includes(a.kind) && it && a.vanId) actions.push(h('button', { class: 'btn sm', onclick: () => setOrdered(a.vanId, it, a.lang, true) }, 'Mark as ordered'));
  if (a.kind === 'reorder_group') actions.push(h('button', { class: 'btn sm', onclick: () => orderAll(a) }, 'Mark all as ordered'));
  if (canSnooze && a.kind === 'holder_low') actions.push(h('button', { class: 'btn sm', onclick: () => snooze(a, 7) }, 'Ordered, hide 7 days'));
  if (a.kind === 'kit') actions.push(h('a', { class: 'btn sm primary', href: `#/van/${a.vanId}` }, 'Open checklist'));
  if (a.kind === 'stock_check') {
    const hid = a.key.split(':')[1];
    actions.push(h('button', { class: 'btn sm primary', onclick: () => stockCheckSheet(hid) }, 'Do stock check'));
  }
  if (a.kind === 'conflict' && canSnooze) actions.push(h('a', { class: 'btn sm', href: '#/fairs' }, 'Open fairs'));
  const rs = a.restockId ? S.restocks.find((r) => r.id === a.restockId) : null;
  if (rs && a.kind === 'restock_address') actions.push(h('button', { class: 'btn sm primary', onclick: () => restockSheet(rs) }, 'Confirm address'));
  if (rs && a.kind === 'restock_failed') actions.push(h('button', { class: 'btn sm primary', onclick: () => act(() => api(`/api/restocks/${rs.id}/reopen`, 'POST', { by: myName() })).then(() => restockSheet(S.restocks.find((x) => x.id === rs.id))) }, 'Fix and retry'));
  if (rs && a.kind === 'restock_sent') actions.push(h('button', { class: 'btn sm primary', onclick: () => deliveredSheet(rs) }, 'Mark delivered'), odooLink(rs));
  if (canSnooze && !['stock_check', 'restock_address', 'restock_sent', 'reorder_group'].includes(a.kind)) actions.push(h('button', { class: 'btn sm ghost', onclick: () => snooze(a, 3) }, 'Snooze 3 days'));
  return h('div', { class: `card alert ${a.severity}${compact ? ' compact' : ''}` },
    h('div', { class: 'row' }, h('div', { class: 'title grow' }, a.title), compact ? null : sevPill(a.severity)),
    a.detail ? h('div', { class: 'detail' }, a.detail) : null,
    compact && ['load', 'restock_address', 'restock_sent'].includes(a.kind) ? h('div', { class: 'row wrap', style: 'margin-top:8px' }, actions.slice(0, 2)) : null,
    h('div', { class: 'row wrap', style: 'margin-top:10px' },
      a.who ? h('span', { class: 'pill y' }, `→ ${whoLabel(a.who)}`) : null,
      it?.note && !compact ? h('span', { class: 'pill info' }, it.note.length > 40 ? it.note.slice(0, 40) + '…' : it.note) : null),
    compact ? null : h('div', { class: 'row wrap', style: 'margin-top:10px' }, actions));
}

function snooze(a, days) {
  return act(() => api('/api/alerts/snooze', 'POST', { key: a.key, days, by: myName() }), days ? `Hidden for ${days} days` : 'Back on');
}

function alertsView() {
  const p = person();
  const filters = [['all', 'All'], ['mine', 'Mine'], ...S.vans.map((v) => [v.id, v.name])];
  let list = ALERTS;
  if (ui.alertsFilter === 'mine') list = myAlerts();
  else if (ui.alertsFilter !== 'all') list = ALERTS.filter((a) => a.vanId === ui.alertsFilter);
  const groups = [['red', 'Urgent'], ['amber', 'Coming up'], ['info', 'Reminders']];
  const snoozed = ALERTS.snoozed || [];
  return h('div', null,
    h('h1', null, 'Alerts'),
    h('div', { class: 'filters', role: 'group', 'aria-label': 'Filter' }, filters.map(([id, label]) => h('button', { class: ui.alertsFilter === id ? 'on' : '', onclick: () => { ui.alertsFilter = id; render(); } }, label))),
    list.length ? groups.map(([s, label]) => {
      const g = groupAlerts(list.filter((a) => a.severity === s));
      return g.length ? [h('h2', null, `${label} (${g.length})`), g.map((a) => alertCard(a))] : null;
    }) : h('div', { class: 'empty' }, 'Nothing to fix. 👌'),
    snoozed.length ? [h('h2', null, h('button', { class: 'btn sm ghost', onclick: () => { ui.showSnoozed = !ui.showSnoozed; render(); } }, `${ui.showSnoozed ? 'Hide' : 'Show'} ${snoozed.length} snoozed`)),
      ui.showSnoozed ? snoozed.map((a) => h('div', { class: 'card alert' }, h('div', { class: 'row' }, h('div', { class: 'title grow' }, a.title),
        h('button', { class: 'btn sm', onclick: () => snooze(a, 0) }, 'Unsnooze')))) : null] : null,
  );
}

// ============================================================ van checklist
function noVan() {
  return h('div', { class: 'empty' }, 'No van is linked to you yet. Ask Alix to assign your van in Admin → People.');
}

function vanView(arg) {
  const p = person();
  if (!S.vans.length) return noVan();
  const vanId = S.loc[arg]?.kind === 'van' ? arg : myVan() || S.vans[0].id;
  const van = S.loc[vanId];
  const f = nextFair(S, vanId);
  const short = vanShortList(ALERTS, vanId);
  const w = vanWeight(S, vanId);
  const items = activeItems(S).filter((i) => matchQ(i, qOf('van')));

  return h('div', null,
    h('nav', { class: 'tabs', 'aria-label': 'Vans' }, S.vans.map((v) => h('button', { class: v.id === vanId ? 'on' : '', 'aria-current': v.id === vanId ? 'page' : null, onclick: () => go(`#/van/${v.id}`) }, v.name))),
    h('div', { class: 'card dark' },
      vanPhoto(vanId) ? h('img', { class: 'vanphoto', src: vanPhoto(vanId), alt: `${van.name}, wrapped in Ahooga colours`, loading: 'lazy' }) : null,
      h('div', { class: 'small', style: 'color:#b9b9b5' }, `Home: ${locName(van.home_holder_id)}`),
      h('h1', { style: 'margin:4px 0 8px' }, van.name),
      vanGauge(vanId, { dark: true, big: true }),
      f ? [h('div', { class: 'name' }, `Next: ${f.name}`),
        h('div', { class: 'row wrap small', style: 'margin-top:6px;color:#ddd' }, `${fmtRange(f)} · ${inDays(f.start_date)}`, ...langPills(f.languages).map((e) => { e.className = 'pill y'; return e; }))]
        : h('div', { class: 'small' }, 'No upcoming fair'),
      w.payload ? weightBar(w) : h('div', { class: 'small', style: 'margin-top:8px;color:#b9b9b5' }, `Estimated load ~${w.kg} kg (no payload set)`)),
    f && short.length ? h('details', { class: 'cat', open: short.length <= 3 || ui.shortOpen, ontoggle: (e) => (ui.shortOpen = e.target.open) },
      h('summary', null, `Short for ${f.name}`, h('span', { class: `pill ${short.some((a) => a.severity === 'red') ? 'red' : 'amber'}` }, short.length)), short.map((a) => alertCard(a, true)))
      : f ? h('div', { class: 'card', style: 'margin-top:12px' }, readyPill(f, short, false), daysBetween(todayISO(), f.start_date) > setting(S, 'horizon_days', 30) ? ` Shortage alerts start ${setting(S, 'horizon_days', 30)} days before the fair.` : ' Nothing short for the next fair.') : null,
    h('div', { class: 'filters', role: 'group', 'aria-label': 'Show', style: 'margin-top:14px' },
      [[false, 'Everything'], [true, 'Still to do']].map(([v, l]) => h('button', { class: !!ui.todoOnly === v ? 'on' : '', onclick: () => { ui.todoOnly = v; render(); } }, l))),
    searchBox('van', `Search ${van.name}`),
    h('label', { class: 'check', style: 'margin-top:6px' }, h('input', { type: 'checkbox', checked: ui.showNotNeeded, onchange: (e) => { ui.showNotNeeded = e.target.checked; render(); } }), 'Show items not needed in this van'),
    (() => {
      const cats = CATEGORIES.map((cat) => {
        const rows = items.filter((i) => i.category === cat.id).map((it) => (it.type === 'kit' ? kitRow(van, it) : consRows(van, it, f))).flat().filter(Boolean);
        if (!rows.length) return null;
        const d = h('details', { class: 'cat', open: ui.todoOnly || !!qOf('van') || openCats.has(cat.id) }, h('summary', null, cat.name, h('span', { class: 'small muted', style: 'margin-left:8px;font-weight:600' }, rows.length)), h('div', { class: 'list' }, rows));
        d.addEventListener('toggle', () => (d.open ? openCats.add(cat.id) : openCats.delete(cat.id)));
        return d;
      }).filter(Boolean);
      if (!cats.length && qOf('van')) return noMatch('van');
      return cats.length ? cats : h('div', { class: 'card', style: 'margin-top:12px' }, h('div', { class: 'name' }, 'All packed for the next fair. 🎉'), h('div', { class: 'small muted' }, 'Switch to Everything to see the full list.'));
    })());
}
function kitRow(van, it) {
  const m = minFor(it, van.id);
  const k = kitStatus(S, van.id, it.id);
  if (!m.needed && !ui.showNotNeeded && k.status !== 'packed') return null;
  if (ui.todoOnly && ['packed', 'not_needed'].includes(k.status)) return null;
  const setStatus = (status) => {
    const next = k.status === status ? 'not_packed' : status;
    const row = { van_id: van.id, item_id: it.id, status: next, count: k.count ?? null };
    S.kitIndex[`${van.id}|${it.id}`] = { ...k, ...row };
    S.vanKit = [...S.vanKit.filter((r) => !(r.van_id === van.id && r.item_id === it.id)), row];
    ALERTS = myScopeAlerts();
    render();
    buzz();
    api('/api/kit', 'POST', { vanId: van.id, itemId: it.id, status: next, by: myName() }).then((r) => (r?.queued ? render() : refresh())).catch((e) => toast(e.message, true));
  };
  return h('div', { class: 'li col' },
    h('div', { class: 'row' },
      thumb(it), h('div', { class: 'grow' }, h('div', { class: 'name' }, it.name, m.min > 1 ? h('span', { class: 'muted' }, ` ×${m.min}`) : null),
        it.note || k.note ? h('div', { class: 'sub' }, [k.note, it.note].filter(Boolean).join(' · ')) : null),
      k.status === 'not_packed' ? h('span', { class: 'pill info' }, 'Not packed') : null,
      k.status === 'ordered' && k.updated_by ? h('span', { class: 'small muted' }, `by ${k.updated_by}`) : null),
    h('div', { class: 'seg' }, KIT_STATUS.map((s) => h('button', { class: `${s.id} ${k.status === s.id ? 'on' : ''}`, 'aria-pressed': k.status === s.id, onclick: () => setStatus(s.id) }, s.label))));
}

function consRows(van, it, fair) {
  const m = minFor(it, van.id);
  if (!it.tracked) {
    return ui.showNotNeeded || it.category === 'marketing' ? h('div', { class: 'li' }, h('div', { class: 'grow' }, h('div', { class: 'name muted' }, it.name), h('div', { class: 'sub' }, it.note || 'Not tracked'))) : null;
  }
  let langs = langsFor(it, fair);
  if (it.by_language) {
    const inVan = LANGS.filter((l) => qtyAt(S, van.id, it.id, l) > 0);
    langs = [...new Set([...langs, ...inVan])];
    if (!langs.length) langs = ui.showNotNeeded ? LANGS : [];
  }
  return langs.map((lang) => {
    const have = qtyAt(S, van.id, it.id, lang);
    if (!m.needed && !have && !ui.showNotNeeded) return null;
    const needed = it.by_language ? (fair?.languages || []).includes(lang) : true;
    const cls = m.min === null || !m.needed || !needed ? 'unset' : have >= m.min ? 'ok' : 'low';
    if (ui.todoOnly && cls !== 'low') return null;
    const o = orderedInfo(S, van.id, it.id, lang);
    return h('div', { class: 'li tap', onclick: () => consSheet(van.id, it, lang) },
      thumb(it), h('div', { class: 'grow' },
        h('div', { class: 'name' }, it.name, ' ', lang ? h('span', { class: 'pill lang' }, lang) : null, o ? [' ', h('span', { class: 'pill amber', title: orderedText(o) }, ORDERED_HOW[o.how])] : null),
        h('div', { class: 'sub' }, [!m.needed ? 'Not needed in this van' : m.min === null ? 'No minimum set' : `Min ${fmtQ(it, m.min)} per fair`, it.note].filter(Boolean).join(' · '))),
      h('div', { class: `qty ${cls}` }, fmtQ(it, have)));
  });
}

function consSheet(locId, it, lang) {
  const have = qtyAt(S, locId, it.id, lang);
  const loc = S.loc[locId];
  const input = h('input', { type: 'number', inputmode: 'decimal', min: 0, value: have });
  const close = openSheet(`${it.name}${lang ? ' ' + lang : ''}`,
    h('p', { class: 'muted' }, `${loc.name} has ${fmtQ(it, have)}.`),
    loc.kind === 'van' ? h('button', { class: 'btn primary block', onclick: () => { close(); startLog({ type: 'loaded', itemId: it.id, lang, to: locId, from: loc.home_holder_id, fairId: nextFair(S, locId)?.id, step: 3 }); } }, `Load from ${locName(loc.home_holder_id)}`) : null,
    loc.kind === 'van' ? orderedBox(locId, it, lang, () => close()) : null,
    h('label', { class: 'f' }, 'Correct the quantity (counted)'),
    stepper(input, it),
    h('button', { class: 'btn dark block', style: 'margin-top:12px', onclick: async () => {
      if (await act(() => api('/api/stockcheck', 'POST', { locationId: locId, by: myName(), lines: [{ itemId: it.id, lang, qty: Number(input.value) }] }), 'Quantity corrected')) close();
    } }, 'Save correction'));
}

function stepper(input, it) {
  input.className = '';
  const bump = (d) => { input.value = Math.max(0, (Number(input.value) || 0) + d); input.dispatchEvent(new Event('input')); };
  const quick = it?.unit === 'box' ? [1, 2, 3, 5] : [10, 24, 48, 50, 100];
  return h('div', null,
    h('div', { class: 'stepper' }, h('button', { type: 'button', onclick: () => bump(-1), 'aria-label': 'Less' }, '−'), input, h('button', { type: 'button', onclick: () => bump(1), 'aria-label': 'More' }, '+')),
    h('div', { class: 'quick' }, quick.map((n) => h('button', { type: 'button', onclick: () => { input.value = n; input.dispatchEvent(new Event('input')); } }, String(n))), it ? h('span', { class: 'muted small', style: 'align-self:center;margin-left:4px' }, unitLabel(it, 2) || 'pcs') : null));
}

// ============================================================ log movement (3 taps)
const MOVE_TYPES = [
  ['received', 'Received', 'Shipment arrived at a holder'],
  ['loaded', 'Loaded', 'From a holder into a van'],
  ['returned', 'Returned', 'Back to BrainLog or the Tanneurs office'],
  ['swap', 'Language swap', 'At a van handover'],
];

function startLog(preset) {
  L = { step: 1, qty: 1, lang: '', note: '', q: '', ...defaultsFor(preset.type || 'loaded'), ...preset };
  if (preset.itemId && !preset.qty) L.qty = 1;
  go('#/log');
}

function defaultsFor(type) {
  const p = person();
  const holder = p.location_id || (p.van_id && S.loc[p.van_id]?.home_holder_id) || null;
  const van = myVan() || S.vans.find((v) => v.home_holder_id === holder)?.id || S.vans[0].id;
  if (type === 'received') return { type, to: holder || S.loc[van]?.home_holder_id || 'brainlog', from: (holder || S.loc[van]?.home_holder_id) ? 'brainlog' : '' };
  if (type === 'loaded') return { type, from: holder || S.loc[van].home_holder_id || 'brainlog', to: van, fairId: nextFair(S, van)?.id || '' };
  if (type === 'returned') return { type, from: holder || van, to: 'brainlog' };
  const f = nextFair(S, van);
  return { type: 'swap', vanId: van, holderId: S.loc[van].home_holder_id || holder || 'brainlog', inLang: f?.languages?.[0] || 'EN', inQty: 1, fairId: f?.id || '' };
}

function logView() {
  if (!S.vans.length) return noVan();
  if (!L) L = { step: 1, qty: 1, lang: '', note: '', q: '', ...defaultsFor('loaded') };
  const steps = h('div', { class: 'steps' }, [1, 2, 3].map((n) => h('span', { class: n <= L.step ? 'on' : '' })));
  const back = L.step > 1 ? h('button', { class: 'btn sm ghost', onclick: () => { L.step--; render(); } }, '← Back') : null;
  return h('div', null, h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Log movement'), back), steps,
    L.step === 1 ? logStep1() : L.step === 2 ? logStep2() : logStep3());
}

function logStep1() {
  return h('div', { class: 'tiles' }, MOVE_TYPES.map(([id, label, sub]) => h('button', {
    class: `tile ${L.type === id ? 'on' : ''}`,
    onclick: () => { L = { ...L, ...defaultsFor(id), step: 2 }; render(); },
  }, label, h('small', null, sub))));
}

function recentItemIds() {
  const ids = [];
  for (const m of S.movements) if (m.person === myName() && !ids.includes(m.item_id) && S.item[m.item_id]?.type === 'consumable') ids.push(m.item_id);
  return ids.slice(0, 5);
}

function logStep2() {
  const q = (L.q || '').toLowerCase();
  const items = activeItems(S).filter((i) => i.type === 'consumable' && i.tracked && (!q || i.name.toLowerCase().includes(q)))
    .filter((i) => L.type !== 'swap' || i.by_language);
  const recent = q ? [] : recentItemIds().map((id) => S.item[id]).filter((i) => i && items.includes(i));
  const pick = (it) => {
    L.itemId = it.id;
    if (it.by_language && !L.lang) {
      const vanId = L.type === 'loaded' ? L.to : L.vanId;
      const f = vanId && S.loc[vanId]?.kind === 'van' ? nextFair(S, vanId) : null;
      L.lang = f?.languages?.[0] || (L.type === 'swap' ? LANGS.find((l) => qtyAt(S, L.vanId, it.id, l) > 0) : '') || 'EN';
    }
    if (!it.by_language) L.lang = '';
    L.qty = it.unit === 'box' ? 1 : L.qty || 1;
    L.step = 3;
    render();
  };
  const search = h('input', { class: 'in find', type: 'search', placeholder: 'Search items', value: L.q || '', 'aria-label': 'Search items' });
  search.addEventListener('input', () => { L.q = search.value; const pos = search.selectionStart; render(); const s = document.querySelector('.search input'); s?.focus(); s?.setSelectionRange(pos, pos); });
  const itemLi = (it) => h('div', { class: 'li tap', onclick: () => pick(it) },
    h('div', { class: 'grow' }, h('div', { class: 'name' }, it.name), h('div', { class: 'sub' }, [CATEGORIES.find((c) => c.id === it.category)?.name, it.by_language ? 'per language' : null].filter(Boolean).join(' · '))),
    h('span', { class: 'muted' }, '›'));
  return h('div', null,
    h('div', { class: 'muted small', style: 'margin-bottom:8px' }, MOVE_TYPES.find((t) => t[0] === L.type)[1]),
    h('div', { class: 'search' }, search),
    recent.length ? [h('h2', { style: 'margin-top:4px' }, 'Recent'), h('div', { class: 'list' }, recent.map(itemLi))] : null,
    CATEGORIES.map((c) => {
      const g = items.filter((i) => i.category === c.id);
      return g.length ? [h('h2', null, c.name), h('div', { class: 'list' }, g.map(itemLi))] : null;
    }),
    items.length ? null : h('div', { class: 'empty' }, 'No item found'));
}

function locSelect(value, options, onchange, label) {
  return h('div', null, h('label', { class: 'f' }, label),
    h('select', { class: 'in', onchange: (e) => onchange(e.target.value) }, options.map(([id, name]) => h('option', { value: id, selected: id === (value || '') }, name))));
}

function langChips(value, onpick, only) {
  return h('div', { class: 'chips' }, (only || LANGS).map((l) => h('button', { type: 'button', class: value === l ? 'on' : '', onclick: () => onpick(l) }, l)));
}

function logStep3() {
  const it = S.item[L.itemId];
  if (!it) { L.step = 2; return logStep2(); }
  const holders = S.holders.map((x) => [x.id, x.name]);
  const vans = S.vans.map((x) => [x.id, x.name]);
  const qtyIn = h('input', { type: 'number', inputmode: 'decimal', min: 0, value: L.qty });
  qtyIn.addEventListener('input', () => (L.qty = qtyIn.value));
  const note = h('textarea', { class: 'in', placeholder: 'Note (optional)', style: 'min-height:60px' }, L.note || '');
  note.addEventListener('input', () => (L.note = note.value));
  const rerender = (patch) => { Object.assign(L, patch); render(); };
  const avail = (loc, lang = L.lang) => (loc && ['holder', 'van'].includes(S.loc[loc]?.kind) ? h('div', { class: 'small muted', style: 'margin-top:6px' }, `${locName(loc)} has ${fmtQ(it, qtyAt(S, loc, it.id, lang))}${lang ? ' ' + lang : ''}`) : null);
  let fields;

  if (L.type === 'swap') {
    const inQty = h('input', { type: 'number', inputmode: 'decimal', min: 0, value: L.inQty });
    inQty.addEventListener('input', () => (L.inQty = inQty.value));
    fields = [
      locSelect(L.vanId, vans, (v) => rerender({ vanId: v, holderId: S.loc[v].home_holder_id || L.holderId }), 'Van'),
      locSelect(L.holderId, holders, (v) => rerender({ holderId: v }), 'Holder at the handover'),
      h('label', { class: 'f' }, 'Out of the van'), langChips(L.lang, (l) => rerender({ lang: l })), avail(L.vanId), h('div', { style: 'margin-top:8px' }, stepper(qtyIn, it)),
      h('label', { class: 'f' }, 'Into the van'), langChips(L.inLang, (l) => rerender({ inLang: l })), avail(L.holderId, L.inLang), h('div', { style: 'margin-top:8px' }, stepper(inQty, it)),
    ];
  } else {
    const fromOpts = L.type === 'received' ? [['brainlog', 'BrainLog'], ['', 'Supplier / other']]
      : L.type === 'loaded' ? holders : [...holders, ...vans];
    const toOpts = L.type === 'received' ? holders : L.type === 'loaded' ? vans : [['brainlog', 'BrainLog'], ['brussels', 'Tanneurs office']];
    const fairs = L.type === 'loaded' ? upcomingFairs(S, L.to).slice(0, 6) : [];
    fields = [
      it.by_language ? [h('label', { class: 'f' }, 'Language'), langChips(L.lang, (l) => rerender({ lang: l }))] : null,
      h('label', { class: 'f' }, `Quantity${it.unit === 'box' && it.box_size ? ` (1 box ≈ ${it.box_size})` : ''}`), stepper(qtyIn, it),
      h('div', { class: 'grid2' },
        h('div', null, locSelect(L.from, fromOpts, (v) => rerender({ from: v }), 'From'), avail(L.from)),
        h('div', null, locSelect(L.to, toOpts, (v) => rerender({ to: v, fairId: L.type === 'loaded' ? nextFair(S, v)?.id || '' : L.fairId }), 'To'), avail(L.to))),
      fairs.length ? locSelect(L.fairId, [['', 'No specific fair'], ...fairs.map((f) => [f.id, `${f.name} · ${fmtDate(f.start_date, false)}`])], (v) => (L.fairId = v), 'For fair') : null,
    ];
  }

  const save = async () => {
    const body = L.type === 'swap'
      ? { type: 'swap', itemId: it.id, lang: L.lang, qty: Number(L.qty), vanId: L.vanId, holderId: L.holderId, inLang: L.inLang, inQty: Number(L.inQty), fairId: L.fairId, note: L.note, by: myName() }
      : { type: L.type, itemId: it.id, lang: L.lang, qty: Number(L.qty), from: L.from || null, to: L.to, fairId: L.fairId || null, note: L.note, by: myName() };
    if (L.type === 'swap' && L.lang === L.inLang) return toast('Pick two different languages', true);
    if (L.type !== 'swap' && L.from && L.from === L.to) return toast('From and To are the same', true);
    const t = L.type;
    if (await act(() => api('/api/movement', 'POST', body), `${MOVE_TYPES.find((x) => x[0] === t)[1]}: ${it.name} saved`)) {
      L = { step: 1, qty: 1, lang: '', note: '', q: '', ...defaultsFor(t) };
      render();
    }
  };

  return h('div', null,
    h('div', { class: 'card' }, h('div', { class: 'small muted' }, MOVE_TYPES.find((t) => t[0] === L.type)[1]), h('div', { class: 'name', style: 'font-size:18px;margin-top:2px' }, it.name)),
    fields,
    h('label', { class: 'f' }, 'Note'), note,
    h('div', { class: 'sticky-bottom' }, h('button', { class: 'btn primary block', style: 'min-height:60px;font-size:18px', onclick: save }, 'Save')));
}

// ============================================================ after-fair report
function reportDefaults(vanId) {
  const today = todayISO();
  const own = (f) => !occasional() || f.captain_id === person()?.id;   // occasional captains report on their own fairs
  const past = S.fairs.filter((f) => f.van_id === vanId && own(f) && f.status !== 'cancelled' && f.start_date <= today).sort((a, b) => b.start_date.localeCompare(a.start_date));
  return { vanId, fairId: past[0]?.id || S.fairs.find((f) => f.van_id === vanId && own(f) && f.end_date >= today)?.id || nextFair(S, vanId)?.id || '', lines: {}, kit: {}, note: '', showKit: false };
}

function reportLines(vanId, fair) {
  const out = [];
  for (const it of activeItems(S)) {
    if (it.type !== 'consumable' || !it.tracked) continue;
    const m = minFor(it, vanId);
    if (!m.needed) continue;   // every consumable on this van's packing list, also new ones without a minimum yet
    let langs = it.by_language ? [...new Set([...(fair?.languages || []), ...LANGS.filter((l) => qtyAt(S, vanId, it.id, l) > 0)])] : [''];
    for (const lang of langs) out.push({ it, lang, min: m.min, key: `${it.id}|${lang}` });
  }
  return out.sort((a, b) => (b.min ? 1 : 0) - (a.min ? 1 : 0));   // items with a minimum first, "any left?" ones last
}

function reportView() {
  const p = person();
  if (!S.vans.length) return noVan();
  if (!R) R = reportDefaults(myVan() || S.vans[0].id);
  const fair = S.fair[R.fairId];
  const lines = reportLines(R.vanId, fair);
  const answered = lines.filter((l) => R.lines[l.key]?.ok !== undefined || (R.lines[l.key]?.qty ?? '') !== '').length;
  const fairs = S.fairs.filter((f) => f.van_id === R.vanId && f.status !== 'cancelled').sort((a, b) => b.start_date.localeCompare(a.start_date))
    .filter((f) => f.start_date <= todayISO() || f.id === nextFair(S, R.vanId)?.id).slice(0, 8);
  const setLine = (key, patch) => { R.lines[key] = { ...(R.lines[key] || {}), ...patch }; render(); };
  const kitItems = activeItems(S).filter((i) => i.type === 'kit' && i.tracked && minFor(i, R.vanId).needed);
  const flagged = Object.values(R.kit).filter((s) => s && s !== 'ok').length;
  const note = h('textarea', { class: 'in', placeholder: 'Feedback: not enough flyers, need a repair kit…' }, R.note);
  note.addEventListener('input', () => (R.note = note.value));

  const submit = async () => {
    const body = {
      vanId: R.vanId, fairId: R.fairId || null, by: myName(), note: R.note,
      lines: lines.map((l) => ({ itemId: l.it.id, lang: l.lang, ok: R.lines[l.key]?.ok, qty: R.lines[l.key]?.qty ?? '' }))
        .filter((l) => l.ok !== undefined || l.qty !== ''),
      kit: Object.entries(R.kit).filter(([, s]) => s && s !== 'ok').map(([itemId, status]) => ({ itemId, status })),
    };
    if (!body.lines.length && !body.kit.length && !body.note) return toast('Answer at least one line or add a note', true);
    if (await act(() => api('/api/report', 'POST', body), 'Report sent to Julia and Alix')) { R = null; go('#/'); }
  };

  return h('div', null,
    h('h1', null, 'After-fair report'),
    h('nav', { class: 'tabs', 'aria-label': 'Vans' }, S.vans.map((v) => h('button', { class: v.id === R.vanId ? 'on' : '', onclick: () => { R = reportDefaults(v.id); render(); } }, v.name))),
    locSelect(R.fairId, [['', 'No fair selected'], ...fairs.map((f) => [f.id, `${f.name} · ${fmtDate(f.start_date, false)}`])], (v) => { R.fairId = v; render(); }, 'Fair'),
    h('div', { class: 'row', style: 'margin-top:18px' },
      h('h2', { class: 'grow', style: 'margin:0' }, 'Minimum left for next fair?'),
      h('span', { class: 'small muted' }, `${answered}/${lines.length}`)),
    h('button', { class: 'btn block', style: 'margin:10px 0', onclick: () => { for (const l of lines) if (R.lines[l.key]?.ok === undefined) R.lines[l.key] = { ...(R.lines[l.key] || {}), ok: true }; render(); } }, 'Everything else: yes'),
    h('div', { class: 'list' }, lines.map((l) => {
      const v = R.lines[l.key] || {};
      const numIn = v.showNum ? h('input', { class: 'in', type: 'number', inputmode: 'decimal', min: 0, placeholder: `Count (${unitLabel(l.it, 2) || 'pcs'})`, value: v.qty ?? '', style: 'margin-top:8px' }) : null;
      numIn?.addEventListener('change', () => setLine(l.key, { qty: numIn.value }));
      return h('div', { class: 'li col' },
        h('div', { class: 'row' },
          h('div', { class: 'grow' }, h('div', { class: 'name' }, l.it.name, ' ', l.lang ? h('span', { class: 'pill lang' }, l.lang) : null),
            h('div', { class: 'sub' }, l.min ? `Min ${fmtQ(l.it, l.min)}` : 'Any left?', ' · ', h('button', { class: 'linkbtn', onclick: () => setLine(l.key, { showNum: !v.showNum }) }, 'enter count'))),
          h('div', { class: 'seg yn', style: 'flex:none;width:150px' },
            h('button', { class: `yes ${v.ok === true ? 'on' : ''}`, onclick: () => setLine(l.key, { ok: v.ok === true ? undefined : true }) }, 'Yes'),
            h('button', { class: `no ${v.ok === false ? 'on' : ''}`, onclick: () => setLine(l.key, { ok: v.ok === false ? undefined : false }) }, 'No'))),
        numIn);
    })),
    h('details', { class: 'cat', open: R.showKit, ontoggle: (e) => (R.showKit = e.target.open) },
      h('summary', null, `Missing or broken kit${flagged ? ` (${flagged})` : ''}`),
      h('div', { class: 'list' }, kitItems.map((it) => {
        const s = R.kit[it.id] || 'ok';
        const setK = (v) => { R.kit[it.id] = v; render(); };
        return h('div', { class: 'li col' }, h('div', { class: 'name' }, it.name),
          h('div', { class: 'seg', style: 'margin-top:6px' },
            h('button', { class: s === 'ok' ? 'on packed' : '', onclick: () => setK('ok') }, 'OK'),
            h('button', { class: `missing ${s === 'missing' ? 'on' : ''}`, onclick: () => setK('missing') }, 'Missing'),
            h('button', { class: `broken ${s === 'broken' ? 'on' : ''}`, onclick: () => setK('broken') }, 'Broken')));
      }))),
    h('label', { class: 'f' }, 'Feedback'), note,
    h('div', { class: 'sticky-bottom' }, h('button', { class: 'btn primary block', style: 'min-height:60px;font-size:18px', onclick: submit }, 'Send report')));
}

// ============================================================ restocks (Odoo transfers from BrainLog)
const COUNTRIES = ['BE', 'DE', 'NL', 'FR', 'LU', 'AT', 'CH', 'UK', 'SE', 'DK', 'IT', 'ES'];
const pendingRestocks = () => (S.restocks || []).filter((r) => r.status === 'awaiting_address');
function myRestocks() {
  const p = person();
  const open = (S.restocks || []).filter((r) => ['awaiting_address', 'failed'].includes(r.status));
  return p.role === 'rep' ? open.filter((r) => isMine(r.van_id)) : open;
}
function lineText(l) {
  const it = S.item[l.itemId];
  return it ? `${fmtQ(it, l.qty)} ${it.name}${l.lang ? ' ' + l.lang : ''}` : l.itemId;
}
function odooLink(r) {
  const base = S.config?.odooUrl;
  return base && r.odoo_picking_id ? h('a', { class: 'btn sm ghost', href: `${base.replace(/\/+$/, '')}/odoo/action-stock.action_picking_tree_all/${r.odoo_picking_id}`, target: '_blank', rel: 'noopener' }, `Open ${r.odoo_name || 'in Odoo'}`) : null;
}
const addrText = (a) => (a ? [a.name, a.street, [a.zip, a.city].filter(Boolean).join(' '), a.country].filter(Boolean).join(', ') : '');

function restockCard(r) {
  const van = S.loc[r.van_id], fair = S.fair[r.fair_id];
  const st = r.status;
  return h('div', { class: `card alert ${st === 'awaiting_address' || st === 'failed' ? 'red' : ''}`, style: 'margin-bottom:10px' },
    h('div', { class: 'row' }, h('div', { class: 'title grow' }, `${van?.name}: restock from BrainLog`),
      h('span', { class: `pill ${st === 'awaiting_address' ? 'y' : st === 'failed' ? 'red' : st === 'sent' ? 'amber' : st === 'delivered' ? 'green' : 'info'}` }, RESTOCK_STATUS[st] || st)),
    h('div', { class: 'detail' }, (r.lines || []).map(lineText).join(' · ')),
    h('div', { class: 'small muted', style: 'margin-top:6px' }, [fair ? `For ${fair.name}, ${fmtDate(fair.start_date)}` : null, r.needed_by ? `needed by ${fmtDate(r.needed_by)}` : null].filter(Boolean).join(' · ')),
    r.address && st !== 'awaiting_address' ? h('div', { class: 'small', style: 'margin-top:6px' }, `Deliver to: ${addrText(r.address)} (confirmed by ${r.confirmed_by || '?'})`) : null,
    r.error ? h('div', { class: 'warn' }, r.error) : null,
    h('div', { class: 'row wrap', style: 'margin-top:10px' },
      st === 'awaiting_address' ? h('button', { class: 'btn sm primary', onclick: () => restockSheet(r) }, 'Confirm delivery address') : null,
      st === 'failed' ? h('button', { class: 'btn sm primary', onclick: async () => { if (await act(() => api(`/api/restocks/${r.id}/reopen`, 'POST', { by: myName() }))) restockSheet(S.restocks.find((x) => x.id === r.id)); } }, 'Fix and retry') : null,
      st === 'sent' ? h('button', { class: 'btn sm primary', onclick: () => deliveredSheet(r) }, 'Arrived') : null,
      st === 'sent' ? odooLink(r) : null,
      ['awaiting_address', 'failed'].includes(st) ? h('button', { class: 'btn sm ghost', onclick: () => { if (confirm('Cancel this restock?')) act(() => api(`/api/restocks/${r.id}/cancel`, 'POST', { by: myName() }), 'Restock cancelled'); } }, 'Not needed') : null));
}

function restockSheet(r) {
  if (!r) return;
  const van = S.loc[r.van_id], fair = S.fair[r.fair_id];
  const home = S.loc[van?.home_holder_id];
  const last = (S.restocks || []).filter((x) => x.van_id === r.van_id && x.address && x.id !== r.id).sort((a, b) => b.id - a.id)[0]?.address;
  const suggestions = [
    fair && (fair.address?.street || fair.city) ? ['Fair venue', { name: `Ahooga stand · ${fair.name}`, street: fair.address?.street || '', zip: fair.address?.zip || '', city: fair.city || '', country: fair.country || '', phone: '' }] : null,
    home?.address?.street ? [home.name, { ...home.address, country: home.address.country || home.country }] : null,
    last ? ['Last used', last] : null,
    ...(S.addresses || []).map((a) => [a.label || a.name || a.city, a]),
  ].filter(Boolean);
  const F = {};
  const field = (k, label, attrs = {}) => { F[k] = h('input', { class: 'in', autocomplete: 'off', ...attrs }); return h('div', null, h('label', { class: 'f' }, label), F[k]); };
  F.country = h('select', { class: 'in' }, h('option', { value: '' }, 'Country'), COUNTRIES.map((c) => h('option', { value: c }, c)));
  const fill = (a) => { for (const k of ['name', 'street', 'zip', 'city', 'phone']) F[k].value = a[k] || ''; F.country.value = a.country || ''; };
  const needed = h('input', { class: 'in', type: 'date', value: r.needed_by || '' });
  const closedHint = h('div', { class: 'small', style: 'color:var(--red)' });
  const checkClosed = () => { const c = closures(S).find((x) => needed.value >= x.from && needed.value <= x.to); closedHint.textContent = c ? `${c.label || 'Closed'} ${fmtDate(c.from)} to ${fmtDate(c.to)}: nothing ships then.` : ''; };
  needed.addEventListener('change', checkClosed);
  const note = h('input', { class: 'in', placeholder: 'e.g. Hall 4, stand B12. Call Daniel on arrival' });
  const ok = h('input', { type: 'checkbox' });
  const qtyInputs = (r.lines || []).map((l) => {
    const it = S.item[l.itemId];
    const inp = h('input', { class: 'in', type: 'number', inputmode: 'decimal', min: 0, value: l.odooQty, style: 'width:96px;text-align:right' });
    return { l, inp, el: h('div', { class: 'li' },
      h('div', { class: 'grow' }, h('div', { class: 'name' }, it?.name || l.itemId, ' ', l.lang ? h('span', { class: 'pill lang' }, l.lang) : null),
        h('div', { class: 'sub' }, `Need ~${fmtQ(it, l.qty)}${l.odooProductId ? '' : ' · no Odoo product set'}`)),
      inp, h('span', { class: 'small muted', style: 'width:58px' }, it?.odoo_unit || 'units')) };
  });
  const msg = h('div');
  const close = openSheet(`Restock ${van?.name}`,
    h('p', { class: 'muted', style: 'margin-top:0' }, `From BrainLog${fair ? ` for ${fair.name} (${fmtDate(fair.start_date)})` : ''}. Vans move, so confirm where it should be delivered every time.`),
    h('h3', null, 'Order (Odoo units)'), h('div', { class: 'list' }, qtyInputs.map((q) => q.el)),
    h('h3', { style: 'margin-top:18px' }, 'Delivery address'),
    suggestions.length ? h('div', { class: 'chips' }, suggestions.map(([label, a]) => h('button', { type: 'button', onclick: (e) => { fill(a); e.target.parentNode.querySelectorAll('button').forEach((b) => b.classList.remove('on')); e.target.classList.add('on'); } }, label))) : h('p', { class: 'small muted' }, 'Type the address where the van will be.'),
    field('name', 'Recipient / site', { placeholder: 'Ahooga stand · name on the parcel' }),
    field('street', 'Street and number'),
    h('div', { class: 'grid2' }, field('zip', 'Postcode'), field('city', 'City')),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Country'), F.country), field('phone', 'Phone on site', { type: 'tel' })),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Needed by'), needed, closedHint), h('div', null, h('label', { class: 'f' }, 'Delivery note'), note)),
    h('label', { class: 'check', style: 'margin-top:12px;align-items:flex-start' }, ok, h('span', null, 'I confirm the van will be at this address on the delivery date')),
    msg,
    h('div', { class: 'sticky-bottom', style: 'bottom:0' }, h('button', { class: 'btn primary block', style: 'min-height:56px', onclick: async (e) => {
      const address = { name: F.name.value.trim(), street: F.street.value.trim(), zip: F.zip.value.trim(), city: F.city.value.trim(), country: F.country.value, phone: F.phone.value.trim(), note: note.value.trim() };
      if (!address.street || !address.zip || !address.city || !address.country) return toast('Street, postcode, city and country are required', true);
      if (!ok.checked) return toast('Tick the box to confirm the address', true);
      if (!navigator.onLine) return toast('Needs signal: Odoo can only be reached online', true);
      e.target.disabled = true; e.target.textContent = 'Sending to Odoo…';
      try {
        const res = await api(`/api/restocks/${r.id}/confirm`, 'POST', { by: myName(), address, confirmed: true, neededBy: needed.value, lines: qtyInputs.map(({ l, inp }) => ({ ...l, odooQty: Number(inp.value) })) });
        if (res.ok) { toast(`Odoo transfer ${res.odoo?.name || ''} created`); buzz(); close(); }
        else { msg.replaceChildren(h('div', { class: 'warn' }, `Saved, but Odoo refused it: ${res.error}. Julia has been alerted; fix and retry from Restocks.`)); }
        await refresh();
      } catch (err) { toast(err.message, true); }
      e.target.disabled = false; e.target.textContent = 'Confirm address and create Odoo transfer';
    } }, 'Confirm address and create Odoo transfer')));
  if (suggestions.length === 1) fill(suggestions[0][1]);
  checkClosed();
}

function deliveredSheet(r) {
  const van = S.loc[r.van_id];
  const inputs = (r.lines || []).map((l) => {
    const it = S.item[l.itemId];
    const inp = h('input', { class: 'in', type: 'number', inputmode: 'decimal', min: 0, value: l.qty, style: 'width:96px;text-align:right' });
    return { l, inp, el: h('div', { class: 'li' }, h('div', { class: 'grow name' }, it?.name || l.itemId, ' ', l.lang ? h('span', { class: 'pill lang' }, l.lang) : null), inp, h('span', { class: 'small muted', style: 'width:48px' }, unitLabel(it, 2) || 'pcs')) };
  });
  const close = openSheet(`Delivered to ${van?.name}`,
    h('p', { class: 'muted', style: 'margin-top:0' }, 'What actually arrived? This adds it to the van.'),
    h('div', { class: 'list' }, inputs.map((x) => x.el)),
    h('button', { class: 'btn primary block', style: 'margin-top:14px', onclick: async () => {
      if (await act(() => api(`/api/restocks/${r.id}/delivered`, 'POST', { by: myName(), lines: inputs.map(({ l, inp }) => ({ itemId: l.itemId, lang: l.lang, qty: Number(inp.value) })) }), `Added to ${van?.name}`)) close();
    } }, 'Add to van'));
}

function restocksView() {
  const list = [...(S.restocks || [])].sort((a, b) => (OPEN_RESTOCK.indexOf(a.status) + 1 || 9) - (OPEN_RESTOCK.indexOf(b.status) + 1 || 9) || b.id - a.id);
  const open = list.filter((r) => OPEN_RESTOCK.includes(r.status));
  const done = list.filter((r) => !OPEN_RESTOCK.includes(r.status));
  return h('div', null,
    h('h1', null, 'Restocks'),
    h('p', { class: 'small muted' }, 'Items switched to auto-order are ordered from BrainLog when a van runs short before a fair, or when kit is missing or broken. Confirm the delivery address and the app sends a “Send to fair van” transfer to BrainLog in Odoo.'),
    S.config && !S.config.odooConnected ? h('div', { class: 'warn', style: 'margin-bottom:12px' }, 'Odoo is not connected yet: confirmed restocks will show an error until Odoo is set up under Settings → Connections.') : null,
    open.length ? open.map(restockCard) : h('div', { class: 'empty' }, 'No open restocks'),
    done.length ? [h('h2', null, 'Done'), done.slice(0, 15).map(restockCard)] : null);
}

// ============================================================ packing list editor (admin)
function packingView() {
  const vans = S.vans;
  const cellVal = (it, vanId) => {
    const ov = it.min_overrides || {};
    if (!Object.prototype.hasOwnProperty.call(ov, vanId)) return '';
    return ov[vanId] === null ? '✓' : String(ov[vanId]);
  };
  const parse = (v) => {
    v = String(v).trim().toLowerCase();
    if (v === '') return { reset: true };
    if (['✓', 'y', 'yes', 'v'].includes(v)) return { value: null };
    if (['-', '–', 'x', 'no', 'n/a', 'na'].includes(v)) return { value: 0 };
    const n = Number(v.replace(',', '.'));
    return Number.isNaN(n) || n < 0 ? { bad: true } : { value: n };
  };
  const save = async (it, patch, el) => {
    el.classList.add('saving');
    try {
      await api('/api/items', 'PUT', { id: it.id, ...patch });
      Object.assign(it, patch);
      S.item[it.id] = it;
      ALERTS = myScopeAlerts();
      el.classList.remove('saving'); el.classList.add('saved'); setTimeout(() => el.classList.remove('saved'), 900);
    } catch (e) { el.classList.remove('saving'); toast(e.message, true); }
  };
  const minCell = (it, vanId) => {
    const def = it.min_default;
    const inp = h('input', { class: 'cellin', value: cellVal(it, vanId), placeholder: def === null || def === undefined ? '·' : def === 0 ? '–' : String(def), 'aria-label': `${it.name} ${vanId ? S.loc[vanId].name : 'default'}`, inputmode: 'decimal' });
    const m = minFor(it, vanId);
    if (!m.needed) inp.classList.add('off');
    inp.addEventListener('change', () => {
      const p = parse(inp.value);
      if (p.bad) { toast('Use a number, 0 for not needed, ✓ for needed without minimum, or leave empty for the default', true); inp.value = cellVal(it, vanId); return; }
      const ov = { ...(it.min_overrides || {}) };
      if (p.reset) delete ov[vanId]; else ov[vanId] = p.value;
      inp.classList.toggle('off', p.value === 0 || (p.reset && it.min_default === 0));
      save(it, { min_overrides: ov }, inp);
    });
    return h('td', { class: 'num' }, inp);
  };
  const defCell = (it) => {
    const inp = h('input', { class: 'cellin def', value: it.min_default ?? '', placeholder: '·', inputmode: 'decimal', 'aria-label': `${it.name} default` });
    inp.addEventListener('change', () => {
      const v = inp.value.trim();
      const n = v === '' ? null : Number(v.replace(',', '.'));
      if (n !== null && (Number.isNaN(n) || n < 0)) { toast('Default must be a number or empty', true); inp.value = it.min_default ?? ''; return; }
      save(it, { min_default: n }, inp);
      render();
    });
    return h('td', { class: 'num' }, inp);
  };
  const allItems = activeItems(S);
  const items = allItems.filter((i) => matchQ(i, qOf('packing')));
  const noMin = allItems.filter((i) => i.type === 'consumable' && i.tracked && i.min_default == null && !Object.values(i.min_overrides || {}).some((v) => v > 0));
  return h('div', null,
    h('div', { class: 'row wrap' }, h('h1', { class: 'grow' }, 'Packing list'), editCatsChip(), editTypesChip(), h('button', { class: 'btn primary sm', onclick: () => itemSheet(null) }, '+ Add item')),
    h('div', { class: 'card', style: 'margin-bottom:12px' },
      h('div', { class: 'small' }, h('strong', null, 'How to fill it: '), 'Default applies to every van. In a van column: a number overrides it, ', h('strong', null, '0'), ' = not needed in that van, ', h('strong', null, '✓'), ' = needed without minimum, empty = use the default. For kit the number is how many must be packed; for consumables it is the minimum per fair (per language for brochures, catalogues and magazines). Changes save as you leave the cell.'),
      noMin.length ? h('div', { class: 'warn' }, `No minimum yet, so no alerts or restocks: ${noMin.map((i) => i.name).join(', ')}`) : null),
    searchBox('packing', `Search ${allItems.length} items`),
    !items.length ? noMatch('packing') : null,
    !items.length ? null : h('div', { class: 'tablewrap tall' }, h('table', { class: 't packing' },
      h('thead', null, h('tr', null, h('th', null, 'Item'), h('th', null, 'Type'), h('th', { class: 'num' }, 'Default'), vans.map((v) => h('th', { class: 'num van' }, v.name)), h('th', null, 'Contact'), h('th', null, 'Auto-order'))),
      h('tbody', null, CATEGORIES.map((c) => {
        const g = items.filter((i) => i.category === c.id);
        if (!g.length && qOf('packing')) return null;
        return [h('tr', { class: 'grp' }, h('td', { colspan: vans.length + 5 }, h('div', { class: 'row' }, h('span', { class: 'grow' }, c.name, pencil(categoriesSheet, 'Edit categories')),
          h('button', { class: 'btn sm ghost', style: 'min-height:28px;text-transform:none;letter-spacing:0', onclick: () => { ui.adminCat = c.id; itemSheet(null); } }, '+ Add')))),
          g.map((it) => h('tr', null,
            h('td', { class: 'click', onclick: () => itemSheet(it), title: 'Edit everything about this item' },
              h('div', { class: 'name namecell' }, thumb(it), it.name, it.by_language ? h('span', { class: 'pill' }, 'per language') : null, editItemBtn(it)),
              it.note ? h('div', { class: 'small muted', style: 'white-space:normal;max-width:340px' }, it.note) : null),
            h('td', null, it.tracked ? `${typeOf(it).name}${it.type !== 'kit' && it.unit !== 'pcs' ? ' · ' + it.unit : ''}` : 'Not tracked'),
            it.tracked ? defCell(it) : h('td'),
            vans.map((v) => (it.tracked ? minCell(it, v.id) : h('td'))),
            h('td', null, it.contact),
            h('td', null, autoOrderSwitch(it))))];
      })))),
    h('p', { class: 'small muted' }, 'Tap the pencil next to an item to edit its type, category, unit, weight, Odoo product or remove it. The pencil next to a category renames, adds or reorders categories.'));
}


// ============================================================ search (packing list, stock, van checklist, items)
// Matches every word typed against the item's name, note, category, type, contact and Odoo product IDs (accents ignored).
const fold = (x) => String(x ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function matchQ(it, q) {
  const words = fold(q).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const cat = CATEGORIES.find((c) => c.id === it.category)?.name;
  const hay = fold([it.name, it.note, cat, typeOf(it).name, it.contact, it.by_language ? 'per language ' + LANGS.join(' ') : '', ...Object.values(it.odoo_products || {})].join(' '));
  return words.every((w) => hay.includes(w));
}
// The search field keeps its focus and cursor while the page redraws under it
function searchBox(key, placeholder = 'Search items') {
  ui.q = ui.q || {};
  const inp = h('input', { class: 'in find', type: 'search', value: ui.q[key] || '', placeholder, 'data-search': key, autocomplete: 'off', spellcheck: false, 'aria-label': placeholder });
  let t;
  inp.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      ui.q[key] = inp.value;
      const pos = inp.selectionStart;
      render();
      const again = document.querySelector(`input[data-search="${key}"]`);
      if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { /* ignore */ } }
    }, 150);
  });
  inp.addEventListener('keydown', (e) => { if (e.key === 'Escape' && inp.value) { inp.value = ''; inp.dispatchEvent(new Event('input')); } });
  return h('div', { class: 'searchrow' }, inp);
}
const qOf = (key) => (ui.q || {})[key] || '';
const noMatch = (key) => h('div', { class: 'card', style: 'margin-top:12px' }, h('div', { class: 'name' }, `Nothing matches “${qOf(key)}”`),
  h('button', { class: 'btn sm', style: 'margin-top:8px', onclick: () => { ui.q[key] = ''; render(); } }, 'Clear search'));

// ============================================================ low stock overview (Julia)
function lowStockView() {
  const today = todayISO();
  const horizon = setting(S, 'horizon_days', 30);
  const holders = S.holders, vans = S.vans;
  const fairsIn = Object.fromEntries(vans.map((v) => [v.id, upcomingFairs(S, v.id, today).filter((f) => daysBetween(today, f.start_date) <= horizon)]));
  const rows = [];
  for (const it of activeItems(S).filter((i) => i.type === 'consumable' && i.tracked)) {
    for (const lang of it.by_language ? LANGS : ['']) {
      let need = 0, inVans = 0, belowMin = [];
      for (const v of vans) {
        const m = minFor(it, v.id);
        const fs = fairsIn[v.id].filter((f) => !lang || f.languages.includes(lang));
        const q = qtyAt(S, v.id, it.id, lang);
        if (!m.needed || !m.min) continue;
        if (fs.length) {
          need += fs.length * Math.max(m.min, Number(it.usage_per_fair) || 0);
          inVans += q;
          if (q < m.min) belowMin.push(v.id);
        }
      }
      const inHolders = holders.reduce((t, x) => t + qtyAt(S, x.id, it.id, lang), 0);
      const gap = Math.max(0, need - inVans - inHolders);
      const onOrder = vans.some((v) => S.restockIndex?.[`${v.id}|${it.id}|${lang}`]);
      const ordered = vans.some((v) => orderedInfo(S, v.id, it.id, lang));
      const status = gap > 0 ? 'red' : belowMin.length ? 'amber' : 'ok';
      if (need === 0 && !belowMin.length && !ui.lowAll) continue;
      rows.push({ it, lang, need, inVans, inHolders, gap, belowMin, onOrder, ordered, status: ordered && status === 'red' ? 'amber' : status });
    }
  }
  const order = { red: 0, amber: 1, ok: 2 };
  rows.sort((a, b) => order[a.status] - order[b.status] || a.it.sort - b.it.sort);
  const shown = ui.lowAll ? rows : rows.filter((r) => r.status !== 'ok');
  const checks = ALERTS.filter((a) => a.kind === 'stock_check');
  const tile = (n, label, cls) => h('div', { class: `card c3 tile-stat ${cls}` }, h('div', { class: 'big' }, String(n)), h('div', { class: 'small' }, label));
  return h('div', null,
    h('div', { class: 'row wrap' }, h('h1', { class: 'grow' }, 'Low stock'), exportButtons(['stock', 'alerts'])),
    h('p', { class: 'small muted', style: 'margin-top:-6px' }, `Needs are for every fair in the next ${horizon} days (one fair's use each, at least the van minimum). Gap = what holders and vans together can't cover: order it from the supplier.`),
    h('div', { class: 'dash', style: 'margin-bottom:14px' },
      tile(rows.filter((r) => r.status === 'red').length, 'to order from suppliers', 'red'),
      tile(rows.reduce((t, r) => t + r.belowMin.length, 0), 'van lines below minimum', 'amber'),
      tile(pendingRestocks().length, 'restocks waiting for an address', pendingRestocks().length ? 'amber' : ''),
      tile(checks.length, 'stock checks due', checks.length ? 'amber' : '')),
    h('div', { class: 'row wrap', style: 'margin-bottom:10px' },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!ui.lowAll, onchange: (e) => { ui.lowAll = e.target.checked; render(); } }), 'Show items that are fine too'),
      checks.length ? h('div', { class: 'row wrap grow', style: 'justify-content:flex-end' }, checks.map((a) => h('button', { class: 'btn sm', onclick: () => stockCheckSheet(a.key.split(':')[1]) }, a.title))) : null),
    shown.length ? h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', null, h('tr', null, h('th', null, 'Item'), holders.map((x) => h('th', { class: 'num' }, x.name)), vans.map((v) => h('th', { class: 'num van' }, v.name)),
        h('th', { class: 'num' }, `Need ${horizon}d`), h('th', { class: 'num' }, 'Gap'), h('th', null, 'Action'))),
      h('tbody', null, shown.map((r) => h('tr', null,
        h('td', null, h('span', { class: `dot-s ${r.status}` }), r.it.name, r.lang ? [' ', h('span', { class: 'pill lang' }, r.lang)] : null),
        holders.map((x) => { const q = qtyAt(S, x.id, r.it.id, r.lang); return h('td', { class: 'num click', style: q ? '' : 'color:var(--grey-3)', onclick: () => consSheet(x.id, r.it, r.lang) }, q ? fmtQ(r.it, q) : '·'); }),
        vans.map((v) => { const q = qtyAt(S, v.id, r.it.id, r.lang); const low = r.belowMin.includes(v.id); return h('td', { class: `num van click`, style: low ? 'color:var(--red)' : q ? '' : 'color:var(--grey-3)', onclick: () => consSheet(v.id, r.it, r.lang) }, q ? fmtQ(r.it, q) : low ? '0' : '·'); }),
        h('td', { class: 'num' }, r.need ? fmtQ(r.it, r.need) : '·'),
        h('td', { class: 'num', style: r.gap ? 'color:var(--red)' : '' }, r.gap ? fmtQ(r.it, r.gap) : '·'),
        h('td', { class: 'wrap small' }, r.gap && r.ordered ? 'Ordered' : r.gap ? `Order from supplier → ${r.it.contact}` : r.onOrder ? 'Restock open' : r.ordered ? 'Ordered' : r.belowMin.length ? `Load / ship to ${r.belowMin.map((id) => S.loc[id].name).join(', ')}` : 'OK')))))) : h('div', { class: 'empty' }, 'Nothing low for the fairs coming up. 👌'),
    autoOrderCard());
}

// ============================================================ stock per holder
function stockView() {
  const cols = [...S.holders, ...S.vans];
  const items = stockItems().filter((i) => (ui.stockCat === 'all' || i.category === ui.stockCat) && matchQ(i, qOf('stock')));
  const checkAge = (h_) => (h_.last_checked ? `${daysBetween(h_.last_checked.slice(0, 10), todayISO())}d ago` : 'never');
  const rows = [];
  for (const cat of CATEGORIES) {
    const g = items.filter((i) => i.category === cat.id);
    if (!g.length) continue;
    rows.push(h('tr', { class: 'grp' }, h('td', { colspan: cols.length + 1 }, cat.name)));
    for (const it of g) {
      for (const lang of it.by_language ? LANGS : ['']) {
        rows.push(h('tr', null,
          h('td', null, h('span', { class: 'namecell' }, thumb(it), it.name, lang ? h('span', { class: 'pill lang' }, lang) : null, typeOf(it).id !== 'consumable' ? h('span', { class: 'pill info' }, typeOf(it).name.toLowerCase()) : null, editItemBtn(it))),
          cols.map((c) => (it.type === 'kit' && c.kind === 'van' ? kitCell(c, it) : stockCell(c, it, lang)))));
      }
    }
  }
  return h('div', null,
    h('div', { class: 'row wrap' }, h('h1', { class: 'grow' }, 'Stock per location'),
      role() !== 'rep' ? h('button', { class: 'btn primary sm', onclick: () => { ui.adminCat = ui.stockCat; itemSheet(null); } }, '+ Add item') : null,
      exportButtons(['stock'])),
    h('div', { class: 'filters', role: 'group', 'aria-label': 'Category' }, [['all', 'All'], ...CATEGORIES.map((c) => [c.id, c.name])].map(([id, n]) => h('button', { class: ui.stockCat === id ? 'on' : '', onclick: () => { ui.stockCat = id; render(); } }, n)), editCatsChip()),
    searchBox('stock'),
    !items.length && qOf('stock') ? noMatch('stock') : null,
    !items.length && qOf('stock') ? null : h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', null, h('tr', null, h('th', null, 'Item'), cols.map((c) => h('th', { class: c.kind === 'van' ? 'van' : '' },
        c.name, h('br'), c.kind === 'holder' ? h('button', { class: 'btn sm', style: 'margin-top:4px;min-height:30px', onclick: () => stockCheckSheet(c.id) }, `Check · ${checkAge(c)}`) : h('span', { class: 'muted', style: 'text-transform:none' }, 'van'))))),
      h('tbody', null, rows))),
    h('p', { class: 'small muted' }, 'The full packing list for every location. Vans show what is there / the minimum for the next fair (red = short). Kit in vans shows its checklist status: tap to open the van. Tap a number to correct it.'));
}

// Everything on the packing list that is counted: consumables and kit
function stockItems() { return activeItems(S).filter((i) => i.tracked || i.type === 'kit'); }

function stockCell(c, it, lang) {
  const n = qtyAt(S, c.id, it.id, lang);
  const m = c.kind === 'van' ? minFor(it, c.id) : null;
  const fair = c.kind === 'van' ? nextFair(S, c.id) : null;
  const inFair = !lang || (fair?.languages || []).includes(lang);
  const min = m && m.needed && m.min && inFair ? Math.ceil(m.min * fairFactor(fair)) : null;
  const low = min && n < min;
  const notNeeded = c.kind === 'van' && m && !m.needed;
  const o = c.kind === 'van' && low ? orderedInfo(S, c.id, it.id, lang) : null;
  return h('td', { class: `num click ${c.kind === 'van' ? 'van' : ''}`, style: low && !o ? 'color:var(--red)' : n || min ? '' : 'color:var(--grey-3)',
    onclick: () => consSheet(c.id, it, lang), title: `${c.name}: ${it.name} ${lang}${o ? ' · ' + orderedText(o) : ''}` },
    notNeeded && !n ? '–' : n ? fmtQ(it, n) : min ? '0' : '·', min ? h('span', { class: 'muted', style: 'font-weight:400' }, ` / ${fmtQ(it, min)}`) : null,
    o ? h('div', { class: 'small', style: 'color:var(--amber);font-weight:700' }, 'ordered') : null);
}

const KIT_SHORT = { packed: ['✓', 'var(--green)'], ordered: ['Ordered', 'var(--amber)'], missing: ['Missing', 'var(--red)'], broken: ['Broken', 'var(--red)'], not_needed: ['–', 'var(--grey-3)'], not_packed: ['Not packed', 'var(--grey-4)'] };
function kitCell(van, it) {
  const m = minFor(it, van.id);
  const k = kitStatus(S, van.id, it.id);
  if (!m.needed && k.status !== 'packed') return h('td', { class: 'num van', style: 'color:var(--grey-3)' }, '–');
  const [label, color] = KIT_SHORT[k.status] || KIT_SHORT.not_packed;
  return h('td', { class: 'num click van', style: `color:${color};font-weight:700`, onclick: () => go(`#/van/${van.id}`), title: `${van.name}: ${it.name}` },
    label, m.min > 1 ? h('span', { class: 'muted', style: 'font-weight:400' }, ` ×${m.min}`) : null);
}

function stockCheckSheet(holderId) {
  const hold = S.loc[holderId];
  const inputs = [];
  const list = h('div', { class: 'list' }, stockItems().flatMap((it) =>
    (it.by_language ? LANGS : ['']).map((lang) => {
      const cur = qtyAt(S, holderId, it.id, lang);
      const inp = h('input', { class: 'in', type: 'number', inputmode: 'decimal', min: 0, value: cur, style: 'width:110px;text-align:right', 'aria-label': `${it.name} ${lang}` });
      inputs.push({ it, lang, inp });
      return h('div', { class: 'li', 'data-item': it.id }, h('div', { class: 'grow' }, h('div', { class: 'name' }, it.name, ' ', lang ? h('span', { class: 'pill lang' }, lang) : null), h('div', { class: 'sub' }, unitLabel(it, 2) || 'pcs')), inp);
    })));
  const find = h('input', { class: 'in find', type: 'search', placeholder: 'Search items', autocomplete: 'off' });
  find.addEventListener('input', () => { for (const row of list.children) row.style.display = matchQ(S.item[row.dataset.item], find.value) ? '' : 'none'; });
  const close = openSheet(`Stock check: ${hold.name}`,
    h('p', { class: 'muted' }, `Last checked: ${hold.last_checked ? fmtWhen(hold.last_checked) : 'never'}. Change only what differs, then save.`),
    h('div', { class: 'searchrow' }, find),
    list,
    h('div', { class: 'sticky-bottom', style: 'bottom:0' }, h('button', { class: 'btn primary block', onclick: async () => {
      const lines = inputs.map(({ it, lang, inp }) => ({ itemId: it.id, lang, qty: Number(inp.value) }));
      if (await act(() => api('/api/stockcheck', 'POST', { locationId: holderId, by: myName(), lines }), `${hold.name} checked`)) close();
    } }, 'Save stock check')));
}

// ============================================================ fairs
const COUNTRY_LANGS = { DE: ['DE'], AT: ['DE'], CH: ['DE'], BE: ['FR', 'NL'], NL: ['NL'], FR: ['FR'], UK: ['EN'], SE: ['EN'], LU: ['FR', 'DE'] };

function fairsView() {
  const today = todayISO();
  let list = S.fairs.filter((f) => (ui.fairsVan === 'all' || f.van_id === ui.fairsVan));
  if (ui.fairsFilter === 'upcoming') list = list.filter((f) => f.end_date >= today);
  if (ui.fairsFilter === 'past') list = list.filter((f) => f.end_date < today).reverse();
  const conflictIds = new Set(ALERTS.filter((a) => a.kind === 'conflict').flatMap((a) => a.key.split(':').slice(1)));
  return h('div', null,
    h('div', { class: 'row wrap' }, h('h1', { class: 'grow' }, 'Fairs'), exportButtons(['fairs']),
      h('button', { class: 'btn sm', onclick: syncTracker, title: 'Pull the latest fairs from the fair tracker' }, 'Sync with fair tracker'),
      h('button', { class: 'btn primary sm', onclick: () => fairSheet(null) }, '+ Add fair')),
    trackerLine(),
    h('div', { class: 'dash' }, S.vans.map((v) => {
      const f = nextFair(S, v.id);
      const short = vanShortList(ALERTS, v.id);
      return h('div', { class: 'card c4' }, h('div', { class: 'small muted' }, v.name),
        f ? [h('div', { class: 'name', style: 'margin-top:4px' }, f.name), h('div', { class: 'row wrap small muted', style: 'margin-top:4px' }, `${fmtRange(f)} · ${inDays(f.start_date)}`, ...langPills(f.languages)),
          h('div', { class: 'small', style: 'margin-top:8px' }, short.length ? h('a', { href: `#/van/${v.id}` }, `${short.length} thing(s) short`) : readyPill(f, short, false))]
          : h('div', { class: 'muted', style: 'margin-top:4px' }, 'No fair planned'));
    })),
    h('div', { class: 'filters', role: 'group', 'aria-label': 'Filter fairs', style: 'margin-top:14px' }, [['upcoming', 'Upcoming'], ['all', 'All'], ['past', 'Past']].map(([id, n]) => h('button', { class: ui.fairsFilter === id ? 'on' : '', onclick: () => { ui.fairsFilter = id; render(); } }, n)),
      h('span', { class: 'fsep' }), [['all', 'All vans'], ...S.vans.map((v) => [v.id, v.name])].map(([id, n]) => h('button', { class: ui.fairsVan === id ? 'on' : '', onclick: () => { ui.fairsVan = id; render(); } }, n))),
    h('div', { class: 'list', style: 'margin-top:10px' }, list.length ? list.map((f) => h('div', { class: 'li tap', onclick: () => fairSheet(f) },
      h('div', { style: 'width:74px;flex:none' }, h('div', { class: 'name' }, fmtDate(f.start_date, false)), h('div', { class: 'sub' }, f.end_date !== f.start_date ? `→ ${fmtDate(f.end_date, false)}` : '')),
      h('div', { class: 'grow' }, h('div', { class: 'name' }, f.name, f.status === 'cancelled' ? h('span', { class: 'pill info', style: 'margin-left:6px' }, 'Cancelled') : null),
        h('div', { class: 'row wrap sub', style: 'margin-top:4px' }, f.van_id ? locName(f.van_id) : 'No van · by car', captainOf(S, f) && f.van_id ? ` · ${captainOf(S, f).name}` : '', f.country ? ` · ${f.country}` : '', ...langPills(f.languages),
          fairFactor(f) !== 1 ? h('span', { class: 'pill y' }, `×${fairFactor(f)} material`) : null,
          conflictIds.has(f.id) ? h('span', { class: 'pill amber' }, 'Van double-booked') : null)))) : h('div', { class: 'empty' }, 'No fairs')));
}

function fairSheet(f) {
  const isNew = !f;
  const d = f ? { ...f, languages: [...f.languages] } : { name: '', start_date: todayISO(), end_date: '', city: '', country: 'DE', languages: ['DE'], van_id: S.vans[0].id, captain_id: null, material_factor: 1, status: 'planned', note: '' };
  let langsTouched = !isNew;
  const name = h('input', { class: 'in', value: d.name, placeholder: 'Fair name' });
  const start = h('input', { class: 'in', type: 'date', value: d.start_date });
  const end = h('input', { class: 'in', type: 'date', value: d.end_date || d.start_date });
  const city = h('input', { class: 'in', value: d.city || '', placeholder: 'City' });
  const street = h('input', { class: 'in', value: d.address?.street || '', placeholder: 'Venue street and number' });
  const zip = h('input', { class: 'in', value: d.address?.zip || '', placeholder: 'Postcode' });
  const note = h('textarea', { class: 'in', style: 'min-height:60px' }, d.note || '');
  const langBox = h('div');
  const drawLangs = () => langBox.replaceChildren(h('div', { class: 'chips' }, LANGS.map((l) => h('button', { type: 'button', class: d.languages.includes(l) ? 'on' : '', onclick: () => {
    langsTouched = true; d.languages = d.languages.includes(l) ? d.languages.filter((x) => x !== l) : [...d.languages, l]; drawLangs();
  } }, l))));
  drawLangs();
  const country = h('select', { class: 'in', onchange: (e) => { d.country = e.target.value; if (!langsTouched) { d.languages = [...(COUNTRY_LANGS[d.country] || ['EN'])]; drawLangs(); } } },
    ['DE', 'AT', 'CH', 'BE', 'NL', 'LU', 'FR', 'UK', 'SE'].map((c) => h('option', { value: c, selected: c === d.country }, c)));
  const van = h('select', { class: 'in' }, [...S.vans.map((v) => [v.id, v.name]), ['', 'No van (material by car)']].map(([v, n]) => h('option', { value: v, selected: v === (d.van_id || '') }, n)));
  const captain = h('select', { class: 'in' }, [['', 'Usual van responsible'], ...S.people.filter((p) => p.role !== 'admin' || p.van_id).map((p) => [p.id, p.name])].map(([v, n]) => h('option', { value: v, selected: v === (d.captain_id || '') }, n)));
  const factor = h('input', { class: 'in', type: 'number', min: 0.5, max: 5, step: 0.5, value: d.material_factor ?? 1 });
  const status = h('select', { class: 'in' }, ['planned', 'confirmed', 'cancelled'].map((s) => h('option', { value: s, selected: s === d.status }, s)));
  const close = openSheet(isNew ? 'Add fair' : 'Edit fair',
    h('label', { class: 'f' }, 'Name'), name,
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Start'), start), h('div', null, h('label', { class: 'f' }, 'End'), end)),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Country'), country), h('div', null, h('label', { class: 'f' }, 'City'), city)),
    h('label', { class: 'f' }, 'Venue address (suggested for restock deliveries)'), h('div', { class: 'grid2', style: 'grid-template-columns:2fr 1fr' }, street, zip),
    h('label', { class: 'f' }, 'Languages needed'), langBox,
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Van'), van), h('div', null, h('label', { class: 'f' }, 'Status'), status)),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Van responsible at this fair'), captain),
      h('div', null, h('label', { class: 'f' }, 'Material multiplier (long fair = 2)'), factor)),
    h('label', { class: 'f' }, 'Note'), note,
    h('div', { class: 'row', style: 'margin-top:16px' },
      isNew ? null : h('button', { class: 'btn', onclick: async () => { if (confirm(`Delete ${d.name}?`) && await act(() => api(`/api/fairs/${encodeURIComponent(d.id)}`, 'DELETE'), 'Fair deleted')) close(); } }, 'Delete'),
      h('button', { class: 'btn primary grow', onclick: async () => {
        if (!name.value.trim() || !start.value) return toast('Name and start date are required', true);
        if (!d.languages.length) return toast('Pick at least one language', true);
        const body = { id: d.id, name: name.value.trim(), start_date: start.value, end_date: end.value < start.value ? start.value : end.value, city: city.value, country: country.value, languages: d.languages, van_id: van.value || null, captain_id: captain.value || null, material_factor: Number(factor.value) || 1, status: status.value, note: note.value, address: { street: street.value.trim(), zip: zip.value.trim() } };
        if (await act(() => api('/api/fairs', 'PUT', body), 'Fair saved')) close();
      } }, 'Save')));
}

// ============================================================ dashboard (desktop)
function dashboardView() {
  const today = todayISO();
  const recentReports = S.reports.slice(0, 8);
  return h('div', null,
    h('div', { class: 'row wrap' }, h('h1', { class: 'grow' }, 'Dashboard'), h('span', { class: 'muted small' }, `Updated ${fmtWhen(S.serverTime)}`), h('button', { class: 'btn sm', onclick: () => refresh(false) }, 'Refresh')),
    h('div', { class: 'dash' },
      S.vans.map((v) => {
        const f = nextFair(S, v.id);
        const short = vanShortList(ALERTS, v.id);
        const kits = activeItems(S).filter((i) => i.type === 'kit' && minFor(i, v.id).needed);
        const packed = kits.filter((i) => ['packed', 'not_needed'].includes(kitStatus(S, v.id, i.id).status)).length;
        return h('div', { class: 'card c4 tap', onclick: () => go(`#/van/${v.id}`) },
          h('div', { class: 'row' }, h('h3', { class: 'grow', style: 'margin:0' }, v.name), h('span', { class: 'small muted' }, locName(v.home_holder_id))),
          f ? h('div', { style: 'margin-top:8px' }, h('div', { class: 'name' }, f.name), h('div', { class: 'row wrap small muted', style: 'margin-top:4px' }, `${fmtRange(f)} · ${inDays(f.start_date)}`, ...langPills(f.languages))) : h('div', { class: 'muted small', style: 'margin-top:8px' }, 'No fair planned'),
          vanGauge(v.id),
          h('div', { class: 'small muted', style: 'margin-top:4px' }, `Kit packed: ${packed}/${kits.length}`),
          vanWeight(S, v.id).payload ? weightBar(vanWeight(S, v.id)) : null,
          short.length ? h('div', { style: 'margin-top:10px' }, short.slice(0, 5).map((a) => h('div', { class: 'small', style: 'margin-top:4px' }, h('span', { style: `display:inline-block;height:8px;width:8px;border-radius:4px;margin-right:6px;background:var(--${a.severity === 'red' ? 'red' : 'yellow'})` }), a.title)),
            short.length > 5 ? h('div', { class: 'small muted', style: 'margin-top:4px' }, `+ ${short.length - 5} more`) : null) : f ? h('div', { style: 'margin-top:10px' }, readyPill(f, short, false)) : null);
      }),
      h('div', { class: 'card c8' }, h('div', { class: 'row' }, h('h3', { class: 'grow' }, `Open alerts (${ALERTS.length})`), h('a', { class: 'small', href: '#/alerts' }, 'All alerts')),
        ALERTS.length ? h('div', { class: 'list', style: 'margin-top:8px' }, groupAlerts(ALERTS).slice(0, 12).map((a) => h('div', { class: 'li tap', onclick: () => go(a.vanId ? `#/van/${a.vanId}` : '#/alerts') },
          sevPill(a.severity), h('div', { class: 'grow' }, h('div', { class: 'name' }, a.title), a.detail ? h('div', { class: 'sub' }, a.detail) : null),
          a.who ? h('span', { class: 'pill y' }, whoLabel(a.who)) : null))) : h('div', { class: 'empty' }, 'Nothing open')),
      h('div', { class: 'card c4' }, h('h3', null, 'Stock holders'),
        h('div', { class: 'list', style: 'margin-top:8px' }, S.holders.map((x) => {
          const age = x.last_checked ? daysBetween(x.last_checked.slice(0, 10), today) : null;
          const due = age === null || age >= setting(S, 'stock_check_days', 14);
          return h('div', { class: 'li' }, h('div', { class: 'grow' }, h('div', { class: 'name' }, x.name), h('div', { class: 'sub' }, age === null ? 'Never checked' : `Checked ${age}d ago`)),
            h('button', { class: `btn sm ${due ? 'primary' : 'ghost'}`, onclick: () => stockCheckSheet(x.id) }, due ? 'Check due' : 'Check'));
        })),
        h('a', { class: 'btn sm ghost block', href: '#/stock', style: 'margin-top:10px' }, 'Full stock table')),
      h('div', { class: 'card c6' }, h('h3', null, 'Latest after-fair reports'),
        recentReports.length ? h('div', { class: 'list', style: 'margin-top:8px' }, recentReports.map(reportLi)) : h('div', { class: 'empty' }, 'No reports yet')),
      h('div', { class: 'card c6' }, h('div', { class: 'row' }, h('h3', { class: 'grow' }, 'History'), h('a', { class: 'small', href: '#/history' }, 'Full log')),
        S.movements.length ? h('div', { class: 'list', style: 'margin-top:8px' }, S.movements.slice(0, 12).map((m) => h('div', { class: 'li' },
          h('div', { class: 'grow' }, h('div', { class: 'name' }, moveText(m)), h('div', { class: 'sub' }, `${fmtWhen(m.at)} · ${m.person || ''}${m.pending ? ' · waiting to sync' : ''}`))))) : h('div', { class: 'empty' }, 'No movements yet')),
      h('div', { class: 'card c12' }, h('h3', null, 'Export'), h('p', { class: 'small muted' }, '“Excel” uses semicolons, which Belgian and German Excel open directly.'),
        exportButtons(['stock', 'van_kit', 'movements', 'reports', 'alerts', 'fairs', 'items']))));
}

function reportLi(r) {
  const short = r.lines.filter((l) => l.ok === false).map((l) => `${S.item[l.itemId]?.name || l.itemId}${l.lang ? ' ' + l.lang : ''}`);
  return h('div', { class: 'li col' },
    h('div', { class: 'row' }, h('div', { class: 'name grow' }, `${locName(r.van_id)}${S.fair[r.fair_id] ? ' · ' + S.fair[r.fair_id].name : ''}`), h('span', { class: 'small muted' }, `${fmtWhen(r.at)} · ${r.person || ''}`)),
    short.length ? h('div', { class: 'small', style: 'margin-top:4px;color:var(--red)' }, `Below minimum: ${short.join(', ')}`) : h('div', { class: 'small', style: 'margin-top:4px;color:var(--green)' }, 'Minimums OK'),
    r.kit.length ? h('div', { class: 'small', style: 'margin-top:4px' }, `Kit: ${r.kit.map((k) => `${S.item[k.itemId]?.name || k.itemId} (${k.status})`).join(', ')}`) : null,
    r.note ? h('div', { class: 'note-text', style: 'margin-top:6px;background:var(--yellow-soft);padding:8px 10px;border-radius:8px' }, `“${r.note}”`) : null);
}

const MOVE_LABEL = { received: 'Received', loaded: 'Loaded', returned: 'Returned', swap_out: 'Swap out', swap_in: 'Swap in', adjust: 'Corrected', report: 'Report', kit: 'Kit' };
function moveText(m) {
  const it = S.item[m.item_id];
  const nm = `${it?.name || m.item_id}${m.lang ? ' ' + m.lang : ''}`;
  if (m.type === 'kit') return `${locName(m.to_id)}: ${nm} → ${(m.note || '').replace('_', ' ')}`;
  if (m.type === 'adjust' || m.type === 'report') return `${MOVE_LABEL[m.type]} ${nm} at ${locName(m.to_id)} (${m.qty > 0 ? '+' : ''}${m.qty})`;
  return `${MOVE_LABEL[m.type] || m.type} ${it ? fmtQ(it, m.qty) : m.qty} ${nm}: ${locName(m.from_id)} → ${locName(m.to_id)}`;
}

// ============================================================ history
function historyView() {
  const q = ui.histQ.toLowerCase();
  const list = S.movements.filter((m) => (ui.histType === 'all' || m.type.startsWith(ui.histType)) &&
    (ui.histLoc === 'all' || m.from_id === ui.histLoc || m.to_id === ui.histLoc) &&
    (!q || (S.item[m.item_id]?.name || '').toLowerCase().includes(q) || (m.person || '').toLowerCase().includes(q) || (m.note || '').toLowerCase().includes(q)));
  const search = h('input', { class: 'in', placeholder: 'Search item, person or note', value: ui.histQ });
  search.addEventListener('change', () => { ui.histQ = search.value; render(); });
  return h('div', null,
    h('div', { class: 'row wrap' }, h('h1', { class: 'grow' }, 'History'), exportButtons(['movements', 'reports'])),
    h('div', { class: 'grid2', style: 'grid-template-columns:1fr 1fr 2fr' },
      h('select', { class: 'in', onchange: (e) => { ui.histType = e.target.value; render(); } }, [['all', 'All types'], ...Object.entries(MOVE_LABEL).filter(([k]) => k !== 'swap_in').map(([k, v]) => [k === 'swap_out' ? 'swap' : k, k === 'swap_out' ? 'Language swap' : v])].map(([v, n]) => h('option', { value: v, selected: ui.histType === v }, n))),
      h('select', { class: 'in', onchange: (e) => { ui.histLoc = e.target.value; render(); } }, [['all', 'All locations'], ...S.locations.map((l) => [l.id, l.name])].map(([v, n]) => h('option', { value: v, selected: ui.histLoc === v }, n))),
      search),
    h('p', { class: 'small muted' }, `Showing ${list.length} of the latest ${S.movements.length} movements. Export for the full log.`),
    h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', null, h('tr', null, ['When', 'Type', 'Item', 'Qty', 'From', 'To', 'Fair', 'By', 'Note'].map((c) => h('th', null, c)))),
      h('tbody', null, list.map((m) => h('tr', null,
        h('td', null, fmtWhen(m.at)), h('td', null, MOVE_LABEL[m.type] || m.type),
        h('td', null, S.item[m.item_id]?.name || m.item_id, m.lang ? [' ', h('span', { class: 'pill lang' }, m.lang)] : null),
        h('td', { class: 'num' }, m.type === 'kit' ? '' : m.qty), h('td', null, m.from_id ? locName(m.from_id) : m.type === 'received' ? 'Supplier' : ''), h('td', null, m.to_id ? locName(m.to_id) : ''),
        h('td', null, S.fair[m.fair_id]?.name || ''), h('td', null, m.person || ''), h('td', { class: 'wrap' }, m.note || '')))))));
}

// ============================================================ inbox
function inboxView() {
  const list = S.notifications;
  const hasUnread = list.some((n) => !n.read_by.includes(me));
  if (hasUnread) setTimeout(() => api('/api/notifications/read', 'POST', { by: me }).then(() => refresh()).catch(() => {}), 1500);
  return h('div', null, h('h1', null, 'Inbox'),
    h('p', { class: 'small muted' }, person().notify ? 'You get these by email too, if email is set up.' : 'Reports, new alerts, reminders and weekly digests.'),
    list.length ? list.map((n) => h('div', { class: 'card', style: n.read_by.includes(me) ? '' : 'border-color:var(--navy);box-shadow:inset 3px 0 0 var(--navy)' },
      h('div', { class: 'row' }, h('span', { class: `pill ${n.kind === 'alert' ? 'red' : n.kind === 'report' ? 'y' : 'info'}` }, n.kind), h('div', { class: 'name grow' }, n.title), h('span', { class: 'small muted' }, fmtWhen(n.at))),
      n.body ? h('div', { class: 'note-text', style: 'margin-top:8px' }, n.body) : null)) : h('div', { class: 'empty' }, 'Nothing yet'));
}

// ============================================================ exports
function exportButtons(tables) {
  const names = { stock: 'Stock', van_kit: 'Van kit', movements: 'Movements', reports: 'Reports', alerts: 'Alerts', fairs: 'Fairs', items: 'Items' };
  const dl = async (t, semi) => {
    try {
      const res = await fetch(`/api/export/${t}${semi ? '?sep=semicolon' : ''}`, { headers: authHeader() });
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const a = h('a', { href: URL.createObjectURL(blob), download: `ahooga-${t}-${todayISO()}.csv` });
      document.body.append(a); a.click(); a.remove();
    } catch (e) { toast(e.message, true); }
  };
  return h('div', { class: 'row wrap' }, tables.map((t) => h('div', { class: 'row', style: 'gap:4px' },
    h('button', { class: 'btn sm ghost', onclick: () => dl(t, true), title: 'Excel (semicolon CSV)' }, icon('down'), `${names[t]} · Excel`),
    h('button', { class: 'btn sm ghost', onclick: () => dl(t, false) }, 'CSV'))));
}

// ============================================================ admin
function adminView() {
  const tabs = [['items', 'Items'], ['locations', 'Vans & holders'], ['addresses', 'Addresses'], ['people', 'People'], ['settings', 'Settings']].filter(([id]) => role() === 'admin' || ['items', 'locations', 'addresses'].includes(id));
  if (!tabs.some(([id]) => id === ui.adminTab)) ui.adminTab = tabs[0][0];
  const body = { items: adminItems, locations: adminLocations, addresses: adminAddresses, people: adminPeople, settings: adminSettings }[ui.adminTab]();
  return h('div', null, h('h1', null, 'Admin'),
    h('nav', { class: 'tabs', 'aria-label': 'Admin sections' }, tabs.map(([id, n]) => h('button', { class: ui.adminTab === id ? 'on' : '', 'aria-current': ui.adminTab === id ? 'page' : null, onclick: () => { ui.adminTab = id; render(); } }, n))), body);
}

function minText(it) {
  const base = it.min_default === null ? 'no min' : it.min_default === 0 ? 'not needed' : `${it.type === 'kit' ? '×' : 'min '}${fmtQ(it, it.min_default)}`;
  const ov = Object.entries(it.min_overrides || {}).map(([v, n]) => `${S.loc[v]?.name || v}: ${n === null ? 'needed' : n === 0 ? 'not needed' : n}`);
  return [base, ...ov].join(' · ');
}

function adminItems() {
  const items = S.items.filter((i) => (ui.showArchived || !i.archived) && (ui.adminCat === 'all' || i.category === ui.adminCat) && matchQ(i, qOf('items')));
  return h('div', null,
    h('div', { class: 'row wrap' },
      h('div', { class: 'filters grow', role: 'group', 'aria-label': 'Category' }, [['all', 'All'], ...CATEGORIES.map((c) => [c.id, c.name])].map(([id, n]) => h('button', { class: ui.adminCat === id ? 'on' : '', onclick: () => { ui.adminCat = id; render(); } }, n)), editCatsChip(), editTypesChip()),
      h('button', { class: 'btn primary sm', onclick: () => itemSheet(null) }, '+ Add item')),
    searchBox('items'),
    !items.length && qOf('items') ? noMatch('items') : null,
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: ui.showArchived, onchange: (e) => { ui.showArchived = e.target.checked; render(); } }), 'Show removed items'),
    CATEGORIES.filter((c) => ui.adminCat === 'all' || c.id === ui.adminCat).map((c) => {
      const g = items.filter((i) => i.category === c.id);
      return g.length ? [h('h2', null, c.name), h('div', { class: 'list' }, g.map((it) => h('div', { class: 'li tap', onclick: () => itemSheet(it) },
        thumb(it), h('div', { class: 'grow' }, h('div', { class: 'name' }, it.name, it.auto_order ? h('span', { class: 'pill y', style: 'margin-left:6px' }, 'Odoo restock') : null, it.archived ? h('span', { class: 'pill info', style: 'margin-left:6px' }, 'Removed') : null),
          h('div', { class: 'sub' }, [typeOf(it).name, it.by_language ? 'per language' : null, it.tracked ? minText(it) : 'not tracked', `${it.weight_kg || 0} kg/${it.unit === 'box' ? 'box' : 'pc'}`, `→ ${it.contact}`].filter(Boolean).join(' · '))),
        editItemBtn(it))))] : null;
    }));
}

function itemSheet(it) {
  const isNew = !it;
  const d = it ? { ...it, min_overrides: { ...it.min_overrides } } : { name: '', category: CATEGORIES.some((c) => c.id === ui.adminCat) ? ui.adminCat : CATEGORIES.find((c) => c.id === 'marketing')?.id || CATEGORIES[0].id, type: 'consumable', contact: 'Julia', by_language: false, unit: 'pcs', box_size: null, min_default: null, min_overrides: {}, usage_per_fair: null, weight_kg: 0, tracked: true, note: '', archived: false, sort: S.items.length + 1 };
  const name = h('input', { class: 'in', value: d.name, placeholder: 'Item name' });
  const warn = h('div', { class: 'warn', style: 'display:none' }, MERCH_NOTE + ' Caps, t-shirts and sweaters are not fair material.');
  const checkMerch = () => (warn.style.display = isMerch(name.value) ? 'block' : 'none');
  name.addEventListener('input', checkMerch);
  const sel = (val, opts) => h('select', { class: 'in' }, opts.map(([v, n]) => h('option', { value: v, selected: String(v) === String(val) }, n)));
  const cat = sel(d.category, CATEGORIES.map((c) => [c.id, c.name]));
  const type = sel(d.kind || d.type, ITEM_TYPES.map((t) => [t.id, `${t.name} (${t.base === 'kit' ? 'present / missing / broken' : 'quantity'})`]));
  const contact = sel(d.contact, Object.entries(CONTACTS));
  const unit = sel(d.unit, [['pcs', 'Pieces'], ['box', 'Boxes'], ['pack', 'Packs'], ['roll', 'Rolls'], ['tray', 'Trays']]);
  const num = (v, ph = '') => h('input', { class: 'in', type: 'number', inputmode: 'decimal', min: 0, step: 'any', value: v ?? '', placeholder: ph });
  const boxSize = num(d.box_size, 'e.g. 100');
  const minDef = num(d.min_default, 'blank = no minimum yet');
  const usage = num(d.usage_per_fair);
  const weight = num(d.weight_kg);
  const byLang = h('input', { type: 'checkbox', checked: d.by_language });
  const tracked = h('input', { type: 'checkbox', checked: d.tracked });
  const note = h('textarea', { class: 'in', style: 'min-height:60px' }, d.note || '');
  const autoOrder = h('input', { type: 'checkbox', checked: !!d.auto_order });
  const factor = num(d.odoo_factor ?? 1);
  const pack = num(d.odoo_pack ?? 1);
  const odooUnit = h('input', { class: 'in', value: d.odoo_unit || '', placeholder: 'units' });
  const prodInputs = {};
  const odooBox = h('div');
  const drawProducts = () => {
    const keys = byLang.checked ? LANGS : [''];
    odooBox.replaceChildren(h('div', { class: 'grid2', style: `grid-template-columns:repeat(${keys.length},minmax(0,1fr))` }, keys.map((k) => {
      prodInputs[k] = prodInputs[k] || num((d.odoo_products || {})[k] ?? '', 'id');
      return h('div', null, h('label', { class: 'f' }, `Odoo product ID${k ? ' ' + k : ''}`), prodInputs[k]);
    })));
  };
  drawProducts();
  byLang.addEventListener('change', drawProducts);
  const ovRows = S.vans.map((v) => {
    const has = Object.prototype.hasOwnProperty.call(d.min_overrides, v.id);
    const val = d.min_overrides[v.id];
    const mode = !has ? 'default' : val === 0 ? 'none' : val === null ? 'nomin' : 'custom';
    const m = sel(mode, [['default', 'Use default'], ['none', 'Not needed in this van'], ['nomin', 'Needed, no minimum'], ['custom', 'Custom']]);
    const n = num(mode === 'custom' ? val : '', 'qty');
    n.style.display = mode === 'custom' ? '' : 'none';
    m.addEventListener('change', () => (n.style.display = m.value === 'custom' ? '' : 'none'));
    return { v, m, n, el: h('div', { class: 'grid2', style: 'margin-top:8px;align-items:center' }, h('div', null, h('div', { class: 'small', style: 'font-weight:700' }, v.name), m), h('div', { style: 'padding-top:18px' }, n)) };
  });
  const val = (inp) => (inp.value === '' ? null : Number(inp.value));
  const close = openSheet(isNew ? 'Add item' : 'Edit item',
    h('label', { class: 'f' }, 'Name (add the language tag in the name only if it is not tracked per language)'), name, warn,
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Category'), cat), h('div', null, h('div', { class: 'row' }, h('label', { class: 'f grow' }, 'Type'), h('button', { class: 'linkbtn small', onclick: () => typesSheet(() => itemSheet(it ? S.item[it.id] || it : null)) }, '✎ Edit types')), type)),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Who to contact'), contact), h('div', null, h('label', { class: 'f' }, 'Unit'), unit)),
    h('label', { class: 'check' }, byLang, 'Tracked per language (EN / DE / FR / NL)'),
    h('label', { class: 'check' }, tracked, 'Tracked in stock'),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Minimum per fair per van (kit: qty required)'), minDef), h('div', null, h('label', { class: 'f' }, 'Pieces per box'), boxSize)),
    h('label', { class: 'f' }, 'Per van'), ovRows.map((r) => r.el),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Typical use per fair'), usage), h('div', null, h('label', { class: 'f' }, 'Weight per unit (kg)'), weight)),
    h('label', { class: 'f' }, 'Note'), note,
    h('h3', { style: 'margin-top:20px' }, 'Odoo restock'),
    h('label', { class: 'check' }, autoOrder, 'Order from BrainLog automatically when a van runs short (needs address confirmation)'),
    odooBox,
    h('div', { class: 'grid2', style: 'grid-template-columns:1fr 1fr 1fr' },
      h('div', null, h('label', { class: 'f' }, 'Odoo units per app unit'), factor),
      h('div', null, h('label', { class: 'f' }, 'Round up to'), pack),
      h('div', null, h('label', { class: 'f' }, 'Odoo unit name'), odooUnit)),
    h('p', { class: 'small muted' }, 'Example: beers are counted per can here and sold per 6-pack in Odoo, so 1 can = 0.1667.'),
    h('div', { class: 'row', style: 'margin-top:16px' },
      isNew ? null : h('button', { class: 'btn', onclick: async () => {
        if (d.archived) { if (await act(() => api('/api/items', 'PUT', { id: d.id, archived: 0 }), 'Item restored')) close(); }
        else if (confirm(`Remove “${d.name}” from all checklists? History is kept.`) && await act(() => api(`/api/items/${encodeURIComponent(d.id)}`, 'DELETE'), 'Item removed')) close();
      } }, d.archived ? 'Restore' : 'Remove'),
      h('button', { class: 'btn primary grow', onclick: async () => {
        if (!name.value.trim()) return toast('Name is required', true);
        if (isMerch(name.value)) { checkMerch(); return toast(MERCH_NOTE, true); }
        const overrides = {};
        for (const r of ovRows) {
          if (r.m.value === 'none') overrides[r.v.id] = 0;
          else if (r.m.value === 'nomin') overrides[r.v.id] = null;
          else if (r.m.value === 'custom' && r.n.value !== '') overrides[r.v.id] = Number(r.n.value);
        }
        const body = { id: d.id, name: name.value.trim(), category: cat.value, type: ITEM_TYPES.find((t) => t.id === type.value)?.base || 'consumable', kind: type.value, contact: contact.value, by_language: byLang.checked, unit: unit.value,
          box_size: val(boxSize), min_default: val(minDef), min_overrides: overrides, usage_per_fair: val(usage), weight_kg: val(weight) || 0, tracked: tracked.checked, note: note.value, sort: d.sort,
          auto_order: autoOrder.checked, odoo_factor: val(factor) || 1, odoo_pack: val(pack) || 1, odoo_unit: odooUnit.value.trim() || null,
          odoo_products: Object.fromEntries((byLang.checked ? LANGS : ['']).filter((k) => prodInputs[k]?.value).map((k) => [k, Number(prodInputs[k].value)])) };
        if (await act(() => api('/api/items', 'PUT', body), 'Item saved')) close();
      } }, 'Save')));
  checkMerch();
}

function adminLocations() {
  const holderOpts = [['', 'None'], ...S.holders.map((x) => [x.id, x.name])];
  return h('div', null,
    h('h2', null, 'Vans'),
    S.vans.map((v) => {
      const home = h('select', { class: 'in' }, holderOpts.map(([id, n]) => h('option', { value: id, selected: id === (v.home_holder_id || '') }, n)));
      const payload = h('input', { class: 'in', type: 'number', min: 0, value: v.payload_kg ?? '', placeholder: 'blank = no warning' });
      const bikes = h('input', { class: 'in', type: 'number', min: 0, value: v.bikes ?? 0 });
      const name = h('input', { class: 'in', value: v.name });
      const odooLoc = h('input', { class: 'in', type: 'number', min: 0, value: v.odoo_location_id ?? '', placeholder: 'stock.location id' });
      return h('div', { class: 'card' },
        h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Name'), name), h('div', null, h('label', { class: 'f' }, 'Home holder'), home)),
        h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Payload limit (kg)'), payload), h('div', null, h('label', { class: 'f' }, `Bikes on board (~${setting(S, 'bike_weight_kg', 20)} kg each)`), bikes)),
        h('label', { class: 'f' }, 'Odoo location for restock transfers'), odooLoc,
        h('div', { class: 'row', style: 'margin-top:12px' }, h('span', { class: 'grow small muted' }, `Estimated load now: ~${vanWeight(S, v.id).kg} kg`),
          h('button', { class: 'btn primary sm', onclick: () => act(() => api('/api/locations', 'PUT', { id: v.id, name: name.value, home_holder_id: home.value || null, payload_kg: payload.value === '' ? null : Number(payload.value), bikes: Number(bikes.value) || 0, odoo_location_id: odooLoc.value === '' ? null : Number(odooLoc.value) }), `${name.value} saved`) }, 'Save')));
    }),
    h('h2', null, 'Stock holders'),
    h('div', { class: 'list' }, [...S.holders, ...S.locations.filter((l) => l.kind === 'destination')].map((x) => {
      const name = h('input', { class: 'in', value: x.name, style: 'max-width:260px' });
      return h('div', { class: 'li' }, h('div', { class: 'grow' }, name, h('div', { class: 'sub' }, [x.kind === 'destination' ? 'Return destination only' : `Last stock check: ${x.last_checked ? fmtWhen(x.last_checked) : 'never'}`, addrText(x.address) || 'no address'].join(' · '))),
        h('button', { class: 'btn sm ghost', onclick: () => addressSheet(x) }, 'Address'),
        h('button', { class: 'btn sm', onclick: () => act(() => api('/api/locations', 'PUT', { id: x.id, name: name.value }), 'Saved') }, 'Save'));
    })),
    h('button', { class: 'btn sm', style: 'margin-top:10px', onclick: () => {
      const n = prompt('Name of the new stock holder');
      if (n) act(() => api('/api/locations', 'PUT', { id: n.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name: n, kind: 'holder', sort: 9 }), 'Holder added');
    } }, '+ Add holder'));
}

function addressSheet(x) {
  const a = x.address || {};
  const f = (k, label, v) => { const i = h('input', { class: 'in', value: v ?? a[k] ?? '' }); return [i, h('div', null, h('label', { class: 'f' }, label), i)]; };
  const [nm, nmEl] = f('name', 'Recipient', a.name || x.name), [st, stEl] = f('street', 'Street and number'), [zp, zpEl] = f('zip', 'Postcode'), [ct, ctEl] = f('city', 'City'), [ph, phEl] = f('phone', 'Phone');
  const co = h('select', { class: 'in' }, COUNTRIES.map((c) => h('option', { value: c, selected: c === (a.country || x.country) }, c)));
  const close = openSheet(`${x.name}: address`, h('p', { class: 'muted', style: 'margin-top:0' }, 'Offered as a suggestion when a restock for its van is confirmed.'),
    nmEl, stEl, h('div', { class: 'grid2' }, zpEl, ctEl), h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Country'), co), phEl),
    h('button', { class: 'btn primary block', style: 'margin-top:14px', onclick: async () => {
      if (await act(() => api('/api/locations', 'PUT', { id: x.id, address: { name: nm.value.trim(), street: st.value.trim(), zip: zp.value.trim(), city: ct.value.trim(), country: co.value, phone: ph.value.trim() } }), 'Address saved')) close();
    } }, 'Save address'));
}

function adminPeople() {
  return h('div', null,
    h('p', { class: 'small muted' }, 'Each person opens the app from their own link and lands in their view: van responsibles only see their van. Treat a link like a key: send it only to that person. Lost phone, forwarded link or someone locked out? “New link” switches the old one off and gives you a fresh one to send. People with “Notify” and an email get reports, alerts and the digest by email.'),
    h('div', { class: 'list' }, S.people.map((p) => h('div', { class: 'li tap', onclick: () => personSheet(p) },
      h('div', { class: 'grow' }, h('div', { class: 'name' }, p.name, p.notify ? h('span', { class: 'pill y', style: 'margin-left:6px' }, 'Notify') : null),
        h('div', { class: 'sub' }, [ROLE_LABEL[p.role] || p.role, p.location_id ? locName(p.location_id) : null, p.van_id ? locName(p.van_id) : null, p.email].filter(Boolean).join(' · '))),
      h('div', { class: 'row', style: 'gap:6px;flex:none' },
        h('button', { class: 'btn sm', onclick: (e) => { e.stopPropagation(); copyLink(p, false); } }, p.has_link ? 'Copy link' : 'Create link'),
        p.has_link ? h('button', { class: 'btn sm ghost', title: 'Switches the old link off and makes a new one', onclick: (e) => {
          e.stopPropagation();
          if (confirm(`Make a new link for ${p.name}? Their old link stops working straight away, on every phone.`)) copyLink(p, true);
        } }, 'New link') : null),
      h('span', { class: 'muted' }, '›')))),
    h('div', { class: 'row wrap', style: 'margin-top:10px' },
      h('button', { class: 'btn sm', onclick: () => personSheet(null) }, '+ Add person'),
      h('button', { class: 'btn sm', onclick: pasteEmailsSheet }, 'Paste emails')));
}

// Paste "Name email" lines (from Outlook, a sheet, anywhere): matched to people by first name
function pasteEmailsSheet() {
  const box = h('textarea', { class: 'in', rows: 8, placeholder: 'Daniel Schaefer <daniel@ahooga.bike>\nJulia, julia@ahooga.bike\n…' });
  const preview = h('div', { class: 'small', style: 'margin-top:8px' });
  const parse = () => box.value.split('\n').map((line) => {
    const email = (line.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/) || [])[0];
    if (!email) return null;
    const words = line.replace(email, ' ').toLowerCase().split(/[^a-zà-ÿ]+/).filter(Boolean);
    const local = email.toLowerCase().split('@')[0].split(/[._-]/)[0];
    const p = S.people.find((x) => { const f = x.name.toLowerCase().split(/\s+/)[0]; return words.includes(f) || local === f; });
    return p ? { p, email } : { email };
  }).filter(Boolean);
  const draw = () => { const r = parse(); preview.replaceChildren(...r.map((x) => h('div', null, x.p ? `✓ ${x.p.name} → ${x.email}` : `✗ ${x.email}: no matching person`))); };
  box.addEventListener('input', draw);
  const close = openSheet('Paste emails',
    h('p', { class: 'muted', style: 'margin-top:0' }, 'One person per line, name and email in any format. Each line is matched to a person by first name.'),
    box, preview,
    h('button', { class: 'btn primary block', style: 'margin-top:14px', onclick: async () => {
      const r = parse().filter((x) => x.p);
      if (!r.length) return toast('No matching people found', true);
      if (await act(async () => { for (const { p, email } of r) await api('/api/people', 'PUT', { id: p.id, email }); }, `${r.length} email${r.length > 1 ? 's' : ''} saved`)) close();
    } }, 'Save emails'));
}

function personSheet(p) {
  const isNew = !p;
  const d = p || { name: '', role: 'rep', location_id: null, van_id: null, email: '', notify: false, sort: S.people.length + 1 };
  const name = h('input', { class: 'in', value: d.name });
  const roleSel = h('select', { class: 'in' }, [['rep', 'Van responsible / rep (own van only)'], ['ops', 'Sales ops (all vans, stock, fairs)'], ['admin', 'Admin (everything)']].map(([v, n]) => h('option', { value: v, selected: v === d.role }, n)));
  const loc = h('select', { class: 'in' }, [['', 'None'], ...S.holders.map((x) => [x.id, x.name])].map(([v, n]) => h('option', { value: v, selected: v === (d.location_id || '') }, n)));
  const van = h('select', { class: 'in' }, [['', 'None'], ...S.vans.map((x) => [x.id, x.name])].map(([v, n]) => h('option', { value: v, selected: v === (d.van_id || '') }, n)));
  const email = h('input', { class: 'in', type: 'email', value: d.email || '', placeholder: 'name@ahooga.bike' });
  const notify = h('input', { type: 'checkbox', checked: d.notify });
  const close = openSheet(isNew ? 'Add person' : d.name,
    h('label', { class: 'f' }, 'Name'), name,
    h('label', { class: 'f' }, 'Access'), roleSel,
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Holds stock at'), loc), h('div', null, h('label', { class: 'f' }, 'Drives van'), van)),
    h('label', { class: 'f' }, 'Email'), email,
    h('label', { class: 'check' }, notify, 'Notify on reports, alerts and weekly digest'),
    isNew ? h('p', { class: 'small muted' }, 'Save first, then create their link.') : h('div', { class: 'card', style: 'margin-top:12px' },
      h('div', { class: 'row' }, h('div', { class: 'name grow' }, 'Personal link'), h('span', { class: `pill ${d.has_link ? 'green' : 'amber'}` }, d.has_link ? 'Active' : 'Not created yet')),
      h('p', { class: 'small muted' }, `Opens the app straight into ${d.name}'s view on any phone. A new link switches the old one off everywhere.`),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn sm primary', onclick: () => copyLink(d, false) }, d.has_link ? 'Copy link' : 'Create link'),
        d.has_link ? h('button', { class: 'btn sm', onclick: () => { if (confirm(`Make a new link for ${d.name}? The current one stops working.`)) copyLink(d, true); } }, 'New link') : null)),
    h('div', { class: 'row', style: 'margin-top:16px' },
      isNew ? null : h('button', { class: 'btn', onclick: async () => { if (confirm(`Remove ${d.name}?`) && await act(() => api(`/api/people/${d.id}`, 'DELETE'), 'Removed')) close(); } }, 'Remove'),
      h('button', { class: 'btn primary grow', onclick: async () => {
        if (!name.value.trim()) return toast('Name is required', true);
        const id = d.id || name.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
        if (await act(() => api('/api/people', 'PUT', { id, name: name.value.trim(), role: roleSel.value, location_id: loc.value || null, van_id: van.value || null, email: email.value.trim() || null, notify: notify.checked, sort: d.sort }), 'Saved')) close();
      } }, 'Save')));
}

async function copyLink(p, regenerate) {
  try {
    const { key } = await api('/api/people/link', 'POST', { id: p.id, regenerate });
    const url = `${location.origin}/?k=${encodeURIComponent(key)}`;
    let copied = false;
    try { await navigator.clipboard.writeText(url); copied = true; } catch { /* clipboard blocked: show it */ }
    const field = h('input', { class: 'in', value: url, readonly: true, onfocus: (e) => e.target.select() });
    const subject = encodeURIComponent('Your Ahooga Fair Vans link');
    const bodyTxt = encodeURIComponent(`Hi ${p.name},\n\nThis is your personal link to the Ahooga Fair Vans app. Open it on your phone and add it to your home screen:\n${url}\n\nDon't forward it: it logs in as you.`);
    openSheet(`${p.name}'s link`,
      h('p', { class: 'muted', style: 'margin-top:0' }, copied ? 'Copied. Send it only to them.' : 'Copy it and send it only to them.'),
      field,
      h('div', { class: 'row wrap', style: 'margin-top:12px' },
        p.email ? h('a', { class: 'btn sm primary', href: `mailto:${p.email}?subject=${subject}&body=${bodyTxt}` }, `Email to ${p.email}`) : null,
        h('a', { class: 'btn sm', href: `https://wa.me/?text=${bodyTxt}`, target: '_blank', rel: 'noopener' }, 'WhatsApp')),
      regenerate ? h('div', { class: 'warn' }, 'The previous link no longer works.') : null);
    await refresh();
  } catch (e) { toast(e.message, true); }
}

// Settings: one closed section per topic with a one-line summary, so the page reads at a glance
function setSection(id, title, summary, card) {
  ui.setOpen = ui.setOpen || {};
  const d = h('details', { class: 'setsec', open: !!ui.setOpen[id] },
    h('summary', null, h('div', { class: 'grow' }, h('div', { class: 'name' }, title), h('div', { class: 'sub' }, summary))), card);
  d.addEventListener('toggle', () => (ui.setOpen[id] = d.open));
  return d;
}

function adminSettings() {
  const fields = [
    ['horizon_days', 'Look-ahead for alerts (days before a fair)', 30],
    ['urgent_days', 'Urgent when the fair is within (days)', 7],
    ['stock_check_days', 'Stock check reminder every (days)', 14],
    ['bike_weight_kg', 'Weight per bike (kg)', 20],
    ['weight_warn_pct', 'Warn at % of payload', 90],
  ];
  const inputs = fields.map(([k, label, def]) => ({ k, inp: h('input', { class: 'in', type: 'number', min: 0, value: S.settings[k] ?? def }), label }));
  const digest = h('input', { type: 'checkbox', checked: String(S.settings.weekly_digest) === '1' });
  const fsync = h('input', { type: 'checkbox', checked: String(S.settings.fair_sync ?? '1') !== '0' });
  const on = (x) => (x ? 'on' : 'off');
  const cl = closures(S);
  const general = h('div', { class: 'card' },
      inputs.map(({ inp, label }) => [h('label', { class: 'f' }, label), inp]),
      h('label', { class: 'check', style: 'margin-top:10px' }, digest, 'Weekly digest email (Monday morning)'),
      h('label', { class: 'check', style: 'margin-top:6px' }, fsync, 'Sync fairs with the fair tracker every hour'),
      h('button', { class: 'btn primary', style: 'margin-top:12px', onclick: () => act(() => api('/api/settings', 'PUT', { ...Object.fromEntries(inputs.map(({ k, inp }) => [k, inp.value])), weekly_digest: digest.checked ? '1' : '0', fair_sync: fsync.checked ? '1' : '0' }), 'Settings saved') }, 'Save settings'));
  const cfg = S.config || {};
  const tickets = String(S.settings.odoo_tickets ?? '1') !== '0';
  return h('div', { class: 'settings' },
    h('p', { class: 'small muted', style: 'margin:0 0 10px' }, 'Tap a section to open it.'),
    setSection('general', 'Alerts and timing', `Alerts ${S.settings.horizon_days ?? 30} days ahead · urgent within ${S.settings.urgent_days ?? 7} days · weekly digest ${on(String(S.settings.weekly_digest) === '1')} · fair tracker sync ${on(String(S.settings.fair_sync ?? '1') !== '0')}`, general),
    setSection('closures', 'Closures', cl.length ? cl.map((c) => `${c.label || 'Closed'} ${fmtDate(c.from)} – ${fmtDate(c.to)}`).join(' · ') : 'None planned', closuresCard()),
    setSection('connections', 'Connections', `Odoo ${cfg.odooConnected ? 'connected' : 'not connected'} · email ${cfg.mailVia === 'outlook' ? 'via Outlook' : cfg.mailVia === 'resend' ? 'via Resend' : 'not set up'}`, connectionsCard()),
    setSection('odoo', 'Tickets, notifications and Odoo', `${tickets ? 'Odoo tickets on, assigned to Julia' : 'Odoo tickets off, emails instead'} · restocks marked To Do`, odooSettingsCard()),
    setSection('run', 'Run now', 'Test the hourly check and the weekly digest', h('div', { class: 'card' }, h('h3', null, 'Run now'),
      h('p', { class: 'small muted' }, 'Checks run every hour by themselves. Use these to test notifications.'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn sm', onclick: () => act(async () => { const r = await api('/api/cron', 'POST', {}); toast(`${r.alerts} open alerts, ${r.fresh} new`); }) }, 'Run alert check'),
        h('button', { class: 'btn sm', onclick: () => act(() => api('/api/cron', 'POST', { digest: true }), 'Digest sent') }, 'Send digest now')))),
    setSection('export', 'Export everything', 'Stock, checklists, movements, reports, alerts, fairs and items as Excel or CSV',
      h('div', { class: 'card' }, h('h3', null, 'Export everything'), exportButtons(['stock', 'van_kit', 'movements', 'reports', 'alerts', 'fairs', 'items']))));
}

// Keys for Odoo and Outlook, typed in the app (admin only). The server never sends secret values back: only "set".
function connectionsCard() {
  const box = h('div', { class: 'card conn' }, h('h3', null, 'Connections'), h('div', { class: 'small muted' }, 'Loading…'));
  if (window.__PREVIEW__) { box.replaceChildren(h('h3', null, 'Connections'), h('p', { class: 'small muted' }, 'Odoo and Outlook keys are entered here in the live app.')); return box; }
  const draw = (c) => {
    const txt = (k, ph) => h('input', { class: 'in', value: c[k]?.value || '', placeholder: ph, autocomplete: 'off', spellcheck: false });
    const sec = (k) => h('input', { class: 'in', type: 'password', value: '', autocomplete: 'new-password', placeholder: c[k]?.set ? 'Saved (leave empty to keep)' : 'Paste here' });
    const tag = (k) => c[k]?.from === 'github' ? h('span', { class: 'small muted' }, ' · from GitHub') : null;
    const lbl = (t, k) => h('label', { class: 'f' }, t, tag(k));
    const f = {
      ODOO_URL: txt('ODOO_URL', 'https://ahooga.odoo.com'), ODOO_DB: txt('ODOO_DB', 'logicasoft-aho-18-0-21599177'), ODOO_LOGIN: txt('ODOO_LOGIN', 'your Odoo login email'), ODOO_API_KEY: sec('ODOO_API_KEY'),
      GRAPH_TENANT_ID: txt('GRAPH_TENANT_ID', 'Directory (tenant) ID'), GRAPH_CLIENT_ID: txt('GRAPH_CLIENT_ID', 'Application (client) ID'), GRAPH_CLIENT_SECRET: sec('GRAPH_CLIENT_SECRET'), MAIL_SENDER: txt('MAIL_SENDER', 'your own email address'),
    };
    const out = h('div');
    const save = async (keys, msg) => {
      const b = {}; for (const k of keys) b[k] = f[k].value;
      const r = await api('/api/connections', 'PUT', b);
      toast(msg); draw(r); refresh(true);
    };
    const pill = (ok, on, off) => h('span', { class: `pill ${ok ? 'green' : 'amber'}` }, ok ? on : off);
    box.replaceChildren(
      h('h3', null, 'Connections'),
      h('p', { class: 'small muted' }, 'Only you see this. Keys are stored in the app’s own database, never shown again and never sent to anyone’s phone. A key saved here replaces the GitHub secret of the same name.'),
      h('h4', null, 'Odoo ', c.ODOO_API_KEY?.set && c.ODOO_URL?.value ? pill(true, 'key saved') : pill(false, '', 'not set')),
      h('div', { class: 'grid2' }, h('div', null, lbl('Odoo address', 'ODOO_URL'), f.ODOO_URL), h('div', null, lbl('Database', 'ODOO_DB'), f.ODOO_DB)),
      h('div', { class: 'grid2' }, h('div', null, lbl('Login (email)', 'ODOO_LOGIN'), f.ODOO_LOGIN), h('div', null, lbl('API key', 'ODOO_API_KEY'), f.ODOO_API_KEY)),
      h('p', { class: 'small muted' }, 'API key: in Odoo, your avatar → My Profile → Account Security → New API Key. The login is the email of that same Odoo user.'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn primary sm', onclick: () => act(() => save(['ODOO_URL', 'ODOO_DB', 'ODOO_LOGIN', 'ODOO_API_KEY'], 'Odoo saved')) }, 'Save Odoo'),
        h('button', { class: 'btn sm', onclick: async () => {
          out.replaceChildren(h('div', { class: 'small muted' }, 'Testing Odoo…'));
          try { const r = await api('/api/odoo/test', 'POST', {}); out.replaceChildren(r.error ? h('div', { class: 'warn' }, r.error) : h('div', { class: 'ok' }, `Odoo connected: ${r.checks.filter((x) => x.ok).length} of ${r.checks.length} checks OK. Details under Notifications and Odoo.`)); }
          catch (e) { out.replaceChildren(h('div', { class: 'warn' }, e.message)); }
        } }, 'Test Odoo')),
      h('h4', { style: 'margin-top:18px' }, 'Email through Outlook ', pill(c.mailVia === 'outlook', 'on', c.mailVia === 'resend' ? 'using Resend' : 'not set')),
      h('div', { class: 'grid2' }, h('div', null, lbl('Directory (tenant) ID', 'GRAPH_TENANT_ID'), f.GRAPH_TENANT_ID), h('div', null, lbl('Application (client) ID', 'GRAPH_CLIENT_ID'), f.GRAPH_CLIENT_ID)),
      h('div', { class: 'grid2' }, h('div', null, lbl('Client secret (the Value)', 'GRAPH_CLIENT_SECRET'), f.GRAPH_CLIENT_SECRET), h('div', null, lbl('Send as', 'MAIL_SENDER'), f.MAIL_SENDER)),
      h('details', { class: 'small', style: 'margin:8px 0' }, h('summary', null, 'What your Microsoft 365 admin needs to do (5 minutes)'),
        h('ol', { class: 'muted' },
          h('li', null, 'entra.microsoft.com → App registrations → New registration. Name: “Ahooga Fair vans”. Single tenant. No redirect URI.'),
          h('li', null, 'Copy the Application (client) ID and the Directory (tenant) ID from its Overview page.'),
          h('li', null, 'Certificates & secrets → New client secret (24 months) → copy the Value straight away.'),
          h('li', null, 'API permissions → Add → Microsoft Graph → Application permissions → Mail.Send → then “Grant admin consent for Ahooga”.'),
          h('li', null, 'Optional but wise: limit the app to the one mailbox it sends from with an Exchange application access policy, so it cannot send as anyone else.'))),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn primary sm', onclick: () => act(() => save(['GRAPH_TENANT_ID', 'GRAPH_CLIENT_ID', 'GRAPH_CLIENT_SECRET', 'MAIL_SENDER'], 'Outlook saved')) }, 'Save Outlook'),
        h('button', { class: 'btn sm', onclick: async () => {
          out.replaceChildren(h('div', { class: 'small muted' }, 'Sending a test email…'));
          try { const r = await api('/api/mail/test', 'POST', {}); out.replaceChildren(r.sent ? h('div', { class: 'ok' }, `Test email sent to ${r.to} via ${r.via === 'outlook' ? 'Outlook' : 'Resend'}. Check your inbox.`) : h('div', { class: 'warn' }, r.error || 'Not sent')); }
          catch (e) { out.replaceChildren(h('div', { class: 'warn' }, e.message)); }
        } }, 'Send me a test email')),
      out);
  };
  api('/api/connections').then(draw).catch((e) => box.replaceChildren(h('h3', null, 'Connections'), h('div', { class: 'warn' }, e.message)));
  return box;
}

function odooSettingsCard() {
  const cfg = S.config || {};
  const num = (k, ph) => h('input', { class: 'in', type: 'number', min: 0, value: S.settings[k] ?? '', placeholder: ph });
  const src = num('odoo_source_location_id', '60 = Brain/Stock'), type = num('odoo_picking_type_id', '365 = Send to fair van'), parent = num('odoo_parent_partner_id', 'optional');
  const prep = num('odoo_prep_days', '3'), usedType = num('odoo_used_picking_type_id', 'ask Mass'), usedLoc = num('odoo_used_location_id', 'ask Mass');
  const autoConfirm = h('input', { type: 'checkbox', checked: String(S.settings.odoo_auto_confirm ?? '1') !== '0' });
  const pick = (key) => {
    const sel = new Set(String(S.settings[key] ?? 'julia').split(',').filter(Boolean));
    const box = h('div', { class: 'chips' });
    const draw = () => box.replaceChildren(...S.people.map((p) => h('button', { type: 'button', class: sel.has(p.id) ? 'on' : '', onclick: () => { sel.has(p.id) ? sel.delete(p.id) : sel.add(p.id); draw(); } }, `${p.name}${p.email ? '' : ' (no email)'}`)));
    draw();
    return { box, value: () => [...sel].join(',') };
  };
  const repl = pick('replacement_notify'), rest = pick('restock_notify');
  const tickOn = h('input', { type: 'checkbox', checked: String(S.settings.odoo_tickets ?? '1') !== '0' });
  const tickTeam = num('odoo_ticket_team_id', '20 = Fair van stocking');
  const tickUser = h('input', { class: 'in', value: S.settings.odoo_ticket_assignee || '', placeholder: 'Julia’s Odoo login (default)' });
  const ccSel = new Set(String(S.settings.odoo_ticket_cc ?? 'alix').split(',').filter(Boolean));
  const ccBox = h('div', { class: 'chips' });
  const drawCc = () => ccBox.replaceChildren(...S.people.map((p) => h('button', { type: 'button', class: ccSel.has(p.id) ? 'on' : '', onclick: () => { ccSel.has(p.id) ? ccSel.delete(p.id) : ccSel.add(p.id); drawCc(); } }, p.name)));
  drawCc();
  const out = h('div');
  return h('div', { class: 'card' }, h('h3', null, 'Notifications and Odoo'),
    h('div', { class: 'row wrap small', style: 'gap:6px' },
      h('span', { class: `pill ${cfg.email ? 'green' : 'amber'}` }, cfg.email ? 'Email on' : 'Email not set up'),
      h('span', { class: `pill ${cfg.odooConnected ? 'green' : 'amber'}` }, cfg.odooConnected ? 'Odoo connected' : 'Odoo not connected')),
    h('label', { class: 'f' }, 'Broken or missing kit: email immediately to'), repl.box,
    h('label', { class: 'f' }, 'Restocks: email when an address is needed and when the Odoo transfer is created (plus the van’s rep)'), rest.box,
    h('div', { class: 'grid2', style: 'grid-template-columns:1fr 1fr 1fr' },
      h('div', null, h('label', { class: 'f' }, 'Odoo source location'), src),
      h('div', null, h('label', { class: 'f' }, 'Odoo operation type'), type),
      h('div', null, h('label', { class: 'f' }, 'Parent contact for addresses'), parent)),
    h('label', { class: 'check', style: 'margin-top:10px' }, autoConfirm, 'Mark as To Do straight away (a draft is never sent to BrainLog)'),
    h('div', { class: 'grid2', style: 'grid-template-columns:1fr 1fr 1fr' },
      h('div', null, h('label', { class: 'f' }, 'Working days BrainLog needs'), prep),
      h('div', null, h('label', { class: 'f' }, 'Used at fair: operation type'), usedType),
      h('div', null, h('label', { class: 'f' }, 'Used at fair: destination location'), usedLoc)),
    h('h4', null, 'Odoo Helpdesk tickets'),
    h('label', { class: 'check' }, tickOn, 'Open an Odoo ticket instead of an email (broken or missing kit, low stock, refills, failed transfers)'),
    h('div', { class: 'grid2' },
      h('div', null, h('label', { class: 'f' }, 'Helpdesk team'), tickTeam),
      h('div', null, h('label', { class: 'f' }, 'Assign to (Odoo login)'), tickUser)),
    h('label', { class: 'f' }, 'Always in copy (plus whoever reported it and the van’s rep)'), ccBox,
    h('div', { class: 'row wrap' }, h('button', { class: 'btn sm', onclick: async (e) => {
      const box = e.target.parentNode.nextSibling;
      box.replaceChildren(h('div', { class: 'small muted' }, 'Creating a test ticket…'));
      try { const r = await api('/api/tickets/test', 'POST', {}); box.replaceChildren(r.ok ? h('div', { class: 'ok' }, `Test ticket created in Odoo${r.ref ? ' (#' + r.ref + ')' : ''}. Julia and the people in copy should get an email.`) : h('div', { class: 'warn' }, r.error)); }
      catch (err) { box.replaceChildren(h('div', { class: 'warn' }, err.message)); }
    } }, 'Create a test ticket')), h('div'),
    h('p', { class: 'small muted' }, 'One ticket per problem. Updates are posted on the same ticket, and the app closes it once the problem is solved. Odoo emails the people in copy. If Odoo is not reachable, the app sends an email instead.'),
    h('p', { class: 'small muted' }, 'Restocks: operation “Send to fair van”, BrainLog stock → the van’s Odoo location, delivery contact “Ahooga <van> – <fair>” with the confirmed address. Scheduled date = arrival date minus the working days above. Used at fair: counts that went down in an after-fair report leave the van location with this operation; empty = off.'),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary sm', onclick: () => act(() => api('/api/settings', 'PUT', { odoo_source_location_id: src.value, odoo_picking_type_id: type.value, odoo_parent_partner_id: parent.value, odoo_prep_days: prep.value, odoo_used_picking_type_id: usedType.value, odoo_used_location_id: usedLoc.value, odoo_auto_confirm: autoConfirm.checked ? '1' : '0', replacement_notify: repl.value(), restock_notify: rest.value(), odoo_tickets: tickOn.checked ? '1' : '0', odoo_ticket_team_id: tickTeam.value, odoo_ticket_assignee: tickUser.value.trim(), odoo_ticket_cc: [...ccSel].join(',') }), 'Saved') }, 'Save'),
      h('button', { class: 'btn sm', onclick: async () => {
        out.replaceChildren(h('div', { class: 'small muted' }, 'Testing…'));
        try {
          const r = await api('/api/odoo/test', 'POST', {});
          const t = r.target ? h('div', { class: 'small muted', style: 'margin-top:8px' }, `Using ${r.target.url || '(no ODOO_URL)'} · database ${r.target.db || '(no ODOO_DB)'} · login ${r.target.login || '(no ODOO_LOGIN)'}`) : null;
          if (r.error) return out.replaceChildren(h('div', { class: 'warn' }, r.error), t, odooHint(r));
          out.replaceChildren(t, h('div', { class: 'list', style: 'margin-top:10px' }, r.checks.map((c) => h('div', { class: 'li' }, h('span', { class: `pill ${c.ok ? 'green' : 'red'}` }, c.ok ? 'OK' : 'Check'), h('div', { class: 'grow' }, h('div', { class: 'name' }, c.label), h('div', { class: 'sub' }, c.text))))));
        } catch (e) { out.replaceChildren(h('div', { class: 'warn' }, e.message)); }
      } }, 'Test Odoo')),
    out);
}

// ============================================================ closures (office / BrainLog closed)
function closureBanner() {
  const today = todayISO();
  const c = closures(S).find((x) => x.to >= today && daysBetween(today, x.from) <= 21);
  if (!c) return null;
  const now_ = c.from <= today;
  return h('div', { class: 'warn', style: 'margin-bottom:12px' }, now_
    ? `${c.label || 'Closed'} until ${fmtDate(c.to)}: nothing is shipped or ordered.`
    : `${c.label || 'Closed'} ${fmtDate(c.from)} to ${fmtDate(c.to)}. Anything needed before then must be ordered in the next ${daysBetween(today, c.from)} days.`);
}

function closuresCard() {
  let list = closures(S).map((c) => ({ ...c }));
  const box = h('div');
  const draw = () => box.replaceChildren(...list.map((c, i) => h('div', { class: 'row wrap', style: 'margin-top:8px' },
    h('input', { class: 'in', type: 'date', value: c.from, style: 'max-width:160px', onchange: (e) => (c.from = e.target.value) }),
    h('input', { class: 'in', type: 'date', value: c.to, style: 'max-width:160px', onchange: (e) => (c.to = e.target.value) }),
    h('input', { class: 'in grow', value: c.label || '', placeholder: 'e.g. Ahooga closed', onchange: (e) => (c.label = e.target.value) }),
    h('button', { class: 'btn sm ghost', onclick: () => { list.splice(i, 1); draw(); } }, 'Remove'))));
  draw();
  return h('div', { class: 'card' }, h('h3', null, 'Closures'),
    h('p', { class: 'small muted' }, 'Days when nothing ships (holidays). Restocks due in a closure move to the last working day before it, and everyone gets a warning two weeks ahead.'),
    box,
    h('div', { class: 'row', style: 'margin-top:10px' },
      h('button', { class: 'btn sm', onclick: () => { list.push({ from: todayISO(), to: todayISO(), label: '' }); draw(); } }, '+ Add closure'),
      h('button', { class: 'btn sm primary', onclick: () => {
        const clean = list.filter((c) => c.from && c.to).map((c) => ({ from: c.from, to: c.to < c.from ? c.from : c.to, label: c.label || '' })).sort((a, b) => a.from.localeCompare(b.from));
        act(() => api('/api/settings', 'PUT', { closures: JSON.stringify(clean) }), 'Closures saved');
      } }, 'Save closures')));
}

// ============================================================ address book
function adminAddresses() {
  const list = S.addresses || [];
  return h('div', null,
    h('p', { class: 'small muted' }, 'Places that come back: van builders, partner shops, hotels. They show up as one-tap suggestions when a restock delivery address is confirmed.'),
    h('div', { class: 'list' }, list.length ? list.map((a) => h('div', { class: 'li tap', onclick: () => bookSheet(a) },
      h('div', { class: 'grow' }, h('div', { class: 'name' }, a.label || a.name), h('div', { class: 'sub' }, addrText(a)))))
      : h('div', { class: 'empty' }, 'No saved addresses yet')),
    h('button', { class: 'btn sm', style: 'margin-top:10px', onclick: () => bookSheet(null) }, '+ Add address'));
}

function bookSheet(a) {
  const d = a || {};
  const F = {};
  const field = (k, label, attrs = {}) => { F[k] = h('input', { class: 'in', value: d[k] || '', ...attrs }); return h('div', null, h('label', { class: 'f' }, label), F[k]); };
  F.country = h('select', { class: 'in' }, COUNTRIES.map((c) => h('option', { value: c, selected: c === (d.country || 'DE') }, c)));
  const close = openSheet(a ? 'Edit address' : 'New address',
    field('label', 'Short name', { placeholder: 'e.g. Wood n Objects (van build)' }),
    field('name', 'Recipient on the parcel'),
    field('street', 'Street and number'),
    h('div', { class: 'grid2' }, field('zip', 'Postcode'), field('city', 'City')),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Country'), F.country), field('phone', 'Phone', { type: 'tel' })),
    field('note', 'Note'),
    h('div', { class: 'row', style: 'margin-top:16px' },
      a ? h('button', { class: 'btn', onclick: async () => { if (confirm(`Delete ${d.label || d.name}?`) && await act(() => api(`/api/addresses/${encodeURIComponent(d.id)}`, 'DELETE'), 'Deleted')) close(); } }, 'Delete') : null,
      h('button', { class: 'btn primary grow', onclick: async () => {
        const body = { id: d.id, country: F.country.value, ...Object.fromEntries(['label', 'name', 'street', 'zip', 'city', 'phone', 'note'].map((k) => [k, F[k].value.trim()])) };
        if (!body.street || !body.city) return toast('Street and city are required', true);
        if (await act(() => api('/api/addresses', 'PUT', body), 'Address saved')) close();
      } }, 'Save')));
}

// ============================================================ shipments: on the way
function myLocIds() { const p = person(); return [...myVanIds(), p?.location_id].filter(Boolean); }
function incoming() {
  if (!S) return [];
  const open = (S.shipments || []).filter((x) => x.status === 'in_transit');
  return role() === 'rep' ? open.filter((x) => myLocIds().includes(x.to_id)) : open;
}

function shipmentCard(sh) {
  const late = sh.eta && sh.eta < todayISO() && sh.status === 'in_transit';
  const mineToReceive = role() !== 'rep' || myLocIds().includes(sh.to_id);
  return h('div', { class: `card alert ${late ? 'amber' : ''}`, style: 'margin-bottom:10px' },
    h('div', { class: 'row' }, h('div', { class: 'title grow' }, `${locName(sh.from_id) || 'Supplier'} → ${locName(sh.to_id)}`),
      h('span', { class: `pill ${sh.status === 'arrived' ? 'green' : sh.status === 'cancelled' ? 'info' : late ? 'amber' : 'y'}` },
        sh.status === 'arrived' ? 'Arrived' : sh.status === 'cancelled' ? 'Cancelled' : late ? 'Late' : 'On the way')),
    h('div', { class: 'detail' }, (sh.lines || []).map(lineText).join(' · ')),
    h('div', { class: 'small muted', style: 'margin-top:6px' }, [sh.eta ? `Expected ${fmtDate(sh.eta)}` : null, sh.sent_by ? `sent by ${sh.sent_by}` : null, sh.note,
      sh.arrived_at ? `arrived ${fmtWhen(sh.arrived_at)} (${sh.arrived_by || '?'})` : null].filter(Boolean).join(' · ')),
    sh.status === 'in_transit' ? h('div', { class: 'row wrap', style: 'margin-top:10px' },
      mineToReceive ? h('button', { class: 'btn sm primary', onclick: () => arrivedSheet(sh) }, 'Arrived') : null,
      role() !== 'rep' ? h('button', { class: 'btn sm ghost', onclick: () => { if (confirm('Cancel this shipment?')) act(() => api(`/api/shipments/${sh.id}/cancel`, 'POST', {}), 'Shipment cancelled'); } }, 'Cancel') : null) : null);
}

function arrivedSheet(sh) {
  const inputs = (sh.lines || []).map((l) => {
    const it = S.item[l.itemId];
    const inp = h('input', { class: 'in', type: 'number', inputmode: 'decimal', min: 0, value: l.qty, style: 'width:96px;text-align:right' });
    return { l, inp, el: h('div', { class: 'li' }, h('div', { class: 'grow name' }, it?.name || l.itemId, ' ', l.lang ? h('span', { class: 'pill lang' }, l.lang) : null), inp, h('span', { class: 'small muted', style: 'width:48px' }, unitLabel(it, 2) || 'pcs')) };
  });
  const close = openSheet(`Arrived at ${locName(sh.to_id)}`,
    h('p', { class: 'muted', style: 'margin-top:0' }, 'What actually arrived? Change a number if something is missing.'),
    h('div', { class: 'list' }, inputs.map((x) => x.el)),
    h('button', { class: 'btn primary block', style: 'margin-top:14px', onclick: async () => {
      if (!navigator.onLine) return toast('Needs signal to confirm an arrival', true);
      if (await act(() => api(`/api/shipments/${sh.id}/arrived`, 'POST', { lines: inputs.map(({ l, inp }) => ({ itemId: l.itemId, lang: l.lang, qty: Number(inp.value) })) }), `Added to ${locName(sh.to_id)}`)) close();
    } }, 'Confirm arrival'));
}

function newShipmentSheet(preset = {}) {
  const from = h('select', { class: 'in' }, [['brainlog', 'BrainLog'], ...S.holders.filter((x) => x.id !== 'brainlog').map((x) => [x.id, x.name]), ['', 'Supplier / other']].map(([v, n]) => h('option', { value: v, selected: v === (preset.from ?? 'brainlog') }, n)));
  const to = h('select', { class: 'in' }, [...S.vans, ...S.holders].map((x) => h('option', { value: x.id, selected: x.id === preset.to }, x.name)));
  const eta = h('input', { class: 'in', type: 'date', value: preset.eta || '' });
  const note = h('input', { class: 'in', placeholder: 'e.g. DHL tracking, pallet, who brings it' });
  const lines = [];
  const box = h('div', { class: 'list' });
  const items = activeItems(S).filter((i) => i.type === 'consumable' && i.tracked);
  const addLine = () => {
    const itSel = h('select', { class: 'in grow' }, items.map((i) => h('option', { value: i.id }, i.name)));
    const langSel = h('select', { class: 'in', style: 'width:80px' }, ['', ...LANGS].map((l) => h('option', { value: l }, l || '—')));
    const qty = h('input', { class: 'in', type: 'number', min: 0, inputmode: 'decimal', style: 'width:90px;text-align:right', placeholder: 'qty' });
    const row = { itSel, langSel, qty };
    const syncLang = () => { langSel.style.visibility = S.item[itSel.value]?.by_language ? 'visible' : 'hidden'; };
    itSel.addEventListener('change', syncLang); syncLang();
    lines.push(row);
    box.append(h('div', { class: 'li' }, itSel, langSel, qty));
  };
  addLine();
  const close = openSheet('New shipment',
    h('p', { class: 'muted', style: 'margin-top:0' }, 'For anything sent to a van or a garage. The receiver sees it under “On the way” and taps Arrived; stock is only moved then.'),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'From'), from), h('div', null, h('label', { class: 'f' }, 'To'), to)),
    h('h3', null, 'Items'), box, h('button', { class: 'btn sm', style: 'margin-top:8px', onclick: addLine }, '+ Line'),
    h('div', { class: 'grid2' }, h('div', null, h('label', { class: 'f' }, 'Expected'), eta), h('div', null, h('label', { class: 'f' }, 'Note'), note)),
    h('button', { class: 'btn primary block', style: 'margin-top:14px', onclick: async () => {
      const ls = lines.map((r) => ({ itemId: r.itSel.value, lang: S.item[r.itSel.value]?.by_language ? r.langSel.value : '', qty: Number(r.qty.value) })).filter((l) => l.qty > 0);
      if (!ls.length) return toast('Add a quantity', true);
      if (ls.some((l) => S.item[l.itemId]?.by_language && !l.lang)) return toast('Pick the language for brochures', true);
      if (await act(() => api('/api/shipments', 'POST', { from: from.value || null, to: to.value, lines: ls, eta: eta.value || null, note: note.value.trim() }), 'Shipment added')) close();
    } }, 'Add shipment'));
}

function onTheWayView() {
  const all = S.shipments || [];
  const open = incoming();
  const done = all.filter((x) => x.status !== 'in_transit' && (role() !== 'rep' || myLocIds().includes(x.to_id))).slice(0, 15);
  return h('div', null,
    h('div', { class: 'row wrap' }, h('h1', { class: 'grow' }, 'On the way'),
      role() !== 'rep' ? h('button', { class: 'btn primary sm', onclick: () => newShipmentSheet() }, '+ New shipment') : null),
    h('p', { class: 'small muted' }, role() === 'rep' ? 'Everything sent to your van or garage. Tap Arrived when it is there, and it is added to your stock.' : 'Everything sent to a van or garage. Confirmed restocks from BrainLog appear here by themselves.'),
    open.length ? open.map(shipmentCard) : h('div', { class: 'empty' }, 'Nothing on the way'),
    done.length ? [h('h2', null, 'Recent'), done.map(shipmentCard)] : null);
}

// ============================================================ my garage (van responsibles with a stock place)
function garageView() {
  const p = person();
  const g = S.loc[p.location_id];
  if (!g) return h('div', { class: 'empty' }, 'No garage is linked to you. Ask Alix.');
  const coming = incoming().filter((x) => x.to_id === g.id);
  const items = stockItems();
  const rows = items.flatMap((it) => (it.by_language ? LANGS : ['']).map((lang) => ({ it, lang, n: qtyAt(S, g.id, it.id, lang) }))).filter((r) => r.n > 0 || !r.lang);
  return h('div', null,
    h('h1', null, g.name),
    h('div', { class: 'small muted' }, `Last counted: ${g.last_checked ? fmtWhen(g.last_checked) : 'never'}`),
    h('div', { class: 'row wrap', style: 'margin:10px 0' },
      h('button', { class: 'btn primary sm', onclick: () => stockCheckSheet(g.id) }, 'Count my garage'),
      h('button', { class: 'btn sm', onclick: () => { L = null; go('#/log'); } }, 'Log a movement')),
    coming.length ? [h('h2', null, `On the way here (${coming.length})`), coming.map(shipmentCard)] : null,
    h('h2', null, 'In stock'),
    CATEGORIES.map((cat) => {
      const list = rows.filter((r) => r.it.category === cat.id);
      if (!list.length) return null;
      return h('details', { class: 'cat', open: true }, h('summary', null, cat.name), h('div', { class: 'list' }, list.map(({ it, lang, n }) =>
        h('div', { class: 'li tap', onclick: () => consSheet(g.id, it, lang) },
          h('div', { class: 'grow name' }, it.name, ' ', lang ? h('span', { class: 'pill lang' }, lang) : null),
          h('span', { class: 'name', style: n ? '' : 'color:var(--grey-3)' }, n ? fmtQ(it, n) : '0')))));
    }));
}

// ============================================================ van routes and handovers
function routesView(arg) {
  const vans = role() === 'rep' ? S.vans.filter((v) => isMine(v.id)) : S.vans;
  if (!vans.length) return h('div', { class: 'empty' }, 'No van is linked to you yet.');
  const carFairs = role() === 'rep' ? [] : upcomingFairs(S, null).filter((f) => !f.van_id).slice(0, 8);
  return h('div', null,
    h('h1', null, 'Van routes'),
    h('p', { class: 'small muted' }, 'Where each van goes next, who drives it, and where it changes hands.'),
    h('div', { class: 'dash' }, vans.map((v) => h('div', { class: 'card c4' }, h('h3', { style: 'margin-top:0' }, v.name), routeList(v.id)))),
    carFairs.length ? [h('h2', null, 'Fairs without a van (material by car)'), h('div', { class: 'list' }, carFairs.map((f) =>
      h('div', { class: 'li' }, h('div', { class: 'grow' }, h('div', { class: 'name' }, f.name), h('div', { class: 'sub' }, `${fmtRange(f)} · ${f.city || ''} ${f.country || ''}`)), ...langPills(f.languages))))] : null);
}

function routeList(vanId) {
  const steps = vanRoute(S, vanId);
  if (!steps.length) return h('div', { class: 'muted' }, 'No fairs planned');
  return h('div', { class: 'route' }, steps.map((s) => s.kind === 'fair'
    ? h('div', { class: 'stop' },
      h('div', { class: 'name' }, s.fair.name, fairFactor(s.fair) !== 1 ? h('span', { class: 'pill y', style: 'margin-left:6px' }, `×${fairFactor(s.fair)}`) : null),
      h('div', { class: 'sub' }, `${fmtRange(s.fair)} · ${[s.fair.city, s.fair.country].filter(Boolean).join(', ')}`),
      h('div', { class: 'sub' }, s.captain ? `Van responsible: ${s.captain.name}` : 'No van responsible set'))
    : h('div', { class: `leg ${s.overlap ? 'bad' : s.handover ? 'hand' : ''}` },
      s.overlap ? 'Overlaps with the fair before!' : s.handover
        ? `Handover ${s.fromPerson?.name || '?'} → ${s.toPerson?.name || '?'} · ${s.gap} day${s.gap === 1 ? '' : 's'} between`
        : `${s.gap} day${s.gap === 1 ? '' : 's'} between`)));
}

// ============================================================ home for occasional van responsibles
function captainHome() {
  const p = person();
  const today = todayISO();
  const mine = S.fairs.filter((f) => f.captain_id === p.id && f.van_id && f.end_date >= today && f.status !== 'cancelled')
    .sort((a, b) => a.start_date.localeCompare(b.start_date));
  if (!mine.length) {
    return h('div', null, h('h1', null, `Hi ${p.name}`),
      h('div', { class: 'card', style: 'margin-top:8px' },
        h('div', { class: 'name' }, 'No van for you right now'),
        h('p', { class: 'muted', style: 'margin:8px 0 0' }, 'You only need this app when you are in charge of a van at a fair. As soon as Julia or Alix puts you on one, the van and the fair show up here, with everything to check.'),
        h('p', { class: 'small muted', style: 'margin:10px 0 0' }, 'Keep this link on your phone: it is your personal access.')));
  }
  const f = mine[0];
  const van = S.loc[f.van_id];
  const route = vanRoute(S, f.van_id);
  const i = route.findIndex((s) => s.kind === 'fair' && s.fair.id === f.id);
  const before = i > 0 ? route[i - 1] : null;                          // leg into my first fair
  let j = i; while (route[j + 2]?.kind === 'fair' && route[j + 2].fair.captain_id === p.id) j += 2;
  const after = route[j + 1] || null;                                   // leg out of my last fair in a row
  const short = vanShortList(ALERTS, f.van_id);
  const alerts = myAlerts().filter((a) => a.severity !== 'info');
  return h('div', null,
    h('h1', null, `Hi ${p.name}`),
    h('div', { class: 'card dark' },
      h('div', { class: 'small', style: 'color:#b9b9b5' }, 'You are in charge of'),
      h('h1', { style: 'margin:4px 0 8px' }, van?.name || f.van_id),
      vanGauge(f.van_id, { dark: true, big: true }),
      h('div', { class: 'name' }, f.name),
      h('div', { class: 'row wrap small', style: 'margin-top:6px;color:#ddd' }, [`${fmtRange(f)} · ${inDays(f.start_date)}`, f.city].filter(Boolean).join(' · '),
        ...langPills(f.languages).map((e) => { e.className = 'pill y'; return e; })),
      before && before.kind === 'between' ? h('div', { class: 'small', style: 'margin-top:10px;color:#fff' },
        `You take the van over from ${before.fromPerson?.name || 'the previous team'} after ${before.from.name} (ends ${fmtDate(before.from.end_date)}).`) : null,
      after && after.kind === 'between' && after.handover ? h('div', { class: 'small', style: 'margin-top:6px;color:#fff' },
        `Afterwards you hand it to ${after.toPerson?.name || 'the next team'} for ${after.to.name} (${fmtDate(after.to.start_date)}).`) : null),
    h('div', { class: 'card', style: 'margin-top:12px' }, readyPill(f, short, false), short.length ? ` ${short.length} thing(s) short for this fair.` : ' Nothing short for this fair.'),
    h('div', { class: 'grid2', style: 'margin-top:12px' },
      h('button', { class: 'bigbtn y', onclick: () => go(`#/van/${f.van_id}`) }, icon('van'), h('span', null, 'Check the van', h('br'), h('small', null, 'What should be on board'))),
      h('button', { class: 'bigbtn k', onclick: () => { R = null; go('#/report'); } }, icon('report'), h('span', null, 'After-fair report', h('br'), h('small', null, 'When the fair is over')))),
    myRestocks().map(restockCard),
    incoming().map(shipmentCard),
    alerts.length ? [h('h2', null, `To sort out (${alerts.length})`), alerts.slice(0, 3).map((a) => alertCard(a))] : null,
    mine.length > 1 ? [h('h2', null, 'Your other fairs'), h('div', { class: 'list' }, mine.slice(1).map((x) => h('div', { class: 'li' },
      h('div', { class: 'grow' }, h('div', { class: 'name' }, x.name), h('div', { class: 'sub' }, `${fmtRange(x)} · ${S.loc[x.van_id]?.name || ''}`)))))] : null);
}

// ============================================================ help: how to, per role
function helpSheet() {
  const r = role();
  const topic = (title, ...steps) => h('details', { class: 'cat help' }, h('summary', null, title),
    h('ol', { class: 'helplist' }, steps.map((x) => h('li', null, x))));
  const rep = [
    topic('Before a fair: check the van',
      'Open My van. The top shows the next fair and its languages.',
      '“Short for …” lists what is missing. Load it from your garage or ask Julia.',
      'Kit (tent, light boxes, carts…): tap the status to change it. Broken or missing emails Julia straight away.',
      'Already ordered or bought something? Kit: tap Ordered. Brochures, beer etc.: tap the item → Mark as ordered. Nobody orders it twice, and the mark goes away when it arrives.'),
    topic('Log a movement (3 taps)',
      'Tap Log. Pick what happened: received, loaded into the van, returned, or swapped languages.',
      'Pick the item and the number, then Save.',
      'No signal? It is saved on your phone and sent later by itself. The yellow bar shows what is waiting.'),
    topic('After the fair: send the report',
      'Tap Report. The fair is already selected.',
      'For each item: is the minimum still there for the next fair? Yes or No. “Everything else: yes” fills the rest.',
      'Add broken or missing kit and a note, then Send. You get a copy by email.'),
    topic('Restocks and deliveries',
      'When brochures, beer, stickers or tote bags run short, a restock appears on Home.',
      'Tap Confirm delivery address: where will the van be on that day? Tick the box and confirm. Julia gets the order.',
      'Deliveries show under On the way (More menu). Tap Arrived when it is there and correct the numbers if something is missing.'),
    topic('Who drives the van when',
      'More → Van routes: every fair in order, who is responsible at each, and where the van changes hands.'),
  ];
  const ops = [
    topic('Low stock (what to order)',
      'Low stock shows every consumable against the fairs coming up.',
      '“Gap” is what holders and vans together can’t cover: order that from the supplier.'),
    topic('Restocks from BrainLog',
      'They are created by themselves when a van runs short before a fair, or when kit is marked missing or broken.',
      'The van responsible confirms the address; the app sends a “Send to fair van” transfer to BrainLog as To Do. You get the email with the link.',
      'Switch items on or off for auto-order at the bottom of Low stock.',
      'You can also confirm the address yourself from Restocks.'),
    topic('Send something to a van or garage',
      'On the way → + New shipment. Pick from, to, items and the expected date.',
      'The receiver taps Arrived; only then does the stock move.'),
    topic('Fairs and vans',
      'Fairs → tap a fair to change dates, van, van responsible (for example Cara or Stuart) and the material multiplier (2 for long fairs).',
      'Van routes shows the handovers and overlapping fairs in red.'),
    topic('Addresses, counts, exports',
      'Admin → Addresses: places that come back, offered when confirming a delivery.',
      'Stock → Check under a holder to count a garage.',
      'Every table has Excel and CSV buttons.'),
    topic('Add or change items',
      'Packing list or Stock → + Add item. Tap an item name to edit it: name, unit, minimum per van, contact, Odoo product.',
      'A new item shows up straight away in every van, garage, stock check and report.'),
  ];
  const admin = [
    topic('Packing list',
      'Packing list: one row per item, one column per van. A number sets the minimum, 0 = not needed in that van, ✓ = needed without minimum.',
      'Tap an item name for unit, weight, contact and Odoo product.'),
    topic('People and links',
      'Admin → People → Create link, then send it by email or WhatsApp. Each person lands in their own view.',
      'New link switches the old one off (lost phone, forwarded link).'),
    topic('Settings',
      'Admin → Settings: alert timing, closures (days nothing ships), who gets emails, Odoo.'),
  ];
  const occasionalNoVan = [
    topic('What is this app?',
      'It tracks what is in the fair vans.',
      'You only need it when you are in charge of a van at a fair. Then the van and the fair show up on your home screen.'),
  ];
  const list = r === 'rep' ? (occasional() && !myVanIds().length ? occasionalNoVan : rep)
    : r === 'ops' ? [...ops, ...rep.slice(1, 4)] : [...admin, ...ops];
  openSheet('How to',
    h('p', { class: 'muted', style: 'margin-top:0' }, 'Tap a topic.'),
    list,
    h('h3', { style: 'margin-top:18px' }, 'Good to know'),
    h('ul', { class: 'helplist' },
      h('li', null, 'Your link is your login. Don’t forward it. Lost it? Ask Alix for a new one.'),
      h('li', null, 'Put the app on your home screen. iPhone: Safari, Share, “Add to Home Screen”. Android: Chrome, ⋮, “Add to Home screen”. It then opens like an app, also without signal.'),
      h('li', null, 'The envelope is your inbox: reports, orders and alerts.'),
      h('li', null, 'Something wrong or unclear? Message Alix.')));
}

// ============================================================ van readiness gauge: a van that fills up like a battery
function vanGauge(vanId, { dark = false, big = false } = {}) {
  const r = vanReadiness(S, vanId);
  const pct = Math.max(0, Math.min(100, r.pct));
  const fill = pct >= 100 ? 'var(--green)' : pct >= 40 ? 'var(--yellow)' : 'var(--red)';
  const line = dark ? '#fff' : 'var(--black)';
  const empty = dark ? 'rgba(255,255,255,.12)' : 'var(--grey-1)';
  const body = 'M6 8 h70 a3 3 0 0 1 3 3 v34 H6 a3 3 0 0 1 -3 -3 V11 a3 3 0 0 1 3 -3 Z M82 18 h17 a4 4 0 0 1 3.2 1.6 L112 33 a5 5 0 0 1 1 3 V42 a3 3 0 0 1 -3 3 H82 Z';
  const fillW = Math.round((3 + (110 * pct) / 100) * 10) / 10;   // nested svg clips the fill: no url(#id), which some frames can't resolve
  const svg = `<svg viewBox="0 0 116 62" class="vangauge-svg" role="img" aria-label="${pct}% ready">
    <path d="${body}" fill="${empty}"/>
    <svg x="0" y="0" width="${fillW}" height="62" viewBox="0 0 ${fillW} 62" overflow="hidden"><path d="${body}" fill="${fill}"/></svg>
    <path d="${body}" fill="none" stroke="${line}" stroke-width="2.4" stroke-linejoin="round"/>
    <path d="M87 22 h11 l7 9 H87 Z" fill="none" stroke="${line}" stroke-width="1.8" stroke-linejoin="round"/>
    ${pct >= 100 ? `<path d="M45 14 l-8 14 h7 l-3 12 l10 -16 h-7 l3 -10 Z" fill="${line}"/>` : ''}
    <circle cx="25" cy="49" r="7.5" fill="${dark ? '#111' : '#fff'}" stroke="${line}" stroke-width="2.4"/><circle cx="25" cy="49" r="2.2" fill="${line}"/>
    <circle cx="96" cy="49" r="7.5" fill="${dark ? '#111' : '#fff'}" stroke="${line}" stroke-width="2.4"/><circle cx="96" cy="49" r="2.2" fill="${line}"/>
  </svg>`;
  const t = document.createElement('template');
  t.innerHTML = svg.trim();
  const fair = nextFair(S, vanId);
  return h('div', { class: `vangauge ${big ? 'big' : ''} ${dark ? 'dark' : ''}`, title: `${r.ready} of ${r.total} items ready` },
    t.content.firstChild,
    h('div', null, h('div', { class: 'pct' }, `${pct}%`),
      h('div', { class: 'small', style: dark ? 'color:#b9b9b5' : '' }, r.total ? `${r.ready} of ${r.total} items ready${fair ? '' : ' (no fair yet)'}` : 'Nothing to pack')));
}

// ============================================================ auto-order from BrainLog: switch per item (Alix and Julia)
function autoOrderSwitch(it) {
  const linked = hasOdooProduct(it);
  if (!linked) return role() !== 'rep'
    ? h('button', { class: 'btn sm ghost', style: 'min-height:30px', onclick: () => itemSheet(it) }, 'Link Odoo product')
    : h('span', { class: 'small muted' }, 'No Odoo product');
  const inp = h('input', { type: 'checkbox', checked: !!it.auto_order, 'aria-label': `Auto-order ${it.name} from BrainLog` });
  inp.addEventListener('change', async () => {
    try {
      await api('/api/items/auto', 'PUT', { id: it.id, auto_order: inp.checked });
      it.auto_order = inp.checked; S.item[it.id] = it;
      toast(inp.checked ? `${it.name}: ordered from BrainLog automatically` : `${it.name}: no automatic orders`);
    } catch (e) { inp.checked = !inp.checked; toast(e.message, true); }
  });
  return h('label', { class: 'switch', title: 'Order from BrainLog automatically when a van runs short' }, inp, h('span', { class: 'track' }), h('span', { class: 'small' }, 'Auto'));
}

function autoOrderCard() {
  const all = activeItems(S).filter((i) => i.tracked);
  const items = all.filter(hasOdooProduct);
  const unlinked = all.filter((i) => !hasOdooProduct(i));
  return h('div', { class: 'card', style: 'margin-top:16px' },
    h('h3', { style: 'margin-top:0' }, 'Auto-order from BrainLog'),
    h('p', { class: 'small muted' }, 'Switched on: when a van runs short before a fair (consumables) or kit is marked missing or broken, the app prepares a transfer “Send to fair van” from BrainLog. The van responsible or you confirm the delivery address, then it goes to BrainLog as To Do.'),
    h('div', { class: 'list' }, items.map((it) => h('div', { class: 'li' },
      thumb(it), h('div', { class: 'grow' }, h('div', { class: 'name' }, it.name), h('div', { class: 'sub' }, it.type === 'kit' ? 'Kit: ordered when missing or broken' : 'Consumable: ordered below minimum')),
      autoOrderSwitch(it)))),
    unlinked.length ? h('details', { class: 'cat', style: 'margin-top:10px' }, h('summary', null, `${unlinked.length} items without an Odoo product`),
      h('p', { class: 'small muted' }, `${unlinked.map((i) => i.name).join(', ')}. Link one in the Packing list (tap the item) to make it orderable.`)) : null);
}

// ============================================================ "Ordered" mark on consumables
const ORDERED_HOW = { manual: 'Ordered', odoo: 'Ordered in Odoo', shipment: 'On the way' };
function orderedText(o) {
  return [ORDERED_HOW[o.how], o.by ? `by ${o.by}` : null, o.at ? fmtWhen(o.at) : null, o.note].filter(Boolean).join(' · ');
}
async function setOrdered(vanId, it, lang, ordered, note) {
  return act(() => api('/api/ordered', 'POST', { vanId, itemId: it.id, lang: lang || '', ordered, note: note || null, by: myName() }),
    ordered ? `${it.name}${lang ? ' ' + lang : ''} marked as ordered` : 'Mark removed');
}

function orderedBox(vanId, it, lang, close) {
  const o = orderedInfo(S, vanId, it.id, lang);
  if (o && o.how !== 'manual') return h('div', { class: 'card', style: 'margin:10px 0' }, h('span', { class: 'pill amber' }, ORDERED_HOW[o.how]), ' ', h('span', { class: 'small' }, orderedText(o)));
  if (o) return h('div', { class: 'card', style: 'margin:10px 0' },
    h('div', { class: 'row' }, h('span', { class: 'pill amber' }, 'Ordered'), h('span', { class: 'small grow' }, orderedText(o)),
      h('button', { class: 'btn sm ghost', onclick: async () => { if (await setOrdered(vanId, it, lang, false)) close(); } }, 'Not ordered')));
  const note = h('input', { class: 'in', placeholder: 'Optional: where, who, when it arrives' });
  return h('div', { class: 'card', style: 'margin:10px 0' },
    h('div', { class: 'small muted' }, 'Already ordered or bought? Mark it so nobody orders it twice. The mark goes away when the van has enough.'),
    h('div', { class: 'row', style: 'margin-top:8px' }, note,
      h('button', { class: 'btn sm primary', onclick: async () => { if (await setOrdered(vanId, it, lang, true, note.value.trim())) close(); } }, 'Mark as ordered')));
}

// ============================================================ editing helpers: pencil buttons and categories
const canEditItems = () => role() === 'admin' || role() === 'ops';
function pencil(onclick, label = 'Edit') {
  if (!canEditItems()) return null;
  return h('button', { class: 'pencil', 'aria-label': label, title: label, onclick: (e) => { e.stopPropagation(); onclick(); } }, icon('pencil'));
}
const editItemBtn = (it) => pencil(() => itemSheet(it), `Edit ${it.name}`);

function categoriesSheet() {
  let list = CATEGORIES.map((c) => ({ ...c }));
  const used = (id) => S.items.filter((i) => i.category === id && !i.archived).length;
  const box = h('div', { class: 'list' });
  const draw = () => box.replaceChildren(...list.map((c, i) => h('div', { class: 'li' },
    h('input', { class: 'in grow', value: c.name, 'aria-label': 'Category name', oninput: (e) => (c.name = e.target.value) }),
    h('button', { class: 'btn sm ghost', disabled: i === 0, 'aria-label': 'Move up', onclick: () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; draw(); } }, '↑'),
    h('button', { class: 'btn sm ghost', disabled: i === list.length - 1, 'aria-label': 'Move down', onclick: () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; draw(); } }, '↓'),
    used(c.id) ? h('span', { class: 'small muted', style: 'width:70px;text-align:right' }, `${used(c.id)} items`)
      : h('button', { class: 'btn sm ghost', style: 'width:70px', onclick: () => { list.splice(i, 1); draw(); } }, 'Delete'))));
  draw();
  const close = openSheet('Categories',
    h('p', { class: 'muted', style: 'margin-top:0' }, 'Rename, reorder or add the groups items are sorted in. A category can be deleted once no item uses it (move its items first). Kit or consumable is set per item, with the pencil.'),
    box,
    h('button', { class: 'btn sm', style: 'margin-top:10px', onclick: () => { list.push({ id: 'cat-' + Math.random().toString(36).slice(2, 7), name: '' }); draw(); box.lastChild?.querySelector('input')?.focus(); } }, '+ Add category'),
    h('button', { class: 'btn primary block', style: 'margin-top:14px', onclick: async () => {
      const clean = list.map((c) => ({ id: c.id, name: c.name.trim() })).filter((c) => c.name);
      if (!clean.length) return toast('Keep at least one category', true);
      if (await act(() => api('/api/categories', 'PUT', { categories: clean }), 'Categories saved')) close();
    } }, 'Save categories'));
}
const editCatsChip = () => (canEditItems() ? h('button', { class: 'chipedit', onclick: categoriesSheet, title: 'Edit categories' }, icon('pencil'), 'Categories') : null);

function typesSheet(onDone) {
  let list = ITEM_TYPES.map((t) => ({ ...t }));
  const used = (id) => S.items.filter((i) => !i.archived && (i.kind || i.type) === id).length;
  const box = h('div', { class: 'list' });
  const draw = () => box.replaceChildren(...list.map((t, i) => h('div', { class: 'li wrap', style: 'gap:8px' },
    h('input', { class: 'in grow', style: 'min-width:140px', value: t.name, 'aria-label': 'Type name', oninput: (e) => (t.name = e.target.value) }),
    h('select', { class: 'in', style: 'width:auto', 'aria-label': 'Counted as', onchange: (e) => (t.base = e.target.value) },
      [['consumable', 'Counted: quantity'], ['kit', 'Counted: present / missing / broken']].map(([v, n]) => h('option', { value: v, selected: t.base === v }, n))),
    used(t.id) ? h('span', { class: 'small muted', style: 'width:70px;text-align:right' }, `${used(t.id)} items`)
      : h('button', { class: 'btn sm ghost', style: 'width:70px', onclick: () => { list.splice(i, 1); draw(); } }, 'Delete'))));
  draw();
  const close = openSheet('Item types',
    h('p', { class: 'muted', style: 'margin-top:0' }, 'Name the types you use (e.g. Merch, Signage, Furniture) and say how each is counted: a quantity (brochures, beer) or present / missing / broken (tents, bikes). A type can be deleted once no item uses it.'),
    box,
    h('button', { class: 'btn sm', style: 'margin-top:10px', onclick: () => { list.push({ id: 'type-' + Math.random().toString(36).slice(2, 7), name: '', base: 'consumable' }); draw(); box.lastChild?.querySelector('input')?.focus(); } }, '+ Add type'),
    h('button', { class: 'btn primary block', style: 'margin-top:14px', onclick: async () => {
      const clean = list.map((t) => ({ ...t, name: t.name.trim() })).filter((t) => t.name);
      if (!clean.length) return toast('Keep at least one type', true);
      if (await act(() => api('/api/types', 'PUT', { types: clean }), 'Types saved')) { close(); if (typeof onDone === 'function') onDone(); }
    } }, 'Save types'));
}
const editTypesChip = () => (canEditItems() ? h('button', { class: 'chipedit', onclick: () => typesSheet(), title: 'Edit item types' }, icon('pencil'), 'Types') : null);

// ============================================================ fair tracker sync
function trackerLine() {
  let last = null;
  try { last = JSON.parse(S.settings.fair_sync_last || 'null'); } catch { last = null; }
  const off = String(S.settings.fair_sync ?? '1') === '0';
  return h('p', { class: 'small muted', style: 'margin:4px 0 12px' },
    off ? 'Automatic sync with the fair tracker is off (Admin → Settings).'
      : `Synced hourly with the fair tracker${last ? `, last ${fmtWhen(last.at)}: ${last.tracker} selected fairs` : ''}. New fairs, dates and vans come in by themselves; what you change here stays.`);
}
async function syncTracker() {
  try {
    toast('Syncing with the fair tracker…');
    const r = await api('/api/fairs/sync', 'POST', {});
    await refresh();
    openSheet('Fair tracker sync',
      h('p', { class: 'muted', style: 'margin-top:0' }, `${r.tracker} selected fairs in the tracker. ${r.added.length} added, ${r.changed.length} updated, ${r.cancelled.length} cancelled.`),
      r.text ? h('pre', { class: 'small', style: 'white-space:pre-wrap;font-family:inherit' }, r.text) : h('p', null, 'Everything already matches. 👌'));
  } catch (e) { toast(e.message, true); }
}

// ============================================================ grouped alerts: many small "order" lines for one van become one card
function groupAlerts(list) {
  const groups = {};
  for (const a of list) if (a.kind === 'reorder') (groups[`${a.vanId}|${a.who}|${a.fairId}`] ||= []).push(a);
  const out = [], done = new Set();
  for (const a of list) {
    if (a.kind !== 'reorder') { out.push(a); continue; }
    const k = `${a.vanId}|${a.who}|${a.fairId}`;
    const g = groups[k];
    if (g.length < 3) { out.push(a); continue; }
    if (done.has(k)) continue;
    done.add(k);
    const fair = S.fair[a.fairId], van = S.loc[a.vanId];
    out.push({ kind: 'reorder_group', key: 'grp:' + k, severity: g.some((x) => x.severity === 'red') ? 'red' : 'amber', vanId: a.vanId, fairId: a.fairId, who: a.who, items: g,
      title: `Order ${g.length} things for ${van?.name}${fair ? ` before ${fair.name}` : ''}`,
      detail: g.map((x) => `${fmtQ(S.item[x.itemId], x.short)} ${S.item[x.itemId]?.name || x.itemId}${x.lang ? ' ' + x.lang : ''}`).join(' · ') });
  }
  return out;
}
async function orderAll(g) {
  if (!navigator.onLine) return toast('Needs signal', true);
  await act(async () => { for (const a of g.items) await api('/api/ordered', 'POST', { vanId: a.vanId, itemId: a.itemId, lang: a.lang || '', ordered: true, by: myName() }); }, `${g.items.length} items marked as ordered`);
}
const whoLabel = (who) => (who && who === person()?.name ? 'You' : CONTACTS[who] || who);

// Plain-language hint next to an Odoo connection error
function odooHint(r) {
  const e = r.error || '';
  const tips = [];
  if (/HTTP 400|HTTP 404/.test(e)) tips.push('Check that ODOO_URL is just the address, e.g. https://ahooga.odoo.com, and that ODOO_DB is the exact database name (no spaces).');
  if (/login failed|Access Denied/i.test(e)) tips.push('The login or API key is not accepted: ODOO_LOGIN must be the user\'s login email, ODOO_API_KEY a key made by that same user.');
  if (/database/i.test(e) && !tips.length) tips.push('ODOO_DB must be the exact database name.');
  return tips.length ? h('div', { class: 'small', style: 'margin-top:8px' }, tips.join(' '), ' Fix the values under Settings → Connections and press Test again.') : null;
}

// ============================================================ product photos (only from Odoo, only when it has one)
const THUMBS = {};   // productId -> object URL | 'none' | Promise
function productId(it) { const v = Object.values(it?.odoo_products || {}).find((x) => Number(x) > 0); return v ? Number(v) : null; }
function thumb(it) {
  const id = productId(it);
  if (!id || !S?.config?.odooConnected || window.__PREVIEW__ || THUMBS[id] === 'none') return null;
  const img = h('img', { class: 'thumb', alt: '', loading: 'lazy' });
  const show = (u) => { if (u && u !== 'none') img.src = u; else img.remove(); };
  if (typeof THUMBS[id] === 'string') { show(THUMBS[id]); return img; }
  THUMBS[id] ||= fetch(`/api/odoo/image/${id}`, { headers: authHeader() })
    .then((r) => (r.ok ? r.blob() : null)).then((b) => (THUMBS[id] = b ? URL.createObjectURL(b) : 'none')).catch(() => (THUMBS[id] = 'none'));
  THUMBS[id].then?.(show);
  return img;
}

// Photo header from ahooga.bike with a title on top (decorative: the page works without it, e.g. offline)
function hero(title, sub, photo) {
  return h('div', { class: 'hero', style: `--photo:url("${PHOTO(photo, 1400)}")` },
    h('div', null, sub ? h('div', { class: 'hero-sub' }, sub) : null, h('h1', null, title)));
}

// ============================================================ boot
// Runs after the whole file is loaded, so every helper defined anywhere above or below exists
// (code that runs straight away while the file loads can't see later definitions).
function boot() {
  {
    const drafts = safeParse(localStorage.getItem('fv_drafts'), {});
    L = drafts.L || null;
    R = drafts.R || null;
    const cached = token ? safeParse(localStorage.getItem('fv_state'), null) : null;
    if (cached) { loadState(cached); render(); }
    refresh(!!cached);
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  window.addEventListener('online', () => { offline = false; flushQueue().then(() => refresh()); });
  window.addEventListener('offline', () => { offline = true; render(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
  setInterval(() => {
    const r = route().page;
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
    if (QUEUE.length) flushQueue();
    if (document.visibilityState === 'visible' && !sheetOpen && !typing && !['log', 'report'].includes(r)) refresh();
  }, 60000);

}
queueMicrotask(boot);
