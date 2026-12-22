-- Adds the Ordered mark for consumables (kit uses the status 'ordered')
CREATE TABLE IF NOT EXISTS ordered (            -- "Ordered" mark on a consumable in a van (kit uses van_kit.status = 'ordered')
  van_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT '',
  at TEXT,
  by TEXT,
  note TEXT,
  PRIMARY KEY (van_id, item_id, lang)
);
