CREATE TABLE line_bridge_status (
  job TEXT PRIMARY KEY CHECK(job IN ('reservations','forms','thanks')),
  pending INTEGER NOT NULL CHECK(pending>=0),
  state TEXT NOT NULL CHECK(state IN ('ok','disabled','retry','stopped','reporting')),
  reported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
