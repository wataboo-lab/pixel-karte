import { candidates, lineId } from "../src/line-identity.ts";
import { body, field, json } from "../src/http.ts";

type Env = {
  STATE:D1Database;
  LINE_ACCOUNT_ID:string;
  HARNESS_ORIGIN:string;
  PIXEL_ORIGIN:string;
  STAFF_KEY:string;
  RESERVATION_KEY:string;
  FORM_KEY:string;
  SEND_KEY?:string;
  PIXEL_TOKEN:string;
  SEARCH_TOKEN:string;
};
type Fetch = typeof fetch;
type Row = Record<string,unknown>;
const minute=60000;
class Rejected extends Error {
  status:number;
  constructor(status:number) {super("Upstream rejected");this.status=status;}
}

async function request(send:Fetch,origin:string,path:string,key:string,data?:unknown) {
  if (!key || new URL(origin).origin!==origin || !origin.startsWith("https://")) throw new Error("Configuration");
  const r=await send(origin+path,{
    method:data===undefined?"GET":"POST",redirect:"error",signal:AbortSignal.timeout(15000),
    headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},
    body:JSON.stringify(data)
  });
  if (!r.ok) throw new Rejected(r.status);
  return await r.json<Row>();
}

export async function search(req:Request,env:Env,send:Fetch=fetch) {
  const reply=(status:number)=>new Response(null,{status});
  if (req.method!=="POST" || new URL(req.url).pathname!=="/search") return reply(404);
  if (!env.SEARCH_TOKEN || req.headers.get("Authorization")!=="Bearer "+env.SEARCH_TOKEN) return reply(403);
  try {
    const search=field(await body(req,1024),"search",100,true);
    lineId(env.LINE_ACCOUNT_ID,"check");
    const query=new URLSearchParams({search,lineAccountId:env.LINE_ACCOUNT_ID,limit:"20"});
    const result=await request(send,env.HARNESS_ORIGIN,"/api/friends?"+query,env.STAFF_KEY);
    return json({items:candidates(result.items,env.LINE_ACCOUNT_ID)},{headers:{"Cache-Control":"no-store"}});
  } catch(e) {return reply(e instanceof Response?400:502);}
}

function timestamp(value:unknown) {
  if (typeof value!=="string" || !/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)))
    throw new Error("Timestamp");
  return Date.parse(value);
}

async function project(job:string,r:Row,account:string) {
  if (r.lineAccountId!==account) throw new Error("Account");
  if (job==="forms") {
    const form_id=field(r,"formId",200,true),response_id=field(r,"id",200,true);
    if (!r.answers || typeof r.answers!=="object" || Array.isArray(r.answers)) throw new Error("Answers");
    const answers=Object.fromEntries(Object.entries(r.answers).filter(([key])=>
      !/^(message|body|text|replytoken|messagetext|messagebody|eventdata)$/i.test(key.replace(/[_-]/g,""))));
    if (Object.values(answers).some(v=>typeof v!=="string")) throw new Error("Answer");
    return {id:JSON.stringify([account,form_id,response_id]),revision:0,path:"/forms",
      data:{schema_version:1,form_id,response_id,friend_id:lineId(account,r.friendId),
        friend_name:field(r,"friendName",120,true),answers}};
  }
  const id=lineId(account,r.id),revision=timestamp(r.updatedAt);
  const status=r.status;
  if (status!=="pending" && status!=="confirmed" && status!=="cancelled") throw new Error("Status");
  const pair={source_system:"l-harness",external_id:id};
  const content=status==="cancelled"?{...pair,action:"cancel"}:{...pair,customer_system:"l-harness",
    customer_external_id:lineId(account,r.friendId),starts_at:field(r,"startsAt",50,true),
    ends_at:field(r,"endsAt",50,true),courses:[field(r,"menu",120,true)]};
  const bytes=new TextEncoder().encode(JSON.stringify([id,revision]));
  const idempotency_key=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),v=>v.toString(16).padStart(2,"0")).join("");
  return {id,revision,path:"/drafts",data:{schema_version:1,kind:"reservation",idempotency_key,content,
    source_status:status,source_updated_at:new Date(revision).toISOString()}};
}

export async function poll(env:Env,send:Fetch=fetch,now=Date.now()) {
  const sql=(q:string,...args:unknown[])=>env.STATE.prepare(q).bind(...args);
  const pixel=(path:string,data:unknown)=>request(send,env.PIXEL_ORIGIN,"/api/v1/agent"+path,env.PIXEL_TOKEN,data);
  const account=env.LINE_ACCOUNT_ID;
  lineId(account,"check");

  async function ingest(job:string) {
    const forms=job==="forms";
    const path=forms?"/api/forms/responses?":"/api/reservations?limit=500&";
    const {items}=await request(send,env.HARNESS_ORIGIN,path+new URLSearchParams({lineAccountId:account}),
      forms?env.FORM_KEY:env.RESERVATION_KEY);
    if (!Array.isArray(items)) throw new Error("List");
    const seen=new Map((await sql("SELECT item_id,revision FROM received WHERE job=?",job)
      .all<{item_id:string,revision:number}>()).results.map(r=>[r.item_id,r.revision]));
    const deferred=new Map((await sql("SELECT item_id,revision,retry_at FROM deferred WHERE job=?",job)
      .all<{item_id:string,revision:number,retry_at:number}>()).results.map(r=>[r.item_id,r]));
    const queue=new Map<string,Awaited<ReturnType<typeof project>>>();
    let invalid=0;
    for (const row of items) {
      try {
        const item=await project(job,row,account);
        if (item.revision>(queue.get(item.id)?.revision ?? seen.get(item.id) ?? -1)) queue.set(item.id,item);
      } catch {invalid++;}
    }
    // Keep conflicts visible even when they fall outside the upstream window.
    let pending=invalid+new Set([...queue.keys(),...deferred.keys()]).size;
    await sql("UPDATE jobs SET pending=? WHERE job=?",pending,job).run();
    let attempts=0;
    try {
      for (const item of queue.values()) {
        const wait=deferred.get(item.id);
        if (wait && (item.revision<wait.revision || item.revision===wait.revision && wait.retry_at>now)) continue;
        if (++attempts>10) break;
        try {
          const result=await pixel(item.path,item.data);
          if (!Number.isSafeInteger(result.id)) throw new Error("Receipt");
          await sql(`INSERT INTO received VALUES(?,?,?) ON CONFLICT(job,item_id)
            DO UPDATE SET revision=max(revision,excluded.revision)`,job,item.id,item.revision).run();
          if (wait) await sql("DELETE FROM deferred WHERE job=? AND item_id=?",job,item.id).run();
          pending--;
        } catch(e) {
          if (!(e instanceof Rejected && [400,409].includes(e.status))) throw e;
          await sql("INSERT OR REPLACE INTO deferred VALUES(?,?,?,?)",job,item.id,item.revision,now+60*minute).run();
        }
      }
    } finally {await sql("UPDATE jobs SET pending=? WHERE job=?",pending,job).run();}
    return pending;
  }

  async function deliver() {
    async function report(id:number) {
      const result=await pixel("/followups/report",{id,sent:true});
      if (result.id!==id) throw new Error("Report");
      await sql("UPDATE deliveries SET reported_at=? WHERE id=?",Date.now(),id).run();
    }
    const retry=await sql("SELECT id FROM deliveries WHERE sent_at IS NOT NULL AND reported_at IS NULL LIMIT 5").all<{id:number}>();
    for (const row of retry.results) {
      try {await report(row.id);}
      catch(e) {
        // A different credential cannot report historical claims.
        if (!(e instanceof Rejected && e.status===409)) throw e;
      }
    }
    const {items}=await pixel("/followups/claim",{kind:"thanks",lineAccountId:account});
    for (const [key,instruction] of Object.entries(items as Record<string,Row>)) {
      const id=Number(key);
      if (!Number.isSafeInteger(id) || id<=0 || String(id)!==key) throw new Error("Instruction");
      if (!await sql("INSERT OR IGNORE INTO deliveries(id,claimed_at) VALUES(?,?) RETURNING id",id,now).first()) continue;
      const {external_id,message,scheduled_at}=instruction;
      const friendId=String(external_id).split(":")[2];
      const due=timestamp(scheduled_at);
      if (external_id!==lineId(account,friendId) || typeof message!=="string" || !message.trim() ||
          due>Date.now() || Date.now()-due>=86400000) continue;
      const check=await pixel("/followups/check",{id,external_id,scheduled_at});
      if (check.approved!==true) continue;
      const result=await request(send,env.HARNESS_ORIGIN,"/api/messages/send",env.SEND_KEY!,
        {lineAccountId:account,friendId,message});
      if (result.sent!==true) throw new Error("Unconfirmed");
      await sql("UPDATE deliveries SET sent_at=? WHERE id=?",Date.now(),id).run();
      await report(id);
    }
  }

  for (const job of ["thanks","reservations","forms"]) {
    if (job==="thanks" && !env.SEND_KEY) continue;
    const lease=now+10*minute;
    if (!await sql("UPDATE jobs SET next_run=? WHERE job=? AND next_run<=? RETURNING job",lease,job,now).first()) continue;
    try {
      const status=await pixel("/bridge/status",{});
      if (status.enabled!==true) throw new Rejected(403);
      let remaining=0;
      if (job==="thanks") {
        if (status.followup===true) await deliver();
      } else remaining=await ingest(job);
      await sql(`UPDATE jobs SET last_success=CASE WHEN ?=0 THEN ? ELSE last_success END,next_run=?
        WHERE job=? AND next_run=?`,remaining,now,now+(job==="forms"?15:5)*minute,job,lease).run();
    } catch(e) {
      const delay=e instanceof Rejected && [401,403,429].includes(e.status)?60:15;
      await sql("UPDATE jobs SET next_run=? WHERE job=? AND next_run=?",now+delay*minute,job,lease).run();
    } finally {
      if (job==="thanks") await sql("UPDATE jobs SET pending=(SELECT count(*) FROM deliveries WHERE reported_at IS NULL) WHERE job='thanks'").run();
    }
  }
}

export default {
  fetch:(req:Request,env:Env)=>search(req,env),
  scheduled:(_event:ScheduledController,env:Env)=>poll(env)
};
