-- Migration 003: personal PINs, van-scoped notifications. Run once on a database created before this version:
--   npx wrangler d1 execute ahooga-fair-vans --remote --file=migrations/003_access.sql
ALTER TABLE people ADD COLUMN pin_hash TEXT;
ALTER TABLE notifications ADD COLUMN van_id TEXT;
CREATE TABLE IF NOT EXISTS login_fails (person_id TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, locked_until TEXT);
