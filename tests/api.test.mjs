import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import worker from "../src/index.ts";

// D1の使用部分だけをメモリ上のSQLiteに接続する。外部通信・永続化なし。
function fixture(latest=true,IMAGES) {
  const db = new DatabaseSync(":memory:");
  for (const path of ["migrations/0001_initial.sql","migrations/0002_stage1.sql", ...(latest ? ["migrations/0003_fields.sql","migrations/0004_images.sql"] : []),"migrations/0005_password.sql","migrations/0006_shop_name.sql","migrations/0009_phase0b.sql","tests/staff.sql"]) db.exec(readFileSync(path,"utf8"));
  const DB = {
    prepare(sql) {
      const statement = db.prepare(sql);
      return { bind: (...args) => ({
        first: () => statement.get(...args),
        all: () => ({ results: statement.all(...args) }),
        run: () => statement.run(...args)
      }) };
    },
    batch(statements) {
      db.exec("BEGIN");
      try {
        const result = statements.map(s => s.all());
        db.exec("COMMIT");
        return result;
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    }
  };
  async function request(user,path,method="GET",data,status=200,origin="http://localhost") {
    const req = new Request("http://localhost/api/v1"+path,{
      method, headers:{"X-Karte":"1",Origin:origin,"Content-Type":"application/json",
        "Cf-Access-Authenticated-User-Email":"owner@example.test"},body:JSON.stringify(data)
    });
    const res = await worker.fetch(req,{DB,IMAGES,DEV_USER_EMAIL:user && user+"@example.test"});
    assert.equal(res.headers.get("cache-control"),"private, no-store");
    const result = await res.json();
    assert.equal(res.status,status,JSON.stringify(result));
    return result;
  }
  return { db, DB, request };
}

test("未認証・無効・未登録・別Originを拒否",async()=>{
  const { request } = fixture();
  for (const user of ["","inactive","unknown"])
    await request(user,"/me","GET",undefined,user ? 403 : 401);
  await request("owner","/customers","POST",{name:"架空"},403,"https://example.test");
});

test("署名、店舗の宛先、期限、メールを照合",async t=>{
  const {DB,db} = fixture();
  db.exec("UPDATE staff SET issuer='https://salon-test.cloudflareaccess.com',subject='test' WHERE role='staff' AND active=1");
  const {publicKey,privateKey} = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  t.mock.method(globalThis,"fetch",async()=>Response.json({keys:[{...jwk,kid:"test"}]}));
  const issuer = "https://salon-test.cloudflareaccess.com";
  const env = {DB,ACCESS_ISSUER:issuer,ACCESS_AUD:"salon",DEV_USER_EMAIL:"owner@example.test"};
  for (const [aud,email,expiry,status] of [
    ["salon","staff","5m",200],["other","staff","5m",401],
    ["salon","owner","5m",401],["salon","staff",1,401]
  ]) {
    const token = await new SignJWT({email:"staff@example.test"}).setIssuer(issuer).setAudience(aud)
      .setSubject("test").setExpirationTime(expiry).setProtectedHeader({alg:"RS256",kid:"test"}).sign(privateKey);
    const res = await worker.fetch(new Request("https://salon.example.test/api/v1/me",{headers:{
      "Cf-Access-Jwt-Assertion":token,"Cf-Access-Authenticated-User-Email":email+"@example.test"
    }}),env);
    assert.equal(res.status,status);
  }
});

test("共有、かな検索、採番、ページング、競合、来店、削除、監査",async()=>{
  const {db,request:r} = fixture();
  const base = "/customers";
  const data = {name:"架空 花子",kana:"ｶｸｳ ﾊﾅｺ",memo:"架空の本文"};
  const rows = await Promise.all(Array.from({length:21},()=>r("staff",base,"POST",data,201)));
  assert.equal(new Set(rows.map(x=>x.id)).size,21);
  assert.equal((await r("owner",base+"/search","POST",{q:"かくう"})).items.length,20);
  assert.equal((await r("staff",base+"?page=2")).items.length,1);
  const path = base+"/"+rows[0].id;
  const c = await r("owner",path);
  const updated = await r("staff",path,"PUT",{...c,name:"架空 更新"});
  await r("owner",path,"PUT",c,409);
  const visits = path+"/visits";
  const v = {visited_at:"2026-01-01T12:00:00+09:00",course:"架空コース"};
  await r("staff",visits+"/draft","POST",v);
  assert.equal((await r("staff",visits)).items.length,0);
  await r("staff",visits,"POST",{...v,visited_at:"2026-02-30T12:00:00Z"},400);
  const visit = await r("staff",visits,"POST",v,201);
  const item = visits+"/"+visit.id;
  assert.equal((await r("owner",item)).visited_at,"2026-01-01T03:00:00.000Z");
  const edited = await r("staff",item,"PUT",{...visit,memo:"架空の本文"});
  await r("staff",item,"DELETE",edited,403);
  await r("staff",path,"DELETE",updated,403);
  async function remove(target,record,count) {
    const check = await r("owner",target+"/delete-preview","POST",record);
    assert.equal(check.affected,count);
    const job = await r("owner",target,"DELETE",check,202);
    await r("owner",target,"GET",undefined,404);
    await r("owner","/deletions/"+job.id+"/finish","POST",{});
  }
  await remove(item,edited,1);
  await r("owner",item,"GET",undefined,404);
  await r("owner",visits,"POST",v,201);
  await remove(path,updated,1);
  assert.equal(db.prepare("SELECT count(*) n FROM visits").get().n,0);
  const logs = db.prepare("SELECT * FROM audit_events").all();
  assert.equal(logs.filter(x=>x.result==="denied").length,2);
  assert.ok(logs.some(x=>x.result==="conflict"));
  assert.ok(logs.some(x=>x.target_type==="visits" && x.action==="create" && x.target_id===visit.id));
  assert.doesNotMatch(JSON.stringify(logs),/架空|example.test/);
});

test("未登録・無効のスタッフには同じ案内とログアウトだけを表示する",async()=>{
  const {DB}=fixture();
  let first;
  for (const user of ["unknown","inactive"]) {
    for (const path of ["/","/index.html"]) {
      const res=await worker.fetch(new Request("http://localhost"+path),{DB,DEV_USER_EMAIL:user+"@example.test"});
      assert.equal(res.status,403);
      assert.match(res.headers.get("content-type"),/^text\/html/);
      const html=await res.text();
      assert.match(html,/店長に登録を依頼してください/);
      assert.match(html,/<a href="\/cdn-cgi\/access\/logout">ログアウト<\/a>/);
      assert.doesNotMatch(html,/@|スタッフ一覧|<script/);
      first ??= html;
      assert.equal(html,first);
    }
  }
});

test("静的ファイルもWorkerを先に通しログイン画面と業務用の配信を分ける",async()=>{
  assert.match(readFileSync("wrangler.toml","utf8"),/^run_worker_first = true$/m);
  const {DB,db}=fixture();
  for (const path of ["/","/app.js","/style.css"]) {
    const file=readFileSync("public"+(path==="/" ? "/index.html" : path),"utf8");
    for (const [user,status] of [["",401],["inactive",403],["staff",200]]) {
      let calls=0;
      const res=await worker.fetch(new Request("http://localhost"+path),{DB,
        DEV_USER_EMAIL:user && user+"@example.test",ASSETS:{fetch(){calls++;return new Response(file);}}});
      if (!user && path==="/") { assert.equal(res.status,200); assert.match(await res.text(),/スタッフID/); assert.equal(calls,0); continue; }
      assert.equal(res.status,status);
      assert.equal(calls,Number(status===200));
      assert.equal(res.headers.get("cache-control"),"private, no-store");
      if (calls) assert.equal(await res.text(),file);
    }
  }
  assert.equal(db.prepare("SELECT count(*) n FROM access_events").get().n,3);
});

test("オーナーだけが主体を承認・変更・無効化できる",async()=>{
  const {db,request:r}=fixture();
  const data={login_id:"new",password:"test-password",role:"staff",active:true,email:"new@example.test",subject:"other",display_name:"架空"};
  await r("staff","/staff","POST",data,403);
  const {id}=await r("owner","/staff","POST",data);
  await r("new","/me","GET",undefined,403);
  const updated={...data,id,subject:data.email,role:"owner"};
  await r("owner","/staff","POST",updated);
  assert.equal((await r("new","/me")).role,"owner");
  await r("new","/staff","POST",updated,403);
  await r("owner","/staff","POST",{...updated,active:false});
  await r("new","/me","GET",undefined,403);
  const logs=db.prepare("SELECT * FROM audit_events WHERE target_type='staff'").all();
  assert.equal(logs.filter(x=>x.target_id===id).length,3);
  assert.doesNotMatch(JSON.stringify(logs),/架空|example.test/);
});

test("来店追加・編集で削除中断、非表示、消去失敗・再試行、親ID",async()=>{
  const {db,request:r}=fixture();
  const c=await r("staff","/customers","POST",{name:"架空"},201);
  const p="/customers/"+c.id, v=p+"/visits";
  const preview=()=>r("owner",p+"/delete-preview","POST",c);
  await r("owner",p,"DELETE",c,400);
  let check=await preview();
  const data={visited_at:"2026-01-01T00:00:01.234Z",course:"架空"};
  await r("staff",v+"/draft","POST",data);
  await r("staff",v);
  const entry=await r("staff",v,"POST",data,201);
  await r("owner",p,"DELETE",check,409);
  check=await preview();
  await r("staff",v+"/"+entry.id,"PUT",{...entry,memo:"架空"});
  await r("owner",p,"DELETE",check,409);
  check=await preview();
  const job=await r("owner",p,"DELETE",check,202);
  await r("owner",p,"DELETE",check,409);
  await r("staff",p,"PUT",c,409);
  await r("staff",v,"POST",data,404);
  await r("staff",v+"/"+entry.id,"GET",undefined,404);
  assert.deepEqual((await r("staff","/customers")).items,[]);
  const finish="/deletions/"+job.id+"/finish";
  await r("staff",finish,"POST",{},403);
  db.exec("CREATE TRIGGER fault BEFORE DELETE ON customers BEGIN SELECT RAISE(ABORT,'fault'); END");
  await r("owner",finish,"POST",{},500);
  assert.equal(db.prepare("SELECT count(*) n FROM visits").get().n,1);
  assert.equal((await r("owner","/deletions")).length,1);
  db.exec("DROP TRIGGER fault");
  await r("owner",finish,"POST",{});
  assert.deepEqual(await r("owner","/deletions"),[]);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE target_type='visits' AND action IN ('list','draft') AND customer_id=? AND target_id IS NULL").get(c.id).n,2);
  assert.ok(db.prepare("SELECT 1 FROM audit_events WHERE result='failed' AND target_type='deletion_jobs'").get());
});

test("署名済みの同一JWTでプレビューと削除ができ、別の主体は拒否する",async t=>{
  const {DB,db,request:r}=fixture();
  const c=await r("owner","/customers","POST",{name:"架空"},201);
  const issuer="https://delete-test.cloudflareaccess.com", email="owner@example.test";
  db.prepare("UPDATE staff SET issuer=?,subject='first' WHERE id=1").run(issuer);
  const {publicKey,privateKey}=await generateKeyPair("RS256");
  const jwk=await exportJWK(publicKey);
  const requests=[];
  t.mock.method(globalThis,"fetch",async url=>{
    requests.push(String(url));
    return Response.json({keys:[{...jwk,kid:"demo"}]});
  });
  const sign=subject=>new SignJWT({email}).setIssuer(issuer).setAudience("demo")
    .setSubject(subject).setExpirationTime("5m")
    .setProtectedHeader({alg:"RS256",kid:"demo"}).sign(privateKey);
  async function send(jwt,method,path,data,status) {
    const origin="https://demo.example.test";
    const res=await worker.fetch(new Request(origin+"/api/v1"+path,{method,headers:{
      "X-Karte":"1",Origin:origin,"Content-Type":"application/json","Cf-Access-Jwt-Assertion":jwt,
      "Cf-Access-Authenticated-User-Email":email},body:JSON.stringify(data)}),
      {DB,ACCESS_ISSUER:issuer,ACCESS_AUD:"demo"});
    assert.equal(res.status,status);
    return res.json();
  }
  const jwt=await sign("first");
  const check=await send(jwt,"POST","/customers/1/delete-preview",c,200);
  await send(await sign("reassigned"),"DELETE","/customers/1",check,403);
  await send(jwt,"DELETE","/customers/1",check,202);
  await send(jwt,"DELETE","/customers/1",check,409);
  assert.deepEqual(requests,[issuer+"/cdn-cgi/access/certs"]);
  const logs=db.prepare("SELECT action,result FROM audit_events WHERE action IN ('delete_preview','delete') ORDER BY id").all();
  assert.deepEqual(logs.map(x=>[x.action,x.result]),[["delete_preview","ok"],["delete","ok"],["delete","conflict"]]);
});

test("削除確認はオーナー本人に限定し、版や件数が違えば拒否する",async()=>{
  const {db,request:r}=fixture();
  await r("owner","/staff","POST",{login_id:"other",password:"test-password",role:"owner",active:true,email:"other@example.test",
    subject:"other@example.test",display_name:"架空"});
  const c=await r("owner","/customers","POST",{name:"架空"},201);
  const path="/customers/1";
  const preview=()=>r("owner",path+"/delete-preview","POST",c);
  await r("staff",path+"/delete-preview","POST",c,403);
  const check=await preview();
  await r("other",path,"DELETE",check,409);
  await r("staff",path,"DELETE",check,403);
  db.exec("UPDATE deletion_checks SET affected=affected+1");
  await r("owner",path,"DELETE",check,409);
  const stale=await preview();
  await r("staff",path,"PUT",{...c,name:"架空変更"});
  await r("owner",path,"DELETE",stale,409);
  assert.deepEqual(await r("owner","/deletions"),[]);
});

test("Content-Lengthとストリームの実バイト数を制限",async()=>{
  const {DB,request:r}=fixture();
  await r("staff","/customers","POST",{name:"あ".repeat(14000)},413);
  for (const length of ["40001","1"]) {
    const req=new Request("http://localhost/api/v1/customers",{method:"POST",duplex:"half",
      headers:{"X-Karte":"1",Origin:"http://localhost","Content-Type":"application/json","Content-Length":length},
      body:new ReadableStream({start(ctrl){ctrl.enqueue(new Uint8Array(40000));ctrl.enqueue(new Uint8Array(1));ctrl.close();}})});
    assert.equal((await worker.fetch(req,{DB,DEV_USER_EMAIL:"staff@example.test"})).status,413);
    if (length==="40001") assert.equal(req.bodyUsed,false);
  }
});

test("かな前方一致は索引を使用し部分一致も選べる",async()=>{
  const {request:r,db}=fixture();
  for (const kana of ["アカ","カイ","カア"]) await r("staff","/customers","POST",{name:"架空",kana},201);
  const search=mode=>r("staff","/customers/search","POST",{q:"か",mode});
  assert.deepEqual((await search("kana")).items.map(x=>x.kana),["カア","カイ"]);
  assert.equal((await search("all")).items.length,3);
  const plan=db.prepare("EXPLAIN QUERY PLAN SELECT id,name,kana,phone FROM visible_customers WHERE kana>=? AND kana<? ORDER BY kana,id LIMIT 21").all("カ","キ");
  assert.match(JSON.stringify(plan),/SEARCH c USING INDEX customers_kana/);
});

test("個別来店の削除は兄弟を残し、期限切れや別対象の確認を拒否する",async()=>{
  const {db,request:r}=fixture();
  await r("owner","/customers","POST",{name:"架空"},201);
  const path="/customers/1/visits";
  const data={visited_at:"2026-01-01T00:00:00Z",course:"架空"};
  const first=await r("staff",path,"POST",data,201);
  const second=await r("staff",path,"POST",data,201);
  const preview=()=>r("owner",path+"/1/delete-preview","POST",first);
  const expired=await preview();
  db.exec("UPDATE deletion_checks SET started=unixepoch()-301");
  await r("owner",path+"/1","DELETE",expired,409);
  await r("owner",path+"/2","DELETE",await preview(),409);
  const job=await r("owner",path+"/1","DELETE",await preview(),202);
  await r("staff",path+"/1","PUT",first,409);
  assert.deepEqual((await r("staff",path)).items.map(x=>x.id),[second.id]);
  await r("owner","/deletions/"+job.id+"/finish","POST",{});
  assert.equal((await r("staff",path+"/2")).id,second.id);
  assert.equal(db.prepare("SELECT count(*) n FROM visits").get().n,1);
});

test("旧DBへの追加移行と顧客項目、旧コード・アレルギー検索",async()=>{
  const {db,request:r}=fixture(false);
  db.exec(`INSERT INTO customers(name,kana,phone,email,address,memo) VALUES('架空','','','','','');
    INSERT INTO visits(customer_id,visited_at,course,memo) VALUES(1,'2026-01-01T00:00:00Z','旧 / コース','');`);
  db.exec(readFileSync("migrations/0003_fields.sql","utf8"));
  const path="/customers/1";
  assert.equal((await r("staff",path)).allergy,"unknown");
  assert.deepEqual((await r("staff",path+"/visits")).items[0].courses,["旧 / コース"]);
  const data={name:"架空",gender:"女性",birth_date:"2000-02-29",postal_code:"001-0000",legacy_code:"000A-42",allergy:"has",allergy_note:"架空成分",version:1};
  for (const invalid of [{allergy:"other"},{allergy_note:" "},{birth_date:"2001-02-29"},{legacy_code:42}])
    await r("staff",path,"PUT",{...data,...invalid},400);
  await r("staff",path,"PUT",data);
  const saved=await r("owner",path,"PUT",{name:"架空",version:2});
  for (const key of Object.keys(data).filter(k=>k!=="version")) assert.equal(saved[key],data[key]);
  for (const q of ["000a-42","架空成分"])
    assert.deepEqual((await r("staff","/customers/search","POST",{q})).items.map(c=>c.id),[1]);
  assert.equal((await r("staff","/customers","POST",{name:"架空",allergy:"none"},201)).id,2);
});

test("候補は店舗共有、来店は独立保存、未入力と0円・旧形式の区別",async()=>{
  const {db,request:r}=fixture();
  const options="/visit-options", data={kind:"course",label:"架空施術"};
  await r("",options,"GET",undefined,401);
  await r("inactive",options,"POST",data,403);
  await r("staff",options,"POST",{...data,kind:"other"},400);
  const option=await r("staff",options,"POST",data,201);
  await r("staff",options,"POST",data,409);
  await r("owner",options,"POST",{kind:"retail",label:"架空商品"},201);
  assert.equal((await r("owner",options)).items.length,2);
  await r("staff","/customers","POST",{name:"架空"},201);
  const path="/customers/1/visits", visited_at="2026-01-01T00:00:00Z";
  const empty=await r("staff",path,"POST",{visited_at},201);
  assert.equal(empty.course_price,null);
  assert.deepEqual(empty.courses,[]);
  const fields={visited_at,courses:[data.label,"自由"],retail_items:["架空商品","別商品"],course_price:0,retail_price:1234};
  for (const invalid of [{course_price:-1},{retail_price:1.5},{courses:[" "]},{retail_items:"不正"}])
    await r("staff",path,"POST",{...fields,...invalid},400);
  const v=await r("staff",path,"POST",fields,201);
  assert.equal(v.course,"架空施術 / 自由");
  await r("staff",options+"/"+option.id,"DELETE");
  assert.equal((await r("owner",options)).items.length,1);
  const saved=await r("staff",path+"/"+v.id,"PUT",{visited_at,course:v.course,version:1});
  for (const key of ["courses","course_price","retail_items","retail_price"]) assert.deepEqual(saved[key],fields[key]);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE target_type='visit_options' AND action='delete' AND result='ok' AND target_id=?").get(option.id).n,1);
});

// 1pxの単色JPEGと透明PNG。外部画像やR2を使わない。
const jpeg=Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJ/AB//Z","base64");
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYGBgAAAABQABeqhXUAAAAABJRU5ErkJggg==","base64");
async function imageFixture() {
  const files=new Map();
  const IMAGES={
    put(key,data){ files.set(key,data.slice()); return {key}; },
    get(key){ return files.has(key)?{body:files.get(key)}:null; },
    delete(keys){ for(const key of keys) files.delete(key); }
  };
  const {db,DB,request:r}=fixture(true,IMAGES);
  await r("staff","/customers","POST",{name:"架空"},201);
  await r("staff","/customers/1/visits","POST",{visited_at:"2026-01-01T00:00:00Z"},201);
  async function image(path,status,body,user="staff",type=body===png?"image/png":"image/jpeg"){
    const res=await worker.fetch(new Request("http://localhost/api/v1/images"+path,{
      method:body?"POST":"GET",body,headers:{"X-Karte":"1",Origin:"http://localhost","Content-Type":type}
    }),{DB,IMAGES,DEV_USER_EMAIL:user && user+"@example.test"});
    assert.equal(res.headers.get("cache-control"),"private, no-store");
    assert.equal(res.status,status);
    return status===200 && path.startsWith("/")?Buffer.from(await res.arrayBuffer()):res.json();
  }
  return {files,IMAGES,db,r,image};
}
const photo="?kind=photo&visit=1", layer="?kind=annotation&visit=1&photo=1", memo="?kind=memo&visit=1";
test("画像は有効なスタッフ限定、形式・EXIF・寸法・実バイトと店舗容量を検査",async()=>{
  const {image,db,files,r}=await imageFixture();
  await image(photo,415,png,"staff","image/jpeg");
  await image(photo,415,jpeg.subarray(0,30));
  await image(photo,415,Buffer.concat([jpeg.subarray(0,2),Buffer.from([255,225,0,2]),jpeg.subarray(2)]));
  const large=Buffer.from(jpeg);
  large.writeUInt16BE(1921,large.indexOf(Buffer.from([255,192]))+5);
  await image(photo,415,large);
  await image(memo,415,Buffer.alloc(45),"staff","image/png");
  await image(photo,413,Buffer.alloc(5000001));
  assert.equal(files.size,0);
  await image(photo,201,jpeg);
  await image("/1",401,undefined,"");
  await image("/1",403,undefined,"inactive");
  assert.deepEqual(await image("/1",200),jpeg);
  assert.equal((await r("staff","/images")).bytes,jpeg.length);
  db.exec("UPDATE images SET bytes=9000000000");
  await image(photo,413,jpeg);
  files.clear();
  await image("/1",404);
});
test("5枚・10枚・メモ1枚、共有下地の削除、写真差し替えと注釈の消去",async()=>{
  const {image,r,files}=await imageFixture();
  for(let i=0;i<5;i++) await image(photo,201,jpeg);
  await image(photo,422,jpeg);
  await image(layer,201,png);
  await image(layer,422,png);
  await image(memo,201,png);
  await image(memo,422,png);
  for(let i=0;i<10;i++) await image("?kind=template",201,jpeg);
  await image("?kind=template",422,jpeg);
  await r("staff","/images/8","DELETE");
  assert.deepEqual(await image("/7",200),png);
  await r("staff","/images/1","DELETE",undefined,403);
  await image(photo+"&replace=1",403,jpeg);
  const next=await image(photo+"&replace=1",201,jpeg,"owner");
  await image("/1",404);
  await image("/6",404);
  assert.equal(files.size,15);
  await r("owner","/images/"+next.id,"DELETE");
  assert.equal(files.size,14);
});
for (const path of ["/customers/1","/customers/1/visits/1"]) test(path+" の削除受付で画像を隠しR2失敗時に再試行",async()=>{
  const {image,r,files,IMAGES}=await imageFixture();
  await image(photo,201,jpeg);
  await image(layer,201,png);
  await image(memo,201,png);
  const check=await r("owner",path+"/delete-preview","POST",await r("owner",path));
  const job=await r("owner",path,"DELETE",check,202);
  await image("/1",404);
  const finish="/deletions/"+job.id+"/finish";
  const del=IMAGES.delete;
  IMAGES.delete=()=>{throw Error()};
  await r("owner",finish,"POST",{},503);
  assert.equal((await r("owner","/deletions")).length,1);
  IMAGES.delete=del;
  await r("owner",finish,"POST",{});
  assert.equal(files.size,0);
  assert.equal((await r("owner","/images")).count,0);
});
test("D1確定失敗の回収と、取り外し失敗の再試行",async()=>{
  const {image,r,files,IMAGES,db}=await imageFixture();
  db.exec("CREATE TRIGGER fault BEFORE UPDATE ON images WHEN NEW.state='active' BEGIN SELECT RAISE(ABORT,'fault'); END");
  await image(photo,500,jpeg);
  assert.equal(files.size,0);
  db.exec("DROP TRIGGER fault");
  const {id}=await image(photo,201,jpeg);
  const del=IMAGES.delete;
  IMAGES.delete=()=>{throw Error()};
  await r("owner","/images/"+id,"DELETE",undefined,503);
  assert.equal((await r("owner","/images/cleanup")).remaining,1);
  IMAGES.delete=del;
  await r("owner","/images/cleanup","POST",{});
  assert.equal(files.size,0);
});
test("保存中に来店削除を受け付けても、未確定の実体が消えるまでジョブを完了しない",async()=>{
  const {image,r,files,IMAGES}=await imageFixture();
  const path="/customers/1/visits/1";
  const check=await r("owner",path+"/delete-preview","POST",await r("owner",path));
  const put=IMAGES.put;
  let finish;
  IMAGES.put=async(key,data)=>{
    const result=put(key,data);
    const job=await r("owner",path,"DELETE",check,202);
    finish="/deletions/"+job.id+"/finish";
    await r("owner",finish,"POST",{},503);
    return result;
  };
  await image(photo,409,jpeg);
  assert.ok(finish);
  assert.equal(files.size,0);
  await r("owner",finish,"POST",{});
});
test("保存中断の予約は期限後に回収し、スタッフの再試行は拒否",async()=>{
  const {db,r,files}=await imageFixture();
  db.exec("INSERT INTO images(object_key,kind,visit_id,bytes,width,height) VALUES('dummy','photo',1,100,1,1)");
  files.set("dummy",jpeg);
  await r("owner","/images/cleanup","POST",{});
  assert.equal(files.size,1);
  db.exec("UPDATE images SET started=0");
  await r("staff","/images/cleanup","POST",{},403);
  assert.equal((await r("owner","/images/cleanup")).remaining,1);
  await r("owner","/images/cleanup","POST",{});
  assert.equal(files.size,0);
});
test("R2書込みの応答失敗でも旧画像を残し、新しいキーだけを回収する",async()=>{
  const {image,IMAGES,files}=await imageFixture();
  await image(photo,201,jpeg);
  const put=IMAGES.put;
  IMAGES.put=(key,data)=>{put(key,data);throw Error("interrupted");};
  await image(photo+"&replace=1",500,jpeg,"owner");
  assert.equal(files.size,1);
  assert.deepEqual(await image("/1",200),jpeg);
});
test("並行保存で最後の写真枠を取り合っても5枚までで実体と台帳が一致",async()=>{
  const {image,IMAGES,files,r}=await imageFixture();
  for(let i=0;i<4;i++) await image(photo,201,jpeg);
  const put=IMAGES.put;
  IMAGES.put=async(key,data)=>{
    IMAGES.put=put;
    await image(photo,201,jpeg);
    return put(key,data);
  };
  await image(photo,409,jpeg);
  assert.equal(files.size,5);
  const visit=await r("staff","/customers/1/visits/1");
  assert.equal(visit.images.length,5);
  assert.ok(visit.images.every(i=>!("object_key" in i)));
});

test("招待は同じ発行元・メールの初回のみ紐付き、解除までは別主体を拒否",async t=>{
  const {db,DB,request:r}=fixture();
  const issuer="https://invite-test.cloudflareaccess.com";
  const email="invite@example.test";
  const {id}=await r("owner","/staff","POST",{login_id:"invite",password:"test-password",display_name:"架空 新人",email,role:"staff"});
  const roster=await r("owner","/staff");
  assert.deepEqual(roster.find(x=>x.id===id),{id,login_id:"invite",display_name:"架空 新人",email,role:"staff",active:true,invited:true});
  const {publicKey,privateKey}=await generateKeyPair("RS256");
  const jwk=await exportJWK(publicKey);
  t.mock.method(globalThis,"fetch",async()=>Response.json({keys:[{...jwk,kid:"invite"}]}));
  async function login(subject,status,address=email) {
    const token=await new SignJWT({email:address}).setIssuer(issuer).setAudience("salon")
      .setSubject(subject).setExpirationTime("5m").setProtectedHeader({alg:"RS256",kid:"invite"}).sign(privateKey);
    const res=await worker.fetch(new Request("https://demo.example.test/api/v1/customers",{headers:{
      "Cf-Access-Jwt-Assertion":token,"Cf-Access-Authenticated-User-Email":address
    }}),{DB,ACCESS_ISSUER:issuer,ACCESS_AUD:"salon"});
    assert.equal(res.status,status);
  }
  await login("first",403);
  db.prepare("UPDATE staff SET issuer=? WHERE id=?").run(issuer,id);
  await login("first",403,"other@example.test");
  db.prepare("UPDATE staff SET active=0 WHERE id=?").run(id);
  await login("first",403);
  assert.equal(db.prepare("SELECT subject FROM staff WHERE id=?").get(id).subject,null);
  db.prepare("UPDATE staff SET active=1 WHERE id=?").run(id);
  await Promise.all([login("first",200),login("first",200)]);
  await login("second",403);
  const count=()=>db.prepare("SELECT count(*) n FROM audit_events WHERE action='bind_subject' AND actor_id=? AND target_id=?").get(id,id).n;
  assert.equal(count(),1);
  await r("owner","/staff","POST",{id,action:"unlink"});
  assert.equal((await r("owner","/staff")).find(x=>x.id===id).invited,true);
  await r("invite","/customers");
  assert.equal(count(),2);
});

test("スタッフ一覧と操作はオーナー限定、招待中のオーナーがいても最後の本人を保護",async()=>{
  const {request:r,db}=fixture();
  await r("staff","/staff","GET",undefined,403);
  await r("staff","/staff","POST",{id:1,action:"disable"},403);
  const post=(data,status)=>r("owner","/staff","POST",data,status);
  const data={login_id:"other",password:"test-password",display_name:"架空 代理",role:"owner",email:"other@example.test"};
  const {id}=await post(data);
  for (const action of ["disable","demote","unlink"]) await post({id:1,action},403);
  await post({...data,id:1,active:false,role:"staff"},403);
  await post({id,action:"disable"});
  await r("other","/customers","GET",undefined,403);
  await post({id,action:"enable"});
  await r("other","/staff");
  await r("other","/staff","POST",{id:1,action:"demote"});
  await r("owner","/staff","GET",undefined,403);
  await r("other","/staff","POST",{id,action:"disable"},403);
  assert.equal(db.prepare("SELECT count(*) n FROM staff WHERE role='owner' AND active=1 AND subject IS NOT NULL").get().n,1);
});

test("スタッフの入力検証、重複拒否、主体の保持、解除による削除確認の失効",async()=>{
  const {db,request:r}=fixture();
  const post=(data,status)=>r("owner","/staff","POST",data,status);
  const data={login_id:"other",password:"test-password",display_name:"架空 代理",role:"owner",email:"other@example.test"};
  for (const email of ["invalid","a@@example.test","x@.test","a b@example.test","a@b..test"])
    await post({...data,email},400);
  await post({...data,display_name:"  "},400);
  const {id}=await post(data);
  await post({...data,email:" OTHER@example.test "},409);
  await post({...data,id,active:true,email:"staff@example.test"},409);
  await r("other","/me");
  await post({...data,id,display_name:"架空 変更",active:true});
  assert.equal((await r("other","/me")).display_name,"架空 変更");
  const record=await r("owner","/customers","POST",{name:"架空"},201);
  await r("other","/customers/1/delete-preview","POST",record);
  const checks=()=>db.prepare("SELECT count(*) n FROM deletion_checks WHERE actor_id=?").get(id).n;
  assert.equal(checks(),1);
  await post({id,action:"unlink"});
  assert.equal(checks(),0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
});

function passwordFixture() {
  const {db,DB,request} = fixture();
  const origin="https://demo.example.test";
  async function send(path,data,cookie="",status=200,ip="192.0.2.1",csrf=true) {
    const headers={Origin:origin,"Content-Type":"application/json",Cookie:cookie,"CF-Connecting-IP":ip};
    if (csrf) headers["X-Karte"]="1";
    const res=await worker.fetch(new Request(origin+"/api/v1"+path,{
      method:data ? "POST":"GET",headers,body:JSON.stringify(data)
    }),{DB});
    assert.equal(res.status,status,path);
    return res;
  }
  const login=async data=>(await send("/login",data)).headers.get("Set-Cookie").split(";")[0];
  return {db,DB,request,send,login};
}

test("Access移行、Cookie属性、平文非保存、セッション期限と手動ログアウト、CSRF",async()=>{
  const {db,request,send,login}=passwordFixture();
  const data={login_id:"demo.owner",password:crypto.randomUUID()};
  await request("owner","/me/password","POST",data);
  await send("/login",data,"",403,undefined,false);
  const set=(await send("/login",data)).headers.get("Set-Cookie");
  for (const attr of ["Max-Age=2592000","Secure","HttpOnly","SameSite=Lax","Path=/"]) assert.ok(set.includes(attr));
  const cookie=set.split(";")[0];
  assert.equal((await (await send("/me",undefined,cookie)).json()).role,"owner");
  const customer=await (await send("/customers",{name:"架空"},cookie,201)).json();
  const preview=await (await send("/customers/1/delete-preview",customer,cookie)).json();
  assert.ok(preview.challenge);
  await send("/staff",{id:2,action:"disable"},cookie,403,undefined,false);
  for (const table of ["staff","sessions","login_attempts","audit_events"]) {
    const contents=JSON.stringify(db.prepare("SELECT * FROM "+table).all());
    assert.ok(!contents.includes(data.password) && !contents.includes(cookie.split("=")[1]));
  }
  await send("/logout",{},cookie);
  await send("/me",undefined,cookie,401);
  const other=await login(data);
  db.exec("UPDATE sessions SET expires=unixepoch()-1");
  await send("/me",undefined,other,401);
  for (const path of ["/customers","/images","/images/1"]) await send(path,undefined,"",401);
});

test("メールなしの追加、ID重複・形式、スタッフ権限、再設定・無効化で全端末失効",async()=>{
  const {request,send,login}=passwordFixture();
  const owner={login_id:"manager",password:crypto.randomUUID()};
  await request("owner","/me/password","POST",owner);
  const admin=await login(owner);
  const data={display_name:"架空",role:"staff",login_id:"demo-1",password:crypto.randomUUID()};
  for (const login_id of ["ab","a".repeat(33),"全角1","abc ","ab@"]) await send("/staff",{...data,login_id},admin,400);
  await send("/staff",{...data,password:"1234567"},admin,400);
  const {id}=await (await send("/staff",data,admin)).json();
  await send("/staff",{...data,login_id:"DEMO-1"},admin,409);
  await send("/staff",{...data,login_id:"other"},admin);
  const first=await login(data),second=await login(data);
  await send("/staff",undefined,first,403);
  await send("/staff",{id:1,action:"disable"},first,403);
  await send("/me/password",{...data,login_id:"other"},first,403);
  await send("/staff",{id,action:"credentials",login_id:"other"},admin,409);
  const reset={id,action:"credentials",login_id:"demo_2",password:crypto.randomUUID()};
  await send("/staff",reset,admin);
  for (const old of [first,second]) await send("/customers",undefined,old,401);
  await send("/login",data,"",401);
  const current=await login(reset);
  const next={login_id:reset.login_id,password:crypto.randomUUID()};
  await send("/me/password",{...next,current_password:"wrong"},current,400);
  await send("/me/password",{...next,current_password:reset.password},current);
  await send("/me",undefined,current,401);
  const final=await login(next);
  await send("/staff",{id,action:"disable"},admin);
  await send("/login",next,"",401);
  await send("/staff",{id,action:"enable"},admin);
  await send("/me",undefined,final,401);
});

test("ID単位とIP単位の一時ロック、存在しないIDでも同じ応答",async()=>{
  const {db,request,send}=passwordFixture();
  const data={login_id:"user.01",password:crypto.randomUUID()};
  await request("staff","/me/password","POST",data);
  const denied=async (info,ip)=>assert.deepEqual(await (await send("/login",info,"",401,ip)).json(),
    {error:"IDまたはパスワードが違います"});
  for (let i=0;i<5;i++) await denied({...data,login_id:"USER.01",password:"wrong"},"192.0.2."+i);
  await denied(data,"192.0.2.50");
  db.exec("UPDATE login_attempts SET until_at=unixepoch()-1");
  await send("/login",data);
  for (let i=0;i<30;i++) await denied({...data,login_id:"unknown"+i});
  await denied(data);
  await send("/login",data,"",200,"192.0.2.51");
});

test("専用Access JWTで有効なオーナーだけが再設定でき、全端末失効・監査・試行制限が働く",async t=>{
  const {db,DB,request,send,login}=passwordFixture();
  const old={login_id:"demo.owner",password:crypto.randomUUID()};
  await request("owner","/me/password","POST",old);
  const first=await login(old), second=await login(old);
  db.exec("UPDATE staff SET role='owner' WHERE active=0");
  const {publicKey,privateKey}=await generateKeyPair("RS256");
  const jwk=await exportJWK(publicKey);
  t.mock.method(globalThis,"fetch",async()=>Response.json({keys:[{...jwk,kid:"reset"}]}));
  const issuer="https://reset-test.cloudflareaccess.com";
  const env={DB,ACCESS_ISSUER:issuer,OWNER_RESET_AUD:"reset",DEV_USER_EMAIL:"owner@example.test"};
  const origin="http://localhost";
  const sign=(name,aud="reset",exp="5m")=>new SignJWT({email:name+"@example.test"})
    .setIssuer(issuer).setAudience(aud).setSubject("test").setExpirationTime(exp)
    .setProtectedHeader({alg:"RS256",kid:"reset"}).sign(privateKey);
  const password=crypto.randomUUID();
  const reset=(token,value,extra={})=>worker.fetch(new Request(origin+"/owner-reset",{
    method:value===undefined ? "GET":"POST",
    headers:{Origin:origin,"X-Karte":"1","Content-Type":"application/json",Cookie:first,
      ...(token ? {"Cf-Access-Jwt-Assertion":token} : {}),...extra},
    body:value===undefined ? undefined : JSON.stringify({password:value})
  }),env);
  const owner=await sign("OWNER");
  const loginPage=await worker.fetch(new Request(origin+"/login"),env);
  assert.match(await loginPage.text(),/href="\/owner-reset">オーナーでパスワードを忘れた方はこちら/);
  const denied=await (await reset()).text();
  assert.doesNotMatch(denied,/<form/);
  for (const token of [undefined,"invalid",await sign("staff"),await sign("unknown"),await sign("inactive"),
    await sign("owner","other"),await sign("owner","reset",1)]) {
    assert.equal(await (await reset(token)).text(),denied);
    assert.equal((await reset(token,password)).status,403);
  }
  assert.equal(await (await reset(owner,undefined,{"Cf-Access-Authenticated-User-Email":"other@example.test"})).text(),denied);
  assert.match(await (await reset(owner)).text(),/autocomplete="new-password"/);
  assert.equal((await reset(owner,password,{Origin:"https://other.example.test"})).status,403);
  assert.equal((await reset(owner,password,{"X-Karte":""})).status,403);
  await send("/me",undefined,first);
  assert.equal((await reset(owner,password)).status,200);
  for (const cookie of [first,second]) await send("/me",undefined,cookie,401);
  await send("/login",old,"",401);
  await login({...old,password});
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE action='owner_reset' AND actor_id=1 AND target_id=1 AND result='ok'").get().n,1);
  for (let i=0;i<4;i++) assert.equal((await reset(owner,"short")).status,400);
  assert.equal((await reset(owner,password)).status,429);
  const res=await worker.fetch(new Request("https://demo.example.test/api/v1/me",{headers:{
    "Cf-Access-Jwt-Assertion":owner,"Cf-Access-Authenticated-User-Email":"owner@example.test"
  }}),env);
  assert.equal(res.status,401);
});

test("オーナーの追加・変更・昇格にはメールが必要",async()=>{
  const {request:r}=fixture();
  const data={display_name:"架空",role:"owner",login_id:"demo.other",password:crypto.randomUUID()};
  const post=(body,status=200)=>r("owner","/staff","POST",body,status);
  await post(data,400);
  const {id}=await post({...data,role:"staff"});
  await post({...data,id,active:true,email:""},400);
  await post({id,action:"promote"},400);
  await post({id,action:"email",email:"other@example.test"});
  await post({id,action:"promote"});
  await post({...data,id,active:true,email:" "},400);
});

test("店名はオーナーのみ更新でき、全スタッフとログイン画面に反映される",async()=>{
  const {db,DB,request:r}=fixture();
  const path="/settings", data={shop_name:" <b>架空美容室</b> & "};
  assert.equal((await r("staff","/me")).shop_name,"");
  await r("",path,"POST",data,401);
  await r("staff",path,"POST",data,403);
  await r("owner",path,"POST",data,403,"https://example.test");
  assert.equal((await r("owner","/me")).shop_name,"");
  assert.equal(db.prepare("SELECT result FROM audit_events WHERE target_type='settings'").get().result,"denied");
  const limit="🌸".repeat(50);
  assert.equal((await r("owner",path,"POST",{shop_name:limit})).shop_name,limit);
  for (const shop_name of [null,123,limit+"あ","改\n行"])
    await r("owner",path,"POST",{shop_name},400);
  assert.equal((await r("staff","/me")).shop_name,limit);
  await r("owner",path,"POST",data);
  assert.equal((await r("staff","/me")).shop_name,data.shop_name.trim());
  for (const route of ["/","/login"]) {
    const page=await worker.fetch(new Request("http://localhost"+route),{DB});
    const html=await page.text();
    assert.match(html,/&lt;b&gt;架空美容室&lt;\/b&gt; &amp;/);
    assert.doesNotMatch(html,/<b>|架空 店長|example\.test/);
  }
  await r("owner",path,"POST",{shop_name:"  "});
  assert.equal((await r("staff","/me")).shop_name,"");
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE target_type='settings' AND action='update' AND result='ok'").get().n,3);
});

test("スタッフ削除で全端末を失効し、履歴を保持して同じIDとメールを再登録できる",async()=>{
  const {db,request,send,login}=passwordFixture();
  const post=(data,status)=>request("owner","/staff","POST",data,status);
  const data={display_name:"架空 新人",role:"staff",login_id:"demo-1",email:"new@example.test",password:crypto.randomUUID()};
  const {id}=await post(data);
  const first=await login(data), second=await login(data);
  const customer=await (await send("/customers",{name:"架空"},first,201)).json();
  const path="/customers/"+customer.id+"/visits";
  const visit=await (await send(path,{visited_at:"2026-01-01T00:00:00Z"},second,201)).json();
  await send("/staff",{id:2,action:"delete"},first,403);
  await post({id,action:"delete"});
  assert.ok(!(await request("owner","/staff")).some(row=>row.id===id));
  assert.equal(db.prepare("SELECT count(*) n FROM sessions WHERE staff_id=?").get(id).n,0);
  for (const cookie of [first,second]) await send("/me",undefined,cookie,401);
  await send("/login",data,"",401);
  const row=db.prepare("SELECT * FROM staff WHERE id=?").get(id);
  assert.equal(row.active,0);
  assert.equal(row.display_name,"削除済み");
  assert.equal(row.email,"deleted:"+id);
  for (const key of ["password_hash","login_id","issuer","subject"]) assert.equal(row[key],null);
  assert.ok(db.prepare("SELECT 1 FROM audit_events WHERE actor_id=1 AND action='delete' AND target_type='staff' AND target_id=? AND result='ok'").get(id));
  assert.ok(db.prepare("SELECT 1 FROM audit_events WHERE actor_id=? AND target_type='visits'").get(id));
  assert.equal((await request("owner",path+"/"+visit.id)).id,visit.id);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  for (const action of ["enable","delete","unlink"]) await post({id,action},409);
  await post({...data,id,active:true},409);
  const replacement=await post(data);
  assert.notEqual(replacement.id,id);
  assert.equal((await (await send("/me",undefined,await login(data))).json()).id,replacement.id);
  await send("/me",undefined,first,401);
});

test("最後の有効なオーナーは削除不可、複数でも自分は削除不可",async()=>{
  const {db,request}=fixture();
  const post=(data,status)=>request("owner","/staff","POST",data,status);
  db.exec("UPDATE staff SET role='owner' WHERE active=0");
  await post({id:1,action:"delete"},403);
  assert.equal(db.prepare("SELECT count(*) n FROM staff WHERE active=1 AND role='owner'").get().n,1);
  const {id}=await post({display_name:"架空",role:"owner",email:"other@example.test",login_id:"other",password:crypto.randomUUID()});
  await post({id:1,action:"delete"},403);
  await post({id,action:"delete"});
  await post({id:3,action:"delete"});
  assert.deepEqual((await request("owner","/staff")).map(row=>row.id),[1,2]);
});
