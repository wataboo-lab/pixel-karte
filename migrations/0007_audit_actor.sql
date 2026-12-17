CREATE TABLE audit_events_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER REFERENCES staff(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id INTEGER,
  result TEXT NOT NULL,
  occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  customer_id INTEGER,
  actor_type TEXT NOT NULL DEFAULT 'staff'
    CHECK (actor_type IN ('staff','agent','webhook','cron','system')),
  actor_ref TEXT,
  CHECK ((actor_type='staff' AND actor_id IS NOT NULL AND actor_ref IS NULL)
      OR (actor_type<>'staff' AND actor_id IS NULL))
);
INSERT INTO audit_events_new(id,actor_id,action,target_type,target_id,result,occurred_at,customer_id)
  SELECT id,actor_id,action,target_type,target_id,result,occurred_at,customer_id FROM audit_events;
-- Preserve the high-water mark even after retention cleanup.
UPDATE sqlite_sequence SET seq=max(seq,coalesce((SELECT seq FROM sqlite_sequence WHERE name='audit_events'),0))
  WHERE name='audit_events_new';
DROP TABLE audit_events;
ALTER TABLE audit_events_new RENAME TO audit_events;
