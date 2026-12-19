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
function fixture(t,config={}) {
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
      {DB,LINE_WEBHOOK_MASTER,...config,DEV_USER_EMAIL:user && user+"@example.test"});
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
  await flag("line",true);
  await link();
  const {id:visit_id}=await call("/customers/1/visits","POST",{visited_at:"2026-12-01T09:00Z",courses:["架空施術"],memo:"架空の非公開メモ"},201);
  const draft={visit_id,kind:"thanks"};
  const create=(status=201)=>call("/followups","POST",draft,status);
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
    INSERT INTO customer_links(customer_id,source_system,external_id,method,linked_by,line_display_name,line_picture_url)
      VALUES(1,'l-harness','fake-friend','manual',1,'架空表示','https://profile.line-scdn.net/example');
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
  assert.equal(restored.prepare("SELECT line_display_name FROM customer_links").get().line_display_name,"架空表示");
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

import {poll,search} from "../bridge/worker.ts";

const fakeKey=()=>randomBytes(32).toString("hex");
const account="test-shop",friendId="fiction",external_id="lh:"+account+":"+friendId;
const profile={id:friendId,lineAccountId:account,displayName:"架空表示",pictureUrl:"https://profile.line-scdn.net/example"};
const extra={lineUserId:"unused",tags:["unused"],statusMessage:"unused",message:"FAKE-BODY",replyToken:"FAKE-REPLY"};
async function bridgeFixture(t) {
  const state=new DatabaseSync(":memory:");
  t.after(()=>state.close());
  state.exec(readFileSync("bridge/migrations/0001_state.sql","utf8"));
  const config={LINE_BRIDGE_ORIGIN:"https://bridge.invalid",LINE_SEARCH_TOKEN:fakeKey()};
  const f=fixture(t,config);
  await f.flag("line",true);
  await f.flag("followup",true);
  const {id,token}=await f.call("/agent-tokens","POST",{name:"架空",bridge:true,followup:true},201,"owner");
  const env={
    STAFF_KEY:fakeKey(),OWNER_KEY:fakeKey(),FORM_IDS:"form",
    HARNESS_ORIGIN:"https://harness.invalid",PIXEL_ORIGIN:"https://pixel.invalid",
    SEARCH_TOKEN:config.LINE_SEARCH_TOKEN,PIXEL_TOKEN:token,LINE_ACCOUNT_ID:account
  };
  env.STATE={prepare:q=>({bind:(...a)=>{
    const s=state.prepare(q);
    return {first:()=>s.get(...a),all:()=>({results:s.all(...a)}),run:()=>s.run(...a)};
  }})};
  const bookings=[],forms=[],sent=[],calls=[];
  async function send(url,init) {
    const {origin,pathname,searchParams}=new URL(url);
    calls.push({pathname,body:init.body});
    if (origin===env.PIXEL_ORIGIN) {
      return worker.fetch(new Request("http://localhost"+pathname,init),{DB:f.DB});
    }
    assert.equal(origin,env.HARNESS_ORIGIN);
    const key=pathname==="/api/friends"?"STAFF_KEY":"OWNER_KEY";
    assert.equal(init.headers.Authorization,"Bearer "+env[key]);
    if (pathname==="/api/friends/"+friendId+"/messages") {
      assert.equal(init.method,"POST");
      sent.push({...JSON.parse(init.body),key:init.headers["Idempotency-Key"]});
      return Response.json({success:true,data:{messageId:"fake-id"}});
    }
    assert.equal(init.method,"GET");
    if (pathname==="/api/friends") {
      assert.equal(searchParams.get("lineAccountId"),account);
      assert.equal(searchParams.has("search"),false);
      assert.equal(searchParams.get("limit"),"100");
      assert.equal(searchParams.get("offset"),"0");
      return Response.json({success:true,data:{items:[{...profile,lineAccountId:"other"},...Array(24).fill({...profile,...extra})],
        total:25,hasNextPage:false}});
    }
    if (pathname==="/api/booking/admin/requests") {
      assert.equal(searchParams.get("account_id"),account);
      assert.equal(searchParams.get("status"),"all");
      return Response.json({requests:bookings});
    }
    const match=/^\/api\/forms\/([a-z]+)\/submissions$/.exec(pathname);
    assert.ok(match);
    return Response.json({success:true,data:forms.filter(r=>r.formId===match[1])});
  }
  const now=Date.now();
  config.BRIDGE={fetch:(url,init)=>search(new Request(url,init),env,send)};
  return {...f,env,config,state,bookings,forms,sent,calls,id,send,
    tick:(minutes=0,fetch=send)=>poll(env,fetch,now+minutes*60000)};
}

test("LINE検索はサービス経由で次ページも絞り込み、検索語をURLに含めない",async t=>{
  const {call,config,env}=await bridgeFixture(t);
  const offsets=[];
  config.BRIDGE={fetch:(url,init)=>search(new Request(url,init),env)};
  env.HARNESS={fetch:(url,init)=>{
    const params=new URL(url).searchParams;
    assert.deepEqual([...params.keys()].sort(),["limit","lineAccountId","offset"]);
    assert.equal(init.headers.Authorization,"Bearer "+env.STAFF_KEY);
    const offset=Number(params.get("offset"));
    offsets.push(offset);
    const others=Array(100).fill({...profile,displayName:"対象外"});
    const items=offset?[...others.slice(0,25),{...profile,lineAccountId:"other"},profile]:others;
    return Response.json({success:true,data:{items,hasNextPage:!offset}});
  }};
  assert.deepEqual((await call("/line/search","POST",{search:"架空"})).items,[profile]);
  assert.deepEqual(offsets,[0,100]);
});

test("0015は既存の紐付けを保ち、表示名・アイコンは未設定にする",t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const migration=readFileSync("migrations/0015_line_profile.sql","utf8");
  db.exec(base.replace(migration,"") + `INSERT INTO customer_links(customer_id,source_system,external_id,method,linked_by)
    VALUES(1,'l-harness','lh:test-shop:fiction','approved',1);`);
  const before=db.prepare("SELECT * FROM customer_links").get();
  db.exec(migration);
  assert.deepEqual({...db.prepare("SELECT * FROM customer_links").get()},{...before,line_display_name:null,line_picture_url:null});
});

test("友だち追加順に全ページを統合し、紐付け済みを除いて50件ずつ返す",async t=>{
  const {call,env,db}=await bridgeFixture(t);
  const offsets=[];
  const rows=Array.from({length:152},(_,index)=>({...profile,...extra,id:`sample-${index}`,
    createdAt:new Date(1700000000000+index*1000).toISOString(),displayName:index===1?"架空対象":"架空",
    pictureUrl:index===150?"https://obs.line-scdn.net/sample":"https://profile.line-scdn.net.invalid/sample"}));
  env.HARNESS={fetch:url=>{
    const offset=Number(new URL(url).searchParams.get("offset"));
    offsets.push(offset);
    return Response.json({success:true,data:{items:rows.slice(offset,offset+100),hasNextPage:offset===0}});
  }};
  await call("/customer_links","POST",{source_system:"l-harness",customer_id:1,external_id:`lh:${account}:sample-151`},201);
  const seen=[];
  let offset=0;
  do {
    const page=await call("/line/search","POST",{offset});
    assert.equal(page.items.length,page.nextOffset===null?1:50);
    seen.push(...page.items);
    offset=page.nextOffset;
  } while (offset!==null);
  assert.deepEqual(seen.map(item=>item.id),rows.slice(0,-1).reverse().map(item=>item.id));
  assert.deepEqual(seen[0],{...profile,id:"sample-150",displayName:"架空",pictureUrl:"https://obs.line-scdn.net/sample"});
  assert.equal(seen[1].pictureUrl,null);
  assert.deepEqual((await call("/line/search","POST",{search:"対象"})).items,[seen.at(-2)]);
  db.exec(`WITH RECURSIVE sequence(id) AS (SELECT 2 UNION ALL SELECT id+1 FROM sequence WHERE id<102)
    INSERT INTO customers(id,name,kana,phone,email,address,memo) SELECT id,'架空','','','','','' FROM sequence;
    INSERT INTO customer_links(customer_id,source_system,external_id,method,linked_by)
      SELECT id,'l-harness','lh:test-shop:sample-'||(152-id),'manual',1 FROM customers WHERE id>1;`);
  offsets.length=0;
  const last=await call("/line/search","POST",{});
  assert.deepEqual(last.items,seen.slice(-50));
  assert.equal(last.nextOffset,null);
  assert.deepEqual(offsets,[0,100]);
});

test("一覧選択は下書き不要。再照合・競合・連携停止・解除・再表示と監査を確認",async t=>{
  const {call,flag,db,one,config,env}=await bridgeFixture(t);
  db.exec("INSERT INTO customers(name,kana,phone,email,address,memo) VALUES('架空二','','','','','')");
  await flag("drafts",false);
  const data={...profile,customer_id:1,search:"架空"};
  const list=()=>call("/line/search","POST",{});
  const details=async()=> (await call("/customer_links?customer_id=1")).items;
  assert.deepEqual((await list()).items,[profile]);
  for (const change of [{displayName:"旧名"},{pictureUrl:null},{lineAccountId:"other"},{id:"missing"}])
    assert.match((await call("/line/link","POST",{...data,...change},409)).error,/再取得/);
  const {id}=await call("/line/link","POST",data,201);
  assert.equal(one("SELECT external_id FROM customer_links").external_id,external_id);
  assert.equal(one("SELECT count(*) n FROM drafts").n,0);
  assert.deepEqual((await list()).items,[]);
  await call("/line/link","POST",{...data,customer_id:2},409,"owner");
  await flag("line",false);
  const [saved]=await details();
  assert.equal(saved.line_display_name,profile.displayName);
  assert.equal(saved.line_picture_url,profile.pictureUrl);
  await call("/line/search","POST",{},403);
  await call("/line/link","POST",data,403);
  await call("/customer_links/"+id,"DELETE",undefined,403);
  await call("/customer_links","POST",{customer_id:2,source_system:"l-harness",external_id:"fake"},403);
  await flag("line",true);
  await call("/customer_links/"+id,"DELETE");
  assert.deepEqual(await details(),[]);
  assert.deepEqual((await list()).items,[profile]);
  for (const action of ["link","unlink"]) {
    const record=one(`SELECT * FROM audit_events WHERE action='${action}' AND result='ok' AND target_type='customer_links'`);
    assert.equal(record.actor_id,2);
    assert.equal(record.customer_id,1);
    assert.ok(record.occurred_at);
  }
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM audit_events").all()),/架空|line-scdn/);
  const owner=await call("/line/link","POST",data,201,"owner");
  await call("/customer_links/"+owner.id,"DELETE",undefined,200,"owner");
  delete config.BRIDGE;
  await call("/line/search","POST",{},404);
  config.BRIDGE={fetch:(url,init)=>search(new Request(url,init),env)};
  await call("/line/search","POST",{},502);
});

test("送信停止時は取得せず、予約とフォームはサービス経由で巡回する",async t=>{
  const {env,tick,calls,send}=await bridgeFixture(t);
  env.DISABLE_SEND="true";
  env.HARNESS={fetch:send};
  env.PIXEL={fetch:send};
  await tick(0,async()=>{throw new Error("Unexpected public request");});
  const paths=calls.map(row=>row.pathname);
  assert.ok(paths.includes("/api/booking/admin/requests"));
  assert.ok(paths.includes("/api/forms/form/submissions"));
  assert.ok(!paths.includes("/api/v1/agent/followups/claim"));
});

test("LINE候補は共有資格必須、4項目・重複排除、従来の提案はスタッフ承認まで未紐付け",async t=>{
  const {call,one,env,config,send,flag}=await bridgeFixture(t);
  const query={search:"架空"};
  const req=new Request(config.LINE_BRIDGE_ORIGIN+"/search",{method:"POST"});
  assert.equal((await search(req,env,send)).status,403);
  assert.equal((await call("/customer_links?customer_id=1")).lineSearch,true);
  const {items}=await call("/line/search","POST",query);
  assert.deepEqual(items,[profile]);
  const proposal={...query,...profile,customer_id:1,idempotency_key:crypto.randomUUID()};
  await call("/line/propose","POST",{...proposal,id:"other"},409);
  const {id}=await call("/line/propose","POST",proposal,201);
  assert.equal(one("SELECT count(*) n FROM customer_links").n,0);
  const d=await call("/drafts/"+id);
  assert.equal(d.original.line_name,profile.displayName);
  await flag("line",false);
  await call("/line/search","POST",query,403);
  await call("/line/propose","POST",proposal,403);
  await call("/drafts/"+id,"POST",{version:1,action:"approve"},403);
  await flag("line",true);
  await call("/drafts/"+id,"POST",{version:1,action:"approve"});
  assert.equal(one("SELECT external_id FROM customer_links").external_id,external_id);
  delete config.LINE_SEARCH_TOKEN;
  assert.ok(!(await call("/customer_links?customer_id=1")).lineSearch);
  await call("/line/search","POST",query,404);
});

const booking={...extra,id:"booking",line_account_id:account,friend_id:friendId,status:"requested",menu_id:"menu",menu_name:"架空施術",
  starts_at:"2099-02-01T09:00:00Z",ends_at:"2099-02-01T10:00:00Z",updated_at:"2026-12-01 00:00:00"};
test("予約と回答は再巡回・受領応答消失でも一件、表示名と回答の振分け、取消と古い更新の抑止",async t=>{
  const {call,bookings,forms,tick,state,calls,db,one,send}=await bridgeFixture(t);
  await call("/customer_links","POST",{source_system:"l-harness",customer_id:1,external_id},201);
  await call("/line","PUT",{mapping:{q:"request"}},200,"owner");
  bookings.push(booking);
  forms.push({...extra,id:"answer",formId:"form",friendName:"架空表示",createdAt:"2026-12-01T00:00:00",friendId,
    data:{q:["架空の希望","選択肢"],reply_token:extra.replyToken,message:extra.message}});
  await tick(0,async(url,init)=>{
    const r=await send(url,init);
    if (/\/(forms|drafts)$/.test(url)) throw new Error("lost");
    return r;
  });
  assert.equal(state.prepare("SELECT sum(pending) n FROM jobs").get().n,2);
  await tick(15);
  await tick(30);
  assert.equal(state.prepare("SELECT sum(pending) n FROM jobs").get().n,0);
  assert.equal(one("SELECT count(*) n FROM reservations WHERE customer_id=1 AND status='pending'").n,1);
  assert.equal(one("SELECT count(*) n FROM drafts WHERE source='form'").n,1);
  const draft=await call("/drafts/"+one("SELECT id FROM drafts WHERE source='form'").id);
  assert.equal(draft.original.friend_name,"架空表示");
  assert.equal(draft.content.counseling_values.request,"架空の希望\n選択肢");
  bookings[0]={...booking,status:"cancelled",updated_at:"2026-12-02T00:00:00.123"};
  await tick(35);
  bookings[0]=booking;
  await tick(40);
  assert.equal(one("SELECT status FROM reservations").status,"cancelled");
  assert.equal(calls.filter(c=>c.pathname.endsWith("/agent/drafts")).length,3);
  assert.equal(calls.filter(c=>c.pathname.endsWith("/submissions")).length,3);
  assert.doesNotMatch(JSON.stringify(calls),/FAKE-BODY|FAKE-REPLY/);
  for (const database of [db,state]) for (const {name} of database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
    const data=JSON.stringify(database.prepare('SELECT * FROM "'+name+'"').all());
    assert.doesNotMatch(data,/FAKE-BODY|FAKE-REPLY/);
    if (database===state) assert.doesNotMatch(data,/架空/);
  }
});

test("未紐付け予約は下書き、LINEオフ・資格失効で外部取得も止める",async t=>{
  const {flag,call,bookings,tick,calls,one,id,env}=await bridgeFixture(t);
  bookings.push(booking);
  await call("/agent/customers/search","POST",{q:"架空"},403,env.PIXEL_TOKEN);
  await flag("line",false);
  await tick();
  assert.ok(calls.every(c=>c.pathname.endsWith("/bridge/status")));
  const n=calls.length;
  await tick(5);
  assert.equal(calls.length,n);
  await flag("line",true);
  await tick(60);
  assert.equal(one("SELECT count(*) n FROM drafts WHERE subtype='reservation' AND status='pending'").n,1);
  await call("/agent-tokens/"+id,"DELETE",undefined,200,"owner");
  calls.length=0;
  await tick(75);
  assert.ok(calls.length && calls.every(c=>c.pathname.endsWith("/bridge/status")));
});

async function thanks(f) {
  await f.call("/customer_links","POST",{source_system:"l-harness",customer_id:1,external_id},201);
  const {id:visit_id}=await f.call("/customers/1/visits","POST",{visited_at:"2026-12-01T09:00Z"},201);
  return (await f.call("/followups","POST",{visit_id,kind:"thanks"},201)).id;
}
test("承認前は送らず、承認後の並行巡回・報告障害・同じclaim応答でも送信は一度",async t=>{
  const f=await bridgeFixture(t);
  const {call,tick,one,state,sent,send}=f;
  const id=await thanks(f);
  await tick();
  assert.equal(sent.length,0);
  await call("/followups","POST",{action:"approve",id});
  let claimed;
  async function lost(url,init) {
    if (url.endsWith("/followups/report")) throw new Error("offline");
    const r=await send(url,init);
    if (url.endsWith("/claim")) claimed=await r.clone().json();
    return r;
  }
  await Promise.all([tick(5,lost),tick(5,lost)]);
  assert.deepEqual(sent,[{messageType:"text",trackLinks:false,key:"pixel-thanks-"+account+"-"+id,content:one("SELECT message FROM followups").message}]);
  assert.equal((await f.settings()).bridge.find(r=>r.job==="thanks").state,"reporting");
  assert.equal(one("SELECT sent_at FROM followups").sent_at,null);
  await tick(20,(url,init)=>url.endsWith("/claim")?Response.json(claimed):send(url,init));
  assert.ok(one("SELECT sent_at FROM followups").sent_at);
  assert.ok(state.prepare("SELECT reported_at FROM deliveries").get().reported_at);
  assert.equal(sent.length,1);
});
test("期限切れは取得せず、取得直後の停止は送信前の再確認で拒否",async t=>{
  const f=await bridgeFixture(t);
  const id=await thanks(f);
  await f.call("/followups","POST",{action:"approve",id});
  f.db.exec("UPDATE followups SET scheduled_at='2020-01-01T00:00:00Z'");
  await f.tick();
  assert.equal(f.one("SELECT claimed_at FROM followups").claimed_at,null);
  f.db.prepare("UPDATE followups SET scheduled_at=?").run(new Date().toISOString());
  await f.tick(5,async(url,init)=>{
    if (url.endsWith("/check")) await f.flag("line",false);
    return f.send(url,init);
  });
  assert.ok(f.one("SELECT claimed_at FROM followups").claimed_at);
  assert.equal(f.sent.length,0);
});
test("取消対象が見つからない場合は間隔を空け、次の予約を取り込む",async t=>{
  const f=await bridgeFixture(t);
  for (let i=0;i<10;i++) f.bookings.push({...booking,id:"past"+i,status:"cancelled"});
  f.bookings.push(booking);
  await f.tick();
  await f.tick(5);
  assert.equal(f.one("SELECT count(*) n FROM drafts WHERE subtype='reservation'").n,1);
  assert.equal(f.state.prepare("SELECT pending FROM jobs WHERE job='reservations'").get().pending,10);
});

test("送信応答が消失した指示は再実行も成功報告もしない",async t=>{
  const f=await bridgeFixture(t);
  const id=await thanks(f);
  await f.call("/followups","POST",{action:"approve",id});
  await f.tick(0,async(url,init)=>{
    const result=await f.send(url,init);
    if (url.endsWith("/messages")) throw new Error("lost");
    return result;
  });
  await f.tick(15);
  assert.equal(f.sent.length,1);
  assert.equal(f.one("SELECT sent_at FROM followups").sent_at,null);
  assert.equal(f.state.prepare("SELECT pending FROM jobs WHERE job='thanks'").get().pending,1);
});

test("予約の更新は日本時間、施術はUTC。欠落・古い版・他アカウントで上書きしない",async t=>{
  const f=await bridgeFixture(t);
  await f.call("/customer_links","POST",{source_system:"l-harness",customer_id:1,external_id},201);
  f.bookings.push(booking);
  await f.tick();
  f.bookings.length=0;
  await f.tick(5);
  assert.equal(f.one("SELECT status FROM reservations").status,"pending");
  f.bookings.push({...booking,status:"confirmed",updated_at:"2026-12-01T00:00:00.001"});
  await f.tick(10);
  f.bookings[0]=booking;
  f.bookings.push({...booking,line_account_id:"other",id:"other"});
  await f.tick(15);
  const items=f.calls.filter(c=>c.pathname.endsWith("/agent/drafts")).map(c=>JSON.parse(c.body));
  assert.deepEqual(items.map(x=>x.source_updated_at),["2026-11-30T15:00:00.000Z","2026-11-30T15:00:00.001Z"]);
  assert.deepEqual(items.map(x=>x.source_status),["pending","confirmed"]);
  assert.notEqual(items[0].idempotency_key,items[1].idempotency_key);
  assert.equal(items[0].content.starts_at,booking.starts_at);
  assert.equal(items[0].content.ends_at,booking.ends_at);
  assert.equal(f.one("SELECT status FROM reservations").status,"pending");
  assert.equal((await f.settings()).bridge.find(r=>r.job==="reservations").pending,1);
});

test("設定フォームだけを個別取得し、同一回答IDはフォーム別に初回だけ取り込む",async t=>{
  const f=await bridgeFixture(t);
  f.env.FORM_IDS="form, second, form";
  for (const formId of ["form","second","other"]) f.forms.push({formId,id:"same",friendId,friendName:null,
    data:{q:["架空A","架空B"]},createdAt:"2026-12-01T00:00:00"});
  await f.tick();
  f.forms[0].data.q="変更後";
  await f.tick(15);
  assert.equal(f.one("SELECT count(*) n FROM drafts WHERE source='form'").n,2);
  assert.equal(f.calls.filter(c=>c.pathname.endsWith("/agent/forms")).length,2);
  assert.equal(f.calls.filter(c=>c.pathname.endsWith("/submissions")).length,4);
  delete f.env.FORM_IDS;
  await f.tick(30);
  assert.equal((await f.settings()).bridge.find(r=>r.job==="forms").state,"disabled");
  assert.equal(f.calls.filter(c=>c.pathname.endsWith("/submissions")).length,4);
});

test("巡回報告はブリッジ資格限定。余分な項目・不正な値・停止中の報告を拒否",async t=>{
  const f=await bridgeFixture(t);
  const report={job:"forms",pending:4,state:"retry"};
  const post=(data,code,token=f.env.PIXEL_TOKEN)=>f.call("/agent/bridge/report","POST",data,code,token);
  await post(report,403,(await f.issue()).token);
  for (const edit of [{pending:-1},{pending:0.5},{state:"架空"},{job:"other"},{message:"架空"}])
    await post({...report,...edit},400);
  await post(report,200);
  f.db.exec("UPDATE line_bridge_status SET reported_at=datetime('now','-21 minutes')");
  assert.equal((await f.settings()).bridge[0].stale,1);
  await f.flag("line",false);
  await post({...report,pending:0},403);
  assert.equal((await f.settings()).bridge[0].pending,4);
});

for (const problem of ["不正な宛先","取得応答消失","成功番号なし","不正な指示番号"]) {
  test(problem+"は照合待ちのまま残し、自動再送しない",async t=>{
    const f=await bridgeFixture(t);
    const id=await thanks(f);
    await f.call("/followups","POST",{action:"approve",id});
    await f.tick(0,async(url,init)=>{
      const r=await f.send(url,init);
      if (url.endsWith("/claim")) {
        if (problem==="取得応答消失") throw new Error("lost");
        const {items}=await r.json();
        if (problem==="不正な宛先") items[id].external_id="lh:other:fiction";
        if (problem==="不正な指示番号") return Response.json({items:{bad:items[id]}});
        return Response.json({items});
      }
      if (url.endsWith("/messages")) return Response.json({success:true,data:{}});
      return r;
    });
    await f.tick(15);
    const report=(await f.settings()).bridge.find(r=>r.job==="thanks");
    assert.equal(report.state,"stopped");
    assert.equal(report.pending,1);
    assert.equal(f.sent.length,problem==="成功番号なし"?1:0);
    assert.equal(f.one("SELECT sent_at FROM followups").sent_at,null);
    for (const c of f.calls.filter(c=>c.pathname.endsWith("/bridge/report")))
      assert.deepEqual(Object.keys(JSON.parse(c.body)).sort(),["job","pending","state"]);
  });
}

test("巡回報告の障害は送信を巻き戻さず、次回の集計で復旧する",async t=>{
  const f=await bridgeFixture(t);
  const id=await thanks(f);
  await f.call("/followups","POST",{action:"approve",id});
  await f.tick(0,(url,init)=>{
    if (url.endsWith("/bridge/report")) throw new Error("offline");
    return f.send(url,init);
  });
  assert.deepEqual((await f.settings()).bridge,[]);
  assert.ok(f.one("SELECT sent_at FROM followups").sent_at);
  await f.tick(15);
  assert.equal(f.sent.length,1);
  const {bridge}=await f.settings();
  assert.equal(bridge.length,3);
  assert.ok(bridge.every(r=>r.pending===0 && r.state==="ok" && !r.stale));
});
