ALTER TABLE agent_tokens ADD COLUMN expires_at TEXT;
INSERT INTO feature_flags VALUES ('drafts',1),('summary',1),('agent',1),('tasks',1);

CREATE TABLE drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('visit','note','task')),
  source TEXT NOT NULL CHECK(source IN ('manual','summary','agent','form','recording')),
  content TEXT CHECK(json_valid(content) OR content IS NULL),
  original TEXT CHECK(json_valid(original) OR original IS NULL),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','expired')),
  created_by INTEGER REFERENCES staff(id),
  token_id INTEGER REFERENCES agent_tokens(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_by INTEGER REFERENCES staff(id),
  resolved_at TEXT,
  reason TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT,
  payload_hash TEXT,
  CHECK((created_by IS NULL) <> (token_id IS NULL))
);
CREATE UNIQUE INDEX drafts_origin ON drafts(source,coalesce(token_id,created_by),idempotency_key);
CREATE INDEX drafts_queue ON drafts(status,created_at,id);
CREATE INDEX drafts_customer ON drafts(customer_id);
CREATE INDEX drafts_cleanup ON drafts(resolved_at) WHERE content IS NOT NULL;
CREATE INDEX agent_usage ON audit_events(actor_ref,action,occurred_at) WHERE actor_type='agent';

CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
  content TEXT,
  due_date TEXT,
  source TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_by INTEGER REFERENCES staff(id),
  completed_at TEXT,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX tasks_customer ON tasks(customer_id);
CREATE INDEX tasks_queue ON tasks(completed_at,due_date);
-- Delete with the job reservation, including when image cleanup needs a retry.
CREATE TRIGGER erase_customer_work AFTER INSERT ON deletion_jobs WHEN NEW.visit_id IS NULL
BEGIN
  DELETE FROM tasks WHERE customer_id=NEW.customer_id;
  DELETE FROM drafts WHERE customer_id=NEW.customer_id;
END;
