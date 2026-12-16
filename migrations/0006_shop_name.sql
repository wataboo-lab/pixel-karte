CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  shop_name TEXT NOT NULL DEFAULT '' CHECK (length(shop_name) <= 50)
);
INSERT INTO settings (id) VALUES (1);
