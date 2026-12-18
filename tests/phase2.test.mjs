import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readdirSync,readFileSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import worker from "../src/index.ts";

const base=readdirSync("migrations").sort().map(f=>readFileSync("migrations/"+f,"utf8")).join("\n")+
  readFileSync("tests/staff.sql","utf8")+`
  UPDATE store_identity SET id='test';
  INSERT INTO customers(name,kana,phone,email,address,memo) VALUES('架空一','カクウ','000-1234','','','以前');`;
function fixture(t) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(base);
  const DB={
    prepare(q) {
      const s=db.prepare(q);
      return {bind:(...a)=>({first:()=>s.get(...a),all:()=>({results:s.all(...a)}),run:()=>s.run(...a)})};
    },
    batch(statements) {
      db.exec("BEGIN");
      try {const results=statements.map(s=>s.all());db.exec("COMMIT");return results;}
      catch(e) {db.exec("ROLLBACK");throw e;}
    }
  };
  const raw=(path,method="GET",data,user="staff")=>{
    const headers={Origin:"http://localhost","X-Karte":"1","Content-Type":"application/json"};
    if (user.startsWith("pk_agent_")) {headers.Authorization="Bearer "+user;user="";}
    return worker.fetch(new Request("http://localhost/api/v1"+path,{method,headers,body:JSON.stringify(data)}),
      {DB,DEV_USER_EMAIL:user && user+"@example.test"});
  };
  async function call(path,method,data,expected=200,user) {
    const r=await raw(path,method,data,user);
    assert.equal(r.status,expected,path);
    return r.json();
  }
  const issue=(expires_days=30)=>call("/agent-tokens","POST",{name:"架空連携",expires_days},201,"owner");
  const flag=(key,enabled)=>call("/feature-flags","PUT",{key,enabled},200,"owner");
  const one=q=>db.prepare(q).get();
  return {DB,db,raw,call,issue,flag,one};
}
const slot={starts_at:"2099-01-01T00:30+09:00",ends_at:"2099-01-01T01:30+09:00",staff_id:2,courses:["架空コース"]};
const link={source_system:"line",external_id:"fake-account"};
const pair={source_system:"salon",external_id:"fake-booking"};
const incoming={...slot,...pair,customer_system:"line",customer_external_id:link.external_id};
const submit=(content=incoming,idempotency_key="first")=>({kind:"reservation",schema_version:1,idempotency_key,content});
const approve={action:"approve",version:1};

test("日本時間の日・週、仮予約→確定→来店、二重登録防止と理由付き再開",async t=>{
  const {call,one}=fixture(t);
  await call("/reservations","POST",{...slot,customer_id:1,ends_at:slot.starts_at},400);
  const r=await call("/reservations","POST",{...slot,customer_id:1},201);
  assert.equal(r.status,"pending");
  const [item]=(await call("/reservations?date=2098-12-26&days=7")).items;
  assert.equal(item.starts_at,"2098-12-31T15:30:00.000Z");
  assert.equal((await call("/reservations?date=2098-12-31")).items.length,0);
  const path="/reservations/"+r.id;
  await call(path,"PUT",{version:1,status:"visited"},400);
  await call(path,"PUT",{version:1,status:"confirmed"});
  const data={reservation_id:r.id,reservation_version:2,visited_at:item.starts_at,courses:item.courses,staff_id:item.staff_id};
  const v=await call("/customers/1/visits","POST",data,201);
  assert.equal(v.staff_id,2);
  assert.deepEqual(v.courses,slot.courses);
  assert.equal((await call(path)).visit_id,v.id);
  assert.equal((await call(path)).status,"visited");
  await call(path,"PUT",{version:3,status:"pending"},400);
  await call(path,"PUT",{version:3,status:"pending",reason:"架空の訂正"});
  assert.ok(one("SELECT id FROM audit_events WHERE action='reopen'"));
  await call(path,"PUT",{version:4,status:"confirmed"});
  await call("/customers/1/visits","POST",{...data,reservation_version:5},409);
  assert.equal(one("SELECT count(*) n FROM visits").n,1);
});
test("重複と電話一致は警告のみ、新規客の登録後に来店、取消・無断キャンセル履歴",async t=>{
  const {call}=fixture(t);
  for (const status of ["cancelled","no_show"]) {
    const r=await call("/reservations","POST",{...slot,customer_id:1},201);
    const guest={...slot,name:"架空新規",phone:"0001234",status:"confirmed"};
    assert.equal((await call("/reservations","POST",{...guest,preview:true})).warnings.length,2);
    const g=await call("/reservations","POST",guest,201);
    assert.equal((await call("/reservations/"+g.id)).customer_id,null);
    const c=await call("/customers","POST",{...guest,reservation_id:g.id,reservation_version:1},201);
    assert.notEqual(c.id,1);
    await call("/customers/"+c.id+"/visits","POST",{reservation_id:g.id,reservation_version:2,visited_at:slot.starts_at},201);
    await call("/reservations/"+r.id,"PUT",{status,version:1});
  }
  assert.deepEqual((await call("/reservations?customer_id=1")).items.map(i=>i.status).sort(),["cancelled","no_show"]);
});
test("通知は未来の仮予約のみ、過去入力と来店済み単独登録、満2年の消去",async t=>{
  const {DB,call,one,db}=fixture(t);
  const past={name:"架空",phone:"000",memo:"架空",starts_at:"2000-01-01T00:00Z",ends_at:"2000-01-01T02:00Z"};
  await call("/reservations","POST",past,201);
  const count=()=>call("/reservations?count=1");
  assert.equal((await count()).pending,0);
  await call("/reservations/1","PUT",{version:1,status:"confirmed"});
  await call("/reservations/1","PUT",{version:2,status:"visited"});
  await worker.scheduled({}, {DB});
  assert.deepEqual({...one("SELECT name,phone,memo,status,erased FROM reservations")},{name:"",phone:"",memo:"",status:"visited",erased:1});
  await call("/reservations","POST",{...slot,customer_id:1},201);
  assert.equal((await count()).pending,1);
  db.exec("UPDATE reservations SET starts_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','+9 hours','start of day','-9 hours') WHERE id=2");
  assert.deepEqual(await count(),{pending:0,today:1});
});
test("紐付け提案の承認、両方向の競合、解除と監査、ID検証",async t=>{
  const {call,one,issue}=fixture(t);
  const {token}=await issue();
  const proposal={kind:"link",customer_id:1,content:{...link,evidence:"電話番号一致"}};
  await call("/agent/drafts","POST",{...submit(),...proposal},201,token);
  assert.equal(one("SELECT count(*) n FROM customer_links").n,0);
  await call("/drafts/1","POST",approve);
  assert.equal(one("SELECT method FROM customer_links").method,"approved");
  const c=await call("/customers","POST",{name:"架空二"},201);
  await call("/drafts","POST",{...proposal,customer_id:c.id},201);
  await call("/drafts/2","POST",approve,409);
  assert.equal((await call("/drafts/2")).status,"pending");
  await call("/customer_links","POST",{...link,customer_id:1,external_id:"other"},409);
  for (const external_id of [" a","a b","a\nb","a".repeat(201),token])
    await call("/customer_links","POST",{...link,customer_id:1,external_id},400);
  assert.ok(!JSON.stringify(await call("/customer_links?customer_id=1")).includes(link.external_id));
  await call("/customer_links/1","DELETE");
  assert.ok(one("SELECT id FROM audit_events WHERE action='unlink'"));
});
test("エージェントの仮予約、再送、同時刻更新、日時変更、取消、本人のみの状態照会",async t=>{
  const {call,issue,one,db}=fixture(t);
  const {token}=await issue(),other=await issue();
  const send=(data,status=201)=>call("/agent/drafts","POST",data,status,token);
  await call("/customer_links","POST",{customer_id:1,...link},201);
  await send(submit({...incoming,status:"confirmed"}),400);
  const receipt=await send(submit());
  assert.deepEqual(receipt,{id:1,reservation_id:1});
  assert.deepEqual(await send(submit(),200),receipt);
  await send(submit({...incoming,memo:"架空"}),409);
  await send(submit({...incoming,memo:"架空"},"update"));
  assert.equal(one("SELECT count(*) n FROM reservations").n,1);
  assert.equal((await call("/drafts")).pending,0);
  await call("/agent/reservations","GET",undefined,403,token);
  await call("/agent/reservations/1","GET",undefined,404,other.token);
  assert.deepEqual(await call("/agent/reservations/1","GET",undefined,200,token),{id:1,status:"pending"});
  await call("/reservations/1","PUT",{version:2,status:"confirmed"});
  await send(submit({...pair,starts_at:"2099-01-02T01:00Z",ends_at:"2099-01-02T02:00Z"},"move"));
  assert.equal((await call("/reservations/1")).status,"cancelled");
  assert.equal((await call("/reservations/2")).status,"pending");
  await send(submit({...pair,source_system:"other",action:"cancel"},"wrong"),409);
  await send(submit({...pair,action:"cancel"},"cancel"));
  assert.equal((await call("/reservations/2")).status,"cancelled");
  assert.ok(!db.serialize().includes(token));
});
test("未紐付けは顧客番号・電話一致でも下書き、顧客選択と承認で仮予約",async t=>{
  const {call,issue,one}=fixture(t);
  const {token}=await issue();
  const send=data=>call("/agent/drafts","POST",data,201,token);
  await send({...submit({...incoming,phone:"000-1234",name:"架空一"}),customer_id:1});
  assert.equal(one("SELECT count(*) n FROM reservations").n,0);
  assert.equal((await call("/drafts/1")).customer_id,null);
  await call("/drafts/1","POST",approve,400);
  await call("/drafts/1","POST",{...approve,customer_id:1});
  assert.deepEqual({...one("SELECT status,customer_id,source FROM reservations")},{status:"pending",customer_id:1,source:"agent"});
  assert.equal((await call("/agent/drafts/1","GET",undefined,200,token)).reservation_id,1);
  await send(submit({...pair,action:"cancel"},"cancel"));
  assert.equal((await call("/reservations/1")).status,"cancelled");
});
test("外部照会は番号のみ、検索と合計200回、投入は下書きと合計100件。監査とCSVに外部IDなし",async t=>{
  const {call,issue,one,db,raw}=fixture(t);
  const {token,id}=await issue();
  const lookup=(status=200)=>call("/agent/customers/lookup","POST",link,status,token);
  assert.deepEqual(await lookup(),{linked:false});
  await call("/customer_links","POST",{...link,customer_id:1},201);
  assert.deepEqual(await lookup(),{customer_id:1,karte_number:1});
  assert.equal(one("SELECT count(*) n FROM audit_events WHERE action='search' AND target_type='customer_links'").n,2);
  const fill=(action,n)=>db.prepare(`WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<?)
    INSERT INTO audit_events(actor_type,actor_ref,action,target_type,result) SELECT 'agent',?,?, 'drafts','ok' FROM seq`).run(n,String(id),action);
  fill("search",197);
  await call("/agent/customers/search","POST",{q:"架空"},200,token);
  await lookup(429);
  fill("submit",98);
  await call("/agent/drafts","POST",{...submit({memo:"架空"},"note"),kind:"note"},201,token);
  await call("/agent/drafts","POST",submit(),201,token);
  await call("/agent/drafts","POST",submit(),200,token);
  await call("/agent/drafts","POST",submit({...pair,action:"cancel"},"cancel"),429,token);
  assert.equal((await call("/reservations/1")).status,"pending");
  const logs=JSON.stringify(db.prepare("SELECT * FROM audit_events").all());
  for (const path of ["/csv/customers","/csv/visits"]) {
    const r=await raw(path,"GET",undefined,"owner");
    assert.equal(r.status,200);
    const csv=await r.text();
    for (const value of [link.external_id,pair.external_id]) assert.ok(!csv.includes(value) && !logs.includes(value));
  }
});
test("機能オフは直接・下書き・照会・来店経由を拒否、再有効化で保持",async t=>{
  const {call,flag,issue}=fixture(t);
  const {token}=await issue();
  await call("/customer_links","POST",{...link,customer_id:1},201);
  await call("/agent/drafts","POST",submit(),201,token);
  await flag("reservations",false);
  await call("/reservations","GET",undefined,403);
  await call("/agent/drafts","POST",submit(),403,token);
  await call("/agent/drafts/1","GET",undefined,403,token);
  await call("/agent/reservations/1","GET",undefined,403,token);
  await call("/customers/1/visits","POST",{visited_at:slot.starts_at,reservation_id:1},403);
  await flag("reservations",true);
  assert.equal((await call("/reservations/1")).status,"pending");
  await flag("customer_links",false);
  await call("/customer_links?customer_id=1","GET",undefined,403);
  await call("/agent/customers/lookup","POST",link,403,token);
  await call("/agent/drafts","POST",{...submit({...link,evidence:"電話一致"},"link"),kind:"link",customer_id:1},403,token);
  await flag("customer_links",true);
  assert.equal((await call("/customer_links?customer_id=1")).items.length,1);
});
test("顧客削除時に予約・外部ID・受領記録を消去。旧世代の未登録予約、解除済みID、期限消去も復活しない",async t=>{
  const {call,one,issue}=fixture(t);
  const {token}=await issue();
  await call("/customer_links","POST",{...link,customer_id:1},201);
  await call("/agent/drafts","POST",submit(),201,token);
  const check=await call("/customers/1/delete-preview","POST",{version:1},200,"owner");
  await call("/customers/1","DELETE",check,202,"owner");
  for (const table of ["reservations","customer_links","drafts"]) assert.equal(one("SELECT count(*) n FROM "+table).n,0);
  const dir=mkdtempSync(tmpdir()+"/phase2-");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=name=>dir+"/"+name;
  writeFileSync(path("key"),randomBytes(32),{mode:0o600});
  const run=(mode,...args)=>JSON.parse(execFileSync(process.execPath,["scripts/recovery.mjs",mode,path("key"),...args]));
  const initial=base+`INSERT INTO customers(name,kana,phone,email,address,memo) VALUES('架空二','','','','','');
    INSERT INTO customer_links(customer_id,source_system,external_id,method,linked_by) VALUES
      (1,'line','fake-a','manual',1),(2,'line','fake-b','manual',1),(2,'other','fake-c','manual',1);
    INSERT INTO reservations(customer_id,name,starts_at,ends_at,memo) VALUES
      (1,'','2099-01-01','2099-01-02','架空'),(NULL,'架空新規','2099-01-01','2099-01-02','架空'),
      (2,'','2000-01-01','2000-01-02','架空期限切れ');`;
  for(const name of ["old","new"]) {
    writeFileSync(path(name),initial+(name==="old"?"":`UPDATE reservations SET customer_id=1 WHERE id=2;
      UPDATE reservations SET erased=1,status='cancelled',memo='' WHERE id=3;
      DELETE FROM customer_links WHERE id=2;
      INSERT INTO deletion_jobs(actor_id,customer_id,affected) VALUES(1,1,0);`));
    const latest=run("backup",path(name),path(name+".log"),path(name+".enc"));
    if (name==="new") run("restore",path("old.enc"),path("new.log"),path("out"),latest.journal);
  }
  const restored=new DatabaseSync(path("out"));
  t.after(()=>restored.close());
  assert.deepEqual(restored.prepare("SELECT id FROM customer_links").all().map(r=>r.id),[3]);
  assert.deepEqual(restored.prepare("SELECT id,memo,status FROM reservations").all().map(Object.values),[[3,"","cancelled"]]);
});
test("未確認下書きの変更・取消は旧版の承認を止める。並行再送でも予約と投入枠は各1件",async t=>{
  const {call,raw,one,issue}=fixture(t);
  const {token}=await issue();
  const send=(data,status=201)=>call("/agent/drafts","POST",data,status,token);
  await send(submit());
  await send(submit({...incoming,memo:"架空変更"},"edit"));
  assert.equal((await call("/drafts")).pending,1);
  await call("/drafts/1","POST",{...approve,customer_id:1},409);
  await send(submit({...pair,action:"cancel"},"cancel"));
  assert.equal((await call("/drafts")).pending,0);
  await call("/drafts/2","POST",{...approve,customer_id:1},409);
  await call("/customer_links","POST",{customer_id:1,...link},201);
  const responses=await Promise.all([1,2].map(()=>raw("/agent/drafts","POST",submit({...incoming,external_id:"new"},"new"),token)));
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,201]);
  assert.deepEqual(await responses[0].json(),await responses[1].json());
  assert.equal(one("SELECT count(*) n FROM reservations").n,1);
  assert.equal(one("SELECT count(*) n FROM audit_events WHERE action='submit'").n,4);
});
test("担当無効化後の既存表示と新規指定拒否、確定後の外部変更は再確認",async t=>{
  const {call,issue,db}=fixture(t);
  const {token}=await issue();
  await call("/customer_links","POST",{customer_id:1,...link},201);
  await call("/agent/drafts","POST",submit(),201,token);
  await call("/reservations/1","PUT",{version:1,status:"confirmed"});
  db.exec("UPDATE staff SET active=0 WHERE id=2");
  const owner=(path,method,data,status=200)=>call(path,method,data,status,"owner");
  assert.equal((await owner("/reservations/1")).staff_id,2);
  await owner("/reservations/1","PUT",{version:2,memo:"架空"});
  await owner("/reservations","POST",{...slot,customer_id:1},400);
  await call("/agent/drafts","POST",submit({...incoming,staff_id:1},"change"),201,token);
  assert.equal((await owner("/reservations/1")).status,"cancelled");
  assert.equal((await owner("/reservations/2")).status,"pending");
});
