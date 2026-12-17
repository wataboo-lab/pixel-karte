import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readdirSync,readFileSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {audit} from "../src/audit.ts";
import worker from "../src/index.ts";
import {recoveryTables} from "../scripts/recovery-tables.mjs";
import {randomBytes,createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import {SCHEMA_VERSION} from "../src/version.ts";
import {runInNewContext} from "node:vm";

const files=readdirSync("migrations").filter(f=>f.endsWith(".sql")).sort();
const migrations=files.map(f=>readFileSync("migrations/"+f,"utf8"));
function fixture(t,version=files.length) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(migrations.slice(0,version).join("\n")+readFileSync("tests/staff.sql","utf8"));
  const DB={
    prepare(q) {
      const s=db.prepare(q);
      return {bind:(...a)=>({first:()=>s.get(...a),all:()=>({results:s.all(...a)}),run:()=>s.run(...a)})};
    },
    batch(statements) {
      db.exec("BEGIN");
      try {
        const results=statements.map(s=>s.all());
        db.exec("COMMIT");
        return results;
      } catch(e) { db.exec("ROLLBACK"); throw e; }
    }
  };
  const request=(user,path,method="GET",data,headers={})=>worker.fetch(
    new Request("http://localhost/api/v1"+path,{method,body:JSON.stringify(data),
      headers:{Origin:"http://localhost","X-Karte":"1","Content-Type":"application/json",...headers}}),
    {DB,DEV_USER_EMAIL:user && user+"@example.test"});
  return {db,DB,request};
}

test("0007 全監査列・件数・採番・外部キーを維持し、非スタッフ4種を記録",t=>{
  const {db,DB}=fixture(t,6);
  db.exec(`INSERT INTO audit_events(id,actor_id,action,target_type,target_id,customer_id,result,occurred_at) VALUES
    (2,1,'update','visits',3,4,'conflict','2025-01-02'),(5,2,'list','customers',NULL,NULL,'ok','2025-01-03');
    UPDATE sqlite_sequence SET seq=12 WHERE name='audit_events';`);
  const rows=()=>db.prepare("SELECT * FROM audit_events ORDER BY id").all().map(r=>({...r}));
  const before=rows();
  db.exec(migrations[6]);
  assert.deepEqual(rows(),before.map(r=>({...r,actor_type:"staff",actor_ref:null})));
  for (const type of ["agent","webhook","cron","system"])
    audit(DB,{type,ref:"42"},"test","fixture").run();
  assert.deepEqual(rows().slice(2).map(r=>[r.id,r.actor_type,r.actor_id,r.actor_ref]),
    ["agent","webhook","cron","system"].map((type,i)=>[13+i,type,null,"42"]));
  assert.throws(()=>audit(DB,{type:"staff",id:999},"test","fixture").run(),/FOREIGN KEY/);
  assert.throws(()=>db.exec("UPDATE audit_events SET actor_id=NULL WHERE id=2"),/CHECK/);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
});

test("全マイグレーションの表と復旧分類が一致し対象外には理由がある",t=>{
  const {db}=fixture(t);
  const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
  assert.deepEqual(names.map(r=>r.name).sort(),Object.keys(recoveryTables).sort());
  for (const policy of Object.values(recoveryTables)) {
    assert.ok(["restore","discard","revoke"].includes(policy.mode));
    if (policy.mode!=="restore") assert.ok(policy.reason);
  }
});

const sample=`
  UPDATE store_identity SET id='fixture';
  UPDATE settings SET shop_name='架空店';
  INSERT INTO customers(name,kana,email,phone,address,memo) VALUES('架空A','','','','',''),('架空B','','','','','');
  INSERT INTO visits(customer_id,visited_at,course,memo) VALUES(1,'2026','架空コース',''),(2,'2026','削除対象','');
  INSERT INTO visit_options(kind,label) VALUES('course','架空候補');
  INSERT INTO images(object_key,kind,visit_id,bytes,width,height,state) VALUES
    ('fixture1','photo',1,123,100,50,'active'),('fixture2','photo',2,234,100,50,'active');
  INSERT INTO sessions VALUES('dummy',1,9999999999);
  INSERT INTO login_attempts VALUES('dummy',1,9999999999);
  INSERT INTO access_events(action,result) VALUES('staff_lookup','denied');`;
const agentSample="INSERT INTO agent_tokens(name,token_hash) VALUES('架空資格',lower(hex(randomblob(32))));";
const remove="INSERT INTO deletion_jobs(actor_id,customer_id,affected) VALUES(1,2,1);";

test("暗号化した旧世代から店名・顧客・来店・候補・画像台帳を復元し、後発削除と失効を適用",t=>{
  const dir=mkdtempSync(tmpdir()+"/karte-");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=name=>dir+"/"+name;
  writeFileSync(path("key"),randomBytes(32),{mode:0o600});
  const run=(mode,...args)=>JSON.parse(execFileSync(process.execPath,["scripts/recovery.mjs",mode,path("key"),...args]));
  const base=migrations.join("\n")+readFileSync("tests/staff.sql","utf8")+sample+agentSample;
  function backup(name,sql) {
    writeFileSync(path(name),sql);
    return run("backup",path(name),path(name+".log"),path(name+".enc"));
  }
  assert.deepEqual(backup("old",base).counts,[2,2,3,0,1,2,1]);
  assert.ok(!readFileSync(path("old.enc")).includes("架空店"));
  const latest=backup("new",base+remove+"UPDATE settings SET shop_name='変更後';");
  const out=run("restore",path("old.enc"),path("new.log"),path("out"),latest.journal);
  assert.deepEqual(out.counts,[1,1,3,0,1,1,1]);
  const db=new DatabaseSync(path("out"));
  t.after(()=>db.close());
  const values=sql=>db.prepare(sql).all().map(Object.values);
  assert.deepEqual(values(`SELECT shop_name,name,course,label,object_key,bytes FROM settings,visit_options,
    customers c JOIN visits v ON c.id=v.customer_id JOIN images i ON v.id=i.visit_id`),
    [["架空店","架空A","架空コース","架空候補","fixture1",123]]);
  assert.deepEqual(values("SELECT count(*),count(revoked_at) FROM agent_tokens"),[[1,1]]);
  for (const table of ["sessions","login_attempts","access_events","staff WHERE active=1"])
    assert.deepEqual(values("SELECT * FROM "+table),[]);
});

test("版は最新番号に一致しスタッフ限定、診断はオーナー限定で集計値のみ",async t=>{
  const {db,request}=fixture(t);
  db.exec(sample+remove);
  assert.equal(SCHEMA_VERSION,Number(files.at(-1).slice(0,4)));
  assert.equal((await request("","/version")).status,401);
  assert.deepEqual(await (await request("staff","/version")).json(),
    {app_version:"0.3.0",schema_version:SCHEMA_VERSION,features:[]});
  assert.equal((await request("staff","/diagnostics")).status,403);
  assert.equal((await request("owner","/version","POST",{})).status,405);
  assert.deepEqual(db.prepare("SELECT target_type,result FROM audit_events ORDER BY id").all().map(Object.values),
    [["diagnostics","denied"],["version","failed"]]);
  assert.deepEqual(await (await request("owner","/diagnostics")).json(),
    {customers:1,visits:1,staff_active:2,staff_inactive:1,images:2,image_bytes:357,pending_deletions:1});
});

test("オーナーだけが発行・失効でき、平文は一回限りでスタッフ認証と分離",async t=>{
  const {db,DB,request}=fixture(t);
  const logs=[];
  for (const level of ["log","warn","error","info","debug"])
    t.mock.method(console,level,(...args)=>logs.push(args));
  const path="/agent-tokens", data={name:"検証"};
  assert.equal((await request("staff",path,"POST",data)).status,403);
  assert.equal((await request("owner",path,"POST",data,{"X-Karte":""})).status,403);
  assert.equal((await request("owner",path,"POST",data,{Origin:"https://elsewhere.test"})).status,403);
  assert.equal((await request("owner",path,"POST",{...data,scope:"write"})).status,400);
  const issued=await request("owner",path,"POST",data);
  assert.equal(issued.status,201);
  assert.equal(issued.headers.get("cache-control"),"private, no-store");
  const {id,token}=await issued.json();
  assert.ok(/^pk_agent_[1-9]\d*\.[a-f0-9]{64}$/.test(token));
  const row=db.prepare("SELECT * FROM agent_tokens").get();
  assert.ok(row.token_hash===createHash("sha256").update(token).digest("hex"));
  assert.equal(row.scope,"customers:search drafts:create drafts:status");
  assert.equal(row.last_used_at,null);
  const bearer={Authorization:"Bearer "+token};
  assert.equal((await request("", "/customers","GET",undefined,bearer)).status,401);
  assert.deepEqual(Object.keys((await (await request("owner",path,"GET")).json()).items[0]).sort(),
    ["created_at","expires_at","id","last_used_at","name","scope"]);
  const probe=headers=>worker.fetch(new Request("http://localhost/api/v1/agent/customers",
    {method:"POST",headers}),{DB,DEV_USER_EMAIL:"owner@example.test"});
  assert.equal((await probe({})).status,401);
  const bad=await probe({Authorization:"Bearer pk_agent_"+id+"."+"0".repeat(64)});
  assert.equal(bad.status,401);
  assert.equal((await probe(bearer)).status,403);
  assert.ok(db.prepare("SELECT last_used_at FROM agent_tokens").get().last_used_at);
  assert.equal((await request("staff",path+"/"+id,"DELETE")).status,403);
  assert.deepEqual(await (await request("owner",path+"/"+id,"DELETE")).json(),{});
  const revoked=await probe(bearer);
  assert.equal(revoked.status,401);
  assert.deepEqual(await revoked.json(),await bad.json());
  assert.deepEqual(db.prepare("SELECT actor_ref,target_type,result FROM audit_events WHERE actor_type='agent'").all().map(Object.values),
    [[String(id),"agent","denied"]]);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE target_type!='agent_tokens' AND target_type!='agent'").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM customers").get().n,0);
  assert.ok(!db.serialize().includes(token) && !JSON.stringify(logs).includes(token));
});

test("エージェントの試行はID別5回・IP別30回で15分制限しエラーを一般化",async t=>{
  const {db,request}=fixture(t);
  const {id,token}=await (await request("owner","/agent-tokens","POST",{name:"検証"})).json();
  const probe=value=>request("","/agent/test","GET",undefined,{Authorization:"Bearer "+value});
  const invalid="pk_agent_"+id+"."+"0".repeat(64);
  for(let i=0;i<5;i++) assert.equal((await probe(invalid)).status,401);
  assert.equal((await probe(token)).status,401);
  db.exec("UPDATE login_attempts SET until_at=0");
  assert.equal((await probe(token)).status,403);
  for(let i=0;i<30;i++) assert.equal((await probe("invalid")).status,401);
  assert.equal((await probe(token)).status,401);
  assert.ok(db.prepare("SELECT 1 FROM login_attempts WHERE attempts=30 AND until_at-unixepoch() BETWEEN 895 AND 900").get());
});

test("0007・0008で旧14表の既存データが消えない",t=>{
  const {db}=fixture(t,6);
  db.exec(sample+remove);
  const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
  assert.equal(names.length,14);
  const snapshot=()=>names.map(({name})=>db.prepare("SELECT * FROM "+name+" ORDER BY rowid").all());
  const before=snapshot();
  for (const migration of migrations.slice(6,8)) {
    db.exec(migration);
    assert.deepEqual(snapshot(),before);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  }
});

test("版の通信失敗後も設定で店名を保存できる",async()=>{
  const node=()=>({setAttribute(k,v){this[k]=v},children:[],append(...items){this.children.push(...items)},replaceChildren(){this.children=[]}});
  const nodes=new Map();
  const get=key=>{
    if (!nodes.has(key)) nodes.set(key,node());
    return nodes.get(key);
  };
  const context={
    document:{body:node(),createElement:node,querySelector:get,addEventListener(){}},
    window:{addEventListener(){},scrollTo(){}},location:{origin:"http://localhost"},setInterval(){},
    async fetch(path,options) {
      if (path.endsWith("/version")) throw Error();
      if (path.endsWith("/me")) return Response.json({id:1,role:"owner"});
      if (path.endsWith("/settings")) return Response.json(JSON.parse(options.body));
      return Response.json(path.includes("/customers/") || path.endsWith("/channel-options") ? {items:[]} : []);
    }
  };
  await runInNewContext(readFileSync("public/app.js","utf8"),context);
  await get(".account").children.find(b=>b.textContent==="設定").onclick();
  assert.match(get("#version-status").textContent,/確認できません/);
  get("#shop-settings input").value="架空店";
  await get("#shop-settings").onsubmit();
  assert.equal(get("#shop-name").textContent,"架空店");
});
