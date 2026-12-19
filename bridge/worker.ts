import { candidates, lineId } from "../src/line-identity.ts";
import { body, field, json } from "../src/http.ts";

type Env = {
  STATE:D1Database;
  HARNESS?:Fetcher;
  PIXEL?:Fetcher;
  DISABLE_SEND?:string;
  LINE_ACCOUNT_ID:string;
  HARNESS_ORIGIN:string;
  PIXEL_ORIGIN:string;
  STAFF_KEY:string;
  OWNER_KEY:string;
  FORM_IDS?:string;
  PIXEL_TOKEN:string;
  SEARCH_TOKEN:string;
};
type Fetch = typeof fetch;
function transport(binding:Fetcher|undefined,send?:Fetch):Fetch {
  if (binding) return (url,init)=>binding.fetch(url,init);
  if (send) return send;
  throw new Error("Missing service binding");
}
type Row = Record<string,unknown>;
const minute=60000;
class Rejected extends Error {
  status:number;
  constructor(status:number) {super("Upstream rejected");this.status=status;}
}

async function request(send:Fetch,origin:string,path:string,key:string,data?:unknown,idempotencyKey?:string) {
  if (!key || new URL(origin).origin!==origin || !origin.startsWith("https://")) throw new Error("Configuration");
  const r=await send(origin+path,{
    method:data===undefined?"GET":"POST",redirect:"manual",signal:AbortSignal.timeout(15000),
    headers:{Authorization:"Bearer "+key,"Content-Type":"application/json",
      ...(idempotencyKey?{"Idempotency-Key":idempotencyKey}:{})},
    body:JSON.stringify(data)
  });
  if (!r.ok) throw new Rejected(r.status);
  return await r.json<Row>();
}

export async function search(req:Request,env:Env,send?:Fetch) {
  const reply=(status:number)=>new Response(null,{status});
  if (req.method!=="POST" || new URL(req.url).pathname!=="/search") return reply(404);
  if (!env.SEARCH_TOKEN || req.headers.get("Authorization")!=="Bearer "+env.SEARCH_TOKEN) return reply(403);
  try {
    const input=await body(req,1024);
    const term=field(input,"search",100).toLowerCase();
    const start=input.offset ?? 0;
    const limit=input.limit ?? 100;
    if (typeof start!=="number" || !Number.isSafeInteger(start) || start<0) return reply(400);
    if (typeof limit!=="number" || !Number.isInteger(limit) || limit<1 || limit>5000) return reply(400);
    lineId(env.LINE_ACCOUNT_ID,"check");
    const matches=new Map<string,{item:ReturnType<typeof candidates>[number];added:number}>();
    for (let offset=0;;offset+=100) {
      const query=new URLSearchParams({lineAccountId:env.LINE_ACCOUNT_ID,limit:"100",offset:String(offset)});
      const result=await request(transport(env.HARNESS,send),env.HARNESS_ORIGIN,"/api/friends?"+query,env.STAFF_KEY);
      const page=result.data as Row;
      if (result.success!==true || !Array.isArray(page?.items)) throw new Error("Search");
      for (const row of page.items) {
        if (typeof row?.displayName!=="string" || !row.displayName.toLowerCase().includes(term) ||
          (input.id!==undefined && row.id!==input.id)) continue;
        const [item]=candidates([row],env.LINE_ACCOUNT_ID);
        if (!item) continue;
        const added=typeof row.createdAt==="number"?row.createdAt:Date.parse(row.createdAt);
        matches.set(item.id,{item,added:Number.isFinite(added)?added:0});
      }
      if (!page.hasNextPage || (input.id!==undefined && matches.size)) break;
      if (page.items.length!==100 || offset>=4900) throw new Error("Incomplete search");
    }
    const ordered=[...matches.values()].sort((left,right)=>right.added-left.added);
    return json({items:ordered.slice(start,start+limit).map(entry=>entry.item),hasNextPage:ordered.length>start+limit},
      {headers:{"Cache-Control":"no-store"}});
  } catch(e) {return reply(e instanceof Response?400:502);}
}

function timestamp(value:unknown) {
  if (typeof value!=="string" || !/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)))
    throw new Error("Timestamp");
  return Date.parse(value);
}

function bookingRevision(value:unknown) {
  if (typeof value!=="string" || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,3})?$/.test(value))
    throw new Error("JST");
  const local=value.replace(" ","T");
  const revision=timestamp(local+"+09:00");
  if (!new Date(revision+9*60*minute).toISOString().startsWith(local)) throw new Error("JST");
  return revision;
}

async function project(r:Row,account:string,formId?:string) {
  if (formId) {
    if (r.formId!==formId || (r.lineAccountId!=null && r.lineAccountId!==account)) throw new Error("Form");
    const form_id=field(r,"formId",200,true),response_id=field(r,"id",200,true);
    if (!r.data || typeof r.data!=="object" || Array.isArray(r.data)) throw new Error("Answers");
    const answers=Object.fromEntries(Object.entries(r.data).filter(([key])=>
      !/^(message|body|text|replytoken|messagetext|messagebody|eventdata)$/i.test(key.replace(/[_-]/g,""))));
    for (const [key,value] of Object.entries(answers)) {
      if (Array.isArray(value) && value.every(v=>typeof v==="string")) answers[key]=value.join("\n");
      else if (typeof value!=="string") throw new Error("Answer");
    }
    return {id:JSON.stringify([account,form_id,response_id]),revision:0,path:"/forms",
      data:{schema_version:1,form_id,response_id,friend_id:lineId(account,r.friendId),
        friend_name:r.friendName==null?undefined:field(r,"friendName",120),answers}};
  }
  if (r.line_account_id!==account) throw new Error("Account");
  const id=lineId(account,r.id),revision=bookingRevision(r.updated_at);
  if (r.status!=="requested" && r.status!=="confirmed" && r.status!=="cancelled") throw new Error("Status");
  const status=r.status==="requested"?"pending":r.status;
  const pair={source_system:"l-harness",external_id:id};
  const content=status==="cancelled"?{...pair,action:"cancel"}:{...pair,customer_system:"l-harness",
    customer_external_id:lineId(account,r.friend_id),starts_at:field(r,"starts_at",50,true),
    ends_at:field(r,"ends_at",50,true),courses:[field(r,"menu_name",120,true)]};
  const bytes=new TextEncoder().encode(JSON.stringify([id,revision]));
  const idempotency_key=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),v=>v.toString(16).padStart(2,"0")).join("");
  return {id,revision,path:"/drafts",data:{schema_version:1,kind:"reservation",idempotency_key,content,
    source_status:status,source_updated_at:new Date(revision).toISOString()}};
}

export async function poll(env:Env,send?:Fetch,now=Date.now()) {
  const sql=(q:string,...args:unknown[])=>env.STATE.prepare(q).bind(...args);
  const harness=transport(env.HARNESS,send);
  const pixel=(path:string,data:unknown)=>request(transport(env.PIXEL,send),env.PIXEL_ORIGIN,"/api/v1/agent"+path,env.PIXEL_TOKEN,data);
  const account=env.LINE_ACCOUNT_ID;
  lineId(account,"check");

  const formIds=[...new Set((env.FORM_IDS??"").split(",").map(x=>x.trim()).filter(Boolean))];
  async function ingest(job:string) {
    const sources=job==="forms"?formIds:[undefined];
    const seen=new Map((await sql("SELECT item_id,revision FROM received WHERE job=?",job)
      .all<{item_id:string,revision:number}>()).results.map(r=>[r.item_id,r.revision]));
    const deferred=new Map((await sql("SELECT item_id,revision,retry_at FROM deferred WHERE job=?",job)
      .all<{item_id:string,revision:number,retry_at:number}>()).results.map(r=>[r.item_id,r]));
    const queue=new Map<string,Awaited<ReturnType<typeof project>>>();
    let invalid=0;
    for (const formId of sources) {
      if (formId) lineId(account,formId);
      const path=formId?"/api/forms/"+formId+"/submissions":
        "/api/booking/admin/requests?"+new URLSearchParams({account_id:account,status:"all"});
      const result=await request(harness,env.HARNESS_ORIGIN,path,env.OWNER_KEY);
      const items=formId?(result.success===true?result.data:null):result.requests;
      if (!Array.isArray(items)) throw new Error("List");
      for (const row of items) {
        try {
          const item=await project(row,account,formId);
          if (item.revision>(queue.get(item.id)?.revision ?? seen.get(item.id) ?? -1)) queue.set(item.id,item);
        } catch {invalid++;}
      }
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

  class InvalidClaim extends Error {}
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
    if (!items || typeof items!=="object" || Array.isArray(items) || Object.keys(items).length>1)
      throw new InvalidClaim();
    for (const [key,instruction] of Object.entries(items as Record<string,Row>)) {
      const id=Number(key);
      if (!Number.isSafeInteger(id) || id<=0 || String(id)!==key) throw new InvalidClaim();
      if (!await sql("INSERT OR IGNORE INTO deliveries(id,claimed_at) VALUES(?,?) RETURNING id",id,now).first()) continue;
      const {external_id,message,scheduled_at}=instruction;
      const friendId=String(external_id).split(":")[2];
      const due=timestamp(scheduled_at);
      if (external_id!==lineId(account,friendId) || typeof message!=="string" || !message.trim() ||
          due>Date.now() || Date.now()-due>=86400000) continue;
      const check=await pixel("/followups/check",{id,external_id,scheduled_at});
      if (check.approved!==true) continue;
      const result=await request(harness,env.HARNESS_ORIGIN,"/api/friends/"+friendId+"/messages",env.OWNER_KEY,
        {messageType:"text",content:message,trackLinks:false},"pixel-thanks-"+account+"-"+id);
      const messageId=(result.data as Row)?.messageId;
      if (result.success!==true || typeof messageId!=="string" || !messageId.trim()) throw new Error("Unconfirmed");
      await sql("UPDATE deliveries SET sent_at=? WHERE id=?",Date.now(),id).run();
      await report(id);
    }
  }

  for (const job of ["thanks","reservations","forms"]) {
    const lease=now+10*minute;
    if (!await sql("UPDATE jobs SET next_run=? WHERE job=? AND next_run<=? RETURNING job",lease,job,now).first()) continue;
    let enabled=false,state="ok";
    try {
      const status=await pixel("/bridge/status",{});
      if (status.enabled!==true) throw new Rejected(403);
      enabled=true;
      if (!env.OWNER_KEY) throw new Error("Configuration");
      let remaining=0;
      if (job==="thanks") {
        if (status.followup===true && env.DISABLE_SEND!=="true") await deliver();
        else state="disabled";
      } else if (job==="forms" && !formIds.length) state="disabled";
      else {
        remaining=await ingest(job);
        if (remaining) state="retry";
      }
      await sql(`UPDATE jobs SET last_success=CASE WHEN ?=0 THEN ? ELSE last_success END,next_run=?
        WHERE job=? AND next_run=?`,remaining,now,now+(job==="forms"?15:5)*minute,job,lease).run();
    } catch(e) {
      state=e instanceof InvalidClaim?"stopped":"retry";
      const delay=e instanceof Rejected && [401,403,429].includes(e.status)?60:15;
      await sql("UPDATE jobs SET next_run=? WHERE job=? AND next_run=?",now+delay*minute,job,lease).run();
    }
    if (!enabled) continue;
    if (job==="thanks") {
      const counts=await sql("SELECT count(*) pending,count(*)-count(sent_at) stopped FROM deliveries WHERE reported_at IS NULL")
        .first<{pending:number,stopped:number}>();
      if (!counts) throw new Error("Counts");
      await sql("UPDATE jobs SET pending=? WHERE job='thanks'",counts.pending).run();
      if (counts.stopped || state==="stopped") state="stopped";
      else if (counts.pending) state="reporting";
    }
    const row=await sql("SELECT pending FROM jobs WHERE job=?",job).first<{pending:number}>();
    // A failed status update must never trigger delivery again.
    try {await pixel("/bridge/report",{job,pending:row?.pending,state});}
    catch { /* The owner sees the last report age until the next poll. */ }
  }
}

export default {
  fetch:(req:Request,env:Env)=>search(req,env),
  scheduled:(_event:ScheduledController,env:Env)=>poll(env)
};
