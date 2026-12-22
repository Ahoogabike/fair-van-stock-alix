// Ahooga Fair Vans: Cloudflare Worker (API + cron). Static app is served from /public by Workers Assets.
import { ticket, closeTicket, openTickets, ticketsOn } from './tickets.js';
import { withConnections, connectionsView, saveConnections, mailVia, mailSender, sendViaGraph } from './connections.js';
import { indexState, computeAlerts, minFor, toCSV, nextFair, todayISO, daysBetween, setting, restockNeeds, odooLine, OPEN_RESTOCK, scopeState, denyReason, visibleVanIds, beforeClosures, captainOf, hasOdooProduct, orderedInfo, fairFactor, qtyAt, niceDate } from '../public/logic.js';
import { odoo, odooReady, odooTarget, createRestockTransfer, testOdoo, bookUsedAtFair } from './odoo.js';
import { syncFairs } from './fairsync.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
const bad = (msg, status = 400) => json({ error: msg }, status);
const now = () => new Date().toISOString();

const ITEM_COLS = ['id', 'name', 'category', 'type', 'contact', 'by_language', 'unit', 'box_size', 'min_default',
  'min_overrides', 'usage_per_fair', 'weight_kg', 'tracked', 'note', 'archived', 'sort',
  'auto_order', 'odoo_products', 'odoo_factor', 'odoo_pack', 'odoo_unit', 'kind'];
const FAIR_COLS = ['id', 'name', 'start_date', 'end_date', 'city', 'country', 'languages', 'van_id', 'status', 'note', 'address', 'captain_id', 'material_factor'];
const ADDR_COLS = ['id', 'label', 'name', 'street', 'zip', 'city', 'country', 'phone', 'note'];
const LOC_COLS = ['id', 'name', 'kind', 'country', 'home_holder_id', 'payload_kg', 'bikes', 'last_checked', 'sort', 'address', 'odoo_location_id'];
const PEOPLE_COLS = ['id', 'name', 'role', 'location_id', 'van_id', 'email', 'notify', 'sort'];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      const p = url.pathname.replace(/\/+$/, '');
      env = await withConnections(env);
      const who = await authPerson(env, request);
      if (!who) return bad('This link is not valid (any more). Ask Alix for your personal link.', 401);
      return await route(request, env, ctx, url, who);
    } catch (e) {
      console.error(e);
      return bad(e.message || 'Server error', 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      env = await withConnections(env);
      // Fair tracker first, so alerts see the latest dates and vans. A failure never blocks the alert check.
      if (String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'fair_sync'").first())?.value ?? '1') !== '0') {
        try { await syncFairs(env); } catch (e) { console.error('fair sync', e); }
      }
      await runCron(env, event.cron);
    })());
  },
};

async function route(req, env, ctx, url, who) {
  const p = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  const body = m === 'GET' || m === 'DELETE' ? null : await req.json().catch(() => ({}));
  const db = env.DB;
  url.__who = who.id;
  if (who.role === 'rep') {
    const fairs = (await db.prepare('SELECT van_id, captain_id, end_date FROM fairs WHERE captain_id = ?').bind(who.id).all()).results;
    who.van_ids = visibleVanIds(fairs, who);
  }
  url.__person = who;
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
  // Product photo from Odoo (image_128), cached for a day; 404 when Odoo has none
  let im;
  if ((im = p.match(/^\/api\/odoo\/image\/(\d+)$/)) && m === 'GET') {
    const key = new Request(`https://fairvans.cache/odoo-image/v2/${im[1]}`);
    const cache = caches.default;
    const hit = await cache.match(key);
    if (hit?.ok) return hit;
    if (!odooReady(env)) return new Response('', { status: 404 });
    const [r] = await odoo(env, 'product.product', 'read', [[Number(im[1])]], { fields: ['image_128'] }).catch((e) => { console.error('odoo image', e.message); return []; });
    if (!r?.image_128) return new Response('', { status: 404, headers: { 'cache-control': 'private, max-age=3600' } });
    const bytes = Uint8Array.from(atob(r.image_128), (c) => c.charCodeAt(0));
    const type = bytes[0] === 0x89 ? 'image/png' : bytes[0] === 0x3c ? 'image/svg+xml' : bytes[0] === 0x52 ? 'image/webp' : 'image/jpeg';
    const res = new Response(bytes, { headers: { 'content-type': type, 'cache-control': 'private, max-age=86400' } });
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }
  if (p === '/api/state' && m === 'GET') {
    const st = await loadState(db, env);
    const who = await db.prepare('SELECT * FROM people WHERE id = ?').bind(url.__who).first();
    const me = who ? { id: who.id, name: who.name, role: who.role, van_id: who.van_id, location_id: who.location_id, van_ids: visibleVanIds(st.fairs, who) } : null;
    return json({ ...scopeState(st, who), me });
  }
  if (p === '/api/people/link' && m === 'POST') {
    const row = await db.prepare('SELECT access_key FROM people WHERE id = ?').bind(body.id).first();
    if (!row) throw new Error('Unknown person');
    let key = row.access_key;
    if (!key || body.regenerate) {
      key = newKey();
      await db.prepare('UPDATE people SET access_key = ? WHERE id = ?').bind(key, body.id).run();
    }
    return json({ ok: true, key });
  }

  if (p === '/api/movement' && m === 'POST') return json(await postMovement(db, body));
  if (p === '/api/report' && m === 'POST') {
    const r = await postReport(db, body);
    ctx.waitUntil(notify(env, 'report', r.title, r.text));
    const me = url.__person;
    if (me?.email) ctx.waitUntil(sendEmail(env, [{ email: me.email, name: me.name }], `Your copy: ${r.title}`, `Thanks for sending the report! Here's your copy:\n\n${r.text}`));
    if (r.replace.length) ctx.waitUntil(notifyReplacement(env, r.replace, body.by));
    if (r.used.length) ctx.waitUntil(bookUsed(env, body.vanId, body.fairId, r.used, body.by));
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
    return json(await restockAction(env, Number(rm[1]), rm[2], body, url.__person));
  }
  // Shipments: things on their way to a van or garage. Julia creates them; the receiver taps Arrived.
  if (p === '/api/shipments' && m === 'POST') return json(await createShipment(db, body));
  if ((rm = p.match(/^\/api\/shipments\/(\d+)\/(arrived|cancel)$/)) && m === 'POST') {
    const sh = await db.prepare('SELECT * FROM shipments WHERE id = ?').bind(Number(rm[1])).first();
    if (!sh) throw new Error('Shipment not found');
    const denied = rm[2] === 'arrived' ? denyReason(url.__person, 'arrive', { toId: sh.to_id }) : denyReason(url.__person, 'shipment');
    if (denied) return bad(denied, 403);
    if (rm[2] === 'cancel') {
      if (sh.status !== 'in_transit') throw new Error('Only a shipment on its way can be cancelled');
      await db.prepare("UPDATE shipments SET status = 'cancelled', note = COALESCE(?, note) WHERE id = ?").bind(body.note || null, sh.id).run();
      return json({ ok: true });
    }
    return json(await arriveShipment(db, sh, body));
  }
  if (p === '/api/addresses' && m === 'PUT') {
    const a = { ...body };
    if (!a.id) a.id = slug(a.label || a.name || a.city) + '-' + Math.random().toString(36).slice(2, 6);
    return json(await upsert(db, 'addresses', ADDR_COLS, a));
  }
  if (p === '/api/connections' && m === 'GET') {
    if (url.__person?.role !== 'admin') return bad('Only an admin can see connections', 403);
    return json(connectionsView(env));
  }
  if (p === '/api/connections' && m === 'PUT') {
    await saveConnections(env, body, url.__person?.name);
    return json(connectionsView(await withConnections(env)));
  }
  if (p === '/api/tickets/test' && m === 'POST') {
    const st = indexState(await loadState(db, env));
    if (!ticketsOn(env, st.settings)) return json({ ok: false, error: 'Odoo tickets are off, or Odoo is not connected.' });
    try {
      const r = await ticket(env, st.settings, { key: `test:${Date.now()}`, title: 'Test ticket from the app', requesters: [url.__who],
        text: `This is a test from the Fair vans app, sent by ${url.__person?.name || 'an admin'}.\n\nIf Julia and the people in copy got this by email, Odoo tickets work. You can close this ticket.` });
      return json({ ok: true, ...r });
    } catch (e) { return json({ ok: false, error: e.message }); }
  }
  if (p === '/api/mail/test' && m === 'POST') {
    const me = await db.prepare('SELECT name, email FROM people WHERE id = ?').bind(url.__who).first();
    const to = String(body.to || me?.email || '').trim();
    if (!to) throw new Error('Add your email under People first, or type an address');
    if (!mailVia(env)) return json({ sent: false, error: 'No email connection is set up yet.' });
    const r = await sendEmail(env, [{ email: to, name: me?.name }], 'Test email', 'This is a test from the Fair vans app. If you can read this, email works.');
    return json({ ...r, to });
  }
  if (p === '/api/odoo/test' && m === 'POST') {
    const st = indexState(await loadState(db, env));
    const prods = [];
    for (const it of st.items.filter((i) => i.auto_order && !i.archived)) for (const [lang, id] of Object.entries(it.odoo_products || {})) prods.push([`${it.name}${lang ? ' ' + lang : ''}`, id]);
    try { return json(await testOdoo(env, st.settings, st.vans, prods)); }
    catch (e) { return json({ connected: false, error: e.message, target: odooTarget(env), checks: [] }); }
  }
  if (p === '/api/stockcheck' && m === 'POST') return json(await postStockCheck(db, body));

  if (p === '/api/fairs/sync' && m === 'POST') return json(await syncFairs(env, { dryRun: url.searchParams.get('dry') === '1' }));
  if (p === '/api/categories' && m === 'PUT') {
    const list = (body.categories || []).map((c) => ({ id: String(c.id || '').slice(0, 40), name: String(c.name || '').trim().slice(0, 60) })).filter((c) => c.id && c.name);
    if (!list.length) throw new Error('Keep at least one category');
    const ids = new Set(list.map((c) => c.id));
    const orphan = (await db.prepare('SELECT DISTINCT category FROM items WHERE archived = 0').all()).results.find((r) => !ids.has(r.category));
    if (orphan) throw new Error('A removed category still has items: move them first');
    await db.prepare("INSERT INTO settings (key, value) VALUES ('categories', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(list)).run();
    return json({ ok: true });
  }
  if (p === '/api/types' && m === 'PUT') {
    const list = (body.types || []).map((t) => ({ id: String(t.id || '').slice(0, 40), name: String(t.name || '').trim().slice(0, 60), base: t.base === 'kit' ? 'kit' : 'consumable' })).filter((t) => t.id && t.name);
    if (!list.length) throw new Error('Keep at least one type');
    const byId = Object.fromEntries(list.map((t) => [t.id, t]));
    const items = (await db.prepare('SELECT id, type, kind FROM items WHERE archived = 0').all()).results;
    if (items.some((i) => !byId[i.kind || i.type])) throw new Error('A removed type still has items: change their type first');
    const stmts = [db.prepare("INSERT INTO settings (key, value) VALUES ('item_types', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(list))];
    // "Counted as" changed → items of that type follow
    for (const i of items) { const t = byId[i.kind || i.type]; if (t && t.base !== i.type) stmts.push(db.prepare('UPDATE items SET type = ? WHERE id = ?').bind(t.base, i.id)); }
    await db.batch(stmts);
    return json({ ok: true });
  }
  if (p === '/api/ordered' && m === 'POST') {
    if (!body.vanId || !body.itemId) throw new Error('Van and item are required');
    if (body.ordered === false) await db.prepare('DELETE FROM ordered WHERE van_id = ? AND item_id = ? AND lang = ?').bind(body.vanId, body.itemId, body.lang || '').run();
    else await db.prepare(`INSERT INTO ordered (van_id, item_id, lang, at, by, note) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(van_id, item_id, lang) DO UPDATE SET at = excluded.at, by = excluded.by, note = excluded.note`)
      .bind(body.vanId, body.itemId, body.lang || '', clientTime(body.at), body.by || null, body.note || null).run();
    return json({ ok: true });
  }
  if (p === '/api/items/auto' && m === 'PUT') {
    const it = await db.prepare('SELECT odoo_products FROM items WHERE id = ?').bind(body.id).first();
    if (!it) throw new Error('Unknown item');
    if (body.auto_order && !hasOdooProduct({ odoo_products: safeJSON(it.odoo_products, {}) })) throw new Error('Link an Odoo product to this item first (Packing list → item)');
    await db.prepare('UPDATE items SET auto_order = ? WHERE id = ?').bind(body.auto_order ? 1 : 0, body.id).run();
    return json({ ok: true });
  }
  if (p === '/api/items' && m === 'PUT') return json(await upsert(db, 'items', ITEM_COLS, normItem(body)));
  if (p === '/api/fairs' && m === 'PUT') return json(await upsert(db, 'fairs', FAIR_COLS, normFair(body)));
  if (p === '/api/locations' && m === 'PUT') return json(await upsert(db, 'locations', LOC_COLS, body));
  if (p === '/api/people' && m === 'PUT') return json(await upsert(db, 'people', PEOPLE_COLS, body));
  let mm;
  if ((mm = p.match(/^\/api\/(items|fairs|people|addresses)\/([^/]+)$/)) && m === 'DELETE') {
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
  const [people, locations, items, stock, vanKit, fairs, movements, reports, notifications, alertState, settings, restocks, shipments, addresses, ordered] =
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
      q("SELECT * FROM shipments WHERE status = 'in_transit' OR id IN (SELECT id FROM shipments ORDER BY id DESC LIMIT 40) ORDER BY id DESC"),
      q('SELECT * FROM addresses ORDER BY label, name'),
      q('SELECT * FROM ordered'),
    ]);
  for (const s of shipments) s.lines = safeJSON(s.lines, []);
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
    people, locations, items, stock, vanKit, fairs, movements, reports, notifications, alertState, restocks, shipments, addresses, ordered,
    settings: Object.fromEntries(settings.map((s) => [s.key, s.value])),
    config: { odooUrl: env.ODOO_URL || '', odooConnected: odooReady(env), email: !!mailVia(env), mailVia: mailVia(env), mailSender: mailVia(env) === 'outlook' ? mailSender(env) : (env.MAIL_FROM || '') },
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
  const used = [];
  for (const l of lines) {
    const it = items[l.itemId];
    if (!it || l.ok === undefined && (l.qty === undefined || l.qty === '')) continue;
    const before = await getQty(db, vanId, l.itemId, l.lang);
    const min = minFor(it, vanId).min || 0;
    let after;
    if (l.qty !== undefined && l.qty !== null && l.qty !== '') after = Number(l.qty);
    else if (l.ok === false) after = 0;               // below minimum: treat as empty, top up to minimum
    else after = Math.max(before, min);               // minimum available
    // Explicit counts that went down = used or given away at the fair → booked out of the van in Odoo
    if (l.qty !== undefined && l.qty !== null && l.qty !== '' && after < before) used.push({ itemId: l.itemId, lang: l.lang || '', qty: before - after });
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
    `${by || 'Someone'} sent the after-fair report for ${van?.name || vanId}${fair ? ` after ${fair.name}` : ''}.`,
    '',
    shortList.length ? `Running low (below the minimum for the next fair): ${shortList.join(', ')}.` : 'Good news: everything is still at its minimum.',
    kitIssues.length ? `Kit to look at: ${kitIssues.join(', ')}.` : null,
    note ? `Their note: "${note}"` : null,
  ].filter((x) => x !== null).join('\n');
  stmts.push(db.prepare('INSERT INTO reports (at, van_id, fair_id, person, lines, kit, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(clientTime(AT), vanId, fairId || null, by || null, JSON.stringify(lines), JSON.stringify(kit), note || null));
  stmts.push(db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'report', ?, ?, ?)").bind(now(), title, text, vanId));
  const res = await db.batch(stmts);
  return { id: res[res.length - 2]?.meta?.last_row_id, title, text, replace, used };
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
  if ('van_id' in o && !o.van_id) o.van_id = null;          // no van: material goes by car
  if ('captain_id' in o && !o.captain_id) o.captain_id = null;
  if ('material_factor' in o) o.material_factor = Math.max(0.1, Number(o.material_factor) || 1);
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
  return (await db.prepare("SELECT email, name FROM people WHERE notify = 1 AND email IS NOT NULL AND email != ''").all()).results;
}

// One email per person, with their first name, a friendly sign-off and a link to the app.
// `to`: list of {email, name} or plain addresses; duplicates are dropped.
async function sendEmail(env, to, subject, text) {
  const seen = new Set();
  const list = (to || []).map((x) => (typeof x === 'string' ? { email: x } : x)).filter((x) => x?.email && !seen.has(x.email.toLowerCase()) && seen.add(x.email.toLowerCase()));
  const via = mailVia(env);
  if (!via || !list.length) return { sent: false };
  let ok = true, error = null;
  for (const r of list) {
    const first = (r.name || '').split(/\s+/)[0];
    const body = [`Hi${first ? ' ' + first : ''},`, '', text, '', env.APP_URL ? `Open the app: ${env.APP_URL}` : null, '', 'Cheers,', 'Alix', '', '(Sent automatically by the Ahooga Fair vans app.)']
      .filter((l) => l !== null).join('\n');
    const subj = `Fair vans · ${subject}`;
    try {
      if (via === 'outlook') await sendViaGraph(env, r.email, subj, body);
      else {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: env.MAIL_FROM, to: [r.email], subject: subj, text: body }),
        });
        if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
    } catch (e) { ok = false; error = e.message; console.error('email failed', e.message); }
  }
  return { sent: ok, via, error };
}

async function notify(env, kind, title, text) {
  try { await sendEmail(env, await recipients(env.DB), title, text); } catch (e) { console.error(e); }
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
  // Stock problems become Odoo tickets for Julia (copy to the van's people and Alix); solved ones are closed
  const TICKET_KINDS = ['reorder', 'holder_low', 'shipment_late'];
  if (ticketsOn(env, state.settings)) {
    // One ticket per van and fair (not one per item): new shortages are added to the open ticket
    const groups = {};
    for (const a of fresh.filter((x) => TICKET_KINDS.includes(x.kind))) {
      const k = `stock:${a.vanId || 'none'}:${a.fairId || 'none'}`;
      (groups[k] ||= []).push(a);
    }
    for (const [key, list] of Object.entries(groups)) {
      const a0 = list[0], van = state.loc[a0.vanId], fair = state.fair[a0.fairId];
      const holders = list.filter((a) => a.kind === 'holder_low').flatMap((a) => state.people.filter((p) => p.location_id === a.key.split(':')[1]).map((p) => p.id));
      const text = [`${list.length > 1 ? `${list.length} things need` : 'Something needs'} sorting for ${van?.name || 'a van'}${fair ? ` before ${fair.name} (${niceDate(fair.start_date)})` : ''}:`, '',
        ...list.map((a) => `• ${a.title}${a.detail ? ` (${a.detail})` : ''}${a.who ? `. Usually: ${a.who}` : ''}`),
        '', 'This ticket closes by itself once the app sees everything is in place.'].join('\n');
      try {
        await ticket(env, state.settings, { key, title: `${van?.name || 'Stock'}: ${list.length > 1 ? list.length + ' things' : list[0].title.replace(/^Order /, '')} to sort${fair ? ' before ' + fair.name : ''}`,
          text, requesters: [...holders, ...(a0.vanId ? vanPeople(state, a0.vanId) : [])] });
      } catch (e) { console.error('alert ticket', key, e.message); }
    }
    try { await closeSolvedTickets(env, state, alerts, TICKET_KINDS); } catch (e) { console.error('close tickets', e.message); }
  }
  if (fresh.length) {
    const title = `${fresh.length} new alert${fresh.length > 1 ? 's' : ''}`;
    const text = [`${fresh.length > 1 ? 'A few things need' : 'Something needs'} your attention:`, '',
      ...fresh.map((a) => `• ${a.title}${a.detail ? `\n  ${a.detail}` : ''}${a.who ? `\n  Who: ${a.who}` : ''}`)].join('\n');
    stmts.push(db.prepare("INSERT INTO notifications (at, kind, title, body) VALUES (?, 'alert', ?, ?)").bind(now(), title, text));
    // Alerts that became Odoo tickets are not emailed again
    const mail = ticketsOn(env, state.settings) ? fresh.filter((a) => !TICKET_KINDS.includes(a.kind)) : fresh;
    if (mail.length) await notify(env, 'alert', `${mail.length} new alert${mail.length > 1 ? 's' : ''}`,
      [`${mail.length > 1 ? 'A few things need' : 'Something needs'} your attention:`, '', ...mail.map((a) => `• ${a.title}${a.detail ? `\n  ${a.detail}` : ''}${a.who ? `\n  Who: ${a.who}` : ''}`)].join('\n'));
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
    await sendEmail(env, await recipients(db), `Your week ahead (${todayISO()})`, text);
    digest = true;
  }
  return { ok: true, alerts: alerts.length, fresh: fresh.length, digest };
}

function digestText(state, alerts) {
  const today = todayISO();
  const lines = ["Here's where the fair vans stand this week.", '', 'Next fair per van:'];
  for (const v of state.vans) {
    const f = nextFair(state, v.id, today);
    const n = alerts.filter((a) => a.vanId === v.id && a.kind !== 'conflict').length;
    lines.push(f ? `• ${v.name}: ${f.name} on ${niceDate(f.start_date)} (in ${daysBetween(today, f.start_date)} days, ${f.languages.join('+')}). ${n ? `${n} thing${n > 1 ? 's' : ''} to sort out.` : 'All good.'}` : `• ${v.name}: no fair planned yet.`);
  }
  lines.push('', alerts.length ? `Still open (${alerts.length}):` : 'Nothing open. Nice!');
  for (const a of alerts.slice(0, 40)) lines.push(`• ${a.title}${a.who ? ` (${a.who})` : ''}`);
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const reps = state.reports.filter((r) => r.at >= weekAgo);
  if (reps.length) {
    lines.push('', `After-fair reports this week (${reps.length}):`);
    for (const r of reps) lines.push(`• ${state.loc[r.van_id]?.name}, ${state.fair[r.fair_id]?.name || ''} by ${r.person}${r.note ? `: "${r.note}"` : ''}`);
  }
  const movs = state.movements.filter((m) => m.at >= weekAgo);
  lines.push('', `${movs.length} movement${movs.length === 1 ? '' : 's'} logged this week. Thanks everyone for keeping it up to date!`);
  return lines.join('\n');
}


// Who a van's tickets are copied to: its reps and the captain of its next fair
function vanPeople(st, vanId) {
  const f = nextFair(st, vanId);
  const cap = f ? captainOf(st, f) : null;
  return [...new Set([...st.people.filter((p) => p.van_id === vanId).map((p) => p.id), ...(cap ? [cap.id] : [])])];
}
const personByName = (st, name) => st.people.find((p) => p.name === name)?.id || null;

// Ticket first; email only when tickets are off or Odoo refused
async function ticketOrEmail(env, st, t, emailTo) {
  if (ticketsOn(env, st.settings)) {
    try { return await ticket(env, st.settings, t); }
    catch (e) { console.error('odoo ticket', t.key, e.message); }
  }
  await sendEmail(env, emailTo, t.title, t.text);
  return null;
}


async function closeSolvedTickets(env, st, alerts, kinds) {
  const stillOpen = new Set(alerts.filter((a) => kinds.includes(a.kind)).map((a) => `stock:${a.vanId || 'none'}:${a.fairId || 'none'}`));
  for (const t of await openTickets(env.DB)) {
    const [kind, a, b] = t.key.split(':');
    let done = null;
    if (kind === 'stock' && !stillOpen.has(t.key)) done = 'Everything on this ticket is in place now: stock is back above the minimum or the shipment arrived. Closing.';
    if (kind === 'restock') {
      const r = await env.DB.prepare('SELECT status, odoo_name FROM restocks WHERE id = ?').bind(Number(a)).first();
      if (!r || r.status === 'delivered') done = `Delivered${r?.odoo_name ? ' (' + r.odoo_name + ')' : ''} and booked into the van in the app. Closing.`;
      if (r?.status === 'cancelled') done = 'This refill is no longer needed (the van was loaded or the fair changed). Closing.';
    }
    if (kind === 'kit') {
      const k = await env.DB.prepare('SELECT status FROM van_kit WHERE van_id = ? AND item_id = ?').bind(a, b).first();
      if (!k || !['missing', 'broken', 'ordered'].includes(k.status)) done = `Back in order in ${st.loc[a]?.name || a} (status: ${k?.status || 'ok'}). Closing.`;
    }
    if (done) await closeTicket(env, st.settings, t.key, done);
  }
}

// ------------------------------------------------------------------ broken / missing kit → Julia, immediately
async function emailsFor(db, idsCsv) {
  const ids = String(idsCsv || 'julia').split(',').map((x) => x.trim()).filter(Boolean);
  if (!ids.length) return [];
  return (await db.prepare(`SELECT email, name FROM people WHERE id IN (${ids.map(() => '?').join(',')}) AND email IS NOT NULL AND email != ''`).bind(...ids).all()).results;
}

async function notifyReplacement(env, list, by) {
  try {
    const db = env.DB;
    const st = indexState(await loadState(db, env));
    for (const r of list) {
      const it = st.item[r.itemId], van = st.loc[r.vanId];
      const f = nextFair(st, r.vanId);
      const title = `${it?.name || r.itemId} is ${r.status} in ${van?.name || r.vanId}`;
      const text = [
        `Heads up: ${by || 'someone'} marked the ${it?.name || r.itemId} in ${van?.name} as ${r.status}.`,
        f ? `The van's next fair is ${f.name} on ${niceDate(f.start_date)} (in ${daysBetween(todayISO(), f.start_date)} days), so it needs replacing before then.` : 'No fair is planned for this van yet, so there is a bit of time.',
        it?.contact ? `${it.contact} usually takes care of this one.` : null,
        it?.auto_order ? 'A BrainLog order is ready in the app: just confirm the delivery address under Restocks.' : null,
        r.note ? `Their note: "${r.note}"` : null,
      ].filter(Boolean).join('\n');
      await db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'alert', ?, ?, ?)").bind(now(), title, text, r.vanId).run();
      await ticketOrEmail(env, st, { key: `kit:${r.vanId}:${r.itemId}`, title, text, requesters: [personByName(st, by), ...vanPeople(st, r.vanId)] },
        await emailsFor(db, st.settings.replacement_notify));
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
      const neededBy = f ? beforeClosures(st, new Date(Date.parse(f.start_date) - 2 * 86400000).toISOString().slice(0, 10)) : null;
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
  // "Ordered" marks drop off once the van has enough for its next fair
  for (const o of st.ordered || []) {
    const it = st.item[o.item_id];
    const f = nextFair(st, o.van_id);
    const min = it ? minFor(it, o.van_id).min : null;
    if (it && min && qtyAt(st, o.van_id, o.item_id, o.lang) >= Math.ceil(min * fairFactor(f))) {
      stmts.push(db.prepare('DELETE FROM ordered WHERE van_id = ? AND item_id = ? AND lang = ?').bind(o.van_id, o.item_id, o.lang));
    }
  }
  if (stmts.length) await db.batch(stmts);
  for (const f of fresh) {
    const van = st.loc[f.vanId], fair = st.fair[f.fairId];
    const title = `Where should the ${van.name} top-up go?`;
    const text = [
      `${van.name} is running low before ${fair ? `${fair.name} (${niceDate(fair.start_date)})` : 'its next fair'}, so the app has prepared a top-up from BrainLog:`,
      ...f.lines.map((l) => `• ${niceQty(st.item[l.itemId], l.qty, l.lang)}`),
      '', 'Could you tell us where the van will be? Open Restocks in the app, confirm the delivery address and it goes straight to BrainLog. Takes a minute.',
    ].join('\n');
    await db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'alert', ?, ?, ?)").bind(now(), title, text, f.vanId).run();
    const cap = captainOf(st, fair);
    const repIds = [...st.people.filter((p) => p.van_id === f.vanId).map((p) => p.id), ...(cap ? [cap.id] : [])];
    const to = [...new Set([...(await emailsFor(db, [...repIds, ...String(st.settings.restock_notify || 'julia').split(',')].join(',')))])];
    const row = await db.prepare("SELECT id FROM restocks WHERE van_id = ? AND fair_id IS ? AND status = 'awaiting_address' ORDER BY id DESC LIMIT 1").bind(f.vanId, f.fairId || null).first();
    const send = ticketOrEmail(env, st, { key: `restock:${row?.id ?? f.vanId + '|' + f.fairId}`, title: `Refill ${van.name}${fair ? ' before ' + fair.name : ''}`, text, requesters: [...new Set(repIds)] }, to);
    if (ctx) ctx.waitUntil(send); else await send;
  }
  return { needs: needs.length, created: fresh.length };
}

async function restockAction(env, id, action, b, who) {
  const db = env.DB;
  const r = await db.prepare('SELECT * FROM restocks WHERE id = ?').bind(id).first();
  if (!r) throw new Error('Restock not found');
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
    const sh = await db.prepare("SELECT * FROM shipments WHERE restock_id = ? AND status = 'in_transit'").bind(id).first();
    if (sh) return arriveShipment(db, sh, b);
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
    const kitStmts = [];
    for (const l of lines) if (st.item[l.itemId]?.type === 'kit') kitStmts.push(db.prepare(`INSERT INTO van_kit (van_id, item_id, status, updated_at, updated_by, note) VALUES (?, ?, 'ordered', ?, ?, ?)
      ON CONFLICT(van_id, item_id) DO UPDATE SET status = 'ordered', updated_at = excluded.updated_at, updated_by = excluded.updated_by, note = excluded.note`).bind(r.van_id, l.itemId, now(), by, res.name));
    if (kitStmts.length) await db.batch(kitStmts);
    await createShipment(db, { from: 'brainlog', to: r.van_id, lines: lines.map((l) => ({ itemId: l.itemId, lang: l.lang, qty: l.qty })),
      eta: restock.needed_by, note: `${res.name} · deliver to ${[a.street, a.city].filter(Boolean).join(', ')}`, restockId: id, by });
    const todo = res.state !== 'draft';
    const title = todo ? `On its way: ${van.name} top-up (${res.name})` : `Draft in Odoo: ${res.name} for ${van.name}`;
    const text = [todo ? `Good news: the top-up for ${van.name} is with BrainLog (${res.name}). They'll pack it around ${niceDate(res.scheduled)} so it arrives by ${restock.needed_by ? niceDate(restock.needed_by) : 'as soon as possible'}.`
      : `The transfer ${res.name} for ${van.name} is still a draft in Odoo. Click Mark as To Do there to send it to BrainLog.`,
      '', `Delivery to: ${[a.name, a.street, `${a.zip} ${a.city}`, a.country].filter(Boolean).join(', ')}`, `Address confirmed by ${by}, thanks!`,
      '', 'When it arrives, tap Arrived under On the way in the app.'].join('\n');
    await db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'alert', ?, ?, ?)").bind(now(), title, text, r.van_id).run();
    await ticketOrEmail(env, st, { key: `restock:${id}`, title: `Refill ${van.name}${fair ? ' before ' + fair.name : ''}`, text, requesters: [who?.id, ...vanPeople(st, r.van_id)] },
      await emailsFor(db, st.settings.restock_notify));
    return { ok: true, odoo: res };
  } catch (e) {
    await db.prepare("UPDATE restocks SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").bind(e.message, now(), id).run();
    try {
      const st = indexState(await loadState(db, env));
      const van = st.loc[r.van_id], fair = st.fair[r.fair_id];
      await ticketOrEmail(env, st, { key: `restock:${id}`, title: `Refill ${van?.name || r.van_id}${fair ? ' before ' + fair.name : ''}`,
        text: `The Odoo transfer for ${van?.name || r.van_id} could not be created after ${by || 'someone'} confirmed the address.\n\nOdoo said: ${e.message}\n\nFix it and press Try again under Restocks in the app.`,
        requesters: [who?.id, ...vanPeople(st, r.van_id)] }, await emailsFor(db, st.settings.restock_notify));
    } catch (e2) { console.error('restock failed ticket', e2); }
    return { ok: false, error: e.message };
  }
}

// ------------------------------------------------------------------ access: personal links, permissions
// Each person has a long random key; their link is https://<app>/?k=KEY. The app keeps the key on the phone
// and sends it with every request. ADMIN_KEY (a secret) always works for the first admin, to get started.
function newKey() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function authPerson(env, req) {
  const key = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (key.length < 16) return null;
  if (env.ADMIN_KEY && key === env.ADMIN_KEY) {
    return env.DB.prepare("SELECT * FROM people WHERE role = 'admin' ORDER BY sort, name LIMIT 1").first();
  }
  return env.DB.prepare('SELECT * FROM people WHERE access_key = ?').bind(key).first();
}

function permission(who, p, m, b) {
  const map = [
    [/^\/api\/movement$/, 'movement'], [/^\/api\/kit$/, 'kit'], [/^\/api\/report$/, 'report'], [/^\/api\/stockcheck$/, 'stockcheck'],
    [/^\/api\/items\/auto$/, 'item_auto'], [/^\/api\/categories$/, 'items'], [/^\/api\/fairs\/sync$/, 'fairs'], [/^\/api\/types$/, 'items'], [/^\/api\/ordered$/, 'ordered'], [/^\/api\/items/, 'items'], [/^\/api\/people\/link$/, 'link'], [/^\/api\/people/, 'people'], [/^\/api\/settings$/, 'settings'],
    [/^\/api\/fairs/, 'fairs'], [/^\/api\/locations$/, 'locations'], [/^\/api\/export\//, 'export'], [/^\/api\/cron$/, 'cron'],
    [/^\/api\/alerts\/snooze$/, 'snooze'], [/^\/api\/odoo\/test$/, 'odoo_test'], [/^\/api\/connections$/, 'settings'], [/^\/api\/mail\/test$/, 'settings'], [/^\/api\/tickets\/test$/, 'settings'], [/^\/api\/restocks\//, 'restock'],
    [/^\/api\/shipments\/\d+\//, 'shipment_action'], [/^\/api\/shipments$/, 'shipment'], [/^\/api\/addresses/, 'addresses'],
  ];
  if (m === 'GET' && !p.startsWith('/api/export/')) return null;
  if (p === '/api/notifications/read') return null;
  const hit = map.find(([re]) => re.test(p));
  if (!hit) return null;
  if (hit[1] === 'restock' || hit[1] === 'shipment_action') return null; // checked in the handler against the record
  return denyReason(who, hit[1], { ...(b || {}) });
}

// ------------------------------------------------------------------ shipments
async function createShipment(db, b) {
  const lines = (b.lines || []).map((l) => ({ itemId: l.itemId, lang: l.lang || '', qty: Number(l.qty) })).filter((l) => l.itemId && l.qty > 0);
  if (!b.to) throw new Error('Where is it going?');
  if (!lines.length) throw new Error('Add at least one item with a quantity');
  const r = await db.prepare("INSERT INTO shipments (created_at, from_id, to_id, lines, status, eta, sent_by, note, restock_id) VALUES (?, ?, ?, ?, 'in_transit', ?, ?, ?, ?)")
    .bind(now(), b.from || null, b.to, JSON.stringify(lines), b.eta || null, b.by || null, b.note || null, b.restockId || null).run();
  return { ok: true, id: r.meta?.last_row_id };
}

// Arrival: stock moves from sender to receiver (with the quantities actually received) and a linked restock is closed
async function arriveShipment(db, sh, b) {
  if (sh.status !== 'in_transit') throw new Error('This shipment was already closed');
  const lines = b.lines || safeJSON(sh.lines, []);
  const stmts = [db.prepare("UPDATE shipments SET status = 'arrived', arrived_at = ?, arrived_by = ?, lines = ? WHERE id = ?")
    .bind(now(), b.by || null, JSON.stringify(lines), sh.id)];
  const fromTracked = sh.from_id && ['holder', 'van'].includes(await locKind(db, sh.from_id));
  const toTracked = ['holder', 'van'].includes(await locKind(db, sh.to_id));
  for (const l of lines) {
    const q = Number(l.qty);
    if (!(q > 0)) continue;
    if (fromTracked) stmts.push(deltaStmt(db, sh.from_id, l.itemId, l.lang, -q));
    if (toTracked) stmts.push(deltaStmt(db, sh.to_id, l.itemId, l.lang, q));
    stmts.push(movStmt(db, { at: b.at, type: 'received', item_id: l.itemId, lang: l.lang, qty: q, from_id: sh.from_id, to_id: sh.to_id, person: b.by, note: `Shipment #${sh.id}${sh.note ? ' · ' + sh.note : ''}` }));
  }
  if ((await locKind(db, sh.to_id)) === 'van') {
    for (const l of lines) {
      if (!(Number(l.qty) > 0)) continue;
      stmts.push(db.prepare('DELETE FROM ordered WHERE van_id = ? AND item_id = ? AND lang = ?').bind(sh.to_id, l.itemId, l.lang || ''));
      const it = await db.prepare('SELECT type FROM items WHERE id = ?').bind(l.itemId).first();
      if (it?.type === 'kit') stmts.push(db.prepare(`INSERT INTO van_kit (van_id, item_id, status, updated_at, updated_by) VALUES (?, ?, 'packed', ?, ?)
        ON CONFLICT(van_id, item_id) DO UPDATE SET status = 'packed', updated_at = excluded.updated_at, updated_by = excluded.updated_by`).bind(sh.to_id, l.itemId, now(), b.by || null));
    }
  }
  if (sh.restock_id) stmts.push(db.prepare("UPDATE restocks SET status = 'delivered', updated_at = ? WHERE id = ? AND status = 'sent'").bind(now(), sh.restock_id));
  await db.batch(stmts);
  return { ok: true };
}

// After-fair report: what was used or given away leaves the van location in Odoo
async function bookUsed(env, vanId, fairId, used, by) {
  const db = env.DB;
  try {
    const st = indexState(await loadState(db, env));
    const van = st.loc[vanId], fair = st.fair[fairId];
    const lines = used.map((u) => {
      const it = st.item[u.itemId];
      if (!it || !hasOdooProduct(it)) return null;
      const pid = it.odoo_products[u.lang] ?? it.odoo_products[''];
      const q = Math.floor(u.qty * (Number(it.odoo_factor) || 1) + 1e-9);   // whole Odoo units only (6-packs, dozens)
      return pid && q > 0 ? { odooProductId: Number(pid), odooQty: q, label: `${q} ${it.odoo_unit || 'units'} ${it.name}${u.lang ? ' ' + u.lang : ''}` } : null;
    }).filter(Boolean);
    if (!lines.length) return;
    if (!odooReady(env)) return;
    const res = await bookUsedAtFair(env, { van, fair, lines, settings: st.settings, by });
    if (res.skipped) return;
    const title = `Used at ${fair?.name || 'fair'}: ${res.name} ${res.done ? 'booked out of' : 'waiting to validate for'} ${van.name}`;
    const text = [`Here's what was used or given away at ${fair?.name || 'the fair'}:`, ...lines.map((l) => '• ' + l.label), '',
      res.done ? 'It has been booked out of the van in Odoo, nothing else to do.' : 'It is in Odoo as To Do: could you validate it there?'].join('\n');
    await db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'alert', ?, ?, ?)").bind(now(), title, text, vanId).run();
    if (!res.done) await ticketOrEmail(env, st, { key: `used:${vanId}:${fairId}`, title, text, requesters: [personByName(st, by), ...vanPeople(st, vanId)] },
      await emailsFor(db, st.settings.restock_notify));
  } catch (e) {
    console.error('used at fair', e);
    await db.prepare("INSERT INTO notifications (at, kind, title, body, van_id) VALUES (?, 'alert', ?, ?, ?)").bind(now(), 'Could not book used material in Odoo', e.message, vanId).run();
  }
}

// "6 boxes of DE brochures", "100 Tote bags"
function niceQty(it, qty, lang) {
  const name = it?.name || '';
  if (it?.unit === 'box') {
    const n = name.charAt(0).toLowerCase() + name.slice(1);
    return `${qty} box${Number(qty) === 1 ? '' : 'es'} of ${lang ? lang + ' ' : ''}${n}`;
  }
  return `${qty} ${name}${lang ? ' (' + lang + ')' : ''}`;
}
