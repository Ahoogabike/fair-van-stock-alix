// Ahooga Fair Vans: Cloudflare Worker (API + cron). Static app is served from /public by Workers Assets.
import { indexState, computeAlerts, minFor, toCSV, nextFair, todayISO, daysBetween, setting, restockNeeds, odooLine, OPEN_RESTOCK, scopeState, denyReason } from '../public/logic.js';
import { odooReady, createRestockTransfer, testOdoo } from './odoo.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
const bad = (msg, status = 400) => json({ error: msg }, status);
const now = () => new Date().toISOString();

const ITEM_COLS = ['id', 'name', 'category', 'type', 'contact', 'by_language', 'unit', 'box_size', 'min_default',
  'min_overrides', 'usage_per_fair', 'weight_kg', 'tracked', 'note', 'archived', 'sort',
  'auto_order', 'odoo_products', 'odoo_factor', 'odoo_pack', 'odoo_unit'];
const FAIR_COLS = ['id', 'name', 'start_date', 'end_date', 'city', 'country', 'languages', 'van_id', 'status', 'note', 'address'];
const LOC_COLS = ['id', 'name', 'kind', 'country', 'home_holder_id', 'payload_kg', 'bikes', 'last_checked', 'sort', 'address', 'odoo_location_id'];
const PEOPLE_COLS = ['id', 'name', 'role', 'location_id', 'van_id', 'email', 'notify', 'sort'];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      const p = url.pathname.replace(/\/+$/, '');
      if (p === '/api/people-public' && request.method === 'GET') return json(await peoplePublic(env.DB));
      if (p === '/api/login' && request.method === 'POST') return await login(env, await request.json().catch(() => ({})));
      const who = await authPerson(env, request);
      if (!who) return bad('Please log in again', 401);
      return await route(request, env, ctx, url, who);
    } catch (e) {
      console.error(e);
      return bad(e.message || 'Server error', 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env, event.cron));
  },
};

async function route(req, env, ctx, url, who) {
  const p = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  const body = m === 'GET' || m === 'DELETE' ? null : await req.json().catch(() => ({}));
  const db = env.DB;
  url.__who = who.id;
  if (body) { body.by = who.name; }
  const denied = permission(who, p, m, body);
  if (denied) return bad(denied, 403);

  // Offline sync: phones replay queued requests with a clientId. Apply each one once.
  if (body?.clientId) {
    const seen = await db.prepare('SELECT 1 FROM client_ops WHERE client_id = ?').bind(body.clientId).first();
    if (seen) return json({ ok: true, duplicate: true });
    const res = await route2(req, env, ctx, url, p, m, body, db);
    if (res.status < 300) await db.prepare('INSERT OR IGNORE INTO client_ops (client_id, at) VALUES (?, ?)').bind(body.clientId, now()).run();
    return res;
  }
  return route2(req, env, ctx, url, p, m, body, db);
}

// Every change that can affect stock or fairs re-checks which restocks are needed, so they appear immediately
async function route2(req, env, ctx, url, p, m, body, db) {
  const res = await route3(req, env, ctx, url, p, m, body, db);
  if (res.status === 200 && p === '/api/state') return res;
  if (m !== 'GET' && res.status < 300 && !p.startsWith('/api/restocks') && !p.startsWith('/api/notifications')) {
    try { await syncRestocks(env, ctx); } catch (e) { console.error('restock sync', e); }
  }
  return res;
}

async function route3(req, env, ctx, url, p, m, body, db) {

  if (p === '/api/ping') return json({ ok: true });
  if (p === '/api/state' && m === 'GET') {
    const st = await loadState(db, env);
    const who = await db.prepare('SELECT * FROM people WHERE id = ?').bind(url.__who).first();
    return json({ ...scopeState(st, who), me: who ? { id: who.id, name: who.name, role: who.role, van_id: who.van_id, location_id: who.location_id } : null });
  }
  if (p === '/api/people/pin' && m === 'PUT') {
    const pin = String(body.pin || '');
    if (!/^\d{4,8}$/.test(pin)) throw new Error('PIN must be 4 to 8 digits');
    await db.prepare('UPDATE people SET pin_hash = ? WHERE id = ?').bind(await pinHash(env, body.id, pin), body.id).run();
    await db.prepare('DELETE FROM login_fails WHERE person_id = ?').bind(body.id).run();
    return json({ ok: true });
  }

  if (p === '/api/movement' && m === 'POST') return json(await postMovement(db, body));
  if (p === '/api/report' && m === 'POST') {
    const r = await postReport(db, body);
    ctx.waitUntil(notify(env, 'report', r.title, r.text));
    if (r.replace.length) ctx.waitUntil(notifyReplacement(env, r.replace, body.by));
    return json({ ok: true, id: r.id });
  }
  if (p === '/api/kit' && m === 'POST') {
    const r = await postKit(db, body);
    if (r.replace) ctx.waitUntil(notifyReplacement(env, [r.replace], body.by));
    return json({ ok: true });
  }

  // Restocks: confirm the delivery address → draft Odoo transfer
  let rm;
  if ((rm = p.match(/^\/api\/restocks\/(\d+)\/(confirm|cancel|delivered|reopen)$/)) && m === 'POST') {
    return json(await restockAction(env, Number(rm[1]), rm[2], body, url.__who));
  }
  if (p === '/api/odoo/test' && m === 'POST') {
    const st = indexState(await loadState(db, env));
    const prods = [];
    for (const it of st.items.filter((i) => i.auto_order && !i.archived)) for (const [lang, id] of Object.entries(it.odoo_products || {})) prods.push([`${it.name}${lang ? ' ' + lang : ''}`, id]);
    return json(await testOdoo(env, st.settings, st.vans, prods));
  }
  if (p === '/api/stockcheck' && m === 'POST') return json(await postStockCheck(db, body));

  if (p === '/api/items' && m === 'PUT') return json(await upsert(db, 'items', ITEM_COLS, normItem(body)));
  if (p === '/api/fairs' && m === 'PUT') return json(await upsert(db, 'fairs', FAIR_COLS, normFair(body)));
  if (p === '/api/locations' && m === 'PUT') return json(await upsert(db, 'locations', LOC_COLS, body));
  if (p === '/api/people' && m === 'PUT') return json(await upsert(db, 'people', PEOPLE_COLS, body));
  let mm;
  if ((mm = p.match(/^\/api\/(items|fairs|people)\/([^/]+)$/)) && m === 'DELETE') {
    const [, table, id] = mm;
    if (table === 'items') await db.prepare('UPDATE items SET archived = 1 WHERE id = ?').bind(id).run();
    else await db.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
    return json({ ok: true });
  }
  if (p === '/api/settings' && m === 'PUT') {
    await db.batch(Object.entries(body || {}).map(([k, v]) =>
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind(k, v === null ? null : String(v))));
    return json({ ok: true });
  }
  if (p === '/api/alerts/snooze' && m === 'POST') {
    const until = new Date(Date.now() + (Number(body.days) || 3) * 86400000).toISOString();
    await db.prepare(`INSERT INTO alert_state (key, first_seen, notified, snooze_until, ack_by) VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(key) DO UPDATE SET snooze_until = excluded.snooze_until, ack_by = excluded.ack_by`)
      .bind(body.key, now(), body.days === 0 ? null : until, body.by || null).run();
    return json({ ok: true });
  }
  if (p === '/api/notifications/read' && m === 'POST') {
    const rows = (await db.prepare('SELECT id, read_by FROM notifications ORDER BY id DESC LIMIT 200').all()).results;
    const stmts = [];
    for (const r of rows) {
      const rb = JSON.parse(r.read_by || '[]');
      if (!rb.includes(body.by)) {
        rb.push(body.by);
        stmts.push(db.prepare('UPDATE notifications SET read_by = ? WHERE id = ?').bind(JSON.stringify(rb), r.id));
      }
    }
    if (stmts.length) await db.batch(stmts);
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/export\/([a-z_]+)$/)) && m === 'GET') return exportTable(db, mm[1], url);
  if (p === '/api/cron' && m === 'POST') { // manual trigger (Admin > Run checks now)
    const res = await runCron(env, body?.digest ? 'digest' : 'hourly');
    return json(res);
  }
  return bad('Not found', 404);
}

// ------------------------------------------------------------------ state
async function loadState(db, env = {}) {
  const q = (sql) => db.prepare(sql).all().then((r) => r.results);
  const [people, locations, items, stock, vanKit, fairs, movements, reports, notifications, alertState, settings, restocks] =
    await Promise.all([
      q('SELECT * FROM people ORDER BY sort, name'),
      q('SELECT * FROM locations ORDER BY sort, name'),
      q('SELECT * FROM items ORDER BY sort, name'),
      q('SELECT * FROM stock'),
      q('SELECT * FROM van_kit'),
      q('SELECT * FROM fairs ORDER BY start_date'),
      q('SELECT * FROM movements ORDER BY id DESC LIMIT 400'),
      q('SELECT * FROM reports ORDER BY id DESC LIMIT 100'),
      q('SELECT * FROM notifications ORDER BY id DESC LIMIT 100'),
      q('SELECT * FROM alert_state'),
      q('SELECT * FROM settings'),
      q("SELECT * FROM restocks WHERE status IN ('awaiting_address','sent','failed') OR id IN (SELECT id FROM restocks ORDER BY id DESC LIMIT 30) ORDER BY id DESC"),
    ]);
  for (const i of items) {
    i.min_overrides = safeJSON(i.min_overrides, {});
    i.by_language = !!i.by_language; i.tracked = !!i.tracked; i.archived = !!i.archived;
    i.auto_order = !!i.auto_order; i.odoo_products = safeJSON(i.odoo_products, {});
  }
  for (const f of fairs) { f.languages = safeJSON(f.languages, []); f.address = safeJSON(f.address, {}); }
  for (const l of locations) l.address = safeJSON(l.address, {});
  for (const r of restocks) { r.lines = safeJSON(r.lines, []); r.address = safeJSON(r.address, null); }
  for (const r of reports) { r.lines = safeJSON(r.lines, []); r.kit = safeJSON(r.kit, []); }
  for (const n of notifications) n.read_by = safeJSON(n.read_by, []);
  for (const p of people) p.notify = !!p.notify;
  return {
    people, locations, items, stock, vanKit, fairs, movements, reports, notifications, alertState, restocks,
    settings: Object.fromEntries(settings.map((s) => [s.key, s.value])),
    config: { odooUrl: env.ODOO_URL || '', odooConnected: odooReady(env), email: !!(env.RESEND_API_KEY && env.MAIL_FROM) },
    serverTime: now(),
  };
}

const safeJSON = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

// ------------------------------------------------------------------ stock helpers
async function locKind(db, id) {
  if (!id) return null;
  const r = await db.prepare('SELECT kind FROM locations WHERE id = ?').bind(id).first();
  return r?.kind || null;
}

function deltaStmt(db, loc, item, lang, delta) {
  const t = now();
  return db.prepare(`INSERT INTO stock (location_id, item_id, lang, qty, updated_at) VALUES (?, ?, ?, max(0, ?), ?)
    ON CONFLICT(location_id, item_id, lang) DO UPDATE SET qty = max(0, qty + ?), updated_at = ?`)
    .bind(loc, item, lang || '', delta, t, delta, t);
}

function setStmt(db, loc, item, lang, qty) {
  const t = now();
  return db.prepare(`INSERT INTO stock (location_id, item_id, lang, qty, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(location_id, item_id, lang) DO UPDATE SET qty = excluded.qty, updated_at = excluded.updated_at`)
    .bind(loc, item, lang || '', Math.max(0, qty), t);
}

// Time the action happened on the phone (offline entries sync later). Never in the future.
function clientTime(at) {
  const t = Date.parse(at || '');
  return Number.isFinite(t) && t <= Date.now() + 60000 ? new Date(t).toISOString() : now();
}

function movStmt(db, m) {
  return db.prepare(`INSERT INTO movements (at, type, item_id, lang, qty, from_id, to_id, fair_id, person, group_id, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(clientTime(m.at), m.type, m.item_id, m.lang || '', m.qty, m.from_id || null, m.to_id || null, m.fair_id || null,
      m.person || null, m.group_id || null, m.note || null);
}

async function getQty(db, loc, item, lang) {
  const r = await db.prepare('SELECT qty FROM stock WHERE location_id = ? AND item_id = ? AND lang = ?')
    .bind(loc, item, lang || '').first();
  return r ? Number(r.qty) : 0;
}

// ------------------------------------------------------------------ movements
async function postMovement(db, b) {
  const AT = b.at;
  const { type, itemId, by, fairId, note } = b;
  const lang = b.lang || '';
  const qty = Number(b.qty);
  if (!itemId || !(qty > 0)) throw new Error('Item and a quantity above 0 are required');
  const stmts = [];
  const tracked = async (loc) => ['holder', 'van'].includes(await locKind(db, loc));

  if (type === 'swap') {
    // At a van: out-language goes back to a holder, in-language comes from that holder
    const { vanId, holderId, inLang } = b;
    const inQty = Number(b.inQty);
    if (!vanId || !holderId || !inLang || !(inQty > 0)) throw new Error('Swap needs van, holder, both languages and quantities');
    const g = crypto.randomUUID();
    stmts.push(deltaStmt(db, vanId, itemId, lang, -qty), deltaStmt(db, holderId, itemId, lang, qty));
    stmts.push(movStmt(db, { at: AT, type: 'swap_out', item_id: itemId, lang, qty, from_id: vanId, to_id: holderId, fair_id: fairId, person: by, group_id: g, note }));
    stmts.push(deltaStmt(db, holderId, itemId, inLang, -inQty), deltaStmt(db, vanId, itemId, inLang, inQty));
    stmts.push(movStmt(db, { at: AT, type: 'swap_in', item_id: itemId, lang: inLang, qty: inQty, from_id: holderId, to_id: vanId, fair_id: fairId, person: by, group_id: g, note }));
  } else if (['received', 'loaded', 'returned'].includes(type)) {
    const from = b.from || null, to = b.to || null;
    if (!to) throw new Error('Destination is required');
    if (from && (await tracked(from))) stmts.push(deltaStmt(db, from, itemId, lang, -qty));
    if (await tracked(to)) stmts.push(deltaStmt(db, to, itemId, lang, qty));
    stmts.push(movStmt(db, { at: AT, type, item_id: itemId, lang, qty, from_id: from, to_id: to, fair_id: fairId, person: by, note }));
  } else {
    throw new Error('Unknown movement type');
  }
  await db.batch(stmts);
  return { ok: true };
}

async function postKit(db, b) {
  const AT = b.at;
  const { vanId, itemId, status, by } = b;
  if (!vanId || !itemId || !status) throw new Error('Van, item and status are required');
  const prev = await db.prepare('SELECT status FROM van_kit WHERE van_id = ? AND item_id = ?').bind(vanId, itemId).first();
  await db.batch([
    db.prepare(`INSERT INTO van_kit (van_id, item_id, status, count, updated_at, updated_by, note) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(van_id, item_id) DO UPDATE SET status = excluded.status, count = excluded.count,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by, note = COALESCE(excluded.note, van_kit.note)`)
      .bind(vanId, itemId, status, b.count ?? null, now(), by || null, b.note ?? null),
    movStmt(db, { at: AT, type: 'kit', item_id: itemId, qty: b.count ?? 0, to_id: vanId, person: by, note: status }),
  ]);
  const replace = ['broken', 'missing'].includes(status) && prev?.status !== status ? { vanId, itemId, status, note: b.note } : null;
  return { ok: true, replace };
}

async function postStockCheck(db, b) {
  const AT = b.at;
  const { locationId, by, lines = [] } = b;
  if (!locationId) throw new Error('Location is required');
  const stmts = [];
  for (const l of lines) {
    const q = Number(l.qty);
    if (Number.isNaN(q)) continue;
    const before = await getQty(db, locationId, l.itemId, l.lang);
    if (before === q) continue;
    stmts.push(setStmt(db, locationId, l.itemId, l.lang, q));
    stmts.push(movStmt(db, { at: AT, type: 'adjust', item_id: l.itemId, lang: l.lang, qty: q - before, to_id: locationId, person: by, note: `Stock check: ${before} → ${q}` }));
  }
  stmts.push(db.prepare('UPDATE locations SET last_checked = ? WHERE id = ?').bind(now(), locationId));
  await db.batch(stmts);
  return { ok: true, changed: (stmts.length - 1) / 2 };
}

// ------------------------------------------------------------------ after-fair report
async function postReport(db, b) {
  const AT = b.at;
  const { vanId, fairId, by, lines = [], kit = [], note } = b;
  if (!vanId) throw new Error('Van is required');
  const items = Object.fromEntries((await db.prepare('SELECT * FROM items').all()).results
    .map((i) => [i.id, { ...i, min_overrides: safeJSON(i.min_overrides, {}) }]));
  const van = await db.prepare('SELECT name FROM locations WHERE id = ?').bind(vanId).first();
  const fair = fairId ? await db.prepare('SELECT name FROM fairs WHERE id = ?').bind(fairId).first() : null;
  const stmts = [];
  const shortList = [];
  for (const l of lines) {
    const it = items[l.itemId];
    if (!it || l.ok === undefined && (l.qty === undefined || l.qty === '')) continue;
    const before = await getQty(db, vanId, l.itemId, l.lang);
    const min = minFor(it, vanId).min || 0;
    let after;
    if (l.qty !== undefined && l.qty !== null && l.qty !== '') after = Number(l.qty);
    else if (l.ok === false) after = 0;               // below minimum: treat as empty, top up to minimum
    else after = Math.max(before, min);               // minimum available
    if (l.ok === false || (min && after < min)) shortList.push(`${it.name}${l.lang ? ' ' + l.lang : ''}`);
    if (after !== before) {
      stmts.push(setStmt(db, vanId, l.itemId, l.lang, after));
      stmts.push(movStmt(db, { at: AT, type: 'report', item_id: l.itemId, lang: l.lang, qty: after - before, to_id: vanId, fair_id: fairId, person: by, note: `After-fair: ${before} → ${after}` }));
    }
  }
  const kitIssues = [];
  const replace = [];
  for (const k of kit) {
    if (!k.itemId || !k.status) continue;
    kitIssues.push(`${items[k.itemId]?.name || k.itemId} (${k.status})`);
    if (['broken', 'missing'].includes(k.status)) replace.push({ vanId, itemId: k.itemId, status: k.status, note, fairId });
    stmts.push(db.prepare(`INSERT INTO van_kit (van_id, item_id, status, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(van_id, item_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .bind(vanId, k.itemId, k.status, now(), by || null));
    stmts.push(movStmt(db, { at: AT, type: 'kit', item_id: k.itemId, qty: 0, to_id: vanId, fair_id: fairId, person: by, note: k.status }));
  }
  const title = `After-fair report: ${van?.name || vanId}${fair ? ' · ' + fair.name : ''} (${by || 'someone'})`;
  const text = [
    shortList.length ? `Below minimum: ${shortList.join(', ')}` : 'All consumables at minimum or above.',
    kitIssues.length ? `Kit flagged: ${kitIssues.join(', ')}` : null,
    note ? `Note: ${note}` : null,
  ].filter(Boolean).join('\n');
  stmts.push(db.prepare('INSERT INTO reports (at, van_id, fair_id, person, lines, kit, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(clientTime(AT), vanId, fairId || null, by || null, JSON.stringify(lines), JSON.stringify(kit), note || null));
  stmts.push(db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'report', ?, ?, ?)").bind(now(), title, text, vanId));
  const res = await db.batch(stmts);
  return { id: res[res.length - 2]?.meta?.last_row_id, title, text, replace };
}

// ------------------------------------------------------------------ admin helpers
function normItem(b) {
  const o = { ...b };
  if (o.min_overrides && typeof o.min_overrides !== 'string') o.min_overrides = JSON.stringify(o.min_overrides);
  if (o.odoo_products && typeof o.odoo_products !== 'string') o.odoo_products = JSON.stringify(o.odoo_products);
  for (const k of ['by_language', 'tracked', 'archived', 'auto_order']) if (k in o) o[k] = o[k] ? 1 : 0;
  if (!o.id) o.id = slug(o.name) + '-' + Math.random().toString(36).slice(2, 6);
  return o;
}
function normFair(b) {
  const o = { ...b };
  if (o.languages && typeof o.languages !== 'string') o.languages = JSON.stringify(o.languages);
  if (!o.end_date) o.end_date = o.start_date;
  if (!o.id) o.id = slug(o.name) + '-' + (o.start_date || '').slice(5);
  return o;
}
const slug = (s) => String(s || 'x').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

async function upsert(db, table, cols, row) {
  if (!row || !row.id) throw new Error('id is required');
  if (table === 'people' && 'notify' in row) row.notify = row.notify ? 1 : 0;
  const keys = Object.keys(row).filter((k) => cols.includes(k) && k !== 'id' && row[k] !== undefined);
  const val = (v) => (v === undefined ? null : v !== null && typeof v === 'object' ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? 1 : 0) : v);
  const exists = await db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).bind(row.id).first();
  if (exists) {
    if (keys.length) await db.prepare(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).bind(...keys.map((k) => val(row[k])), row.id).run();
  } else {
    const all = ['id', ...keys];
    await db.prepare(`INSERT INTO ${table} (${all.join(', ')}) VALUES (${all.map(() => '?').join(', ')})`).bind(...all.map((k) => val(row[k]))).run();
  }
  return { ok: true, id: row.id };
}

// ------------------------------------------------------------------ export
async function exportTable(db, name, url) {
  const sep = url.searchParams.get('sep') === 'semicolon' ? ';' : ',';
  const state = indexState(await loadState(db));
  let rows;
  const L = (id) => state.loc[id]?.name || id || '';
  const I = (id) => state.item[id]?.name || id;
  if (name === 'movements') {
    rows = (await db.prepare('SELECT * FROM movements ORDER BY id DESC').all()).results.map((m) => ({
      date: m.at, type: m.type, item: I(m.item_id), language: m.lang, qty: m.qty, from: L(m.from_id), to: L(m.to_id),
      fair: state.fair[m.fair_id]?.name || '', person: m.person, note: m.note }));
  } else if (name === 'stock') {
    rows = state.stock.filter((s) => state.item[s.item_id]).map((s) => ({
      location: L(s.location_id), item: I(s.item_id), language: s.lang, qty: s.qty, unit: state.item[s.item_id].unit, updated: s.updated_at }));
  } else if (name === 'van_kit') {
    rows = [];
    for (const v of state.vans) for (const it of state.items.filter((i) => i.type === 'kit' && !i.archived)) {
      const k = state.kitIndex[`${v.id}|${it.id}`];
      rows.push({ van: v.name, item: it.name, status: k?.status || 'not_packed', count: k?.count ?? '', note: k?.note || '', updated: k?.updated_at || '', by: k?.updated_by || '' });
    }
  } else if (name === 'items') {
    rows = state.items.map((i) => ({ ...i, min_overrides: JSON.stringify(i.min_overrides) }));
  } else if (name === 'fairs') {
    rows = state.fairs.map((f) => ({ ...f, languages: f.languages.join('+'), van: L(f.van_id) }));
  } else if (name === 'reports') {
    rows = (await db.prepare('SELECT * FROM reports ORDER BY id DESC').all()).results.map((r) => ({
      date: r.at, van: L(r.van_id), fair: state.fair[r.fair_id]?.name || '', person: r.person,
      below_minimum: safeJSON(r.lines, []).filter((l) => l.ok === false).map((l) => I(l.itemId) + (l.lang ? ' ' + l.lang : '')).join(' | '),
      kit_flags: safeJSON(r.kit, []).map((k) => `${I(k.itemId)} (${k.status})`).join(' | '), note: r.note }));
  } else if (name === 'alerts') {
    rows = computeAlerts(state).map((a) => ({ severity: a.severity, kind: a.kind, van: L(a.vanId), title: a.title, detail: a.detail, contact: a.who }));
  } else return bad('Unknown export', 404);
  let csv = toCSV(rows);
  if (sep === ';') csv = csv.split('\n').map((line) => swapSep(line)).join('\n');
  return new Response('﻿' + csv, {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="ahooga-${name}-${todayISO()}.csv"` },
  });
}

// Convert a comma-separated CSV line to semicolons, respecting quotes
function swapSep(line) {
  let out = '', inQ = false;
  for (const ch of line) {
    if (ch === '"') inQ = !inQ;
    out += ch === ',' && !inQ ? ';' : ch;
  }
  return out;
}

// ------------------------------------------------------------------ notifications & cron
async function recipients(db) {
  return (await db.prepare("SELECT email FROM people WHERE notify = 1 AND email IS NOT NULL AND email != ''").all()).results.map((r) => r.email);
}

async function sendEmail(env, to, subject, text) {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM || !to.length) return { sent: false };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to, subject, text: text + (env.APP_URL ? `\n\nOpen the app: ${env.APP_URL}` : '') }),
  });
  if (!r.ok) console.error('email failed', r.status, await r.text());
  return { sent: r.ok };
}

async function notify(env, kind, title, text) {
  try { await sendEmail(env, await recipients(env.DB), `[Fair vans] ${title}`, text); } catch (e) { console.error(e); }
}

async function runCron(env, cron) {
  const db = env.DB;
  try { await syncRestocks(env); } catch (e) { console.error('restock sync', e); }
  const state = indexState(await loadState(db));
  const alerts = computeAlerts(state);
  const known = Object.fromEntries(state.alertState.map((a) => [a.key, a]));
  const fresh = alerts.filter((a) => !known[a.key] && a.severity !== 'info');
  const stmts = fresh.map((a) => db.prepare('INSERT INTO alert_state (key, first_seen, notified) VALUES (?, ?, 1)').bind(a.key, now()));
  // Forget resolved alerts (unless snoozed into the future) so they can alert again later
  const activeKeys = new Set([...alerts, ...alerts.snoozed].map((a) => a.key));
  for (const k of Object.values(known)) {
    const staleReminder = k.key.startsWith('check:') && k.first_seen &&
      daysBetween(k.first_seen.slice(0, 10), todayISO()) >= setting(state, 'stock_check_days', 14);
    if (staleReminder || (!activeKeys.has(k.key) && !(k.snooze_until && k.snooze_until > now()))) {
      stmts.push(db.prepare('DELETE FROM alert_state WHERE key = ?').bind(k.key));
    }
  }
  // Stock-check reminder: once per holder per cycle
  const reminders = alerts.filter((a) => a.kind === 'stock_check' && (!known[a.key] ||
    daysBetween((known[a.key].first_seen || '').slice(0, 10) || todayISO(), todayISO()) >= setting(state, 'stock_check_days', 14)));
  for (const a of reminders) stmts.push(db.prepare('INSERT INTO alert_state (key, first_seen, notified) VALUES (?, ?, 1)').bind(a.key, now()));
  if (fresh.length) {
    const title = `${fresh.length} new alert${fresh.length > 1 ? 's' : ''}`;
    const text = fresh.map((a) => `• ${a.title}\n  ${a.detail || ''}${a.who ? `\n  Contact: ${a.who}` : ''}`).join('\n');
    stmts.push(db.prepare("INSERT INTO notifications (at, kind, title, body) VALUES (?, 'alert', ?, ?)").bind(now(), title, text));
    await notify(env, 'alert', title, text);
  }
  if (reminders.length) {
    stmts.push(db.prepare("INSERT INTO notifications (at, kind, title, body) VALUES (?, 'reminder', ?, ?)")
      .bind(now(), 'Stock check due', reminders.map((a) => `• ${a.title} (${a.detail})`).join('\n')));
  }
  if (stmts.length) await db.batch(stmts);

  let digest = false;
  const weekly = cron === 'digest' || (cron === '0 7 * * 1' && String(state.settings.weekly_digest) === '1');
  if (weekly) {
    const text = digestText(state, alerts);
    await db.prepare("INSERT INTO notifications (at, kind, title, body) VALUES (?, 'digest', ?, ?)").bind(now(), 'Weekly digest', text).run();
    await sendEmail(env, await recipients(db), `[Fair vans] Weekly digest ${todayISO()}`, text);
    digest = true;
  }
  return { ok: true, alerts: alerts.length, fresh: fresh.length, digest };
}

function digestText(state, alerts) {
  const today = todayISO();
  const lines = ['NEXT FAIR PER VAN'];
  for (const v of state.vans) {
    const f = nextFair(state, v.id, today);
    const n = alerts.filter((a) => a.vanId === v.id && a.kind !== 'conflict').length;
    lines.push(f ? `• ${v.name}: ${f.name}, ${f.start_date} (in ${daysBetween(today, f.start_date)} days, ${f.languages.join('+')}) · ${n} open issue(s)` : `• ${v.name}: no fair planned`);
  }
  lines.push('', `OPEN ALERTS (${alerts.length})`);
  for (const a of alerts.slice(0, 40)) lines.push(`• [${a.severity}] ${a.title}${a.who ? ` → ${a.who}` : ''}`);
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const reps = state.reports.filter((r) => r.at >= weekAgo);
  lines.push('', `AFTER-FAIR REPORTS THIS WEEK (${reps.length})`);
  for (const r of reps) lines.push(`• ${state.loc[r.van_id]?.name} · ${state.fair[r.fair_id]?.name || ''} (${r.person})${r.note ? ': ' + r.note : ''}`);
  const movs = state.movements.filter((m) => m.at >= weekAgo);
  lines.push('', `Movements logged this week: ${movs.length}`);
  return lines.join('\n');
}

// ------------------------------------------------------------------ broken / missing kit → Julia, immediately
async function emailsFor(db, idsCsv) {
  const ids = String(idsCsv || 'julia').split(',').map((x) => x.trim()).filter(Boolean);
  if (!ids.length) return [];
  const rows = (await db.prepare(`SELECT email FROM people WHERE id IN (${ids.map(() => '?').join(',')}) AND email IS NOT NULL AND email != ''`).bind(...ids).all()).results;
  return rows.map((r) => r.email);
}

async function notifyReplacement(env, list, by) {
  try {
    const db = env.DB;
    const st = indexState(await loadState(db, env));
    for (const r of list) {
      const it = st.item[r.itemId], van = st.loc[r.vanId];
      const f = nextFair(st, r.vanId);
      const title = `Replace: ${it?.name || r.itemId} is ${r.status} in ${van?.name || r.vanId}`;
      const text = [
        `${it?.name || r.itemId} was marked ${r.status.toUpperCase()} in ${van?.name} by ${by || 'someone'}.`,
        f ? `Next fair: ${f.name}, ${f.start_date} (in ${daysBetween(todayISO(), f.start_date)} days).` : 'No fair planned for this van.',
        it?.contact ? `Responsible: ${it.contact}.` : null,
        r.note ? `Note: ${r.note}` : null,
      ].filter(Boolean).join('\n');
      await db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'alert', ?, ?, ?)").bind(now(), title, text, r.vanId).run();
      await sendEmail(env, await emailsFor(db, st.settings.replacement_notify), `[Fair vans] ${title}`, text);
    }
  } catch (e) { console.error('replacement notify', e); }
}

// ------------------------------------------------------------------ restocks
// One open request per van and fair. New shortages are added to it; lines that are no longer short drop out.
async function syncRestocks(env, ctx) {
  const db = env.DB;
  const st = indexState(await loadState(db, env));
  const needs = restockNeeds(st);
  const groups = {};
  for (const n of needs) (groups[`${n.vanId}|${n.fairId}`] ||= []).push(n);
  const open = st.restocks.filter((r) => r.status === 'awaiting_address');
  const stmts = [];
  const fresh = [];
  for (const [key, list] of Object.entries(groups)) {
    const [vanId, fairId] = key.split('|');
    const lines = list.map((n) => {
      const it = st.item[n.itemId];
      const prev = open.find((r) => r.van_id === vanId)?.lines.find((l) => l.itemId === n.itemId && l.lang === n.lang);
      return prev?.edited ? prev : { itemId: n.itemId, lang: n.lang, qty: n.qty, ...odooLine(it, n.lang, n.qty) };
    });
    const existing = open.find((r) => r.van_id === vanId);
    if (existing) {
      if (JSON.stringify(existing.lines) !== JSON.stringify(lines) || existing.fair_id !== fairId) {
        stmts.push(db.prepare('UPDATE restocks SET lines = ?, fair_id = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(lines), fairId, now(), existing.id));
      }
    } else {
      const f = st.fair[fairId];
      const neededBy = f ? new Date(Date.parse(f.start_date) - 2 * 86400000).toISOString().slice(0, 10) : null;
      stmts.push(db.prepare("INSERT INTO restocks (created_at, updated_at, van_id, fair_id, status, lines, needed_by) VALUES (?, ?, ?, ?, 'awaiting_address', ?, ?)")
        .bind(now(), now(), vanId, fairId, JSON.stringify(lines), neededBy));
      fresh.push({ vanId, fairId, lines });
    }
  }
  // Requests nobody needs any more (van got loaded, fair moved) are cancelled
  for (const r of open) {
    if (!groups[`${r.van_id}|${r.fair_id}`] && !Object.keys(groups).some((k) => k.startsWith(r.van_id + '|'))) {
      stmts.push(db.prepare("UPDATE restocks SET status = 'cancelled', note = 'No longer needed', updated_at = ? WHERE id = ?").bind(now(), r.id));
    }
  }
  if (stmts.length) await db.batch(stmts);
  for (const f of fresh) {
    const van = st.loc[f.vanId], fair = st.fair[f.fairId];
    const title = `Confirm delivery address: ${van.name} restock`;
    const text = [
      `${van.name} needs a restock from BrainLog${fair ? ` for ${fair.name} (${fair.start_date})` : ''}:`,
      ...f.lines.map((l) => `• ${l.qty} ${st.item[l.itemId]?.unit === 'box' ? 'box(es) ' : ''}${st.item[l.itemId]?.name}${l.lang ? ' ' + l.lang : ''}`),
      '', 'The Odoo transfer is created as soon as someone confirms where the van will be. Open the app: Restocks.',
    ].join('\n');
    await db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'alert', ?, ?, ?)").bind(now(), title, text, f.vanId).run();
    const repIds = st.people.filter((p) => p.van_id === f.vanId).map((p) => p.id);
    const to = [...new Set([...(await emailsFor(db, [...repIds, ...String(st.settings.restock_notify || 'julia').split(',')].join(',')))])];
    const send = sendEmail(env, to, `[Fair vans] ${title}`, text);
    if (ctx) ctx.waitUntil(send); else await send;
  }
  return { needs: needs.length, created: fresh.length };
}

async function restockAction(env, id, action, b, whoId) {
  const db = env.DB;
  const r = await db.prepare('SELECT * FROM restocks WHERE id = ?').bind(id).first();
  if (!r) throw new Error('Restock not found');
  const who = await db.prepare('SELECT * FROM people WHERE id = ?').bind(whoId).first();
  const denied = denyReason(who, 'restock', { vanId: r.van_id });
  if (denied) throw new Error(denied);
  r.lines = safeJSON(r.lines, []);
  const by = b.by || null;

  if (action === 'cancel') {
    await db.prepare("UPDATE restocks SET status = 'cancelled', note = ?, updated_at = ? WHERE id = ?").bind(b.note || `Cancelled by ${by}`, now(), id).run();
    return { ok: true };
  }
  if (action === 'reopen') {
    if (r.status !== 'failed') throw new Error('Only a failed request can be reopened');
    await db.prepare("UPDATE restocks SET status = 'awaiting_address', error = NULL, updated_at = ? WHERE id = ?").bind(now(), id).run();
    return { ok: true };
  }
  if (action === 'delivered') {
    if (r.status !== 'sent') throw new Error('Only a request that is in Odoo can be marked delivered');
    const stmts = [db.prepare("UPDATE restocks SET status = 'delivered', updated_at = ? WHERE id = ?").bind(now(), id)];
    for (const l of b.lines || r.lines) {
      const q = Number(l.qty);
      if (!(q > 0)) continue;
      stmts.push(deltaStmt(db, 'brainlog', l.itemId, l.lang, -q), deltaStmt(db, r.van_id, l.itemId, l.lang, q));
      stmts.push(movStmt(db, { type: 'received', item_id: l.itemId, lang: l.lang, qty: q, from_id: 'brainlog', to_id: r.van_id, fair_id: r.fair_id, person: by, note: `Restock #${id}${r.odoo_name ? ' · ' + r.odoo_name : ''}` }));
    }
    await db.batch(stmts);
    return { ok: true };
  }
  // confirm: the address is required every time, then the Odoo transfer is created
  if (r.status !== 'awaiting_address') throw new Error('This request was already sent');
  const a = b.address || {};
  for (const f of ['street', 'zip', 'city', 'country']) if (!String(a[f] || '').trim()) throw new Error('Street, postcode, city and country are required');
  if (!b.confirmed) throw new Error('Tick the box to confirm the van will be at this address');
  const lines = (b.lines || r.lines).map((l) => ({ ...l, odooQty: Number(l.odooQty), edited: true })).filter((l) => l.odooQty > 0);
  if (!lines.length) throw new Error('Nothing to order');
  await db.prepare('UPDATE restocks SET address = ?, lines = ?, needed_by = ?, confirmed_by = ?, confirmed_at = ?, note = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(a), JSON.stringify(lines), b.neededBy || r.needed_by, by, now(), a.note || null, now(), id).run();
  const st = indexState(await loadState(db, env));
  const restock = { ...r, lines, address: a, needed_by: b.neededBy || r.needed_by, confirmed_by: by };
  const van = st.loc[r.van_id], fair = st.fair[r.fair_id];
  try {
    const res = await createRestockTransfer(env, { restock, van, fair, settings: st.settings });
    await db.prepare("UPDATE restocks SET status = 'sent', odoo_picking_id = ?, odoo_name = ?, odoo_partner_id = ?, error = NULL, updated_at = ? WHERE id = ?")
      .bind(res.pickingId, res.name, res.partnerId, now(), id).run();
    const title = `Restock in Odoo: ${res.name} for ${van.name}`;
    const text = `Draft transfer ${res.name} created (BrainLog → ${van.name}). Please check and confirm it in Odoo.\nDeliver to: ${[a.name, a.street, `${a.zip} ${a.city}`, a.country].filter(Boolean).join(', ')}\nNeeded by: ${restock.needed_by || 'asap'}\nAddress confirmed by ${by}.`;
    await db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'alert', ?, ?, ?)").bind(now(), title, text, r.van_id).run();
    await sendEmail(env, await emailsFor(db, st.settings.restock_notify), `[Fair vans] ${title}`, text);
    return { ok: true, odoo: res };
  } catch (e) {
    await db.prepare("UPDATE restocks SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").bind(e.message, now(), id).run();
    return { ok: false, error: e.message };
  }
}

// ------------------------------------------------------------------ access: personal PINs, tokens, permissions
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const secretOf = (env) => env.SESSION_SECRET || `fv:${env.ADMIN_PIN || 'dev'}`;
async function sha(text) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(text))); }
async function hmac(env, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secretOf(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
const pinHash = (env, id, pin) => sha(`${secretOf(env)}:${id}:${pin}`);
const TOKEN_DAYS = 120;

async function peoplePublic(db) {
  return (await db.prepare('SELECT id, name, role, van_id, pin_hash FROM people ORDER BY sort, name').all()).results
    .map((p) => ({ id: p.id, name: p.name, role: p.role, van_id: p.van_id, has_pin: !!p.pin_hash }));
}

async function login(env, b) {
  const db = env.DB;
  const p = await db.prepare('SELECT * FROM people WHERE id = ?').bind(b.personId || '').first();
  if (!p) return bad('Unknown person', 400);
  const lock = await db.prepare('SELECT * FROM login_fails WHERE person_id = ?').bind(p.id).first();
  if (lock?.locked_until && lock.locked_until > now()) return bad('Too many wrong PINs. Try again in 15 minutes or ask Alix.', 429);
  const pin = String(b.pin || '');
  const ok = (p.pin_hash && p.pin_hash === (await pinHash(env, p.id, pin))) || (p.role === 'admin' && env.ADMIN_PIN && pin === env.ADMIN_PIN);
  if (!ok) {
    const count = (lock?.count || 0) + 1;
    await db.prepare('INSERT INTO login_fails (person_id, count, locked_until) VALUES (?, ?, ?) ON CONFLICT(person_id) DO UPDATE SET count = excluded.count, locked_until = excluded.locked_until')
      .bind(p.id, count >= 5 ? 0 : count, count >= 5 ? new Date(Date.now() + 15 * 60000).toISOString() : null).run();
    await new Promise((r) => setTimeout(r, 400));
    return bad(p.pin_hash || p.role === 'admin' ? 'Wrong PIN' : 'No PIN set for you yet. Ask Alix.', 401);
  }
  await db.prepare('DELETE FROM login_fails WHERE person_id = ?').bind(p.id).run();
  const exp = Date.now() + TOKEN_DAYS * 86400000;
  const token = `${p.id}.${exp}.${await hmac(env, `${p.id}.${exp}.${p.pin_hash || ''}`)}`;
  return json({ token, me: { id: p.id, name: p.name, role: p.role, van_id: p.van_id, location_id: p.location_id } });
}

async function authPerson(env, req) {
  const t = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const [id, exp, sig] = t.split('.');
  if (!id || !exp || !sig || Number(exp) < Date.now()) return null;
  const p = await env.DB.prepare('SELECT * FROM people WHERE id = ?').bind(id).first();
  if (!p) return null;
  return sig === (await hmac(env, `${p.id}.${exp}.${p.pin_hash || ''}`)) ? p : null;
}

function permission(who, p, m, b) {
  const map = [
    [/^\/api\/movement$/, 'movement'], [/^\/api\/kit$/, 'kit'], [/^\/api\/report$/, 'report'], [/^\/api\/stockcheck$/, 'stockcheck'],
    [/^\/api\/items/, 'items'], [/^\/api\/people\/pin$/, 'pin'], [/^\/api\/people/, 'people'], [/^\/api\/settings$/, 'settings'],
    [/^\/api\/fairs/, 'fairs'], [/^\/api\/locations$/, 'locations'], [/^\/api\/export\//, 'export'], [/^\/api\/cron$/, 'cron'],
    [/^\/api\/alerts\/snooze$/, 'snooze'], [/^\/api\/odoo\/test$/, 'odoo_test'], [/^\/api\/restocks\//, 'restock'],
  ];
  if (m === 'GET' && !p.startsWith('/api/export/')) return null;
  if (p === '/api/notifications/read') return null;
  const hit = map.find(([re]) => re.test(p));
  if (!hit) return null;
  if (hit[1] === 'restock') return null; // checked in restockAction against the request's van
  return denyReason(who, hit[1], { ...(b || {}) });
}
