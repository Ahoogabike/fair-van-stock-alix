// Shared business logic: used by the browser app and by the Worker cron (alerts + digest).
// Pure functions over the state object returned by GET /api/state.

export const LANGS = ['EN', 'DE', 'FR', 'NL'];
export const CATEGORIES = [
  { id: 'bikes', name: 'Bikes & Technical' },
  { id: 'stand', name: 'Stand & Branding' },
  { id: 'marketing', name: 'Marketing & Sales' },
  { id: 'tools', name: 'Stand Tools & Consumables' },
];
// Dates people read: "Sat 16 Jan", the year only when it is not within the coming months
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function niceDate(iso, { weekday = true } = {}) {
  if (!iso) return '';
  const d = new Date(String(iso).slice(0, 10) + 'T12:00:00Z');
  if (isNaN(d)) return String(iso);
  const far = Math.abs(d - Date.now()) > 300 * 86400000;
  return `${weekday ? WD[d.getUTCDay()] + ' ' : ''}${d.getUTCDate()} ${MO[d.getUTCMonth()]}${far ? ' ' + d.getUTCFullYear() : ''}`;
}
// "Sat 16 – Mon 18 Jan", "Fri 30 Jan – Sun 1 Feb"
export function niceRange(start, end) {
  if (!end || end === start) return niceDate(start);
  const a = new Date(start + 'T12:00:00Z'), b = new Date(end + 'T12:00:00Z');
  if (a.getUTCMonth() === b.getUTCMonth() && a.getUTCFullYear() === b.getUTCFullYear()) return `${WD[a.getUTCDay()]} ${a.getUTCDate()} – ${niceDate(end)}`;
  return `${niceDate(start)} – ${niceDate(end)}`;
}

export const DEFAULT_CATEGORIES = CATEGORIES.map((c) => ({ ...c }));
// Categories can be renamed, added and reordered (settings key "categories"). Updated in place so every view follows.
export function applyCategories(settings) {
  let list = null;
  try { list = JSON.parse(settings?.categories || 'null'); } catch { list = null; }
  if (!Array.isArray(list) || !list.length) list = DEFAULT_CATEGORIES;
  CATEGORIES.splice(0, CATEGORIES.length, ...list.filter((c) => c && c.id && c.name).map((c) => ({ id: String(c.id), name: String(c.name) })));
}

// Item types: how they are named, and whether they are counted as kit (present / missing / broken) or consumable (quantity)
export const DEFAULT_TYPES = [{ id: 'consumable', name: 'Consumable', base: 'consumable' }, { id: 'kit', name: 'Kit', base: 'kit' }];
export const ITEM_TYPES = DEFAULT_TYPES.map((t) => ({ ...t }));
export function applyTypes(settings) {
  let list = null;
  try { list = JSON.parse(settings?.item_types || 'null'); } catch { list = null; }
  if (!Array.isArray(list) || !list.length) list = DEFAULT_TYPES;
  ITEM_TYPES.splice(0, ITEM_TYPES.length, ...list.filter((t) => t && t.id && t.name).map((t) => ({ id: String(t.id), name: String(t.name), base: t.base === 'kit' ? 'kit' : 'consumable' })));
}
export const typeOf = (it) => ITEM_TYPES.find((t) => t.id === (it?.kind || it?.type)) || ITEM_TYPES.find((t) => t.id === it?.type) || { id: it?.type, name: it?.type === 'kit' ? 'Kit' : 'Consumable', base: it?.type };

export const KIT_STATUS = [
  { id: 'packed', label: 'Packed' },
  { id: 'ordered', label: 'Ordered' },
  { id: 'missing', label: 'Missing' },
  { id: 'broken', label: 'Broken' },
  { id: 'not_needed', label: 'N/A' },
];
export const CONTACTS = {
  Daniel: 'Daniel (van captain, orders and buys locally)',
  Julia: 'Julia (marketing ordering)',
  Supply: 'Supply (bikes/technical)',
  Mass: 'Mass (price lists, order forms)',
  Alix: 'Alix (stand & branding)',
};
const MERCH = /\b(caps?|t-?shirts?|tee-?shirts?|sweaters?|sweatshirts?|hoodies?)\b/i;

export const OPEN_RESTOCK = ['awaiting_address', 'sent', 'failed'];
export const RESTOCK_STATUS = { awaiting_address: 'Address needed', sent: 'In Odoo', failed: 'Odoo error', delivered: 'Delivered', cancelled: 'Cancelled' };

// Odoo product and quantity for an app quantity of an item
export function odooLine(item, lang, qty) {
  const p = item.odoo_products || {};
  const pid = p[lang || ''] ?? p[''] ?? null;
  const pack = Number(item.odoo_pack) || 1;
  const raw = Math.round(Number(qty) * (Number(item.odoo_factor) || 1) * 1000) / 1000;
  return { odooProductId: pid ? Number(pid) : null, odooQty: Math.max(pack, Math.ceil(Math.round((raw / pack) * 1000) / 1000) * pack) };
}

// Van shortages of auto-order items that the home holder can't cover: these become restock requests.
// Quantity tops the van up to one fair's use (or the minimum if that is higher). Lines already on order are skipped.
// Is this item already on its way to the van? A manual "Ordered" mark, a restock sent to Odoo, or a shipment on the way.
export function orderedInfo(state, vanId, itemId, lang = '') {
  const m = state.orderedIndex?.[`${vanId}|${itemId}|${lang || ''}`];
  if (m) return { how: 'manual', by: m.by, at: m.at, note: m.note };
  const r = (state.restocks || []).find((x) => x.van_id === vanId && x.status === 'sent' && (x.lines || []).some((l) => l.itemId === itemId && (l.lang || '') === (lang || '')));
  if (r) return { how: 'odoo', by: r.confirmed_by, at: r.confirmed_at, note: r.odoo_name };
  const sh = (state.shipments || []).find((x) => x.to_id === vanId && x.status === 'in_transit' && (x.lines || []).some((l) => l.itemId === itemId && (l.lang || '') === (lang || '')));
  if (sh) return { how: 'shipment', by: sh.sent_by, at: sh.created_at, note: sh.eta ? `expected ${niceDate(sh.eta)}` : null };
  return null;
}

// An item can be ordered from BrainLog when it has an Odoo product
export const hasOdooProduct = (it) => Object.values(it?.odoo_products || {}).some((v) => Number(v) > 0);

// Arrival deadline → Odoo scheduled date: N working days earlier, so BrainLog has time to pick and ship
export function scheduledFor(arriveISO, workDays = 3) {
  if (!arriveISO) return null;
  const d = new Date(arriveISO + 'T00:00:00Z');
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() - 1);   // delivered by Friday if due on a weekend
  let left = Math.max(0, Number(workDays) || 0);
  while (left > 0) { d.setUTCDate(d.getUTCDate() - 1); const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6) left -= 1; }
  return d.toISOString().slice(0, 10);
}

export function restockNeeds(state, today = todayISO()) {
  const horizon = setting(state, 'horizon_days', 30);
  const out = [];
  for (const van of state.vans) {
    const fair = nextFair(state, van.id, today);
    if (!fair || daysBetween(today, fair.start_date) > horizon) continue;
    for (const it of activeItems(state)) {
      if (!it.auto_order || !it.tracked) continue;
      if (it.type === 'kit') {
        // Kit is ordered when it is marked missing or broken in the van
        const { needed, min } = minFor(it, van.id);
        if (!needed) continue;
        const st = kitStatus(state, van.id, it.id).status;
        if (!['missing', 'broken'].includes(st)) continue;
        const r = state.restockIndex?.[`${van.id}|${it.id}|`];
        if (r && r.status !== 'awaiting_address') continue;
        out.push({ vanId: van.id, fairId: fair.id, itemId: it.id, lang: '', qty: Math.max(1, Number(min) || 1) });
        continue;
      }
      if (it.type !== 'consumable') continue;
      const { needed, min: baseMin } = minFor(it, van.id);
      if (!needed || !baseMin) continue;
      const factor = fairFactor(fair);
      const min = Math.ceil(baseMin * factor);
      for (const lang of langsFor(it, fair)) {
        const have = qtyAt(state, van.id, it.id, lang);
        if (have >= min) continue;
        const home = van.home_holder_id;
        if (home && qtyAt(state, home, it.id, lang) >= min - have) continue;
        const r = state.restockIndex?.[`${van.id}|${it.id}|${lang}`];
        if (r && r.status !== 'awaiting_address') continue;
        if (!r && orderedInfo(state, van.id, it.id, lang)) continue;   // marked ordered or already on its way
        const target = Math.ceil(Math.max(baseMin, Number(it.usage_per_fair) || 0) * factor);
        out.push({ vanId: van.id, fairId: fair.id, itemId: it.id, lang, qty: Math.round((target - have) * 100) / 100 });
      }
    }
  }
  return out;
}

export const fairFactor = (fair) => Math.max(0.1, Number(fair?.material_factor) || 1);

// Vans a person sees: someone with their own van sees only that van, even when they are captain of
// another van at a fair. Only people without a van (occasional captains like Stuart) get the vans they drive.
export function visibleVanIds(fairs, person, today = todayISO()) {
  if (person?.van_id) return [person.van_id];
  const ids = new Set();
  for (const f of fairs || []) if (f.captain_id === person?.id && f.van_id && f.end_date >= today) ids.add(f.van_id);
  return [...ids];
}

// Who is responsible for the van at a fair: the fair's captain, else the van's usual person
export function captainOf(state, fair) {
  if (!fair) return null;
  const people = state.people || [];
  return people.find((p) => p.id === fair.captain_id) || people.find((p) => p.van_id && p.van_id === fair.van_id) || null;
}

// A van's upcoming fairs in order, with handovers whenever the responsible person changes
export function vanRoute(state, vanId, today = todayISO(), limit = 12) {
  const fairs = upcomingFairs(state, vanId, today).slice(0, limit);
  const out = [];
  let prev = null;
  for (const f of fairs) {
    const cap = captainOf(state, f);
    if (prev) {
      const gap = daysBetween(prev.fair.end_date, f.start_date);
      const handover = (prev.cap?.id || null) !== (cap?.id || null);
      out.push({ kind: 'between', from: prev.fair, to: f, gap, handover, fromPerson: prev.cap, toPerson: cap, overlap: gap < 0 });
    }
    out.push({ kind: 'fair', fair: f, captain: cap });
    prev = { fair: f, cap };
  }
  return out;
}

// What a person may see. Van responsibles (role rep) only get the vans they are responsible for,
// their own garage and what concerns them. Used by the server before sending data.
export function scopeState(state, person) {
  const people = (state.people || []).map(({ pin_hash, access_key, ...p }) => ({ ...p, has_link: !!access_key }));
  if (!person || person.role !== 'rep') return { ...state, people, scope: { role: person?.role || 'admin' } };
  const vans = new Set(visibleVanIds(state.fairs, person));
  const hold = person.location_id || null;
  const own = new Set([...vans, hold].filter(Boolean));
  return {
    ...state,
    scope: { role: 'rep', vanIds: [...vans], holderId: hold },
    people: people.map((p) => ({ id: p.id, name: p.name, role: p.role, van_id: p.van_id, location_id: p.location_id })),
    locations: (state.locations || []).filter((x) => x.kind !== 'van' || vans.has(x.id))
      .map((x) => (own.has(x.id) ? x : { ...x, address: {}, last_checked: null, odoo_location_id: null, payload_kg: null })),
    stock: (state.stock || []).filter((x) => own.has(x.location_id)),
    vanKit: (state.vanKit || []).filter((x) => vans.has(x.van_id)),
    fairs: (state.fairs || []).filter((x) => vans.has(x.van_id) || x.captain_id === person.id),
    movements: (state.movements || []).filter((m) => own.has(m.from_id) || own.has(m.to_id)),
    reports: (state.reports || []).filter((r) => vans.has(r.van_id)),
    ordered: (state.ordered || []).filter((r) => vans.has(r.van_id)),
    restocks: (state.restocks || []).filter((r) => vans.has(r.van_id)),
    shipments: (state.shipments || []).filter((x) => own.has(x.to_id) || own.has(x.from_id)),
    notifications: (state.notifications || []).filter((n) => n.van_id && own.has(n.van_id)),
    settings: Object.fromEntries(Object.entries(state.settings || {}).filter(([k]) => !k.startsWith('odoo_') && !k.endsWith('_notify'))),
    config: { ...(state.config || {}), odooUrl: '' },
  };
}

// Server-side permission check for changes. Returns an error message, or null when allowed.
// person.van_ids: the vans this person is responsible for (set by the server from the fairs).
export function denyReason(person, action, body = {}) {
  if (!person) return 'Log in first';
  const role = person.role;
  if (role === 'admin') return null;
  const opsOnly = ['items', 'fairs', 'locations', 'addresses', 'shipment', 'item_auto', 'export', 'cron', 'snooze', 'odoo_test', 'stock_any'];
  const adminOnly = ['people', 'settings', 'link'];
  if (adminOnly.includes(action)) return 'Only an admin can change this';
  if (role === 'ops') return null;
  if (opsOnly.includes(action)) return 'Only Julia or an admin can do this';
  // rep
  const vans = person.van_ids || (person.van_id ? [person.van_id] : []);
  const hold = person.location_id;
  const ownVan = (id) => !!id && vans.includes(id);
  const ownLoc = (id) => !!id && (id === hold || vans.includes(id));
  if (['kit', 'report', 'restock', 'ordered'].includes(action)) return ownVan(body.vanId) ? null : 'You can only update a van you are responsible for';
  if (action === 'stockcheck') return ownLoc(body.locationId) ? null : 'You can only count your own van or garage';
  if (action === 'arrive') return ownLoc(body.toId) ? null : 'This shipment is not for you';
  if (action === 'movement') {
    if (body.type === 'swap') return ownVan(body.vanId) ? null : 'You can only swap in your own van';
    const okFrom = !body.from || ownLoc(body.from) || (body.type === 'received' && body.from === 'brainlog');
    const okTo = ownLoc(body.to) || (body.type === 'returned' && ['brainlog', 'brussels'].includes(body.to));
    return okFrom && okTo ? null : 'You can only log movements for your own van or garage';
  }
  return null;
}

// Closure periods (e.g. Christmas): [{from, to, label}]
export function closures(state) {
  try { const c = JSON.parse(state.settings?.closures || '[]'); return Array.isArray(c) ? c : []; } catch { return []; }
}
export function closureAt(state, dateISO) {
  return closures(state).find((c) => dateISO >= c.from && dateISO <= c.to) || null;
}
// A delivery date that falls in a closure moves to the last working day before it
export function beforeClosures(state, dateISO) {
  const c = dateISO && closureAt(state, dateISO);
  if (!c) return dateISO;
  return new Date(Date.parse(c.from + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
}

export const isMerch = (name) => MERCH.test(name || '');
export const MERCH_NOTE = 'Dealer merch, keep at BrainLog.';

export function setting(state, key, fallback) {
  const v = state.settings?.[key];
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isNaN(n) ? v : n;
}

export function todayISO(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

export function daysBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

// { needed, min } for an item in a van. min null = needed but no minimum set yet.
export function minFor(item, vanId) {
  const ov = item.min_overrides || {};
  const v = Object.prototype.hasOwnProperty.call(ov, vanId) ? ov[vanId] : item.min_default;
  if (v === 0) return { needed: false, min: 0 };
  return { needed: true, min: v === null || v === undefined ? null : Number(v) };
}

export function qtyAt(state, locId, itemId, lang = '') {
  const r = state.stockIndex?.[`${locId}|${itemId}|${lang || ''}`];
  return r ? Number(r.qty) : 0;
}

export function kitStatus(state, vanId, itemId) {
  return state.kitIndex?.[`${vanId}|${itemId}`] || { status: 'not_packed' };
}

// Builds lookup indexes in place. Call after fetching state.
export function indexState(state) {
  applyCategories(state.settings);
  applyTypes(state.settings);
  state.stockIndex = {};
  for (const r of state.stock || []) state.stockIndex[`${r.location_id}|${r.item_id}|${r.lang || ''}`] = r;
  state.kitIndex = {};
  for (const r of state.vanKit || []) state.kitIndex[`${r.van_id}|${r.item_id}`] = r;
  state.orderedIndex = {};
  for (const r of state.ordered || []) state.orderedIndex[`${r.van_id}|${r.item_id}|${r.lang || ''}`] = r;
  state.loc = Object.fromEntries((state.locations || []).map((l) => [l.id, l]));
  state.item = Object.fromEntries((state.items || []).map((i) => [i.id, i]));
  state.fair = Object.fromEntries((state.fairs || []).map((f) => [f.id, f]));
  state.vans = (state.locations || []).filter((l) => l.kind === 'van');
  state.restockIndex = {};
  for (const r of state.restocks || []) {
    if (!OPEN_RESTOCK.includes(r.status)) continue;
    for (const l of r.lines || []) state.restockIndex[`${r.van_id}|${l.itemId}|${l.lang || ''}`] = r;
  }
  state.holders = (state.locations || []).filter((l) => l.kind === 'holder');
  return state;
}

export const activeItems = (state) => (state.items || []).filter((i) => !i.archived);

export function upcomingFairs(state, vanId, today = todayISO()) {
  return (state.fairs || [])
    .filter((f) => f.van_id === vanId && f.status !== 'cancelled' && f.end_date >= today)
    .sort((a, b) => a.start_date.localeCompare(b.start_date));
}

export function nextFair(state, vanId, today = todayISO()) {
  return upcomingFairs(state, vanId, today)[0] || null;
}

// Languages that matter for a by-language item in a van: the next fair's languages.
export function langsFor(item, fair) {
  if (!item.by_language) return [''];
  return fair && fair.languages?.length ? fair.languages : [];
}

// How ready a van is for its next fair: share of needed items that are on board.
// Kit counts when packed; consumables when at their minimum (× the fair's material multiplier) in each fair language.
export function vanReadiness(state, vanId, fair = nextFair(state, vanId)) {
  let ready = 0, total = 0;
  const factor = fair ? Math.max(0.1, Number(fair.material_factor) || 1) : 1;
  for (const it of activeItems(state)) {
    if (!it.tracked) continue;
    const { needed, min } = minFor(it, vanId);
    if (!needed) continue;
    if (it.type === 'kit') {
      const st = kitStatus(state, vanId, it.id).status;
      if (st === 'not_needed') continue;
      total += 1; if (st === 'packed') ready += 1;
      continue;
    }
    for (const lang of langsFor(it, fair)) {
      total += 1;
      const have = qtyAt(state, vanId, it.id, lang);
      if (min ? have >= Math.ceil(min * factor) : have > 0) ready += 1;
    }
  }
  return { ready, total, pct: total ? Math.round((ready / total) * 100) : 0 };
}

export function vanWeight(state, vanId) {
  const bikeKg = setting(state, 'bike_weight_kg', 20);
  const van = state.loc[vanId];
  let kg = (van?.bikes || 0) * bikeKg;
  for (const it of activeItems(state)) {
    if (it.type === 'kit') {
      const k = kitStatus(state, vanId, it.id);
      if (k.status === 'packed') {
        const n = k.count ?? minFor(it, vanId).min ?? 1;
        kg += (it.weight_kg || 0) * n;
      }
    } else {
      const rows = (state.stock || []).filter((r) => r.location_id === vanId && r.item_id === it.id);
      for (const r of rows) kg += (it.weight_kg || 0) * Number(r.qty || 0);
    }
  }
  return { kg: Math.round(kg), payload: van?.payload_kg || null, pct: van?.payload_kg ? kg / van.payload_kg : null };
}

const fmtQty = (item, n) => `${Math.round(n * 10) / 10} ${item.unit === 'box' ? (n === 1 ? 'box' : 'boxes') : ''}`.trim();
const langTag = (l) => (l ? ` ${l}` : '');

// Main reorder / alert engine. Returns sorted alerts (snoozed ones removed, listed in .snoozed).
export function computeAlerts(state, today = todayISO()) {
  const horizon = setting(state, 'horizon_days', 30);
  const urgentDays = setting(state, 'urgent_days', 7);
  const checkDays = setting(state, 'stock_check_days', 14);
  const warnPct = setting(state, 'weight_warn_pct', 90) / 100;
  const alerts = [];
  const add = (a) => alerts.push(a);
  const holders = state.holders;
  const people = state.people || [];
  const repOf = (locId) => people.find((p) => p.location_id === locId)?.name || state.loc[locId]?.name;
  const holderLowSeen = new Set();

  for (const van of state.vans) {
    const fair = nextFair(state, van.id, today);
    const days = fair ? daysBetween(today, fair.start_date) : null;
    const inHorizon = fair && days <= horizon;
    const urgent = fair && days <= urgentDays;
    const sev = urgent ? 'red' : 'amber';
    const home = van.home_holder_id;

    if (inHorizon) {
      for (const it of activeItems(state)) {
        if (it.type !== 'consumable' || !it.tracked) continue;
        const { needed, min: baseMin } = minFor(it, van.id);
        if (!needed || !baseMin) continue;
        const min = Math.ceil(baseMin * fairFactor(fair));
        for (const lang of langsFor(it, fair)) {
          const have = qtyAt(state, van.id, it.id, lang);
          const homeQty = home ? qtyAt(state, home, it.id, lang) : 0;
          const onOrder = (it.auto_order && state.restockIndex?.[`${van.id}|${it.id}|${lang}`]) || orderedInfo(state, van.id, it.id, lang);
          if (have < min && !onOrder) {
            const short = min - have;
            const base = { vanId: van.id, fairId: fair.id, itemId: it.id, lang, contact: it.contact, short };
            const label = `${it.name}${langTag(lang)}`;
            if (home && homeQty >= short) {
              add({ ...base, key: `load:${van.id}:${it.id}:${lang}`, kind: 'load', severity: sev,
                title: `Load ${fmtQty(it, short)} ${label} into ${van.name}`,
                detail: `From ${state.loc[home].name} (has ${fmtQty(it, homeQty)}) before ${fair.name}`,
                who: repOf(home) });
            } else {
              const donor = holders.filter((h) => h.id !== home).find((h) => qtyAt(state, h.id, it.id, lang) >= short);
              if (donor) {
                add({ ...base, key: `ship:${van.id}:${it.id}:${lang}`, kind: 'ship', severity: sev,
                  title: `Ship ${fmtQty(it, short)} ${label} to ${home ? state.loc[home].name : van.name}`,
                  detail: `${donor.name} has ${fmtQty(it, qtyAt(state, donor.id, it.id, lang))}. Needed for ${fair.name} (${niceDate(fair.start_date)})`,
                  who: 'Julia' });
              } else {
                add({ ...base, key: `reorder:${van.id}:${it.id}:${lang}`, kind: 'reorder', severity: 'red',
                  title: `Order ${fmtQty(it, short)} ${label} for ${van.name}`,
                  detail: `Not enough in any garage or at BrainLog. Needed for ${fair.name} (${niceDate(fair.start_date)})`, who: it.contact });
              }
            }
          }
          // Holder rule (per-language print: brochures under 2 boxes etc.), only when the van itself is covered
          if (it.by_language && have >= min && home && homeQty < baseMin && !holderLowSeen.has(`${home}:${it.id}:${lang}`)) {
            holderLowSeen.add(`${home}:${it.id}:${lang}`);
            add({ key: `holder:${home}:${it.id}:${lang}`, kind: 'holder_low', severity: 'amber', vanId: van.id,
              fairId: fair.id, itemId: it.id, lang, contact: it.contact, who: it.contact,
              title: `${state.loc[home].name} low on ${it.name}${langTag(lang)}`,
              detail: `Has ${fmtQty(it, homeQty)}, minimum per fair is ${fmtQty(it, min)}. ${van.name} has ${fair.name} in ${days} days` });
          }
        }
      }

      // Kit: one alert per van per contact
      const byContact = {};
      for (const it of activeItems(state)) {
        if (it.type !== 'kit' || !it.tracked) continue;
        if (!minFor(it, van.id).needed) continue;
        const k = kitStatus(state, van.id, it.id);
        if (['missing', 'broken', 'not_packed'].includes(k.status)) {
          (byContact[it.contact] ||= { missing: [], broken: [], not_packed: [] })[k.status].push(it.name);
        }
      }
      for (const [contact, g] of Object.entries(byContact)) {
        const bad = g.missing.length + g.broken.length;
        const parts = [];
        if (g.missing.length) parts.push(`${g.missing.length} missing`);
        if (g.broken.length) parts.push(`${g.broken.length} broken`);
        if (g.not_packed.length) parts.push(`${g.not_packed.length} not packed`);
        const list = [...g.broken.map((n) => n + ' (broken)'), ...g.missing.map((n) => n + ' (missing)'), ...g.not_packed];
        add({ key: `kit:${van.id}:${contact}:${bad ? 'bad' : 'unpacked'}`, kind: 'kit',
          severity: bad && urgent ? 'red' : 'amber', vanId: van.id, fairId: fair.id, contact, who: contact,
          title: `${van.name} kit (${contact}): ${parts.join(', ')}`, detail: list.join(', '), items: list });
      }
    }

    // Weight
    const w = vanWeight(state, van.id);
    if (w.payload && w.pct >= warnPct) {
      add({ key: `weight:${van.id}:${w.pct > 1 ? 'over' : 'near'}`, kind: 'weight', severity: w.pct > 1 ? 'red' : 'amber',
        vanId: van.id, who: repOf(home),
        title: `${van.name} ${w.pct > 1 ? 'over' : 'close to'} payload: ~${w.kg} / ${w.payload} kg`,
        detail: 'Estimated from item weights and bikes. Edit weights in Admin.' });
    }

    // Double-booked van
    const up = upcomingFairs(state, van.id, today);
    for (let i = 0; i < up.length; i++) {
      for (let j = i + 1; j < up.length; j++) {
        const a = up[i], b = up[j];
        if (b.start_date > a.end_date) break;
        add({ key: `conflict:${a.id}:${b.id}`, kind: 'conflict', severity: 'amber', vanId: van.id, who: 'Julia',
          title: `${van.name} double-booked`, detail: `${a.name} (${niceDate(a.start_date)}) overlaps ${b.name} (${niceDate(b.start_date)})` });
      }
    }
  }

  // Restock requests
  for (const r of state.restocks || []) {
    if (!OPEN_RESTOCK.includes(r.status)) continue;
    const van = state.loc[r.van_id];
    const fair = state.fair?.[r.fair_id];
    const days = fair ? daysBetween(today, fair.start_date) : null;
    const lines = (r.lines || []).map((l) => { const it = state.item[l.itemId]; return it ? `${fmtQty(it, l.qty)} ${it.name}${langTag(l.lang)}` : l.itemId; }).join(', ');
    const base = { vanId: r.van_id, fairId: r.fair_id, restockId: r.id, detail: `${lines}${fair ? ` · for ${fair.name}` : ''}` };
    if (r.status === 'awaiting_address') {
      add({ ...base, key: `restock:${r.id}:address`, kind: 'restock_address', severity: days !== null && days <= urgentDays ? 'red' : 'amber',
        title: `Confirm delivery address: ${van?.name} restock`, who: repOf(van?.home_holder_id) || 'Julia' });
    } else if (r.status === 'failed') {
      add({ ...base, key: `restock:${r.id}:failed`, kind: 'restock_failed', severity: 'red', who: 'Julia',
        title: `Odoo transfer failed for ${van?.name}`, detail: `${r.error || 'Unknown error'} · ${lines}` });
    } else {
      add({ ...base, key: `restock:${r.id}:sent`, kind: 'restock_sent', severity: 'info', who: 'Julia',
        title: `On its way from BrainLog to ${van?.name}${r.odoo_name ? ` (${r.odoo_name})` : ''}`, detail: `${base.detail}. Tap Arrived when it is there.` });
    }
  }

  // Shipments that should have arrived
  for (const sh of state.shipments || []) {
    if (sh.status !== 'in_transit' || !sh.eta || sh.eta >= today) continue;
    const to = state.loc[sh.to_id];
    const holderPerson = (state.people || []).find((p) => p.location_id === sh.to_id || p.van_id === sh.to_id);
    add({ key: `shipment:${sh.id}:late`, kind: 'shipment_late', severity: 'amber', vanId: to?.kind === 'van' ? to.id : null, shipmentId: sh.id,
      who: holderPerson?.name || 'Julia', title: `Has the shipment to ${to?.name || sh.to_id} arrived?`,
      detail: `Expected ${niceDate(sh.eta)}. Tap Arrived when it's there, or check with ${sh.sent_by || 'Julia'}.` });
  }

  // Closures: warn before the office closes while things are still open
  for (const c of closures(state)) {
    const until = daysBetween(today, c.from);
    if (until < 0 || until > 14) continue;
    const open = alerts.filter((a) => ['reorder', 'ship', 'restock_address', 'kit'].includes(a.kind)).length;
    if (!open) continue;
    const last = beforeClosures(state, c.from);
    add({ key: `closure:${c.from}`, kind: 'closure', severity: until <= 5 ? 'red' : 'amber', who: 'Julia',
      title: `${c.label || 'Closed'} ${niceDate(c.from)} to ${niceDate(c.to)}: send orders by ${niceDate(last)}`,
      detail: `${open} open order or packing issue(s). Nothing ships during the closure.` });
  }

  // Stock check reminder per holder
  for (const h of holders) {
    const age = h.last_checked ? daysBetween(h.last_checked.slice(0, 10), today) : null;
    if (age === null || age >= checkDays) {
      add({ key: `check:${h.id}:${h.last_checked || 'never'}`, kind: 'stock_check', severity: 'info', who: 'Julia',
        title: `Check stock with ${h.name}`,
        detail: age === null ? 'Never checked in the app' : `Last checked ${age} days ago` });
    }
  }

  const now = new Date().toISOString();
  const st = state.alertStateIndex || Object.fromEntries((state.alertState || []).map((a) => [a.key, a]));
  const visible = [], snoozed = [];
  for (const a of alerts) (st[a.key]?.snooze_until && st[a.key].snooze_until > now ? snoozed : visible).push(a);
  const rank = { red: 0, amber: 1, info: 2 };
  visible.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.vanId || '').localeCompare(b.vanId || ''));
  visible.snoozed = snoozed;
  return visible;
}

// Shortages for a van's next fair, for the "what's short" summary
export function vanShortList(alerts, vanId) {
  return alerts.filter((a) => a.vanId === vanId && ['load', 'ship', 'reorder', 'kit', 'restock_address', 'restock_failed', 'restock_sent'].includes(a.kind));
}

export function toCSV(rows, cols) {
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  cols = cols || (rows[0] ? Object.keys(rows[0]) : []);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}
