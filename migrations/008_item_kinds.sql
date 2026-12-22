-- Custom item types: kind = type id from settings item_types; type stays kit | consumable (how it is counted)
ALTER TABLE items ADD COLUMN kind TEXT;
