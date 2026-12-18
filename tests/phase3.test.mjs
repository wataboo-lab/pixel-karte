import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readdirSync,readFileSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
import {randomBytes,createHmac} from "node:crypto";
import worker from "../src/index.ts";

const base=readdirSync("migrations").sort().map(f=>readFileSync("migrations/"+f,"utf8")).join("\n")+
  readFileSync("tests/staff.sql","utf8")+`
  UPDATE store_identity SET id='test';
  INSERT INTO customers(name,kana,phone,email,address,memo) VALUES('架空一','カクウ','000-1234','','','以前');`;
function fixture(t) {
  const LINE_WEBHOOK_MASTER=randomBytes(32).toString("hex");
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
      {DB,LINE_WEBHOOK_MASTER,DEV_USER_EMAIL:user && user+"@example.test"});
  };
  async function call(path,method,data,expected=200,user) {
    const r=await raw(path,method,data,user);
    assert.equal(r.status,expected,path);
    return r.json();
  }
  const issue=(expires_days=30)=>call("/agent-tokens","POST",{name:"架空連携",expires_days},201,"owner");
  const flag=(key,enabled)=>call("/feature-flags","PUT",{key,enabled},200,"owner");
  const one=q=>db.prepare(q).get();
  const settings=()=>call("/line","GET",undefined,200,"owner");
  const rotate=async()=> (await call("/line/key","POST",{},201,"owner")).key;
  const hook=async(key,event,expected=204,modify=x=>x)=>{
    const raw=JSON.stringify(event,null,2);
    const signature=createHmac("sha256",key).update(raw).digest("hex");
    const res=await worker.fetch(new Request("http://localhost/api/v1/webhooks/l-harness",{
      method:"POST",headers:{"X-Webhook-Signature":signature},body:modify(raw)
    }),{DB,LINE_WEBHOOK_MASTER});
    assert.equal(res.status,expected);
    if (expected===403) assert.equal(await res.text(),"");
  };
  const link=()=>call("/customer_links","POST",{source_system:"l-harness",external_id:"fake-friend",customer_id:1},201);
  return {DB,db,call,flag,one,settings,rotate,hook,issue,link};
}
const event={event_type:"friend_add",friend_id:"fake-friend",occurred_at:"2026-12-01T00:00:00Z"};
const message={...event,event_type:"message_received",message:{type:"text",text:"FAKE-BODY"},reply_token:"FAKE-REPLY"};
test("初期オフ・オーナー限定、一回発行と交換、改ざん、64KiB、失敗IP制限",async t=>{
  const {call,flag,rotate,hook,one,settings,db}=fixture(t);
  await call("/line","GET",undefined,403);
  await call("/line/key","POST",{},403,"owner");
  await hook(randomBytes(32),event,404);
  assert.equal(one("SELECT sum(enabled) n FROM feature_flags WHERE key IN ('line','followup')").n,0);
  await flag("line",true);
  await call("/line/key","POST",{},403);
  const old=await rotate(),key=await rotate();
  assert.ok(old!==key && key.length===64);
  assert.ok(!JSON.stringify(await settings()).includes(key));
  for (const table of ["audit_events","webhook_generation","line_settings"])
    assert.ok(!JSON.stringify(db.prepare("SELECT * FROM "+table).all()).includes(key));
  await hook(old,event,403);
  await hook(key,event,403,x=>x+" ");
  await hook(key,event,413,x=>x+" ".repeat(65536));
  for(let i=0;i<3;i++) await hook(old,event,403);
  await hook(key,event,403);
  assert.equal(one("SELECT count(*) n FROM webhook_events").n,0);
  db.exec("UPDATE login_attempts SET until_at=0");
  await hook(key,event);
  await flag("line",false);
  await hook(key,message,404);
  await call("/drafts/1","GET",undefined,403);
});
test("見込み客の紐付け承認、連投集約、タグ、本文非保存、90日集計",async t=>{
  const {call,flag,rotate,hook,one,settings,db,DB}=fixture(t);
  await flag("line",true);
  const key=await rotate();
  await hook(key,{...event,event_type:"other"});
  await Promise.all([hook(key,event),hook(key,event)]);
  await hook(key,message);
  assert.equal((await settings()).pending,2);
  assert.equal((await call("/drafts")).items.length,1);
  const d=await call("/drafts/1");
  assert.equal(d.suffix,"iend");
  assert.ok(!JSON.stringify(d).includes(event.friend_id));
  assert.equal(one("SELECT count(*) n FROM customer_links").n,0);
  await call("/drafts/1","POST",{action:"approve",customer_id:1,version:d.version});
  assert.equal((await settings()).pending,0);
  await hook(key,{...event,event_id:"linked"});
  await hook(key,{...message,event_id:"a"});
  await hook(key,{...message,event_id:"b",occurred_at:"2026-12-02T00:00:00Z"});
  await hook(key,{...message,event_id:"b",occurred_at:"2026-12-03T00:00:00Z"});
  await hook(key,{...event,event_type:"tag_change",tag_name:"例".repeat(110)});
  assert.equal(one("SELECT count(*) n FROM drafts WHERE kind='task'").n,1);
  assert.match(one("SELECT line_at FROM drafts WHERE kind='task'").line_at,/12-02/);
  assert.equal(JSON.parse(one("SELECT content FROM drafts WHERE line_group LIKE 'tag:%'").content).memo.split("例").length,101);
  assert.equal(one("SELECT count(*) n FROM audit_events WHERE actor_type='webhook'").n,6);
  for(const table of ["webhook_events","drafts","audit_events"])
    assert.ok(!/FAKE-BODY|FAKE-REPLY/.test(JSON.stringify(db.prepare("SELECT * FROM "+table).all())));
  db.exec("UPDATE webhook_events SET received_at=datetime('now','-91 days')");
  await worker.scheduled({},{DB});
  assert.equal(one("SELECT count(*) n FROM webhook_events").n,0);
  assert.equal(one("SELECT sum(total) n FROM webhook_totals").n,7);
});
test("フォーム対応表・未紐付け・トークン交換時の冪等性と予約受付",async t=>{
  const {call,flag,issue,settings,link}=fixture(t);
  const input={schema_version:1,form_id:"form",response_id:"a",friend_id:event.friend_id,answers:{a:"架空の希望",b:"架空の補足"}};
  const {token}=await issue();
  const post=(data,status=201,auth=token)=>call("/agent/forms","POST",data,status,auth);
  await post(input,403);
  await flag("line",true);
  await call("/line","PUT",{mapping:{a:"request"}},200,"owner");
  const {id}=await post(input);
  assert.equal((await post(input,200,(await issue()).token)).id,id);
  await post({...input,answers:{a:"変更"}},409);
  const draft=await call("/drafts/"+id);
  assert.equal(draft.customer_id,null);
  assert.deepEqual(draft.content.counseling_values,{request:input.answers.a});
  assert.equal(draft.content.memo,"b："+input.answers.b);
  await call("/drafts/"+id,"POST",{version:1,action:"approve",content:{review_fields:[]}},400);
  await call("/drafts/"+id,"POST",{version:1,action:"approve",customer_id:1,content:{review_fields:[]}});
  await link();
  const next=await post({...input,response_id:"b"});
  assert.equal((await call("/drafts/"+next.id)).customer_id,1);
  assert.ok((await settings()).last_received);
  const booking={schema_version:1,kind:"reservation",idempotency_key:"booking1",content:{source_system:"l-harness",
    external_id:"fake-booking",customer_external_id:event.friend_id,starts_at:"2099-01-01T00:00Z",ends_at:"2099-01-01T01:00Z"}};
  await call("/agent/drafts","POST",booking,201,token);
  await flag("line",false);
  await call("/agent/drafts","POST",booking,403,token);
});
test("フォローは明示作成・承認・限定取得・一度だけの報告、未報告の再配布なし",async t=>{
  const {call,flag,issue,settings,link,one}=fixture(t);
  await link();
  const {id:visit_id}=await call("/customers/1/visits","POST",{visited_at:"2026-12-01T09:00Z",courses:["架空施術"],memo:"架空の非公開メモ"},201);
  const draft={visit_id,kind:"thanks"};
  const create=(status=201)=>call("/followups","POST",draft,status);
  await flag("line",true);
  await create(403);
  await flag("followup",true);
  assert.equal((await call("/followups?visit_id="+visit_id)).items.length,0);
  const {templates}=await settings();
  await call("/line","PUT",{mapping:{},templates:{...templates,thanks:"{カルテ本文}"}},400,"owner");
  await call("/line","PUT",{mapping:{},care:{"架空施術":"架空の案内"},templates:{...templates,thanks:"{顧客名} {施術名}"}},200,"owner");
  const {id}=await create();
  await create(409);
  const {token}=await call("/agent-tokens","POST",{name:"架空送信",followup:true},201,"owner");
  const claim=(status=200,auth=token,kind="thanks")=>call("/agent/followups/claim","POST",{kind},status,auth);
  await claim(403,(await issue()).token);
  assert.deepEqual((await claim()).items,{});
  await call("/followups","POST",{action:"approve",id});
  assert.equal((await settings()).unsent,1);
  const results=await Promise.all([claim(),claim()]);
  const items=results.flatMap(r=>Object.values(r.items));
  assert.equal(items.length,1);
  assert.deepEqual(Object.keys(items[0]).sort(),["external_id","message","scheduled_at"]);
  assert.equal(items[0].message,"架空一 架空施術\n架空施術：架空の案内");
  assert.equal(items[0].external_id,event.friend_id);
  assert.deepEqual((await claim()).items,{});
  assert.equal((await settings()).unsent,1);
  for(let i=0;i<2;i++) await call("/agent/followups/report","POST",{id,sent:true},200,token);
  assert.equal((await settings()).sent,1);
  assert.equal((await settings()).unsent,0);
  const reminder=await call("/followups","POST",{visit_id,kind:"reminder",next_date:"2099-01-01",time:"11:00"},201);
  await call("/followups","POST",{action:"approve",id:reminder.id});
  assert.equal((await claim(200,token,"reminder")).items[reminder.id].scheduled_at,"2099-01-01T02:00:00.000Z");
  await flag("line",false);
  await claim(403);
  assert.equal(one("SELECT count(*) n FROM followups").n,2);
});

test("復旧時は署名鍵を再発行し、古い世代の取得済み指示と消去済み通知を戻さない",t=>{
  const dir=mkdtempSync(tmpdir()+"/phase3-");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=name=>dir+"/"+name;
  writeFileSync(path("key"),randomBytes(32),{mode:0o600});
  const run=(mode,...args)=>JSON.parse(execFileSync(process.execPath,["scripts/recovery.mjs",mode,path("key"),...args]));
  const initial=base+`UPDATE feature_flags SET enabled=1;
    INSERT INTO webhook_generation VALUES(1,'public-generation',1);
    INSERT INTO webhook_events(event_key,event_type,friend_id,occurred_at) VALUES('sample','friend_add','fake-friend',CURRENT_TIMESTAMP);
    INSERT INTO visits(customer_id,visited_at,course,memo) VALUES(1,CURRENT_TIMESTAMP,'架空','');
    INSERT INTO customer_links(customer_id,source_system,external_id,method,linked_by) VALUES(1,'l-harness','fake-friend','manual',1);
    INSERT INTO followups(visit_id,link_id,kind,message,scheduled_at,created_by,approved_by) VALUES(1,1,'thanks','架空',CURRENT_TIMESTAMP,1,1);`;
  for (const name of ["old","new"]) {
    writeFileSync(path(name),initial+(name==="old"?"":"UPDATE followups SET claimed_at=CURRENT_TIMESTAMP;DELETE FROM webhook_events;"));
    const latest=run("backup",path(name),path(name+".log"),path(name+".enc"));
    if (name==="new") run("restore",path("old.enc"),path("new.log"),path("out"),latest.journal);
  }
  const restored=new DatabaseSync(path("out"));
  t.after(()=>restored.close());
  for (const table of ["webhook_generation","webhook_events"])
    assert.equal(restored.prepare("SELECT count(*) n FROM "+table).get().n,0);
  assert.ok(restored.prepare("SELECT claimed_at FROM followups").get().claimed_at);
  assert.equal(restored.prepare("SELECT sum(enabled) n FROM feature_flags WHERE key IN ('line','followup')").get().n,0);
  assert.equal(restored.prepare("SELECT count(*) n FROM followup_templates").get().n,2);
});

test("紐付け解除時の宛先変更を拒否し、来店削除受付でフォローを消去",async t=>{
  const {call,flag,link,one,db}=fixture(t);
  await flag("line",true);
  await flag("followup",true);
  await link();
  const {id:visit_id}=await call("/customers/1/visits","POST",{visited_at:"2026-12-01T09:00Z"},201);
  const {id}=await call("/followups","POST",{visit_id,kind:"thanks"},201);
  await call("/customer_links/1","DELETE");
  await link();
  await call("/followups","POST",{action:"approve",id},409);
  db.exec("INSERT INTO deletion_jobs(actor_id,customer_id,visit_id,affected) VALUES(1,1,1,1)");
  assert.equal(one("SELECT count(*) n FROM followups").n,0);
});

test("未紐付けのタグ通知は既存の見込み客にだけ添え、テキスト以外は無視する",async t=>{
  const {flag,rotate,hook,call,one}=fixture(t);
  await flag("line",true);
  const key=await rotate();
  const tag={...event,event_type:"tag_change",tag_name:"架空"};
  await hook(key,tag);
  await hook(key,{...message,message:{type:"image"}});
  assert.equal(one("SELECT count(*) n FROM drafts").n,0);
  await hook(key,event);
  await hook(key,{...tag,event_id:"second"});
  const prospect=await call("/drafts/1");
  assert.ok(prospect.tagged_at && prospect.added_at);
  assert.equal(one("SELECT count(*) n FROM drafts").n,1);
  assert.equal(one("SELECT count(*) n FROM audit_events WHERE actor_type='webhook'").n,3);
});

test("表示名はfriendNameや入れ子でも拾い、項目名は入れ子まで記録する",async t=>{
  const {flag,rotate,hook,call,one,db}=fixture(t);
  await flag("line",true);
  const key=await rotate();
  await hook(key,{event_type:"message.received",data:{friendId:"fake-friend",friendName:"架空花子",
    message:{type:"text",text:"FAKE-BODY"},profile:{pictureUrl:"https://example.test/x.png"}}});
  const d=await call("/drafts/1");
  assert.equal(d.content.display_name,"架空花子");
  assert.ok(d.content.payload_keys.includes("data.profile.pictureUrl"));
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM drafts").all()).includes("FAKE-BODY"));
  await hook(key,{event_type:"message.received",event_id:"nested",data:{friendId:"other-friend",
    friend:{displayName:"架空次郎"},message:{type:"text",text:"FAKE-BODY"}}});
  assert.equal(JSON.parse(one("SELECT content FROM drafts WHERE id=2").content).display_name,"架空次郎");
});
