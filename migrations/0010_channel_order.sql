ALTER TABLE channel_options ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
UPDATE channel_options SET sort_order=id;
