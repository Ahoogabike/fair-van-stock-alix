-- Odoo Helpdesk tickets the app opened, one open ticket per subject
CREATE TABLE IF NOT EXISTS odoo_tickets (key TEXT PRIMARY KEY, ticket_id INTEGER NOT NULL, ref TEXT, title TEXT, created_at TEXT, updated_at TEXT, closed_at TEXT);
