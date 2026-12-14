import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import worker from "../src/index.ts";

// D1の使用部分だけをメモリ上のSQLiteに接続する。外部通信・永続化なし。
function fixture() {
  const db = new DatabaseSync(":memory:");
  for (const path of ["migrations/0001_initial.sql","tests/staff.sql"]) db.exec(readFileSync(path,"utf8"));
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
      method, headers:{Origin:origin,"Content-Type":"application/json",
        "Cf-Access-Authenticated-User-Email":"owner@example.test"},body:JSON.stringify(data)
    });
    const res = await worker.fetch(req,{DB,DEV_USER_EMAIL:user && user+"@example.test"});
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
  const {DB} = fixture();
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
  await r("owner",item,"DELETE",edited);
  await r("owner",item,"GET",undefined,404);
  await r("owner",visits,"POST",v,201);
  await r("owner",path,"DELETE",updated);
  assert.equal(db.prepare("SELECT count(*) n FROM visits").get().n,0);
  const logs = db.prepare("SELECT * FROM audit_events").all();
  assert.equal(logs.filter(x=>x.result==="denied").length,2);
  assert.ok(logs.some(x=>x.result==="conflict"));
  assert.ok(logs.some(x=>x.target_type==="visits" && x.action==="create" && x.target_id===visit.id));
  assert.doesNotMatch(JSON.stringify(logs),/架空|example.test/);
});
