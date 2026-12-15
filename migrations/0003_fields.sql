ALTER TABLE customers ADD COLUMN gender TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN birth_date TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN postal_code TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN legacy_code TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN allergy_note TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN allergy TEXT NOT NULL DEFAULT 'unknown'
  CHECK(allergy IN ('unknown','none','has') AND (allergy!='has' OR length(trim(allergy_note))>0));

-- NULL は旧 course のみの行。既存文字列は分割しない。
ALTER TABLE visits ADD COLUMN courses TEXT CHECK(courses IS NULL OR json_type(courses)='array');
ALTER TABLE visits ADD COLUMN retail_items TEXT NOT NULL DEFAULT '[]' CHECK(json_type(retail_items)='array');
ALTER TABLE visits ADD COLUMN course_price INTEGER CHECK(course_price IS NULL OR (typeof(course_price)='integer' AND course_price BETWEEN 0 AND 9007199254740991));
ALTER TABLE visits ADD COLUMN retail_price INTEGER CHECK(retail_price IS NULL OR (typeof(retail_price)='integer' AND retail_price BETWEEN 0 AND 9007199254740991));

CREATE TABLE visit_options (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('course','retail')),
  label TEXT NOT NULL CHECK(length(trim(label)) BETWEEN 1 AND 120),
  UNIQUE(kind,label)
);
