-- Migration 002: Odoo restocks, addresses, broken-kit emails, stickers split.
-- Only for a database created BEFORE this version. Run once:
--   npx wrangler d1 execute ahooga-fair-vans --remote --file=migrations/002_odoo_restocks.sql
ALTER TABLE locations ADD COLUMN address TEXT NOT NULL DEFAULT '{}';
ALTER TABLE locations ADD COLUMN odoo_location_id INTEGER;
ALTER TABLE items ADD COLUMN auto_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE items ADD COLUMN odoo_products TEXT NOT NULL DEFAULT '{}';
ALTER TABLE items ADD COLUMN odoo_factor REAL NOT NULL DEFAULT 1;
ALTER TABLE items ADD COLUMN odoo_pack REAL NOT NULL DEFAULT 1;
ALTER TABLE items ADD COLUMN odoo_unit TEXT;
ALTER TABLE fairs ADD COLUMN address TEXT NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS restocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, updated_at TEXT, van_id TEXT NOT NULL, fair_id TEXT,
  status TEXT NOT NULL DEFAULT 'awaiting_address', lines TEXT NOT NULL DEFAULT '[]', address TEXT, needed_by TEXT,
  confirmed_by TEXT, confirmed_at TEXT, odoo_picking_id INTEGER, odoo_name TEXT, odoo_partner_id INTEGER, error TEXT, note TEXT
);
UPDATE items SET auto_order = 1, odoo_products = '{"EN": 7261, "DE": 7262, "FR": 7263, "NL": 7264}', odoo_factor = 8.3333, odoo_unit = 'dozens' WHERE id = 'brochures';
UPDATE items SET auto_order = 1, odoo_products = '{"": 6400}', odoo_unit = 'units' WHERE id = 'tote-bags';
UPDATE items SET auto_order = 1, odoo_products = '{"": 7604}', odoo_factor = 0.166667, odoo_unit = '6-packs' WHERE id = 'beers';
UPDATE items SET archived = 1 WHERE id = 'stickers';
INSERT INTO items (id, name, category, type, contact, by_language, unit, box_size, min_default, min_overrides, usage_per_fair, weight_kg, tracked, note, auto_order, odoo_products, odoo_factor, odoo_pack, odoo_unit, sort) VALUES ('stickers-holo', 'Holographic stickers', 'marketing', 'consumable', 'Julia', 0, 'pcs', NULL, NULL, '{}', NULL, 0.002, 1, NULL, 1, '{"": 7251}', 1, 1, 'units', 31);
INSERT INTO items (id, name, category, type, contact, by_language, unit, box_size, min_default, min_overrides, usage_per_fair, weight_kg, tracked, note, auto_order, odoo_products, odoo_factor, odoo_pack, odoo_unit, sort) VALUES ('sticker-sheets', 'Sticker sheets', 'marketing', 'consumable', 'Julia', 0, 'pcs', NULL, NULL, '{}', NULL, 0.01, 1, NULL, 1, '{"": 7253}', 1, 1, 'units', 32);
INSERT OR IGNORE INTO settings (key, value) VALUES ('odoo_source_location_id', '60'), ('odoo_picking_type_id', ''), ('odoo_parent_partner_id', ''), ('replacement_notify', 'julia'), ('restock_notify', 'julia');
