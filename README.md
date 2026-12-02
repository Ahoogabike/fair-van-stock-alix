# Ahooga Fair Vans

Tracks what is packed in the three fair vans, stock at each holder, and when giveaways run out, so no fair starts short.

- **Stack:** one Cloudflare Worker (API + static app) and Cloudflare D1 (shared SQLite). No build step, no framework.
- **Access:** a shared team PIN, entered once per phone, then a name picker.
- **Deploys:** push to GitHub `main` and Cloudflare redeploys.

## First deploy (about 15 minutes)

You need a Cloudflare account and Node 20+.

```bash
npm install
npx wrangler login

# 1. Create the database, then paste the printed database_id into wrangler.toml
npx wrangler d1 create ahooga-fair-vans

# 2. Create the tables and load the items, vans, holders, people and 2027 fairs
npm run db:init:remote

# 3. Team PIN (share it with the reps)
npx wrangler secret put TEAM_PIN

# 4. Deploy
npm run deploy
```

The app is now at `https://ahooga-fair-vans.<your-subdomain>.workers.dev`. Put that URL in `APP_URL` in `wrangler.toml` so emails link to it.

### Auto-deploy from GitHub (GitHub Actions, recommended)

Uses `.github/workflows/deploy.yml`. No Cloudflare GitHub app needed.

1. Cloudflare dashboard → My Profile → API Tokens → Create Token → template **Edit Cloudflare Workers** → add permission **Account · D1 · Edit** → create, copy the token.
2. Cloudflare dashboard → Workers & Pages → copy your **Account ID** (right-hand column).
3. GitHub repo → Settings → Secrets and variables → Actions → New repository secret: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
4. Make sure `database_id` in `wrangler.toml` is your real D1 id (not the placeholder) and pushed.
5. Push to `main`, or GitHub → Actions → Deploy → Run workflow.

### Alternative: Cloudflare Workers Builds

Workers & Pages → `ahooga-fair-vans` (deploy once with `npm run deploy` first) → Settings → Builds → Connect. Use **Workers**, not Pages: a Pages project can't run this app.

### Email notifications (optional)

Without this, notifications still appear in the app inbox (bell icon).

1. Create a free account at resend.com and verify a sending domain (e.g. `ahooga.bike`), or use their test sender.
2. `npx wrangler secret put RESEND_API_KEY`
3. Set `MAIL_FROM = "Ahooga Fair Vans <fairvans@ahooga.bike>"` in `wrangler.toml`, redeploy.
4. In the app: Admin → People → set emails for Julia and Alix and tick **Notify**.

Emails go out on every after-fair report (immediately), on new alerts (checked hourly) and as a weekly digest (Monday 08:00 Brussels time, can be switched off in Admin → Settings). Admin → Settings → **Run alert check** / **Send digest now** to test.

### Tighter access (optional)

The PIN keeps casual visitors out. For real logins, put the Worker behind Cloudflare Access (Zero Trust, free up to 50 users) with one-time email codes.

## On the phone

- Mobile first: bottom nav, big tap targets, one-handed. Log a movement in 3 taps, after-fair report in under a minute.
- **Add to home screen** (the app shows how on first open). It then opens like an app.
- **Works without signal.** Movements, reports, kit changes and stock checks are saved on the phone and sync in order once there is signal. The yellow bar shows how many entries are waiting. Each entry keeps the time it was made, and a replayed entry is never applied twice.
- Half-filled reports and movements survive closing the app.
- Desktop gets a side nav and Julia's dashboard.

## How it works

### Data

| Table | What it holds |
|---|---|
| `items` | The checklist. Kit (packed / missing / broken / N/A) or consumable (quantity). Category, contact, per-language flag, unit, box size, minimum per fair (default + per-van override), weight, note. |
| `locations` | Holders (Brainlog, Daniel, Kara, Julia, Mark), vans (home holder, payload, bikes), Brussels office (return destination). |
| `stock` | Quantity per location + item + language. Vans are locations, so van contents live here too. |
| `van_kit` | Kit status per van. |
| `fairs` | Name, dates, country, languages, van, status. Seeded from the 2027 fairs sheet (only name, dates, country and van are kept). |
| `movements` | Append-only history: received, loaded, returned, language swap, corrections, report updates, kit changes. |
| `reports` | After-fair reports: minimum yes/no per consumable, kit flags, feedback note. |
| `notifications`, `alert_state` | In-app inbox and which alerts were already notified or snoozed. |

### Minimums

- Consumables: minimum per fair per van, per language for brochures, catalogues and magazines (brochures: 2 boxes per language).
- Per van you can override: a different number, **not needed** (e.g. coffee outside Big Van DE), or **needed, no minimum yet**.
- Items with no minimum set never raise alerts. Fill them in under Admin → Items: spare tubes, cleaning kit, catalogues, stickers, price lists and order forms are still blank.

### After-fair report

For each consumable with a minimum: **is the minimum still in the van? Yes / No** (or type a count).
- Yes → the van keeps at least its minimum.
- No → treated as empty, so the alert asks to top up to the full minimum.
- A typed count wins.

### Reorder logic

For each van, the next fair is checked once it starts within the look-ahead (default 30 days):

1. Van below minimum in a language the fair needs →
   - home holder has enough → **Load** (task for the rep)
   - another holder has enough → **Ship** (task for Julia)
   - nobody has enough → **Reorder** (to the item's contact: Julia, Supply, Mass or Alix)
2. Brochures / catalogues / magazines: home holder below one fair's minimum → **holder low**.
3. Kit not packed, missing or broken → one alert per van per contact.
4. Weight above 90% of payload → warning (only vans with a payload set).
5. Van booked on two overlapping fairs → warning.
6. Holder not stock-checked for 14 days → reminder for Julia.

Red = the fair is within 7 days, or nobody has the stock. All thresholds are in Admin → Settings.

## Local development

```bash
npm install
npm run db:init:local
echo "TEAM_PIN=1234" > .dev.vars
npm run dev        # http://localhost:8787
```

## Maintenance

- Items, minimums, vans, holders, people and fairs are all editable in the app. No code changes needed.
- `schema.sql` drops all tables: only run it on an empty database.
- Weights in the seed are rough estimates. Correct them in Admin → Items for a useful load estimate.
- Back up: Dashboard → Export, or `npx wrangler d1 export ahooga-fair-vans --remote --output backup.sql`.
