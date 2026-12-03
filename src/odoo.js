// Odoo JSON-RPC client (works with Odoo Online API keys) and the restock transfer.
// Secrets: ODOO_URL, ODOO_DB, ODOO_LOGIN, ODOO_API_KEY.

let uidCache = null;

export const odooReady = (env) => !!(env.ODOO_URL && env.ODOO_DB && env.ODOO_LOGIN && env.ODOO_API_KEY);

async function rpc(env, service, method, args) {
  const res = await fetch(env.ODOO_URL.replace(/\/+$/, '') + '/jsonrpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args }, id: Date.now() }),
  });
  if (!res.ok) throw new Error(`Odoo HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(j.error.data?.message || j.error.message || 'Odoo error');
  return j.result;
}

export async function odoo(env, model, method, args, kwargs = {}) {
  if (!odooReady(env)) throw new Error('Odoo is not connected yet (ODOO_URL, ODOO_DB, ODOO_LOGIN, ODOO_API_KEY)');
  if (!uidCache) {
    uidCache = await rpc(env, 'common', 'authenticate', [env.ODOO_DB, env.ODOO_LOGIN, env.ODOO_API_KEY, {}]);
    if (!uidCache) throw new Error('Odoo login failed: check ODOO_LOGIN and ODOO_API_KEY');
  }
  return rpc(env, 'object', 'execute_kw', [env.ODOO_DB, uidCache, env.ODOO_API_KEY, model, method, args, kwargs]);
}

const COUNTRY = { UK: 'GB' };

// Creates a delivery address partner and a DRAFT transfer BrainLog → van location. Julia confirms it in Odoo.
export async function createRestockTransfer(env, { restock, van, fair, settings }) {
  const src = Number(settings.odoo_source_location_id);
  const type = Number(settings.odoo_picking_type_id);
  const dest = Number(van.odoo_location_id);
  const parent = Number(settings.odoo_parent_partner_id) || false;
  if (!type) throw new Error('Set the Odoo operation type in Admin → Settings');
  if (!src) throw new Error('Set the Odoo source location (BrainLog stock) in Admin → Settings');
  if (!dest) throw new Error(`Set the Odoo location for ${van.name} in Admin → Vans & holders`);
  const lines = restock.lines.filter((l) => l.odooProductId && Number(l.odooQty) > 0);
  if (!lines.length) throw new Error('No lines with an Odoo product and quantity');
  const a = restock.address;

  const code = COUNTRY[a.country] || a.country;
  const [country] = await odoo(env, 'res.country', 'search_read', [[['code', '=', code]]], { fields: ['id'], limit: 1 });
  const partnerId = await odoo(env, 'res.partner', 'create', [{
    name: a.name || `${van.name}${fair ? ' @ ' + fair.name : ''}`,
    type: parent ? 'delivery' : 'contact',
    parent_id: parent,
    street: a.street, zip: a.zip, city: a.city, country_id: country?.id || false,
    phone: a.phone || false,
    comment: `Fair vans restock #${restock.id}`,
  }]);

  const products = await odoo(env, 'product.product', 'read', [lines.map((l) => Number(l.odooProductId))], { fields: ['display_name', 'uom_id'] });
  const byId = Object.fromEntries(products.map((p) => [p.id, p]));
  const origin = `Fair vans #${restock.id} · ${van.name}${fair ? ' · ' + fair.name : ''}`;
  const pickingId = await odoo(env, 'stock.picking', 'create', [{
    picking_type_id: type,
    location_id: src,
    location_dest_id: dest,
    partner_id: partnerId,
    origin,
    scheduled_date: `${restock.needed_by || new Date().toISOString().slice(0, 10)} 08:00:00`,
    note: [`Deliver to ${van.name}${fair ? ` for ${fair.name}` : ''}.`, `Address confirmed by ${restock.confirmed_by} in the Fair vans app.`, a.note || ''].filter(Boolean).join(' '),
    move_ids: lines.map((l) => [0, 0, {
      name: byId[l.odooProductId]?.display_name || origin,
      product_id: Number(l.odooProductId),
      product_uom_qty: Number(l.odooQty),
      product_uom: byId[l.odooProductId]?.uom_id?.[0],
      location_id: src,
      location_dest_id: dest,
    }]),
  }]);
  const [pick] = await odoo(env, 'stock.picking', 'read', [[pickingId]], { fields: ['name'] });
  return { pickingId, name: pick?.name || `#${pickingId}`, partnerId };
}

// Admin → Settings → Test Odoo: checks login and reads the configured records
export async function testOdoo(env, settings, vans, productIds) {
  const out = { connected: false, checks: [] };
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
  if (settings.odoo_parent_partner_id) await check('Parent contact', 'res.partner', settings.odoo_parent_partner_id);
  for (const v of vans) await check(v.name, 'stock.location', v.odoo_location_id, 'complete_name');
  for (const [label, id] of productIds) await check(label, 'product.product', id);
  return out;
}
