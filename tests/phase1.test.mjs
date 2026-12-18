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
  return {db,raw,call,issue,flag,one};
}
const visit={visited_at:"2026-12-01T16:00:00Z"};
const approve={action:"approve",version:1};
const request={kind:"task",schema_version:1,idempotency_key:"k",content:{text:"架空注文"}};

test("見出し3形式・重複・候補照合・明示料金・旧名・文字数",async t=>{
  const {call,db}=fixture(t);
  db.exec("INSERT INTO visit_options(kind,label) VALUES('course','架空コース')");
  const parse=text=>call("/summary/preview","POST",{text});
  const {items}=await parse("本文1234\n【悩み】一\n悩み：二\n## 希望\n三\nコース：架空コース\n物販：未登録\n提案：四\n特徴：丸\nNG：五\n頼まれもの：六\n物販料金：1,200円");
  assert.deepEqual(items.map(i=>i.kind),["visit","note","task"]);
  assert.deepEqual(items[0].content,{memo:"本文1234",counseling_values:{concern:"一\n二",request:"三",proposal_note:"四"},
    courses:["架空コース"],retail_items:["[要確認] 未登録"],retail_price:1200});
  assert.deepEqual(items[1].content,{feature:"丸",ng_note:"五"});
  db.exec("UPDATE counseling_items SET label='変更' WHERE key='concern'");
  assert.deepEqual((await parse("悩み：旧\n変更：新")).items[0].content,{memo:"悩み：旧",counseling_values:{concern:"新"}});
  await parse("仮".repeat(20000));
  await call("/summary/preview","POST",{text:"仮".repeat(20001)},400);
});
test("要約→下書き→確認→並行承認は1回だけ。原文、確認者、担当、重複警告",async t=>{
  const {call,raw,one}=fixture(t);
  const text="メモ：[要確認] 架空";
  const content={...visit,memo:"[要確認] 架空"};
  const data={kind:"visit",text,content,customer_id:1};
  await call("/summary/apply","POST",data,400);
  await call("/summary/save","POST",data,201);
  await call("/drafts/1","POST",approve,400);
  await call("/drafts/1","POST",{action:"edit",version:1,content:{...visit,memo:"架空"}});
  const draft=await call("/drafts/1");
  assert.equal(draft.original.memo,content.memo);
  assert.equal(draft.content.memo,"架空");
  assert.equal(one("SELECT actor_id FROM audit_events WHERE action='confirm' AND target_id=1").actor_id,2);
  const results=await Promise.all([1,2].map(()=>raw("/drafts/1","POST",{...approve,version:2})));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.deepEqual({...one("SELECT count(*) n,staff_id,memo FROM visits")},{n:1,staff_id:2,memo:"架空"});
  const next={...data,content:{visited_at:"2026-12-02T03:00:00Z",memo:"確認"}};
  await call("/summary/apply","POST",next,409);
  await call("/summary/apply","POST",{...next,allow_duplicate:true},201);
  assert.equal(one("SELECT count(*) n FROM visits").n,2);
});
test("顧客未選択の来店・メモ拒否、上限・追記、無効項目と旧担当・経路の保持",async t=>{
  const {call,db,one}=fixture(t);
  const content={...visit,staff_id:2,channel:"紹介",counseling_values:{concern:"昔"}};
  await call("/drafts","POST",{kind:"visit",content},201);
  await call("/drafts/1","POST",approve,400);
  db.exec("UPDATE counseling_items SET active=0;DELETE FROM channel_options;UPDATE staff SET active=0 WHERE id=2");
  await call("/drafts/1","POST",{...approve,customer_id:1,content:{...content,channel:"別"}},400,"owner");
  await call("/drafts/1","POST",{...approve,customer_id:1},200,"owner");
  assert.equal(one("SELECT counseling_values FROM visits WHERE staff_id=2 AND channel='紹介'").counseling_values,'{"concern":"昔"}');
  db.exec("UPDATE staff SET active=1 WHERE id=2");
  await call("/drafts","POST",{kind:"note",content:{memo:"追記"}},201);
  await call("/drafts/2","POST",approve,400);
  await call("/drafts/2","POST",{...approve,customer_id:1,content:{memo:"あ".repeat(5000)}},400);
  await call("/drafts/2","POST",{...approve,customer_id:1});
  assert.match(one("SELECT memo FROM customers").memo,/以前\n【.*手入力】\n追記/);
});
test("タスク承認、手入力、期限順、編集、削除権限、完了後の消去",async t=>{
  const {call,db}=fixture(t);
  await call("/drafts","POST",request,201);
  await call("/drafts/1","POST",approve);
  await call("/tasks","POST",{text:"架空",due_date:"2025-02-29"},400);
  await call("/tasks","POST",{text:"架空",due_date:"2025-02-28"},201,"owner");
  const {items}=await call("/tasks");
  assert.equal(items[0].id,2);assert.equal(items[0].overdue,1);
  await call("/tasks/2","DELETE",undefined,403);
  await call("/tasks/2","PUT",{version:1,text:"更新"});
  await call("/tasks/2","POST",{action:"complete",version:2});
  await call("/tasks/1","DELETE");
  assert.equal((await call("/tasks")).items.length,0);
  db.exec("UPDATE tasks SET completed_at=datetime('now','-1 year')");
  assert.equal((await call("/tasks?done=1")).items[0].content,null);
  await call("/tasks/2","DELETE",undefined,200,"owner");
});
test("一覧50件、全件バッジ、遅延期限判定、オーナー限定、90日消去",async t=>{
  const {call,db}=fixture(t);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<52)
    INSERT INTO drafts(kind,source,created_by,content,original) SELECT 'note','manual',1,'{}','{}' FROM n;`);
  assert.equal((await call("/drafts")).items.length,50);
  assert.equal((await call("/drafts?page=2")).items.length,2);
  db.exec("UPDATE drafts SET created_at=datetime('now','-31 days') WHERE id=1");
  assert.equal((await call("/drafts")).pending,51);
  await call("/drafts/1","GET",undefined,404);
  assert.equal((await call("/drafts?status=expired","GET",undefined,200,"owner")).items.length,1);
  await call("/drafts/2","POST",{version:1,action:"reject",reason:"架空理由"});
  db.exec("UPDATE drafts SET resolved_at=datetime('now','-91 days') WHERE status!='pending'");
  for (const id of [1,2]) {
    const d=await call("/drafts/"+id,"GET",undefined,200,"owner");
    assert.deepEqual([d.content,d.original,d.reason],[null,null,null]);
  }
});
test("エージェント最小検索、冪等、競合、他人の状態・確定・削除・出力拒否",async t=>{
  const {call,issue,one,db}=fixture(t);
  const {token}=await issue(null);
  const agent=(path,method,data,status)=>call("/agent"+path,method,data,status,token);
  for (const q of ["架","123"]) await agent("/customers/search","POST",{q},400);
  for (const q of ["架空","かく","1234"]) assert.deepEqual((await agent("/customers/search","POST",{q})).items,
    [{id:1,name:"架空一",kana:"カクウ",last_visit:null}]);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM audit_events").all()).includes("架空"));
  const d=await agent("/drafts","POST",request,201);
  assert.deepEqual(await agent("/drafts","POST",request),d);
  await agent("/drafts","POST",{...request,content:{text:"異なる"}},409);
  assert.equal(one("SELECT count(*) n FROM drafts").n,1);
  assert.deepEqual(await agent("/drafts/1"),{id:1,status:"pending"});
  await call("/agent/drafts/1","GET",undefined,404,(await issue()).token);
  await call("/drafts/1","POST",{action:"reject",version:1,reason:"内部用"});
  assert.deepEqual(await agent("/drafts/1"),{id:1,status:"rejected"});
  for(const [p,m] of [["/drafts/1","POST"],["/customers/1","DELETE"],["/csv/customers","GET"],["/customers/1","GET"]])
    await agent(p,m,undefined,403);
  await call("/csv/customers","GET",undefined,401,token);
});
test("エージェント入力の検証、空scope・期限・失効、日別上限と翌日",async t=>{
  const {call,db,issue,one}=fixture(t);
  const {id,token}=await issue(90);
  const submit=(data,status)=>call("/agent/drafts","POST",data,status,token);
  for(const patch of [{schema_version:2},{idempotency_key:""},{customer_id:99},{kind:"visit",content:{...visit,course_price:-1}},
    {kind:"visit",content:{...visit,counseling_values:{bad:"不明"}}},{content:{text:"仮".repeat(2001)}}])
    await submit({...request,...patch},400);
  await submit({...request,extra:"x".repeat(65536)},413);
  assert.equal(one("SELECT count(*) n FROM drafts").n,0);
  const search=status=>call("/agent/customers/search","POST",{q:"架空"},status,token);
  for(const [action,n] of [["submit",99],["search",199]]) db.exec(`WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<${n})
    INSERT INTO audit_events(actor_type,actor_ref,action,target_type,result) SELECT 'agent','${id}','${action}','drafts','ok' FROM r`);
  await search(200);await search(429);
  await submit(request,201);await submit(request,200);
  await submit({...request,idempotency_key:"new"},429);
  db.exec("UPDATE audit_events SET occurred_at=datetime('now','-1 day')");
  await search(200);await submit({...request,idempotency_key:"new"},201);
  db.exec("UPDATE agent_tokens SET scope=''");
  await submit(request,403);
  db.exec("UPDATE agent_tokens SET expires_at=datetime('now','-1 day')");
  await submit(request,401);
});
test("オプション依存・即反映、オフ時の発行と失効、再表示",async t=>{
  const {call,issue,flag}=fixture(t);
  const data={text:"特徴：架空",kind:"note",customer_id:1,content:{feature:"架空"}};
  await call("/summary/save","POST",data,201);
  await flag("agent",false);
  const {id,token}=await issue();
  await call("/agent/drafts","POST",request,403,token);
  await flag("agent",true);await flag("drafts",false);
  await call("/agent/drafts","POST",request,403,token);
  await call("/summary/save","POST",data,403);
  await call("/summary/apply","POST",data,201);
  await call("/drafts","GET",undefined,403);
  await flag("drafts",true);
  assert.equal((await call("/drafts")).pending,1);
  await flag("tasks",false);
  await call("/tasks","GET",undefined,403);
  await call("/agent/drafts","POST",request,403,token);
  await call("/drafts","POST",request,403);
  await flag("summary",false);
  await call("/summary/apply","POST",data,403);
  await call("/agent-tokens/"+id,"DELETE",undefined,200,"owner");
});
test("顧客削除受付で消去し、旧バックアップの未紐付け原文も復活させない",async t=>{
  const {call,one}=fixture(t);
  await call("/tasks","POST",{customer_id:1,text:"架空"},201);
  await call("/drafts","POST",{customer_id:1,kind:"note",content:{memo:"架空"}},201);
  const check=await call("/customers/1/delete-preview","POST",{version:1},200,"owner");
  await call("/customers/1","DELETE",check,202,"owner");
  for(const table of ["drafts","tasks"]) assert.equal(one("SELECT count(*) n FROM "+table).n,0);
  const dir=mkdtempSync(tmpdir()+"/phase1-");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=name=>dir+"/"+name;
  writeFileSync(path("key"),randomBytes(32),{mode:0o600});
  const run=(mode,...args)=>JSON.parse(execFileSync(process.execPath,["scripts/recovery.mjs",mode,path("key"),...args]));
  const initial=base+`INSERT INTO agent_tokens(name,token_hash) VALUES('架空',lower(hex(randomblob(32))));
    INSERT INTO drafts(customer_id,kind,source,created_by,content,original) VALUES
      (NULL,'note','manual',1,'{}','{}'),(NULL,'note','manual',1,'{}','{}');
    INSERT INTO tasks(customer_id,content,created_by,source) VALUES(1,'消去',1,'manual'),(NULL,'保持',1,'manual');`;
  for(const name of ["old","new"]) {
    writeFileSync(path(name),initial+(name==="old"?"":`UPDATE drafts SET customer_id=1 WHERE id=1;
      INSERT INTO deletion_jobs(actor_id,customer_id,affected) VALUES(1,1,0);`));
    const latest=run("backup",path(name),path(name+".log"),path(name+".enc"));
    if (name==="new") run("restore",path("old.enc"),path("new.log"),path("out"),latest.journal);
  }
  const restored=new DatabaseSync(path("out"));
  t.after(()=>restored.close());
  for (const table of ["drafts","tasks"]) assert.deepEqual(restored.prepare("SELECT id FROM "+table).all().map(r=>r.id),[2]);
  assert.ok(restored.prepare("SELECT revoked_at FROM agent_tokens").get().revoked_at);
});

test("料金の要確認は部分編集後も保持。確認の監査・原文・承認後の消去",async t=>{
  const {call,one,db}=fixture(t);
  await call("/drafts","POST",{kind:"visit",customer_id:1,content:{...visit,course_price:500,review_fields:["course_price"]}},201);
  await call("/drafts/1","POST",{action:"edit",version:1,content:{memo:"架空"}});
  await call("/drafts/1","POST",{action:"approve",version:2},400);
  await call("/drafts/1","POST",{action:"approve",version:2,content:{review_fields:[]}});
  assert.equal(one("SELECT course_price FROM visits").course_price,500);
  assert.equal(one("SELECT actor_id FROM audit_events WHERE action='confirm'").actor_id,2);
  db.exec("UPDATE drafts SET resolved_at=datetime('now','-90 days')");
  await call("/drafts?count=1");
  assert.deepEqual({...one("SELECT status,original,content FROM drafts")},{status:"approved",original:null,content:null});
});
test("エージェントの並行再送・状態確認時の期限判定、原文に資格情報を残さない",async t=>{
  const {call,issue,raw,db,one}=fixture(t);
  const {token}=await issue();
  const data={...request,kind:"visit",content:{...visit,memo:"[要確認] 仮"}};
  const results=await Promise.all([1,2].map(()=>raw("/agent/drafts","POST",data,token)));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,201]);
  assert.equal(one("SELECT count(*) n FROM drafts").n,1);
  await call("/drafts/1","POST",{...approve,customer_id:1,content:{course_price:2000}},400);
  await call("/agent/drafts","POST",{...request,idempotency_key:"x",content:{text:token}},400,token);
  assert.ok(!db.serialize().includes(token));
  db.exec("UPDATE drafts SET created_at=datetime('now','-120 days')");
  assert.deepEqual(await call("/agent/drafts/1","GET",undefined,200,token),{id:1,status:"expired"});
  assert.equal(one("SELECT content FROM drafts").content,null);
});
test("要約の即反映の並行再送は追記1回。投入者・投入元ごとにキーを分離",async t=>{
  const {call,raw,one}=fixture(t);
  const data={idempotency_key:"fake-1",text:"特徴：架空",kind:"note",content:{feature:"架空"},customer_id:1};
  const pair=await Promise.all([1,2].map(()=>raw("/summary/apply","POST",data)));
  assert.deepEqual(pair.map(r=>r.status).sort(),[200,201]);
  assert.equal(one("SELECT feature FROM customers").feature.split("架空").length,2);
  await call("/summary/apply","POST",{...data,content:{feature:"異なる"}},409);
  await call("/drafts","POST",data,201);
  await call("/summary/save","POST",data,201,"owner");
  assert.equal(one("SELECT count(*) n FROM drafts").n,3);
});
test("0011は既存資格と台帳を保持し、4機能を有効化。旧プレビューも明示的なオフに従う",async t=>{
  const old=new DatabaseSync(":memory:");
  t.after(()=>old.close());
  const files=readdirSync("migrations").sort();
  for(const file of files.slice(0,10)) old.exec(readFileSync("migrations/"+file,"utf8"));
  old.exec("INSERT INTO agent_tokens(name,token_hash) VALUES('旧連携',lower(hex(randomblob(32))));");
  const rows=old.prepare("SELECT name,rootpage FROM sqlite_schema WHERE type='table'").all();
  old.exec(readFileSync("migrations/"+files[10],"utf8"));
  for(const row of rows) assert.equal(old.prepare("SELECT rootpage FROM sqlite_schema WHERE name=?").get(row.name).rootpage,row.rootpage);
  assert.deepEqual({...old.prepare("SELECT scope,expires_at FROM agent_tokens").get()},{scope:"",expires_at:null});
  const {call,flag}=fixture(t);
  const {flags}=await call("/feature-flags");
  for(const key of ["drafts","summary","tasks","agent"]) assert.equal(flags[key],true);
  await flag("drafts",false);
  await call("/customers/1/visits/draft","POST",visit,200);
  await call("/agent-tokens","GET",undefined,403);
});

test("タスク通知は未完了の有無だけを返し、オフのときは拒否する",async t=>{
  const {call,flag}=fixture(t);
  const pending=()=>call("/tasks?count=1");
  assert.deepEqual(await pending(),{pending:false});
  await call("/tasks","POST",{customer_id:1,text:"架空"},201);
  assert.deepEqual(await pending(),{pending:true});
  await call("/tasks/1","POST",{action:"complete",version:1});
  assert.deepEqual(await pending(),{pending:false});
  await call("/tasks","POST",{text:"架空"},201);
  assert.deepEqual(await pending(),{pending:true});
  await flag("tasks",false);
  await call("/tasks?count=1","GET",undefined,403);
});
