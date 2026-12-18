INSERT INTO feature_flags VALUES ('reservations',1),('customer_links',1);

CREATE TABLE reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL CHECK(ends_at>starts_at),
  courses TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(courses)),
  staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','visited','cancelled','no_show')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','agent','line','form')),
  memo TEXT NOT NULL DEFAULT '',
  source_system TEXT,
  external_id TEXT,
  token_id INTEGER REFERENCES agent_tokens(id),
  idempotency_key TEXT,
  visit_id INTEGER UNIQUE,
  version INTEGER NOT NULL DEFAULT 1,
  reopen_reason TEXT,
  erased INTEGER NOT NULL DEFAULT 0,
  CHECK((source_system IS NULL)=(external_id IS NULL)),
  UNIQUE(source_system,external_id),
  UNIQUE(token_id,idempotency_key)
);
-- visit_id is a permanent receipt, even after individual visit deletion.
CREATE INDEX reservation_dates ON reservations(starts_at,status);
CREATE INDEX reservation_history ON reservations(customer_id,status);
CREATE INDEX reservation_staff ON reservations(staff_id,starts_at,ends_at);

CREATE TABLE customer_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  source_system TEXT NOT NULL,
  external_id TEXT NOT NULL CHECK(length(external_id) BETWEEN 1 AND 200),
  method TEXT NOT NULL CHECK(method IN ('manual','approved')),
  linked_by INTEGER NOT NULL REFERENCES staff(id),
  linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(source_system,external_id),
  UNIQUE(customer_id,source_system)
);

-- Keep 0011's kind CHECK intact. Receipts have no body and never enter the review queue.
ALTER TABLE drafts ADD COLUMN subtype TEXT CHECK(subtype IN ('link','reservation','receipt'));
ALTER TABLE drafts ADD COLUMN reservation_id INTEGER REFERENCES reservations(id) ON DELETE CASCADE;
CREATE TRIGGER erase_customer_bookings AFTER INSERT ON deletion_jobs WHEN NEW.visit_id IS NULL
BEGIN
  DELETE FROM reservations WHERE customer_id=NEW.customer_id;
  DELETE FROM customer_links WHERE customer_id=NEW.customer_id;
END;
CREATE UNIQUE INDEX pending_external_booking ON drafts(
  json_extract(content,'$.source_system'),json_extract(content,'$.external_id')
) WHERE subtype='reservation' AND status='pending';
