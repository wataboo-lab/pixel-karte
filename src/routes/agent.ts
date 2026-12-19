import { delivery } from "./followups.ts";
import { form } from "./forms.ts";
import { external } from "./links.ts";
import { submitBooking } from "./agent-reservations.ts";
import { draftFeature, cleanup, customerRow, submission, validate } from "./drafts.ts";
import { customerId, visible } from "./tasks.ts";
import { kana } from "./customers.ts";
import { requireFeature } from "./features.ts";
import type { Body } from "../http.ts";
import { audit, staffActor } from "../audit.ts";
import { staffGuard } from "../auth.ts";
import { body, fail, field, json, positive, type Context } from "../http.ts";
import { attempts, digest, equal, random } from "../password.ts";

const scope="customers:search drafts:create drafts:status";

export async function manageTokens({req,db,user,auth,sql,method}:Context, part?:string) {
  if (user.role!=="owner") fail(403,"オーナー専用です。");
  const {guard,args}=staffGuard(user.id,auth);
  if (!part && method==="GET") return json({items:(await sql(
    "SELECT id,name,scope,created_at,last_used_at,expires_at FROM agent_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC"
  ).all()).results});
  if (!part && method==="POST") {
    const data=await body(req);
    const name=field(data,"name",80,true);
    if (data.scope!==undefined || /[\r\n]|pk_agent_/i.test(name)) fail(400,"用途を確認してください。");
    const base=data.bridge===true?"line:bridge":scope;
    if (data.bridge===true) await requireFeature(sql,"line");
    const granted=data.followup===true?base+" followups:deliver":base;
    if (data.followup===true) {
      await requireFeature(sql,"line");
      await requireFeature(sql,"followup");
    }
    const days=data.expires_days===undefined?30:data.expires_days;
    if (days!==null && days!==30 && days!==90) fail(400,"有効期限を確認してください。");
    // Public lookup ID is independent of the 256-bit secret.
    const id=parseInt(random(6),16)+1;
    const token="pk_agent_"+id+"."+random(32);
    const [created]=await db.batch([
      sql(`INSERT INTO agent_tokens(id,name,token_hash,scope,expires_at) SELECT ?,?,?,?,datetime('now',?) WHERE ${guard} RETURNING id`,
        id,name,await digest(token),granted,days===null?null:"+"+days+" days",...args),
      audit(db,staffActor(user.id),"issue","agent_tokens",{id,onMiss:"skip"})
    ]);
    if (!created.results.length) fail(403,"オーナー専用です。");
    return json({id,token},{status:201});
  }
  if (part && method==="DELETE") {
    const id=positive(Number(part));
    const [changed]=await db.batch([
      sql(`UPDATE agent_tokens SET revoked_at=CURRENT_TIMESTAMP
        WHERE id=? AND revoked_at IS NULL AND ${guard} RETURNING id`,id,...args),
      audit(db,staffActor(user.id),"revoke","agent_tokens",{id,onMiss:"skip"})
    ]);
    if (!changed.results.length) fail(404,"対象が見つかりません。");
    return json({});
  }
  fail(405,"操作が不正です。");
}

// No cookie fallback, browser CSRF exemption only inside this closed namespace.
export async function agentEntry(req:Request,db:D1Database) {
  const deny=():never=>fail(401,"認証が必要です。");
  const {sql,reserve}=attempts(db);
  const ip=await digest("agent-ip:"+(req.headers.get("CF-Connecting-IP") || "local"));
  const [,address]=await db.batch([
    sql("DELETE FROM login_attempts WHERE until_at<=unixepoch()"),reserve(ip,30)
  ]);
  if (!address.results.length) deny();
  const match=/^Bearer (pk_agent_([1-9]\d{0,14})\.[a-f0-9]{64})$/.exec(req.headers.get("Authorization") || "");
  if (!match) return deny();
  const id=Number(match[2]);
  const key=await digest("agent-id:"+id);
  const [attempt,rows]=await db.batch<{token_hash:string}>([reserve(key,5),
    sql("SELECT token_hash FROM agent_tokens WHERE id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)",id)]);
  const expected=rows.results[0]?.token_hash;
  if (!equal(await digest(match[1]),expected ?? "0".repeat(64)) || !expected || !attempt.results.length) deny();
  const [used]=await db.batch<Body>([
    sql("UPDATE agent_tokens SET last_used_at=CURRENT_TIMESTAMP WHERE id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP) RETURNING scope",id),
    sql("DELETE FROM login_attempts WHERE key=?",key),
    sql("UPDATE login_attempts SET attempts=attempts-1 WHERE key=? AND attempts>0",ip)
  ]);
  if (!used.results.length) deny();
  const actor={type:"agent" as const,ref:String(id)};
  try {
    const path=new URL(req.url).pathname.slice("/api/v1/agent".length);
    const status=/^\/(drafts|reservations)\/([1-9]\d*)$/.exec(path);
    const lookup=path==="/customers/lookup";
    const scopes=String(used.results[0].scope).split(" ");
    const bridge=scopes.includes("line:bridge");
    const send=req.method==="POST" && ["/followups/claim","/followups/report","/followups/check"].includes(path);
    const op=send?"followups:deliver":req.method==="POST" && (lookup || path==="/customers/search")?"customers:search":
      req.method==="POST" && ["/drafts","/forms"].includes(path)?"drafts:create":req.method==="GET" && status?"drafts:status":"";
    const probe=bridge && req.method==="POST" && path==="/bridge/status";
    const report=bridge && req.method==="POST" && path==="/bridge/report";
    if (!probe && !report && !(bridge && op==="drafts:create") && (!op || !scopes.includes(op))) fail(403,"許可されていない操作です。");
    await requireFeature(sql,"agent");
    await requireFeature(sql,"drafts");
    if (bridge) {
      await requireFeature(sql,"line");
      await requireFeature(sql,"customer_links");
      if (report) {
        const input=await body(req,512);
        const {job,pending,state}=input;
        if (Object.keys(input).length!==3 || typeof job!=="string" || !["reservations","forms","thanks"].includes(job) ||
            typeof pending!=="number" || !Number.isSafeInteger(pending) || pending<0 ||
            typeof state!=="string" || !["ok","retry","disabled",...(job==="thanks"?["stopped","reporting"]:[])].includes(state))
          fail(400,"巡回報告の形式を確認してください。");
        // A claim may have committed before the bridge received its ID.
        const claimed=job==="thanks"?await sql(`SELECT count(*) n FROM followups
          WHERE claimed_by=? AND kind='thanks' AND sent_at IS NULL`,id).first<{n:number}>():null;
        const missing=(claimed?.n??0)>pending;
        await sql(`INSERT INTO line_bridge_status(job,pending,state) VALUES(?,?,?)
          ON CONFLICT(job) DO UPDATE SET pending=excluded.pending,state=excluded.state,reported_at=CURRENT_TIMESTAMP`,
          job,Math.max(pending,claimed?.n??0),missing?"stopped":state).run();
        return json({ok:true});
      }
      if (probe) return json({enabled:true,followup:scopes.includes("followups:deliver") &&
        !!await sql("SELECT 1 FROM feature_flags WHERE key='followup' AND enabled=1").first()});
    }
    if (send) return await delivery(db,sql,id,path,await body(req),bridge);
    if (status) {
      await cleanup({sql,db});
      const draft=positive(Number(status[2]));
      if (status[1]==="reservations") {
        await requireFeature(sql,"reservations");
        const row=await sql("SELECT id,status FROM reservations WHERE id=? AND token_id=?",draft,id).first();
        if (!row) fail(404,"予約が見つかりません。");
        await audit(db,actor,"status","reservations",{id:draft}).run();
        return json(row);
      }
      const row=await sql("SELECT status,kind,subtype,reservation_id FROM drafts WHERE id=? AND token_id=?",draft,id).first();
      if (!row) fail(404,"下書きが見つかりません。");
      await draftFeature(sql,row.subtype==="receipt"?"reservation":row.subtype ?? row.kind);
      await audit(db,actor,"status","drafts",{id:draft}).run();
      return json({id:draft,status:row.status,reservation_id:row.reservation_id ?? undefined});
    }
    const input=await body(req,65536);
    // Count and reserve inside one statement. Replays and failed inserts consume no quota.
    const usage=`(SELECT count(*) FROM audit_events WHERE actor_type='agent' AND actor_ref=? AND action=?
      AND result='ok' AND occurred_at>=datetime('now','+9 hours','start of day','-9 hours'))`;
    async function accepted(response:Response) {
      await sql("UPDATE line_settings SET last_received=CURRENT_TIMESTAMP WHERE id=1").run();
      return response;
    }
    if (path==="/forms") return await accepted(await form(db,sql,id,input,usage));
    if (lookup) {
      await requireFeature(sql,"customer_links");
      const link=external(input);
      const [log,rows]=await db.batch([
        sql(`INSERT INTO audit_events(actor_type,actor_ref,action,target_type,result)
          SELECT 'agent',?,'search','customer_links','ok' WHERE ${usage}<200 RETURNING id`,actor.ref,actor.ref,"search"),
        sql(`SELECT c.id customer_id,c.id karte_number FROM customer_links l JOIN visible_customers c ON c.id=l.customer_id
          WHERE changes()=1 AND l.source_system=? AND l.external_id=?`,link.source_system,link.external_id)
      ]);
      if (!log.results.length) fail(429,"本日の顧客検索は200回までです。");
      return json(rows.results[0] ?? {linked:false});
    }
    if (op==="customers:search") {
      const q=field(input,"q",100,true).normalize("NFKC");
      const phone=/^[0-9() +\-]+$/.test(q);
      const digits=q.replace(/\D/g,"");
      const normalized=kana(q);
      if (phone?digits.length<4:[...normalized].length<2) fail(400,"名前・かなは2文字、電話番号は4桁以上必要です。");
      const [log,rows]=await db.batch([
        sql(`INSERT INTO audit_events(actor_type,actor_ref,action,target_type,result)
          SELECT 'agent',?,'search','customers','ok' WHERE ${usage}<200 RETURNING id`,actor.ref,actor.ref,"search"),
        sql(`SELECT id,name,kana,(SELECT date(max(visited_at),'+9 hours') FROM visible_visits WHERE customer_id=c.id) last_visit
          FROM visible_customers c WHERE changes()=1 AND ${phone?
          "instr(replace(replace(replace(replace(phone,'-',''),' ',''),'(',''),')',''),?)":
          "(instr(name,?) OR instr(kana,?))"} ORDER BY id DESC LIMIT 20`,...phone?[digits]:[q,normalized])
      ]);
      if (!log.results.length) fail(429,"本日の顧客検索は200回までです。");
      return json({items:rows.results});
    }
    if (input.schema_version!==1 || Object.keys(input).some(k=>!["schema_version","kind","customer_id","content","idempotency_key",...(bridge?["source_status","source_updated_at"]:[])].includes(k)))
      fail(400,"schema_version は1、指定項目のみ送信してください。");
    if (/pk_agent_\d+\.[a-f0-9]{64}/i.test(JSON.stringify(input))) fail(400,"資格情報は保存できません。");
    const c=customerId(input.customer_id);
    await draftFeature(sql,input.kind);
    if (input.kind==="link" && !c) fail(400,"対象顧客を選んでください。");
    const lineBooking=input.kind==="reservation" && String((input.content as Body)?.source_system).trim().toLowerCase()==="l-harness";
    if (bridge) {
      if (!lineBooking || input.customer_id!=null) fail(403,"LINE予約のみ投入できます。");
      const content=input.content as Body;
      const cancel=content.action==="cancel";
      if (!(cancel?input.source_status==="cancelled":["pending","confirmed"].includes(String(input.source_status))) ||
          !Number.isFinite(Date.parse(field(input,"source_updated_at",40,true))) ||
          (!cancel && content.customer_system!=="l-harness")) fail(400,"予約の更新内容を確認してください。");
    }
    if (lineBooking) await requireFeature(sql,"line");
    const receipt=await submission(sql,"agent",id,input,"submit");
    const {key,hash,replay}=receipt;
    const existing=await replay();
    if (existing) return lineBooking?await accepted(existing):existing;
    if (input.kind==="reservation") {
      const response=await submitBooking(db,sql,id,input,receipt,usage);
      return lineBooking?await accepted(response):response;
    }
    await customerRow(sql,c);
    const content=JSON.stringify(await validate(sql,input.kind,input.content));
    const [created]=await db.batch<Body>([
      sql(`INSERT INTO drafts(customer_id,kind,subtype,source,token_id,content,original,idempotency_key,payload_hash)
        SELECT ?,?,?,'agent',?,?,?,?,? WHERE ${visible} AND ${usage}<100 ON CONFLICT DO NOTHING RETURNING id`,
        c,input.kind==="link"?"note":input.kind,input.kind==="link"?"link":null,id,content,JSON.stringify(input.content),key,hash,c,c,actor.ref,"submit"),
      audit(db,actor,"submit","drafts",{insertedId:true,onMiss:"skip"})
    ]);
    if (created.results.length) return json({id:created.results[0].id},{status:201});
    const retry=await replay();
    if (retry) return retry;
    await customerRow(sql,c);
    fail(429,"本日の投入は100件までです。");
  } catch (error) {
    await audit(db,actor,"request","agent",{result:"denied"}).run();
    throw error;
  }
}
