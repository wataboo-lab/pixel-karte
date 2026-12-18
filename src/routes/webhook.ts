import { attempts, digest, equal } from "../password.ts";
import type { Env } from "../auth.ts";
import { rawBody, type Body } from "../http.ts";
import { audit } from "../audit.ts";
import { external } from "./links.ts";

const encode=new TextEncoder();
async function hmac(secret:string,bytes:Uint8Array) {
  const key=await crypto.subtle.importKey("raw",encode.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const mac=await crypto.subtle.sign("HMAC",key,bytes);
  return Array.from(new Uint8Array(mac),b=>b.toString(16).padStart(2,"0")).join("");
}
export function signingKey(master:string,nonce:string) {
  return hmac(master,encode.encode("pixel-karte/l-harness/v1/"+nonce));
}
const empty=(status=204)=>new Response(null,{status});
const enabled="(SELECT count(*) FROM feature_flags WHERE enabled=1 AND key IN ('line','drafts','customer_links'))=3";

export async function webhook(req:Request,env:Env) {
  const db=env.DB, master=env.LINE_WEBHOOK_MASTER;
  if (req.method!=="POST" || !master || master.length<32) return empty(404);
  const {sql,reserve}=attempts(db);
  const generation=await sql(`SELECT nonce,issuer FROM webhook_generation WHERE ${enabled}`).first<{nonce:string;issuer:number}>();
  if (!generation) return empty(404);
  const ip=await digest("webhook:"+ (req.headers.get("CF-Connecting-IP") || "local"));
  if (await sql("SELECT 1 FROM login_attempts WHERE key=? AND until_at>unixepoch() AND attempts>=5",ip).first()) return empty(403);
  const bytes=req.body?await rawBody(req,65536):new Uint8Array();
  const signature=req.headers.get("X-Webhook-Signature") ?? "";
  if (!/^[a-f0-9]{64}$/.test(signature) || !equal(signature,await hmac(await signingKey(master,generation.nonce),bytes))) {
    await db.batch([sql("DELETE FROM login_attempts WHERE until_at<=unixepoch()"),reserve(ip,5)]);
    return empty(403);
  }
  await sql("DELETE FROM login_attempts WHERE key=?",ip).run();
  let event:Body;
  try { event=JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(bytes)); }
  catch {return empty(400);}
  const rawType=event?.event_type ?? event?.event ?? event?.type;
  const aliases:Record<string,string>={"friend.added":"friend_add","friend_add":"friend_add","message.received":"message_received","message_received":"message_received","tag.changed":"tag_change","tag_change":"tag_change","friend.tagged":"tag_change","tag.added":"tag_change"};
  const type=typeof rawType==="string"?aliases[rawType]:undefined;
  const data=(event.data ?? event.payload ?? event) as Body;
  if (!type) {
    // Record unknown event types (name only) so format mismatches are visible.
    const label=typeof rawType==="string"?rawType.slice(0,100):"unknown";
    const key=await digest(JSON.stringify(["unknown",label,Date.now()]));
    await sql("INSERT INTO webhook_events(event_key,event_type,friend_id,occurred_at,state) VALUES(?,?,?,datetime('now'),'ignored')",key,label,"").run();
    return empty();
  }
  const message=type==="message_received", tag=type==="tag_change";
  const format=data.message_type ?? (data.message as Body)?.type;
  if (message && format && format!=="text") return empty();
  const friend=external({source_system:"l-harness",external_id:data.friend_id ?? data.friendId ?? data.user_id ?? data.userId ?? data.line_user_id ?? event.friend_id ?? event.friendId}).external_id;
  const when=event.occurred_at ?? event.timestamp ?? event.created_at ?? data.occurred_at ?? data.timestamp ?? data.created_at ?? new Date().toISOString();
  if (typeof when!=="string" && typeof when!=="number") return empty(400);
  const date=new Date(typeof when==="number" && when<1e12?when*1000:when);
  if (!Number.isFinite(+date)) return empty(400);
  const at=date.toISOString();
  const id=event.event_id ?? event.id ?? data.event_id;
  const key=await digest(JSON.stringify(id==null || id===""?[friend,type,at]:["id",id]));
  const lookup="SELECT customer_id FROM customer_links WHERE source_system='l-harness' AND external_id=?";
  const c=(await sql(lookup,friend).first())?.customer_id ?? null;
  const rawTag=data.tag_name ?? data.tagName ?? (data.tag as Body)?.name ?? data.tag;
  const name=typeof rawTag==="string"?[...rawTag.trim()].slice(0,100).join(""):"";
  if (tag && (!name || name.includes("\0"))) return empty(400);
  const group=!c?"prospect:"+await digest(friend):message?"inquiry:"+c:"tag:"+key;
  // L Harness uses camelCase elsewhere (e.g. friendName in form answers), so
  // accept the plausible spellings at the top level and one level down.
  const nameOf=(v:unknown)=>typeof v==="string"&&v.trim()?v:undefined;
  const nested=(o:Body|undefined)=>nameOf(o?.display_name) ?? nameOf(o?.displayName) ?? nameOf(o?.name);
  const rawName=nameOf(data.display_name) ?? nameOf(data.displayName) ?? nameOf(data.friendName) ?? nameOf(data.friend_name)
    ?? nameOf(data.userName) ?? nameOf(data.user_name) ?? nameOf(data.name)
    ?? nested(data.profile as Body) ?? nested(data.friend as Body) ?? nested(data.user as Body) ?? nested(data.sender as Body)
    ?? nameOf(event.friendName) ?? nameOf(event.displayName) ?? nested(event.profile as Body) ?? nested(event.friend as Body);
  const displayName=rawName?[...rawName.trim()].slice(0,50).join(""):"";
  // Key paths only (never values), nested so a name hiding one level down is visible.
  const keyPaths=(o:unknown,prefix:string,depth:number,out:string[])=>{
    if (!o || typeof o!=="object" || Array.isArray(o) || depth>3 || out.length>=80) return;
    for (const k of Object.keys(o as Body)) {
      if (out.length>=80) return;
      const path=prefix?prefix+"."+k:k;
      out.push(path);
      keyPaths((o as Body)[k],path,depth+1,out);
    }
  };
  const payloadKeys:string[]=[];
  keyPaths(event,"",0,payloadKeys);
  const content=JSON.stringify(!c?{evidence:"LINE 見込み客",payload_keys:payloadKeys,...(displayName?{display_name:displayName}:{})}:message?{text:"LINE 問い合わせ対応"}:{memo:"LINE タグ変更："+name});
  const create=c?message || tag:!tag;
  if (c && message && !await sql("SELECT 1 FROM feature_flags WHERE key='tasks' AND enabled=1").first()) return empty(403);
  // Reserve the event and associate its review in a single transaction, including concurrent deliveries.
  const batch=[sql(`INSERT INTO webhook_events(event_key,event_type,friend_id,occurred_at)
    SELECT ?,?,?,? WHERE ${enabled} AND EXISTS(SELECT 1 FROM webhook_generation WHERE nonce=?)
    AND (${lookup}) IS ? ON CONFLICT DO NOTHING RETURNING state`,key,type,friend,at,generation.nonce,friend,c ?? null)];
  if (create) batch.push(sql(`INSERT INTO drafts(customer_id,kind,subtype,source,created_by,content,original,line_group,line_at)
    SELECT ?,?,?,'form',?,?,?,?,? WHERE changes()=1
    ON CONFLICT(line_group) WHERE status='pending' DO UPDATE SET
    line_at=max(drafts.line_at,excluded.line_at),content=excluded.content,version=drafts.version+1`,
    c ?? null,c && message?"task":"note",c?null:"link",generation.issuer,content,content,group,at),
    sql(`UPDATE webhook_events SET state='pending',draft_id=(SELECT id FROM drafts WHERE line_group=? AND status='pending')
      WHERE changes()=1 AND event_key=?`,group,key));
  if (!c && tag) batch.push(sql(`UPDATE webhook_events SET
    state=CASE WHEN EXISTS(SELECT 1 FROM drafts WHERE line_group=? AND status='pending') THEN 'pending' ELSE 'ignored' END,
    draft_id=(SELECT id FROM drafts WHERE line_group=? AND status='pending')
    WHERE event_key=? AND changes()=1`,group,group,key));
  batch.push(audit(db,{type:"webhook",ref:"l-harness"},create?"draft":!c && tag?"tag_notice":"ignore","webhook_events",{onMiss:"skip"}));
  const [receipt]=await db.batch(batch);
  // A concurrent rotation or unlink must not acknowledge an unprocessed event.
  if (!receipt.results.length && !await sql("SELECT 1 FROM webhook_events WHERE event_key=?",key).first()) return empty(409);
  return empty();
}

export async function expireEvents(db:D1Database) {
  const expired="received_at<=datetime('now','-90 days')";
  await db.batch([
    db.prepare(`INSERT INTO webhook_totals SELECT date(received_at),count(*) FROM webhook_events WHERE ${expired}
      GROUP BY date(received_at) ON CONFLICT(day) DO UPDATE SET total=total+excluded.total`).bind(),
    db.prepare("DELETE FROM webhook_events WHERE "+expired).bind()
  ]);
}
