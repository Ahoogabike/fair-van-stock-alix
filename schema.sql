-- Ahooga Fair Vans: D1 schema. WARNING: drops all tables. Run once on an empty database, never on live data.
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

CREATE TABLE people (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,              -- rep | ops | admin
  location_id TEXT,                -- default holder (garage) for this person
  van_id TEXT,                     -- default van for this person
  email TEXT,
  notify INTEGER NOT NULL DEFAULT 0,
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
  archived INTEGER NOT NULL DEFAULT 0,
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
  status TEXT NOT NULL DEFAULT 'not_packed', -- packed | missing | broken | not_needed | not_packed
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
  van_id TEXT,
  status TEXT NOT NULL DEFAULT 'planned', -- planned | confirmed | cancelled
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

-- Offline sync: requests already applied, so a replayed request is not applied twice
CREATE TABLE client_ops (
  client_id TEXT PRIMARY KEY,
  at TEXT NOT NULL
);

CREATE INDEX idx_mov_at ON movements(at);
CREATE INDEX idx_fairs_van ON fairs(van_id, start_date);
