ALTER TABLE customers ADD COLUMN ng_note TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN preference TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN feature TEXT NOT NULL DEFAULT '';
ALTER TABLE visits ADD COLUMN counseling_values TEXT NOT NULL DEFAULT '{}' CHECK(json_type(counseling_values)='object');
ALTER TABLE visits ADD COLUMN staff_id INTEGER REFERENCES staff(id);
ALTER TABLE visits ADD COLUMN nomination TEXT NOT NULL DEFAULT '' CHECK(nomination IN ('','指名','フリー'));
ALTER TABLE visits ADD COLUMN channel TEXT NOT NULL DEFAULT '';
CREATE TABLE counseling_items (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 key TEXT NOT NULL UNIQUE,
 label TEXT NOT NULL UNIQUE CHECK(length(trim(label)) BETWEEN 1 AND 120),
 sort_order INTEGER NOT NULL DEFAULT 0,
 active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1))
);
INSERT INTO counseling_items(key,label,sort_order) VALUES
 ('concern','悩み',1),('request','希望',2),('proposal_note','提案・説明したこと',3),('next_proposal','次回提案',4);
CREATE TABLE channel_options (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 label TEXT NOT NULL UNIQUE CHECK(length(trim(label)) BETWEEN 1 AND 120)
);
INSERT INTO channel_options(label) VALUES('紹介'),('Instagram'),('LINE'),('Google'),('ホットペッパー'),('その他');
CREATE TABLE feature_flags (key TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)));
INSERT INTO feature_flags VALUES('lists',1),('reports',1),('csv',1),('photo_compare',1);
