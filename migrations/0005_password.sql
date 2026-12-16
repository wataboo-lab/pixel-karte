ALTER TABLE staff ADD COLUMN login_id TEXT COLLATE NOCASE
  CHECK(login_id IS NULL OR (length(login_id) BETWEEN 3 AND 32 AND login_id NOT GLOB '*[^A-Za-z0-9_.-]*'));
ALTER TABLE staff ADD COLUMN password_hash TEXT;
CREATE UNIQUE INDEX staff_login ON staff(login_id);
CREATE TABLE sessions (
 token_hash TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), expires INTEGER NOT NULL
);
CREATE INDEX sessions_staff ON sessions(staff_id);
CREATE INDEX sessions_expiry ON sessions(expires);
CREATE TABLE login_attempts (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, until_at INTEGER NOT NULL);
CREATE INDEX attempts_expiry ON login_attempts(until_at);
CREATE TRIGGER revoke_sessions AFTER UPDATE OF active,password_hash,login_id ON staff
WHEN NEW.active=0 OR NEW.password_hash IS NOT OLD.password_hash OR NEW.login_id IS NOT OLD.login_id
BEGIN
 DELETE FROM sessions WHERE staff_id=NEW.id;
 DELETE FROM deletion_checks WHERE actor_id=NEW.id;
END;
