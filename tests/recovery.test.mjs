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
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='customers'").get().seq,10);
  db.close();
});
