-- Keys entered in Admin -> Settings -> Connections. Kept apart from settings so they are never sent to the app.
CREATE TABLE IF NOT EXISTS connections (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT, updated_by TEXT);
