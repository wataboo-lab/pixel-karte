INSERT INTO feature_flags VALUES ('line',0),('followup',0);
CREATE TABLE line_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  mapping TEXT NOT NULL DEFAULT '{}' CHECK(json_type(mapping)='object'),
  care TEXT NOT NULL DEFAULT '{}' CHECK(json_type(care)='object'),
  last_received TEXT
);
INSERT INTO line_settings(id) VALUES(1);
-- Public derivation context only. The per-store master stays in Workers Secrets.
CREATE TABLE webhook_generation (
  id INTEGER PRIMARY KEY CHECK(id=1),
  nonce TEXT NOT NULL,
  issuer INTEGER NOT NULL REFERENCES staff(id)
);
ALTER TABLE drafts ADD COLUMN line_group TEXT;
CREATE UNIQUE INDEX line_pending ON drafts(line_group) WHERE status='pending';
CREATE UNIQUE INDEX line_response ON drafts(idempotency_key) WHERE source='form' AND token_id IS NOT NULL;
CREATE TABLE webhook_events (
  event_key TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  friend_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  state TEXT NOT NULL DEFAULT 'ignored',
  draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL
);
CREATE INDEX webhook_expiry ON webhook_events(received_at);
CREATE INDEX webhook_draft ON webhook_events(draft_id);
CREATE TABLE webhook_totals (day TEXT PRIMARY KEY, total INTEGER NOT NULL);
CREATE TABLE followup_templates (
  kind TEXT PRIMARY KEY CHECK(kind IN ('thanks','reminder')),
  message TEXT NOT NULL
);
INSERT INTO followup_templates VALUES
 ('thanks','{顧客名}様、本日はありがとうございました。{施術名}の後は、お伝えしたホームケアをお試しください。'),
 ('reminder','{顧客名}様、次のご来店の目安は{次回目安日}です。');
CREATE TABLE followups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  visit_id INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  link_id INTEGER REFERENCES customer_links(id) ON DELETE SET NULL,
  kind TEXT NOT NULL REFERENCES followup_templates(kind),
  message TEXT,
  scheduled_at TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES staff(id),
  approved_by INTEGER REFERENCES staff(id),
  claimed_by INTEGER REFERENCES agent_tokens(id),
  claimed_at TEXT,
  sent_at TEXT,
  UNIQUE(visit_id,kind)
);
CREATE INDEX followup_queue ON followups(claimed_at,approved_by);
CREATE TRIGGER erase_line_events BEFORE DELETE ON customer_links WHEN OLD.source_system='l-harness'
BEGIN
  DELETE FROM webhook_events WHERE friend_id=OLD.external_id;
END;
CREATE TRIGGER erase_followups AFTER INSERT ON deletion_jobs
BEGIN
  DELETE FROM followups WHERE visit_id IN (SELECT id FROM visits WHERE customer_id=NEW.customer_id
    AND (NEW.visit_id IS NULL OR id=NEW.visit_id));
END;
ALTER TABLE drafts ADD COLUMN line_at TEXT;
CREATE TRIGGER line_review AFTER UPDATE OF status ON drafts
WHEN OLD.line_group IS NOT NULL AND NEW.status!='pending'
BEGIN
  UPDATE webhook_events SET state='processed' WHERE draft_id=NEW.id;
END;
