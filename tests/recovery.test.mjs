import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {randomBytes} from "node:crypto";
import {spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";

test("暗号化・隔離復元、後発の親子削除、失効と採番、別店舗・破損・上書き拒否",t=>{
  const dir=mkdtempSync(join(tmpdir(),"pixel-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=name=>join(dir,name);
  writeFileSync(path("key"),randomBytes(32),{mode:0o600});
  function run(mode,args,ok=true) {
    const result=spawnSync(process.execPath,["scripts/recovery.mjs",mode,path("key"),...args],{encoding:"utf8"});
    assert.equal(result.status,ok?0:1,result.stderr);
    if (ok) return JSON.parse(result.stdout);
  }
  const base=["migrations/0001_initial.sql","migrations/0002_stage1.sql","tests/staff.sql"]
    .map(p=>readFileSync(p,"utf8")).join("\n")+`
    UPDATE store_identity SET id='dummy';
    INSERT INTO staff(email,role,display_name,issuer) VALUES('invite@example.test','owner','架空 招待','local');
    INSERT INTO customers(name,kana,email,phone,address,memo) VALUES('架空','','','','',''),('架空','','','','','');
    INSERT INTO visits(customer_id,visited_at,course,memo) VALUES(1,'2026','架空',''),(2,'2026','架空','');`;
  function backup(name,sql) {
    writeFileSync(path(name+".sql"),sql);
    return run("backup",[path(name+".sql"),path(name+".log"),path(name+".enc")]);
  }
  backup("before",base);
  assert.ok(!readFileSync(path("before.enc")).includes("架空"));
  const after=backup("after",base+`
    INSERT INTO deletion_jobs(actor_id,customer_id,visit_id,affected) VALUES(1,1,NULL,1),(1,2,2,1);
    UPDATE sqlite_sequence SET seq=10 WHERE name='customers';`);
  const restore=(log,hash,ok)=>run("restore",[path("before.enc"),path(log),path("out.sqlite"),hash],ok);
  const other=backup("other",base.replace("'dummy'","'other'"));
  restore("other.log",other.journal,false);
  restore("after.log","wrong",false);
  assert.deepEqual(restore("after.log",after.journal,true).counts.slice(0,2),[1,0]);
  restore("after.log",after.journal,false);
  const db=new DatabaseSync(path("out.sqlite"));
  assert.equal(db.prepare("SELECT id FROM visible_customers").get().id,2);
  assert.equal(db.prepare("SELECT count(*) n FROM staff WHERE active=1").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM staff WHERE subject IS NULL AND active=0").get().n,1);
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='customers'").get().seq,10);
  db.close();
});

test("0005の認証情報と画像メタデータ・顧客項目・来店・共有候補を隔離復元し、後発の削除を反映する",t=>{
  const dir=mkdtempSync(join(tmpdir(),"pixel-fields-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=name=>join(dir,name);
  writeFileSync(path("key"),randomBytes(32),{mode:0o600});
  function run(mode,...args) {
    const result=spawnSync(process.execPath,["scripts/recovery.mjs",mode,path("key"),...args],{encoding:"utf8"});
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  }
  const base=["0001_initial","0002_stage1","0003_fields","0004_images","0005_password"].map(name=>readFileSync("migrations/"+name+".sql","utf8")).join("\n")+`
    INSERT INTO staff(email,role,display_name,login_id,password_hash) VALUES('demo@example.test','owner','架空','demo','dummy-hash');
    INSERT INTO staff(email,role,display_name,login_id,password_hash) VALUES('other@example.test','staff','架空 新人','other','old-hash');
    INSERT INTO sessions VALUES('dummy-token-hash',1,9999999999);
    UPDATE store_identity SET id='dummy';
    INSERT INTO customers(name,kana,email,phone,address,memo,gender,birth_date,postal_code,legacy_code,allergy,allergy_note)
      VALUES('架空','','','','','','女性','2000-01-01','000-0000','001','has','架空成分');
    INSERT INTO visits(customer_id,visited_at,course,memo,courses,retail_items,course_price)
      VALUES(1,'2026','架空','','["架空"]','["商品"]',0);
    INSERT INTO visit_options(kind,label) VALUES('course','架空'),('retail','商品');
    INSERT INTO images(object_key,kind,visit_id,bytes,width,height,state) VALUES
      ('dummy-photo','photo',1,123,100,50,'active'),('dummy-template','template',NULL,42,10,10,'active');
    INSERT INTO images(object_key,kind,visit_id,photo_id,bytes,width,height,state)
      VALUES('dummy-layer','annotation',1,1,65,100,50,'active');`;
  writeFileSync(path("old"),base);
  writeFileSync(path("new"),base+"UPDATE staff SET email='deleted:2',active=0 WHERE id=2; DELETE FROM visit_options WHERE id=1; DELETE FROM images WHERE id=2;");
  run("backup",path("old"),path("old.log"),path("old.enc"));
  const latest=run("backup",path("new"),path("new.log"),path("new.enc"));
  assert.deepEqual(run("restore",path("old.enc"),path("new.log"),path("out"),latest.journal).counts,[1,1,2,0,1,2]);
  const db=new DatabaseSync(path("out"));
  assert.equal(db.prepare("SELECT count(*) n FROM sessions").get().n,0);
  assert.equal(db.prepare("SELECT password_hash FROM staff WHERE active=0 AND id=1").get().password_hash,"dummy-hash");
  assert.deepEqual(Object.values(db.prepare("SELECT email,display_name,login_id,password_hash FROM staff WHERE id=2").get()),
    ["deleted:2","削除済み",null,null]);
  assert.deepEqual(Object.values(db.prepare("SELECT legacy_code,allergy,allergy_note,gender,birth_date,postal_code FROM customers").get()),
    ["001","has","架空成分","女性","2000-01-01","000-0000"]);
  assert.deepEqual(Object.values(db.prepare("SELECT courses,retail_items,course_price,retail_price FROM visits").get()),['["架空"]','["商品"]',0,null]);
  assert.deepEqual(db.prepare("SELECT object_key,bytes,photo_id FROM images ORDER BY id").all().map(Object.values),
    [["dummy-photo",123,null],["dummy-layer",65,1]]);
  assert.equal(db.prepare("SELECT label FROM visit_options").get().label,"商品");
  db.close();
});
