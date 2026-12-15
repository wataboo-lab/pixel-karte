ALTER TABLE staff ADD COLUMN issuer TEXT;
ALTER TABLE staff ADD COLUMN subject TEXT;
CREATE UNIQUE INDEX staff_identity ON staff(issuer,subject);
ALTER TABLE audit_events ADD COLUMN customer_id INTEGER;
-- 旧一覧と下書きの target_id は親番号だった。
UPDATE audit_events SET customer_id=target_id,target_id=NULL
 WHERE target_type='visits' AND action IN ('list','draft');
CREATE TABLE access_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL,
 result TEXT NOT NULL, occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE store_identity (id TEXT PRIMARY KEY);
INSERT INTO store_identity VALUES(lower(hex(randomblob(16))));
ALTER TABLE customers ADD COLUMN visit_revision INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER visit_added AFTER INSERT ON visits BEGIN
 UPDATE customers SET visit_revision=visit_revision+1 WHERE id=NEW.customer_id;
END;
CREATE TRIGGER visit_changed AFTER UPDATE ON visits BEGIN
 UPDATE customers SET visit_revision=visit_revision+1 WHERE id IN (OLD.customer_id,NEW.customer_id);
END;
CREATE TRIGGER visit_removed AFTER DELETE ON visits BEGIN
 UPDATE customers SET visit_revision=visit_revision+1 WHERE id=OLD.customer_id;
END;
CREATE TABLE deletion_checks (
 challenge TEXT PRIMARY KEY, actor_id INTEGER NOT NULL REFERENCES staff(id),
 customer_id INTEGER NOT NULL, visit_id INTEGER, version INTEGER NOT NULL,
 revision INTEGER NOT NULL, affected INTEGER NOT NULL, session_hash TEXT NOT NULL,
 started INTEGER NOT NULL
);
CREATE TABLE deletion_jobs (
 id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id INTEGER NOT NULL REFERENCES staff(id),
 customer_id INTEGER NOT NULL, visit_id INTEGER, affected INTEGER NOT NULL,
 requested_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at TEXT
);
CREATE UNIQUE INDEX deleted_customers ON deletion_jobs(customer_id) WHERE visit_id IS NULL;
CREATE UNIQUE INDEX deleted_visits ON deletion_jobs(visit_id) WHERE visit_id IS NOT NULL;
CREATE VIEW visible_customers AS SELECT * FROM customers c WHERE NOT EXISTS
 (SELECT 1 FROM deletion_jobs j WHERE j.customer_id=c.id AND j.visit_id IS NULL);
CREATE VIEW visible_visits AS SELECT * FROM visits v WHERE EXISTS
 (SELECT 1 FROM visible_customers c WHERE c.id=v.customer_id)
 AND NOT EXISTS (SELECT 1 FROM deletion_jobs j WHERE j.visit_id=v.id);
CREATE TRIGGER hide_visit AFTER INSERT ON deletion_jobs WHEN NEW.visit_id IS NOT NULL BEGIN
 UPDATE customers SET visit_revision=visit_revision+1 WHERE id=NEW.customer_id;
END;
CREATE TRIGGER staff_changed AFTER UPDATE OF active,role,email,issuer,subject ON staff BEGIN
 DELETE FROM deletion_checks WHERE actor_id=NEW.id;
END;
-- Keep tombstones from later generations even if their actor is absent in an older snapshot.
CREATE TABLE restored_deletions (customer_id INTEGER NOT NULL, visit_id INTEGER NOT NULL,
 PRIMARY KEY(customer_id,visit_id));
