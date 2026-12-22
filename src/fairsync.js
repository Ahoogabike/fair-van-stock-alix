// Pulls the fair list from Mass's fair tracker (ahoogabike.github.io/fair-dashboard-2027.html + the ahooga-fairs Worker)
// and brings the app's fairs in line with it. Runs with the hourly check; Admin/Julia can run it by hand.
//
// Rules, so nothing decided in the app gets lost:
// - Only fairs ticked as selected in the tracker count.
// - New selected fair → added to the app (van, dates, country, languages).
// - Name, dates, country, city and van follow the tracker, unless that field was changed in the app since the last sync:
//   then the app keeps its value and the difference is reported once.
// - A fair that disappears from the tracker (or is unticked) is marked cancelled, never deleted.
// - Van responsible, material multiplier, notes and addresses are app-only and never touched. Past fairs are left alone.

const LANGS = { DE: ['DE'], AT: ['DE'], CH: ['DE'], BE: ['FR', 'NL'], NL: ['NL'], UK: ['EN'], GB: ['EN'], SE: ['EN'], FR: ['FR'] };
const FIELDS = ['name', 'start_date', 'end_date', 'country', 'city', 'van_id'];
const slug = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const pad = (n) => String(n).padStart(2, '0');

async function trackerFairs(env) {
  const page = env.FAIR_TRACKER_PAGE || 'https://ahoogabike.github.io/fair-dashboard-2027.html';
  const html = await (await fetch(page, { cf: { cacheTtl: 300 } })).text();
  const m = html.match(/const FAIRS=(\[[\s\S]*?\]);\s*\n/);
  if (!m) throw new Error('Could not read the fair list from the tracker page');
  const base = JSON.parse(m[1]);
  base.forEach((f, i) => { f.id = 'f' + i; });
  // The tracker's shared state: selection, edited dates, van overrides, added fairs
  const api = env.FAIRS_TRACKER && !env.FAIR_TRACKER_API ? (p) => env.FAIRS_TRACKER.fetch('https://ahooga-fairs' + p) : (p) => fetch((env.FAIR_TRACKER_API || 'https://ahooga-fairs.ahoogahouse-1050-be.workers.dev') + p);
  const r = await api('/state');
  if (!r.ok) throw new Error(`Fair tracker answered ${r.status}`);
  const st = (await r.json()).state || {};
  const ticked = st.ticked || {}, recs = st.recs || {}, vanOverride = st.vanOverride || {};
  for (const cf of st.customFairs || []) if (!base.find((x) => x.id === cf.id)) { base.push(cf); if (ticked[cf.id] === undefined) ticked[cf.id] = true; }
  const year = Number(env.FAIR_YEAR || 2027);
  return base.filter((f) => ticked[f.id]).map((f) => {
    const rec = recs[f.id] || {};
    const dm = String(f.date || '').match(/^(\d{1,2})\/(\d{1,2})/);
    const start = rec.startDate || (dm ? `${f.year || year}-${pad(dm[2])}-${pad(dm[1])}` : `${f.year || year}-${pad(f.month || 1)}-15`);
    const end = rec.endDate && rec.endDate >= start ? rec.endDate : start;
    const vis = rec.visitors != null && rec.visitors !== '' ? Number(rec.visitors) : f.visitors;
    const size = vanOverride[f.id] || (vis != null && vis !== '' ? (Number(vis) >= 30000 ? 'big' : 'small') : f.van);
    const country = String(rec.country || f.ct || '').toUpperCase().slice(0, 2) || null;
    const city = rec.city || String(f.name).split(',').slice(1).join(',').trim() || null;
    return {
      key: slug(f.name), name: f.name, start_date: start, end_date: end, country, city,
      van_id: size === 'big' ? 'big-de' : country === 'UK' || country === 'GB' ? 'uk' : 'small-be',
      approx: !!f.approx && !rec.startDate,
    };
  });
}

export async function syncFairs(env, { dryRun = false } = {}) {
  const db = env.DB;
  const today = new Date().toISOString().slice(0, 10);
  const remote = await trackerFairs(env);
  const fairs = (await db.prepare('SELECT * FROM fairs').all()).results;
  const byKey = {};
  for (const f of fairs) (byKey[slug(f.name)] ||= []).push(f);
  const stmts = [], added = [], changed = [], kept = [], cancelled = [];
  // Pair tracker entries with app fairs one to one, per name, closest dates first (a name can appear twice)
  const used = new Set();
  const dist = (a, b) => Math.abs(Date.parse(a) - Date.parse(b));
  const pairs = [];
  for (const t of remote) for (const f of byKey[t.key] || []) pairs.push({ t, f, d: dist(f.start_date, t.start_date) });
  pairs.sort((a, b) => a.d - b.d);
  const match = new Map();
  for (const p of pairs) if (!match.has(p.t) && !used.has(p.f.id)) { match.set(p.t, p.f); used.add(p.f.id); }
  for (const t of remote) {
    const f = match.get(t);
    const snap = Object.fromEntries(FIELDS.map((k) => [k, t[k]]));
    if (!f) {
      if (t.end_date < today) continue;
      const id = `${t.key}-${t.start_date.slice(5)}`;
      stmts.push(db.prepare(`INSERT INTO fairs (id, name, start_date, end_date, city, country, languages, van_id, status, note, address, material_factor, sync)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, '{}', 1, ?)`)
        .bind(id, t.name, t.start_date, t.end_date, t.city, t.country, JSON.stringify(LANGS[t.country] || ['EN']), t.van_id,
          t.approx ? 'Date still approximate in the fair tracker' : null, JSON.stringify(snap)));
      added.push(`${t.name} (${t.start_date})`);
      continue;
    }
    if (f.end_date < today && t.end_date < today) continue;            // past: leave as it is
    const last = safe(f.sync);
    const set = {};
    for (const k of FIELDS) {
      const appV = f[k] ?? null, trV = t[k] ?? null;
      if (appV === trV || (trV === null && k !== 'van_id')) continue;   // the tracker never empties a field
      const editedInApp = last ? (last[k] ?? null) !== appV : appV !== null || k === 'van_id';   // first sync: a differing app value is an app decision (no van = by car); empty fields get filled
      const trackerMoved = last ? (last[k] ?? null) !== trV : true;
      if (!editedInApp) set[k] = trV;
      else if (trackerMoved) kept.push(`${f.name}: ${label(k)} is ${appV ?? 'empty'} in the app, ${trV ?? 'empty'} in the tracker (app kept)`);
    }
    if (f.status === 'cancelled' && last) set.status = 'planned';        // ticked again in the tracker
    const visible = Object.entries(set).filter(([k]) => last || k !== 'city');   // quietly filling empty cities on the first run
    if (visible.length) changed.push(`${f.name}: ${visible.map(([k, v]) => `${label(k)} → ${v ?? 'empty'}`).join(', ')}`);
    const cols = Object.keys(set);
    stmts.push(db.prepare(`UPDATE fairs SET ${[...cols.map((c) => `${c} = ?`), 'sync = ?'].join(', ')} WHERE id = ?`)
      .bind(...cols.map((c) => set[c]), JSON.stringify(snap), f.id));
  }
  // Fairs that came from the tracker before and are gone or unticked now
  for (const f of fairs) {
    if (!f.sync || f.status === 'cancelled' || f.end_date < today || used.has(f.id)) continue;
    stmts.push(db.prepare("UPDATE fairs SET status = 'cancelled' WHERE id = ?").bind(f.id));
    cancelled.push(`${f.name} (${f.start_date})`);
  }
  const summary = { at: new Date().toISOString(), tracker: remote.length, added, changed, kept, cancelled };
  if (dryRun) return summary;
  stmts.push(db.prepare("INSERT INTO settings (key, value) VALUES ('fair_sync_last', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify({ at: summary.at, tracker: remote.length, added: added.length, changed: changed.length, kept: kept.length, cancelled: cancelled.length })));
  if (added.length || changed.length || cancelled.length || kept.length) {
    const text = [
      added.length ? `New fairs from the tracker:\n${added.map((x) => '• ' + x).join('\n')}` : null,
      changed.length ? `Updated from the tracker:\n${changed.map((x) => '• ' + x).join('\n')}` : null,
      cancelled.length ? `No longer selected in the tracker, marked cancelled:\n${cancelled.map((x) => '• ' + x).join('\n')}` : null,
      kept.length ? `Different in the tracker, but changed in the app, so the app value stays (change it in Fairs if the tracker is right):\n${kept.map((x) => '• ' + x).join('\n')}` : null,
    ].filter(Boolean).join('\n\n');
    stmts.push(db.prepare("INSERT INTO notifications (at, kind, title, body) VALUES (?, 'alert', ?, ?)")
      .bind(summary.at, 'Fair tracker sync', text));
    summary.text = text;
  }
  for (let i = 0; i < stmts.length; i += 80) await db.batch(stmts.slice(i, i + 80));
  return summary;
}

const LABELS = { name: 'name', start_date: 'start', end_date: 'end', country: 'country', city: 'city', van_id: 'van' };
const label = (k) => LABELS[k] || k;
function safe(s) { try { return s ? JSON.parse(s) : null; } catch { return null; } }
