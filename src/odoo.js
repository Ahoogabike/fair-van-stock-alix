import { scheduledFor } from '../public/logic.js';
// Odoo JSON-RPC client (works with Odoo Online API keys) and the restock transfer.
// Secrets: ODOO_URL, ODOO_DB, ODOO_LOGIN, ODOO_API_KEY.

let uidCache = null;

// Secrets pasted into GitHub often carry a space, a newline or a full page address: clean them up.
function cfg(env) {
  const raw = String(env.ODOO_URL || '').trim();
  let base = raw;
  try { base = new URL(/^https?:\/\//.test(raw) ? raw : 'https://' + raw).origin; } catch { /* keep as typed */ }
  return { base, db: String(env.ODOO_DB || '').trim(), login: String(env.ODOO_LOGIN || '').trim(), key: String(env.ODOO_API_KEY || '').trim() };
}
export const odooReady = (env) => { const c = cfg(env); return !!(c.base && c.db && c.login && c.key); };
export const odooTarget = (env) => { const c = cfg(env); return { url: c.base, db: c.db, login: c.login }; };   // for the test screen, never the key

async function rpc(env, service, method, args) {
  const { base } = cfg(env);
  const res = await fetch(base + '/jsonrpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args }, id: Date.now() }),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`Odoo HTTP ${res.status} at ${base}/jsonrpc${text ? ': ' + text : ''}`);
  }
  const j = await res.json();
  if (j.error) throw new Error(j.error.data?.message || j.error.message || 'Odoo error');
  return j.result;
}

export async function odoo(env, model, method, args, kwargs = {}) {
  if (!odooReady(env)) throw new Error('Odoo is not connected yet (ODOO_URL, ODOO_DB, ODOO_LOGIN, ODOO_API_KEY)');
  const c = cfg(env);
  if (!uidCache) {
    uidCache = await rpc(env, 'common', 'authenticate', [c.db, c.login, c.key, {}]);
    if (!uidCache) throw new Error(`Odoo login failed for ${c.login} on database ${c.db}: check ODOO_LOGIN and ODOO_API_KEY`);
  }
  return rpc(env, 'object', 'execute_kw', [c.db, uidCache, c.key, model, method, args, kwargs]);
}

const COUNTRY = { UK: 'GB' };

// The delivery contact Spacefill sees. Named "Ahooga <van> – <fair>" as agreed with Mass; reused when the
// same name and address already exist, so Odoo doesn't fill up with duplicates.
async function deliveryContact(env, { van, fair, a, settings, note }) {
  const parent = Number(settings.odoo_parent_partner_id) || false;
  const name = `Ahooga ${van.name}${fair ? ' – ' + fair.name : ''}`;
  const code = COUNTRY[a.country] || a.country;
  const [country] = await odoo(env, 'res.country', 'search_read', [[['code', '=', code]]], { fields: ['id'], limit: 1 });
  const found = await odoo(env, 'res.partner', 'search', [[['name', '=', name], ['street', '=', a.street], ['zip', '=', a.zip]]], { limit: 1 });
  const vals = { street2: a.name || false, city: a.city, country_id: country?.id || false, phone: a.phone || false };
  if (found?.length) { await odoo(env, 'res.partner', 'write', [[found[0]], vals]); return found[0]; }
  return odoo(env, 'res.partner', 'create', [{
    name, type: parent ? 'delivery' : 'contact', parent_id: parent, street: a.street, zip: a.zip, ...vals, comment: note,
  }]);
}

async function productInfo(env, lines) {
  const products = await odoo(env, 'product.product', 'read', [[...new Set(lines.map((l) => Number(l.odooProductId)))]], { fields: ['display_name', 'uom_id'] });
  return Object.fromEntries(products.map((p) => [p.id, p]));
}

// BrainLog → van with the operation "Send to fair van" (only outgoing BrainLog operations reach Spacefill).
// Marked as To Do straight away (setting odoo_auto_confirm), because a draft is never sent to the warehouse.
export async function createRestockTransfer(env, { restock, van, fair, settings }) {
  const src = Number(settings.odoo_source_location_id);
  const type = Number(settings.odoo_picking_type_id);
  const dest = Number(van.odoo_location_id);
  if (!type) throw new Error('Set the Odoo operation type (BrainLog: Send to fair van) in Admin → Settings');
  if (!src) throw new Error('Set the Odoo source location (BrainLog stock) in Admin → Settings');
  if (!dest) throw new Error(`${van.name} has no Odoo location yet: set it in Admin → Vans & holders`);
  const lines = restock.lines.filter((l) => l.odooProductId && Number(l.odooQty) > 0);
  if (!lines.length) throw new Error('No lines with an Odoo product and quantity');
  const a = restock.address;
  const partnerId = await deliveryContact(env, { van, fair, a, settings, note: `Fair vans restock #${restock.id}` });
  const byId = await productInfo(env, lines);
  const arrive = restock.needed_by || new Date().toISOString().slice(0, 10);
  const scheduled = scheduledFor(arrive, settings.odoo_prep_days ?? 3);
  const origin = `Fair vans #${restock.id} · ${van.name}${fair ? ' · ' + fair.name : ''}`;
  const pickingId = await odoo(env, 'stock.picking', 'create', [{
    picking_type_id: type,
    location_id: src,
    location_dest_id: dest,
    partner_id: partnerId,
    origin,
    scheduled_date: `${scheduled} 08:00:00`,
    date_deadline: `${arrive} 08:00:00`,
    note: [`Must arrive by ${arrive}${fair ? ` for ${fair.name}` : ''}.`, a.phone ? `On-site phone: ${a.phone}.` : '', a.note || '',
      `Address confirmed by ${restock.confirmed_by} in the Fair vans app.`].filter(Boolean).join(' '),
    move_ids: lines.map((l) => [0, 0, {
      name: byId[l.odooProductId]?.display_name || origin,
      product_id: Number(l.odooProductId),
      product_uom_qty: Number(l.odooQty),
      product_uom: byId[l.odooProductId]?.uom_id?.[0],
      location_id: src,
      location_dest_id: dest,
    }]),
  }]);
  let state = 'draft';
  if (String(settings.odoo_auto_confirm ?? '1') !== '0') {
    await odoo(env, 'stock.picking', 'action_confirm', [[pickingId]]);
    state = 'todo';
  }
  const [pick] = await odoo(env, 'stock.picking', 'read', [[pickingId]], { fields: ['name', 'state'] });
  return { pickingId, name: pick?.name || `#${pickingId}`, partnerId, state: pick?.state || state, scheduled };
}

// Material used up at a fair (beer, tote bags…): out of the van location in Odoo, never through an invoice.
// Needs settings odoo_used_picking_type_id and odoo_used_location_id. Tries to validate; if Odoo asks for
// a manual step, the transfer stays To Do and the result says so.
export async function bookUsedAtFair(env, { van, fair, lines, settings, by }) {
  const type = Number(settings.odoo_used_picking_type_id);
  const dest = Number(settings.odoo_used_location_id);
  const src = Number(van.odoo_location_id);
  if (!type || !dest) return { skipped: 'Odoo operation for "used at fair" is not set in Admin → Settings' };
  if (!src) return { skipped: `${van.name} has no Odoo location` };
  const ls = lines.filter((l) => l.odooProductId && Number(l.odooQty) > 0);
  if (!ls.length) return { skipped: 'nothing with an Odoo product' };
  const byId = await productInfo(env, ls);
  const origin = `Fair vans · used at ${fair?.name || 'fair'} · ${van.name}`;
  const pickingId = await odoo(env, 'stock.picking', 'create', [{
    picking_type_id: type, location_id: src, location_dest_id: dest, origin,
    note: `Used or given away at ${fair?.name || 'a fair'}, from the after-fair report by ${by || 'the van team'}.`,
    move_ids: ls.map((l) => [0, 0, {
      name: byId[l.odooProductId]?.display_name || origin, product_id: Number(l.odooProductId), product_uom_qty: Number(l.odooQty),
      product_uom: byId[l.odooProductId]?.uom_id?.[0], location_id: src, location_dest_id: dest,
    }]),
  }]);
  await odoo(env, 'stock.picking', 'action_confirm', [[pickingId]]);
  let done = false;
  try {
    const moves = await odoo(env, 'stock.move', 'search_read', [[['picking_id', '=', pickingId]]], { fields: ['id', 'product_uom_qty'] });
    for (const m of moves) await odoo(env, 'stock.move', 'write', [[m.id], { quantity: m.product_uom_qty, picked: true }]);
    const res = await odoo(env, 'stock.picking', 'button_validate', [[pickingId]]);
    done = res === true;
  } catch (e) { console.error('validate used', e); }
  const [pick] = await odoo(env, 'stock.picking', 'read', [[pickingId]], { fields: ['name', 'state'] });
  return { pickingId, name: pick?.name || `#${pickingId}`, done: done || pick?.state === 'done' };
}

// Admin → Settings → Test Odoo: checks login and reads the configured records
export async function testOdoo(env, settings, vans, productIds) {
  const out = { connected: false, checks: [], target: odooTarget(env) };
  await odoo(env, 'res.partner', 'search', [[['id', '=', 0]]], { limit: 1 });
  out.connected = true;
  const check = async (label, model, id, field = 'display_name') => {
    if (!id) return out.checks.push({ label, ok: false, text: 'not set' });
    try {
      const [r] = await odoo(env, model, 'read', [[Number(id)]], { fields: [field] });
      out.checks.push({ label, ok: !!r, text: r ? r[field] : 'not found' });
    } catch (e) { out.checks.push({ label, ok: false, text: e.message }); }
  };
  await check('Source location', 'stock.location', settings.odoo_source_location_id, 'complete_name');
  await check('Operation type', 'stock.picking.type', settings.odoo_picking_type_id);
  if (settings.odoo_used_picking_type_id) await check('Used at fair: operation', 'stock.picking.type', settings.odoo_used_picking_type_id);
  if (settings.odoo_used_location_id) await check('Used at fair: location', 'stock.location', settings.odoo_used_location_id, 'complete_name');
  if (settings.odoo_parent_partner_id) await check('Parent contact', 'res.partner', settings.odoo_parent_partner_id);
  for (const v of vans) await check(v.name, 'stock.location', v.odoo_location_id, 'complete_name');
  for (const [label, id] of productIds) await check(label, 'product.product', id);
  return out;
}
