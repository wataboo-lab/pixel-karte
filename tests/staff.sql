INSERT OR IGNORE INTO staff(email,role,display_name,active,issuer,subject) VALUES
('owner@example.test','owner','架空 店長',1,'local','owner@example.test'),
('staff@example.test','staff','架空 スタッフ',1,'local','staff@example.test'),
('inactive@example.test','staff','架空 退職者',0,'local','inactive@example.test');
UPDATE staff SET issuer='local',subject=email WHERE issuer IS NULL AND email IN
 ('owner@example.test','staff@example.test','inactive@example.test');
