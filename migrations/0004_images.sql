-- R2書込み前から消去成功まで、予約・消去待ちを含めて容量に算入する。
CREATE TABLE images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  object_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('photo','memo','annotation','template')),
  visit_id INTEGER REFERENCES visits(id) ON DELETE RESTRICT,
  photo_id INTEGER,
  replaces INTEGER,
  bytes INTEGER NOT NULL CHECK(bytes>0),
  width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 1920),
  height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 1920),
  state TEXT NOT NULL DEFAULT 'upload' CHECK(state IN ('upload','active','remove')),
  started INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK((kind='template')=(visit_id IS NULL)),
  CHECK((kind='annotation')=(photo_id IS NOT NULL))
);
CREATE INDEX image_visit ON images(visit_id,state,kind);
CREATE INDEX image_photo ON images(photo_id,state);
CREATE INDEX image_cleanup ON images(state,started);
CREATE UNIQUE INDEX memo_per_visit ON images(visit_id) WHERE state='active' AND kind='memo';
CREATE UNIQUE INDEX layer_per_photo ON images(photo_id) WHERE state='active' AND kind='annotation';
CREATE VIEW visible_images AS SELECT * FROM images WHERE state='active'
  AND (visit_id IS NULL OR EXISTS (SELECT 1 FROM visible_visits v WHERE v.id=images.visit_id));

-- 同じトランザクションで旧画像・付随する注釈を非表示にする。
CREATE TRIGGER replace_image BEFORE UPDATE OF state ON images WHEN NEW.state='active' BEGIN
  UPDATE images SET state='remove' WHERE id=NEW.replaces AND state='active';
END;
CREATE TRIGGER retire_image AFTER UPDATE OF state ON images WHEN OLD.state='active' AND NEW.state='remove' BEGIN
  UPDATE images SET state='remove' WHERE photo_id=OLD.id AND state='active';
  UPDATE visits SET version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=OLD.visit_id;
END;
CREATE TRIGGER activate_image AFTER UPDATE OF state ON images WHEN NEW.state='active' BEGIN
  UPDATE visits SET version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=NEW.visit_id;
END;
CREATE TRIGGER queue_images AFTER INSERT ON deletion_jobs BEGIN
  UPDATE images SET state='remove' WHERE state='active' AND visit_id IN
    (SELECT id FROM visits WHERE customer_id=NEW.customer_id AND (NEW.visit_id IS NULL OR id=NEW.visit_id));
END;
