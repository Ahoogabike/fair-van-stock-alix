// Odoo Helpdesk tickets instead of (or next to) emails.
// One ticket per subject (key). Assigned to Julia; the requester and Alix follow it and get every update by email from Odoo.
// A later event on the same subject is posted on the open ticket, and the ticket is closed when the app sees it is solved.
import { odoo, odooReady } from './odoo.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const html = (text) => String(text || '').split('\n').map((l) => (l.trim() ? `<p>${esc(l)}</p>` : '<br/>')).join('');

export const ticketsOn = (env, settings) => odooReady(env) && String(settings?.odoo_tickets ?? '1') !== '0';

const cache = { users: {}, partners: {}, closedStage: {} };

async function userId(env, login) {
  if (!login) return false;
  if (cache.users[login] !== undefined) return cache.users[login];
  const r = await odoo(env, 'res.users', 'search', [[['login', '=ilike', login]]], { limit: 1 });
  return (cache.users[login] = r?.[0] || false);
}

// The Odoo contact for an email address: the user's own contact if there is one, else an existing contact, else a new one
async function partnerFor(env, p) {
  const email = String(p?.email || '').trim().toLowerCase();
  if (!email) return null;
  if (cache.partners[email]) return cache.partners[email];
  const [u] = await odoo(env, 'res.users', 'search_read', [[['login', '=ilike', email]]], { fields: ['partner_id'], limit: 1 });
  let id = u?.partner_id?.[0];
  if (!id) id = (await odoo(env, 'res.partner', 'search', [[['email', '=ilike', email]]], { limit: 1 }))?.[0];
  if (!id) id = await odoo(env, 'res.partner', 'create', [{ name: p.name || email, email }]);
  return (cache.partners[email] = id);
}

async function closedStage(env, teamId) {
  if (cache.closedStage[teamId] !== undefined) return cache.closedStage[teamId];
  const r = await odoo(env, 'helpdesk.stage', 'search_read', [[['team_ids', 'in', [teamId]], ['fold', '=', true]]], { fields: ['id'], order: 'sequence desc', limit: 1 });
  return (cache.closedStage[teamId] = r?.[0]?.id || false);
}

async function post(env, ticketId, text, partnerIds) {
  await odoo(env, 'helpdesk.ticket', 'message_post', [[ticketId]], {
    body: html(text), message_type: 'comment', subtype_xmlid: 'mail.mt_comment', partner_ids: partnerIds,
    // The app may log into Odoo as someone who is also in copy (Alix): Odoo skips the author unless told otherwise
    context: { mail_notify_author: true },
  });
}

async function people(db, ids) {
  ids = [...new Set((ids || []).filter(Boolean))];
  if (!ids.length) return [];
  return (await db.prepare(`SELECT id, name, email FROM people WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results;
}

// key: what the ticket is about (one open ticket per key). requesters: app person ids (first one is the ticket's customer).
export async function ticket(env, settings, { key, title, text, requesters = [] }) {
  const db = env.DB;
  if (!ticketsOn(env, settings)) return { skipped: true };
  const cc = String(settings.odoo_ticket_cc ?? 'alix').split(',').map((s) => s.trim()).filter(Boolean);
  const ppl = await people(db, [...requesters, ...cc]);
  const byId = Object.fromEntries(ppl.map((p) => [p.id, p]));
  const followers = [];
  for (const id of [...requesters, ...cc]) {
    if (!byId[id]) continue;
    try { const pid = await partnerFor(env, byId[id]); if (pid && !followers.includes(pid)) followers.push(pid); } catch (e) { console.error('ticket partner', id, e.message); }
  }
  const open = await db.prepare('SELECT * FROM odoo_tickets WHERE key = ? AND closed_at IS NULL').bind(key).first();
  if (open) {
    if (followers.length) await odoo(env, 'helpdesk.ticket', 'message_subscribe', [[open.ticket_id]], { partner_ids: followers });
    await post(env, open.ticket_id, text, followers);
    await db.prepare('UPDATE odoo_tickets SET updated_at = ? WHERE key = ?').bind(new Date().toISOString(), key).run();
    return { ticketId: open.ticket_id, updated: true };
  }
  const teamId = Number(settings.odoo_ticket_team_id) || 20;
  // Default assignee: Julia's own email from People (no addresses in the code)
  const login = String(settings.odoo_ticket_assignee || '').trim() || (await db.prepare("SELECT email FROM people WHERE id = 'julia'").first())?.email || '';
  const assignee = await userId(env, login);
  const firstRequester = requesters.map((id) => byId[id]).find(Boolean);
  const customer = firstRequester ? await partnerFor(env, firstRequester).catch(() => null) : null;
  const vals = { name: `Fair vans · ${title}`.slice(0, 250), team_id: teamId, description: html(text) };
  if (assignee) vals.user_id = assignee;
  if (customer) vals.partner_id = customer;
  let id;
  try { id = await odoo(env, 'helpdesk.ticket', 'create', [vals]); }
  catch (e) {
    // Odoo can refuse an assignee who is not in the team: create it in the team and say so on the ticket
    if (!vals.user_id) throw e;
    delete vals.user_id;
    id = await odoo(env, 'helpdesk.ticket', 'create', [vals]);
    text += `\n\n(Could not assign this to Julia automatically: ${String(e.message).slice(0, 120)})`;
  }
  if (followers.length) await odoo(env, 'helpdesk.ticket', 'message_subscribe', [[id]], { partner_ids: followers });
  await post(env, id, text, followers);   // the copy by email to requester and Alix
  const [t] = await odoo(env, 'helpdesk.ticket', 'read', [[id]], { fields: ['ticket_ref'] }).catch(() => [{}]);
  await db.prepare('INSERT INTO odoo_tickets (key, ticket_id, ref, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET ticket_id = excluded.ticket_id, ref = excluded.ref, title = excluded.title, created_at = excluded.created_at, updated_at = excluded.updated_at, closed_at = NULL')
    .bind(key, id, t?.ticket_ref || null, title, new Date().toISOString(), new Date().toISOString()).run();
  return { ticketId: id, ref: t?.ticket_ref || null, created: true };
}

export async function closeTicket(env, settings, key, text) {
  const db = env.DB;
  const open = await db.prepare('SELECT * FROM odoo_tickets WHERE key = ? AND closed_at IS NULL').bind(key).first();
  if (!open) return;
  if (ticketsOn(env, settings)) {
    await post(env, open.ticket_id, text, []);
    const stage = await closedStage(env, Number(settings.odoo_ticket_team_id) || 20);
    if (stage) await odoo(env, 'helpdesk.ticket', 'write', [[open.ticket_id], { stage_id: stage }]);
  }
  await db.prepare('UPDATE odoo_tickets SET closed_at = ? WHERE key = ?').bind(new Date().toISOString(), key).run();
}

export async function openTickets(db) {
  return (await db.prepare('SELECT * FROM odoo_tickets WHERE closed_at IS NULL').all()).results;
}
