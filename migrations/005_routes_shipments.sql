-- Migration 005: van responsible per fair, fairs without van, material factor, shipments, address book.
-- Only for a database created before this version.
ALTER TABLE fairs ADD COLUMN captain_id TEXT;
ALTER TABLE fairs ADD COLUMN material_factor REAL NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS shipments (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, from_id TEXT, to_id TEXT NOT NULL,
  lines TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'in_transit', eta TEXT, sent_by TEXT, note TEXT, restock_id INTEGER, arrived_at TEXT, arrived_by TEXT);
CREATE TABLE IF NOT EXISTS addresses (id TEXT PRIMARY KEY, label TEXT NOT NULL, name TEXT, street TEXT, zip TEXT, city TEXT, country TEXT, phone TEXT, note TEXT);
INSERT OR IGNORE INTO settings (key, value) VALUES ('closures', '[{"from": "2026-12-25", "to": "2027-01-03", "label": "Ahooga closed"}]');
