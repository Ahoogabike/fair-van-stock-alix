# Ahooga Fair Vans

Tracks what is packed in the three fair vans, stock at each holder, and when giveaways run out, so no fair starts short.

- **Stack:** one Cloudflare Worker (API + static app) and Cloudflare D1 (shared SQLite). No build step, no framework.
- **Access:** everyone opens the app from their own personal link and lands in their own view; the phone stays logged in. No passwords or PINs.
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

# 3. Your admin key: long random text (30+ characters, e.g. from a password generator).
#    Your first login is https://<app>/?k=<ADMIN_KEY>
npx wrangler secret put ADMIN_KEY

# 4. Deploy
npm run deploy
```

The app is now at `https://ahooga-fair-vans.<your-subdomain>.workers.dev`. Put that URL in `APP_URL` in `wrangler.toml` so emails link to it.

### Auto-deploy from GitHub (GitHub Actions, recommended)

Uses `.github/workflows/deploy.yml`. No Cloudflare GitHub app needed.

1. Cloudflare dashboard → My Profile → API Tokens → Create Token → template **Edit Cloudflare Workers** → add permission **Account · D1 · Edit** → create, copy the token.
2. Cloudflare dashboard → Workers & Pages → copy your **Account ID** (right-hand column).
3. GitHub repo → Settings → Secrets and variables → Actions → New repository secret: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
4. Same place: `ADMIN_KEY` (long random text, 30+ characters). Optional: `RESEND_API_KEY`, `MAIL_FROM`, `ODOO_URL`, `ODOO_DB`, `ODOO_LOGIN`, `ODOO_API_KEY`. They are copied to the Worker on every deploy.
5. Push to `main`, or GitHub → Actions → Deploy → Run workflow.

The workflow finds the D1 database `ahooga-fair-vans` by name (creates it the first time), loads the tables and starting data when it is empty, and never touches a database that already has data. No `database_id` to copy. Ticking **RESET** when running it by hand wipes and reloads everything.

### Alternative: Cloudflare Workers Builds

Workers & Pages → `ahooga-fair-vans` (deploy once with `npm run deploy` first) → Settings → Builds → Connect. Use **Workers**, not Pages: a Pages project can't run this app.

### Email notifications (optional)

Without this, notifications still appear in the app inbox (envelope icon).

1. Create a free account at resend.com and verify a sending domain (e.g. `ahooga.bike`), or use their test sender.
2. GitHub secrets: `RESEND_API_KEY`, and `MAIL_FROM` = the sender, e.g. `Alix from Ahooga <alix@ahooga.bike>`. Run Deploy.
3. In the app: Admin → People → **Paste emails** (or each person's card) and tick **Notify** for whoever gets every report and alert.

Each person gets their own email ("Hi Daniel, …"), signed by Alix, with a link to the app.

Emails go out on every after-fair report (immediately), on new alerts (checked hourly) and as a weekly digest (Monday 08:00 Brussels time, can be switched off in Admin → Settings). Admin → Settings → **Run alert check** / **Send digest now** to test.

### Tighter access (optional)

Personal links are the login. For an extra layer, you can put the Worker behind Cloudflare Access (Zero Trust, free up to 50 users) with one-time email codes.

## Broken kit → Julia, immediately

When kit is marked **broken** or **missing** (van checklist or after-fair report), Julia gets an email straight away plus an inbox entry: item, van, who flagged it, next fair, responsible team. Change who gets it in Admin → Settings → Notifications and Odoo. Needs email set up (Resend, see above) and Julia's email in Admin → People.

## Fair tracker sync

Every hour (and with **Sync with fair tracker** on the Fairs page) the app reads Mass's fair tracker: the fair list in `ahoogabike.github.io/fair-dashboard-2027.html` and its shared state from the `ahooga-fairs` Worker (service binding `FAIRS_TRACKER` in `wrangler.toml`). Only fairs ticked as selected count.

- New selected fairs are added (van: big → Big Van DE, otherwise Small Van BE, UK fairs → New Van UK; languages from the country).
- Name, dates, country, city and van follow the tracker, unless that field was changed in the app since the last sync: then the app value stays and the difference is listed once in the inbox.
- Fairs unticked or removed in the tracker are marked cancelled, never deleted. Past fairs are left alone.
- Van responsible, material multiplier, addresses and notes are app-only.

Switch it off in Admin → Settings. The tracker is only read, never changed.

## Restocks from BrainLog (Odoo)

Fair material is never sold to anyone: it goes out as a **stock transfer** from BrainLog to the van, so it stays Ahooga's and Odoo knows it is in the van (Mass, Dec 2026). No sales orders.

**Which items.** Every item with an Odoo product can be switched to **Auto-order**: in the Packing list (Alix) and at the bottom of Low stock (Julia). Consumables are ordered when a van is below its minimum for its next fair (× the fair's material multiplier) and its home garage can't cover it. Kit is ordered when it is marked **missing** or **broken** in the van.

1. A **restock request** appears straight away (one per van), and the van responsible (also the one set on that fair) and Julia are notified.
2. They open it, check quantities in Odoo units, and **confirm the delivery address every time** (fair venue, hotel, garage, address book, or typed), with an on-site phone. Spacefill only sees this address.
3. The app creates a transfer with the operation **BrainLog: Send to fair van** (id 365, `Brain/Stock` → the van's location), delivery contact **"Ahooga <van> – <fair>"** (reused if the same name and address exist), scheduled date = arrival date minus 3 working days (arrival on a weekend counts from the Friday before), deadline = arrival. It is then **marked as To Do**, because a draft is never sent to BrainLog.
4. It shows under **On the way**; the receiver taps **Arrived**, which adds it to the van and marks kit as packed.

**Used at a fair.** In the after-fair report, counts that went down (beer, tote bags…) leave the van location in Odoo with a separate operation, never through an invoice. Set its operation type and destination in Admin → Settings (empty = off). Whole Odoo units only (6-packs, dozens).

If Odoo refuses (missing setup, product, etc.) the request turns red, Julia is alerted, and it can be fixed and retried.

### Odoo setup

1. **Van locations** (set in the seed, editable in Admin → Vans & holders): Big Van DE = `Not for Sale/MAN TGE Van (2-KFE-920)` (217), Small Van BE = `Not for Sale/Pink van (2-HUA-742)` (176). The UK van has no location yet, so it gets no auto-orders until one exists.
2. **Operation type**: `Send to fair van` (365) in the BrainLog warehouse. Already set in Admin → Settings. Only outgoing BrainLog operations reach Spacefill: don't change it to an internal one.
3. **Used at fair**: ask Mass which operation and destination location to use, then fill them in Admin → Settings.
4. **Odoo user + API key.** Preferably a dedicated user with Inventory rights. Odoo → My profile → Account security → New API key. Put `ODOO_URL`, `ODOO_DB`, `ODOO_LOGIN`, `ODOO_API_KEY` in GitHub secrets (copied to the Worker on deploy).
5. Admin → Settings → **Test Odoo** checks the login, locations, operation types and every mapped product.

Product mapping and unit conversion are per item (Admin → Items → Odoo restock). Seeded values: brochures count in boxes in the app and in **dozens** in Odoo (1 box of 100 = 8.33 dozens), beers per can in the app and per **6-pack** in Odoo.

### Upgrading a database created before this version

```bash
npx wrangler d1 execute ahooga-fair-vans --remote --file=migrations/002_odoo_restocks.sql
```

## Who sees what

| Role | Who | Sees and does |
|---|---|---|
| Van responsible (rep) | Daniel (Big Van DE), Cara and Harold (Small Van BE), Mark (UK), Stuart (occasional) | Their own van, plus any van they are set as **van responsible** for at an upcoming fair (Cara also drives Big Van DE for Dresden, Hamburg, Hannover), and their garage: checklist, log movements, after-fair report (with a copy to their own email), alerts, restocks, **On the way**, **My garage**, **Van routes**, inbox. The server only sends them that data. |
| Sales ops | Julia | All vans and holders, **Low stock**, dashboard, fairs, restocks, stock checks, exports, holder addresses, **Packing list** (add and edit items, minimums, Odoo products). |
| Admin | Alix | Everything, plus **Packing list**, items, people, personal links and settings. |

**Personal links.** Open `https://<app>/?k=<ADMIN_KEY>` once to get in as Alix. Then Admin → People → **Create link** next to each person, and send it to them (email and WhatsApp buttons are there). They tap it, land in their own view, and the phone stays logged in; the key is removed from the address bar straight away. Treat a link like a key: anyone who has it sees that person's view. If a link gets forwarded or a phone is lost, open the person and press **New link**: the old one stops working everywhere. `ADMIN_KEY` always works for the first admin, as a recovery key.

**Packing list** (Alix): one table of all items × vans. Default minimum plus a column per van: a number overrides, `0` = not needed in that van, `✓` = needed without minimum, empty = default. Kit numbers are how many must be packed. Saves as you leave the cell. Click an item to edit unit, weight, Odoo mapping or remove it.

**Low stock** (Julia): every consumable at every holder and van against what the fairs in the look-ahead window need. *Gap* = what holders and vans together can't cover, i.e. what to order from the supplier. Also shows vans below minimum, restocks waiting for an address and stock checks due.

**On the way** (everyone): shipments to a van or garage. Julia adds them (+ New shipment); a confirmed restock from BrainLog adds one by itself. The receiver taps **Arrived**, corrects what's missing, and only then is the stock moved. Late shipments raise an alert.

**Van routes**: each van's upcoming fairs in order, who is responsible at each, the days between, and handovers when the responsible person changes. Overlapping fairs show in red. Fairs without a van (material by car) are listed separately. Set the van responsible and the **material multiplier** (2 for long fairs like CMT: minimums and restocks double) in the fair form.

**Addresses** (Admin, Julia and Alix): an address book of places that come back (van builder, hotels). They appear as one-tap suggestions when a restock address is confirmed. **Closures** (Admin → Settings): days nothing ships; restocks due then move to the day before and everyone is warned two weeks ahead.

**Upgrading a database created before this version:** run `migrations/003_access.sql`, `004_links.sql`, `005_routes_shipments.sql` and `006_ordered.sql` once, then set `ADMIN_KEY`. `TEAM_PIN`, `ADMIN_PIN` and `SESSION_SECRET` are no longer used.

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
| `locations` | Holders (BrainLog, Daniel, Cara, Mark, Tanneurs office), vans (home holder, payload, bikes), Tanneurs office (stock holder, also where material is returned). |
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
printf "ADMIN_KEY=local-admin-key-1234567890\n" > .dev.vars   # then open http://localhost:8787/?k=local-admin-key-1234567890
npm run dev        # http://localhost:8787
```

## Maintenance

- Items, minimums, vans, holders, people and fairs are all editable in the app. No code changes needed.
- `schema.sql` drops all tables: only run it on an empty database.
- Weights in the seed are rough estimates. Correct them in Admin → Items for a useful load estimate.
- Back up: Dashboard → Export, or `npx wrangler d1 export ahooga-fair-vans --remote --output backup.sql`.
