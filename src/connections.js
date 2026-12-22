// Keys typed into Admin -> Settings -> Connections.
// Stored in their own table, never in settings, so they are never part of /api/state.
// A stored value takes priority over the GitHub secret of the same name.

export const CONNECTION_KEYS = [
  'ODOO_URL', 'ODOO_DB', 'ODOO_LOGIN', 'ODOO_API_KEY',
  'GRAPH_TENANT_ID', 'GRAPH_CLIENT_ID', 'GRAPH_CLIENT_SECRET', 'MAIL_SENDER',
  'RESEND_API_KEY', 'MAIL_FROM',
];
const SECRET = new Set(['ODOO_API_KEY', 'GRAPH_CLIENT_SECRET', 'RESEND_API_KEY']);

export async function withConnections(env) {
  env = env.__base || env;   // always start from the real secrets, not an already merged copy
  let rows = [];
  try { rows = (await env.DB.prepare('SELECT key, value FROM connections').all()).results || []; } catch { /* table not there yet */ }
  const merged = Object.assign(Object.create(null), env);
  const from = {};
  for (const r of rows) if (CONNECTION_KEYS.includes(r.key) && r.value) { merged[r.key] = r.value; from[r.key] = 'app'; }
  for (const k of CONNECTION_KEYS) if (!from[k] && env[k]) from[k] = 'github';
  // "Send as" defaults to the admin's own email from People (no addresses in the code)
  if (!merged.MAIL_SENDER) {
    try { merged.MAIL_SENDER = (await env.DB.prepare("SELECT email FROM people WHERE role = 'admin' AND email != '' ORDER BY sort, name LIMIT 1").first())?.email || ''; } catch { /* ignore */ }
  }
  merged.__connFrom = from;
  merged.__base = env;
  return merged;
}

// What the admin screen may see: plain values for the non-secret fields, only "set / not set" for keys
export function connectionsView(env) {
  const from = env.__connFrom || {};
  const out = {};
  for (const k of CONNECTION_KEYS) {
    out[k] = SECRET.has(k) ? { set: !!env[k], from: from[k] || null } : { value: env[k] || '', from: from[k] || null };
  }
  out.mailVia = mailVia(env);
  return out;
}

export async function saveConnections(env, body, by) {
  const db = env.DB;
  const stmts = [];
  for (const k of CONNECTION_KEYS) {
    if (!(k in (body || {}))) continue;
    const v = body[k] === null ? null : String(body[k]).trim();
    if (SECRET.has(k) && v === '') continue;          // empty secret field = keep the current one
    if (v === null || v === '') stmts.push(db.prepare('DELETE FROM connections WHERE key = ?').bind(k));
    else stmts.push(db.prepare('INSERT INTO connections (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by')
      .bind(k, v.slice(0, 2000), new Date().toISOString(), by || null));
  }
  if (stmts.length) await db.batch(stmts);
  return { ok: true };
}

// ------------------------------------------------------------------ email
export const graphReady = (env) => !!(env.GRAPH_TENANT_ID && env.GRAPH_CLIENT_ID && env.GRAPH_CLIENT_SECRET);
export const mailVia = (env) => (graphReady(env) ? 'outlook' : env.RESEND_API_KEY && env.MAIL_FROM ? 'resend' : null);
export const mailSender = (env) => String(env.MAIL_SENDER || '').trim();

let tokenCache = null;   // { key, token, until }
async function graphToken(env) {
  const key = `${env.GRAPH_TENANT_ID}|${env.GRAPH_CLIENT_ID}|${env.GRAPH_CLIENT_SECRET}`;
  if (tokenCache && tokenCache.key === key && tokenCache.until > Date.now() + 60000) return tokenCache.token;
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(String(env.GRAPH_TENANT_ID).trim())}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: String(env.GRAPH_CLIENT_ID).trim(), client_secret: String(env.GRAPH_CLIENT_SECRET).trim(), scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(explainGraph(j.error_description || j.error || `HTTP ${res.status}`));
  tokenCache = { key, token: j.access_token, until: Date.now() + (Number(j.expires_in) || 3000) * 1000 };
  return j.access_token;
}

export async function sendViaGraph(env, to, subject, text) {
  const token = await graphToken(env);
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailSender(env))}/sendMail`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ message: { subject, body: { contentType: 'Text', content: text }, toRecipients: [{ emailAddress: { address: to } }] }, saveToSentItems: true }),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(explainGraph(j?.error?.message || j?.error?.code || `HTTP ${res.status}`));
  }
}

function explainGraph(msg) {
  const m = String(msg);
  if (/AADSTS90002|AADSTS900023|tenant/i.test(m) && /not found|invalid/i.test(m)) return `Microsoft does not know this tenant ID. Check the Directory (tenant) ID. (${m.slice(0, 160)})`;
  if (/AADSTS700016/.test(m)) return `Microsoft does not know this client ID in that tenant. Check the Application (client) ID. (${m.slice(0, 160)})`;
  if (/AADSTS7000215|AADSTS7000222/.test(m)) return `The client secret is wrong or expired. Copy the secret's Value (not its ID) again. (${m.slice(0, 160)})`;
  if (/ErrorAccessDenied|Access is denied|Authorization_RequestDenied/i.test(m)) return `The app registration may not send mail yet: it needs the Mail.Send application permission with admin consent granted. (${m.slice(0, 160)})`;
  if (/MailboxNotEnabledForRESTAPI|ResourceNotFound|ErrorInvalidUser/i.test(m)) return `No mailbox found for the sender address. Check the "Send as" address. (${m.slice(0, 160)})`;
  return `Outlook: ${m.slice(0, 300)}`;
}
