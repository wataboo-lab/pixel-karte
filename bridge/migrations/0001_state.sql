CREATE TABLE jobs (
  job TEXT PRIMARY KEY, last_success INTEGER, next_run INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0
);
INSERT INTO jobs(job) VALUES ('reservations'),('forms'),('thanks');
CREATE TABLE received (
  job TEXT NOT NULL, item_id TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(job,item_id)
);
CREATE TABLE deliveries (
  id INTEGER PRIMARY KEY, claimed_at INTEGER NOT NULL, sent_at INTEGER, reported_at INTEGER
);
CREATE TABLE deferred (
  job TEXT NOT NULL, item_id TEXT NOT NULL, revision INTEGER NOT NULL, retry_at INTEGER NOT NULL,
  PRIMARY KEY(job,item_id)
);
