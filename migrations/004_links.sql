-- Migration 004: personal links instead of PINs. Run once on a database created before this version:
--   npx wrangler d1 execute ahooga-fair-vans --remote --file=migrations/004_links.sql
ALTER TABLE people ADD COLUMN access_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_people_access_key ON people(access_key);
