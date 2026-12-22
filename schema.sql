-- Ahooga Fair Vans: D1 schema. WARNING: drops all tables. Run once on an empty database, never on live data.
DROP TABLE IF EXISTS ordered;
DROP TABLE IF EXISTS people;
DROP TABLE IF EXISTS locations;
DROP TABLE IF EXISTS items;
DROP TABLE IF EXISTS stock;
DROP TABLE IF EXISTS van_kit;
DROP TABLE IF EXISTS fairs;
DROP TABLE IF EXISTS movements;
DROP TABLE IF EXISTS reports;
DROP TABLE IF EXISTS notifications;
DROP TABLE IF EXISTS alert_state;
DROP TABLE IF EXISTS settings;
DROP TABLE IF EXISTS client_ops;
DROP TABLE IF EXISTS restocks;
DROP TABLE IF EXISTS shipments;
DROP TABLE IF EXISTS addresses;

CREATE TABLE people (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,              -- rep | ops | admin
  location_id TEXT,                -- default holder (garage) for this person
  van_id TEXT,                     -- default van for this person
  email TEXT,
  notify INTEGER NOT NULL DEFAULT 0,
  access_key TEXT UNIQUE,          -- secret in the person's personal link. New link = old one stops working
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE locations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,              -- holder | van | destination
  country TEXT,
  home_holder_id TEXT,             -- vans only
  payload_kg REAL,                 -- vans only, NULL = no weight warning
  bikes INTEGER NOT NULL DEFAULT 0,-- vans only
  last_checked TEXT,               -- holders only, ISO date of last stock check
  address TEXT NOT NULL DEFAULT '{}', -- JSON {name, street, zip, city, country, phone}
  odoo_location_id INTEGER,        -- vans: Odoo stock.location the restock transfers go to
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,          -- bikes | stand | marketing | tools
  type TEXT NOT NULL,              -- kit | consumable
  contact TEXT NOT NULL,           -- Supply | Alix | Julia | Mass
  by_language INTEGER NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT 'pcs',
  box_size INTEGER,                -- pieces per box (brochures)
  min_default REAL,               -- consumable: minimum per fair per van (per language if by_language); kit: qty required. NULL = not set yet
  min_overrides TEXT NOT NULL DEFAULT '{}', -- JSON {vanId: n}; 0 = not needed in that van, null = needed, no minimum set
  usage_per_fair REAL,
  weight_kg REAL NOT NULL DEFAULT 0,
  tracked INTEGER NOT NULL DEFAULT 1,
  note TEXT,
  auto_order INTEGER NOT NULL DEFAULT 0,      -- 1 = shortage creates a restock (Odoo transfer from BrainLog)
  odoo_products TEXT NOT NULL DEFAULT '{}',   -- JSON {lang or '': odoo product.product id}
  odoo_factor REAL NOT NULL DEFAULT 1,        -- Odoo units per app unit
  odoo_pack REAL NOT NULL DEFAULT 1,          -- round Odoo qty up to a multiple of this
  odoo_unit TEXT,                             -- label of the Odoo unit, e.g. dozens, 6-packs
  archived INTEGER NOT NULL DEFAULT 0,
  kind TEXT,                       -- custom type id (settings item_types); type stays kit | consumable
  sort INTEGER NOT NULL DEFAULT 0
);

-- Quantity of a consumable at any location (holder or van). lang '' = not language-specific.
CREATE TABLE stock (
  location_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT '',
  qty REAL NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (location_id, item_id, lang)
);

-- Kit status per van
CREATE TABLE van_kit (
  van_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'not_packed', -- packed | ordered | missing | broken | not_needed | not_packed
  count INTEGER,
  updated_at TEXT,
  updated_by TEXT,
  note TEXT,
  PRIMARY KEY (van_id, item_id)
);

CREATE TABLE fairs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  city TEXT,
  country TEXT,
  languages TEXT NOT NULL DEFAULT '[]', -- JSON array e.g. ["FR","NL"]
  van_id TEXT,                     -- NULL = no van, material goes by car
  captain_id TEXT,                 -- who drives / is responsible for the van at this fair (NULL = the van's usual person)
  material_factor REAL NOT NULL DEFAULT 1, -- long fairs need more giveaways: minimums x this
  sync TEXT,                         -- fair tracker values at the last sync (JSON)
  status TEXT NOT NULL DEFAULT 'planned', -- planned | confirmed | cancelled
  address TEXT NOT NULL DEFAULT '{}',     -- JSON venue address {name, street, zip}
  note TEXT
);

CREATE TABLE movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  type TEXT NOT NULL,              -- received | loaded | returned | swap_out | swap_in | adjust | report
  item_id TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT '',
  qty REAL NOT NULL,
  from_id TEXT,
  to_id TEXT,
  fair_id TEXT,
  person TEXT,
  group_id TEXT,                   -- links the two halves of a swap
  note TEXT
);

CREATE TABLE reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  van_id TEXT NOT NULL,
  fair_id TEXT,
  person TEXT,
  lines TEXT NOT NULL DEFAULT '[]',  -- JSON [{itemId, lang, ok:bool, qty?}]
  kit TEXT NOT NULL DEFAULT '[]',    -- JSON [{itemId, status}]
  note TEXT
);

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,              -- report | alert | reminder | digest
  van_id TEXT,                     -- set when it concerns one van (van responsibles only see these)
  title TEXT NOT NULL,
  body TEXT,
  read_by TEXT NOT NULL DEFAULT '[]'
);

-- Alert keys already notified, plus acknowledgements / snoozes
CREATE TABLE alert_state (
  key TEXT PRIMARY KEY,
  first_seen TEXT,
  notified INTEGER NOT NULL DEFAULT 0,
  snooze_until TEXT,
  ack_by TEXT
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Restock requests: created automatically for auto-order items, sent to Odoo once the address is confirmed
CREATE TABLE restocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  van_id TEXT NOT NULL,
  fair_id TEXT,
  status TEXT NOT NULL DEFAULT 'awaiting_address', -- awaiting_address | sent | failed | delivered | cancelled
  lines TEXT NOT NULL DEFAULT '[]',  -- JSON [{itemId, lang, qty, odooProductId, odooQty}]
  address TEXT,                      -- JSON, set at confirmation
  needed_by TEXT,
  confirmed_by TEXT,
  confirmed_at TEXT,
  odoo_picking_id INTEGER,
  odoo_name TEXT,
  odoo_partner_id INTEGER,
  error TEXT,
  note TEXT
);

-- Shipments on their way to a garage or van; stock is added when the receiver taps Arrived
CREATE TABLE shipments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  from_id TEXT,                      -- NULL = supplier / other
  to_id TEXT NOT NULL,
  lines TEXT NOT NULL DEFAULT '[]',  -- JSON [{itemId, lang, qty}]
  status TEXT NOT NULL DEFAULT 'in_transit', -- in_transit | arrived | cancelled
  eta TEXT,
  sent_by TEXT,
  note TEXT,
  restock_id INTEGER,
  arrived_at TEXT,
  arrived_by TEXT
);

-- Address book for deliveries (workshops, venues, hotels)
CREATE TABLE addresses (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  name TEXT, street TEXT, zip TEXT, city TEXT, country TEXT, phone TEXT, note TEXT
);

-- Offline sync: requests already applied, so a replayed request is not applied twice
CREATE TABLE client_ops (
  client_id TEXT PRIMARY KEY,
  at TEXT NOT NULL
);

CREATE INDEX idx_mov_at ON movements(at);
CREATE INDEX idx_fairs_van ON fairs(van_id, start_date);

CREATE TABLE ordered (            -- "Ordered" mark on a consumable in a van (kit uses van_kit.status = 'ordered')
  van_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT '',
  at TEXT,
  by TEXT,
  note TEXT,
  PRIMARY KEY (van_id, item_id, lang)
);

-- Keys entered in Admin -> Settings -> Connections. Kept apart from settings so they are never sent to the app.
CREATE TABLE IF NOT EXISTS connections (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT, updated_by TEXT);

-- Odoo Helpdesk tickets the app opened, one open ticket per subject
CREATE TABLE IF NOT EXISTS odoo_tickets (key TEXT PRIMARY KEY, ticket_id INTEGER NOT NULL, ref TEXT, title TEXT, created_at TEXT, updated_at TEXT, closed_at TEXT);
