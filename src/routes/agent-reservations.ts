import { fail, json, type Body, type Context } from "../http.ts";
import { external } from "./links.ts";
import { bookingFields } from "./reservations.ts";
import { requireFeature } from "./features.ts";
import type { submission } from "./drafts.ts";

type SQL=Context["sql"];
export async function reservationDraft(sql:SQL,data:Body,previous?:Body) {
  const pair=external(data);
  if (previous && (previous.source_system!==pair.source_system || previous.external_id!==pair.external_id))
    fail(400,"外部予約の識別子は変更できません。");
  const fields=await bookingFields(sql,data);
  if (Object.keys(data).some(k=>!(Object.hasOwn(pair,k) || Object.hasOwn(fields,k))))
    fail(400,"予約項目を確認してください。");
  return {...fields,...pair,courses:JSON.parse(fields.courses)};
}

export async function submitBooking(db:D1Database,sql:SQL,token:number,input:Body,
    receipt:Awaited<ReturnType<typeof submission>>,usage:string) {
  if (!input.content || typeof input.content!=="object" || Array.isArray(input.content))
    fail(400,"予約内容を確認してください。");
  const {customer_external_id,customer_system,action="upsert",...data}=input.content as Body;
  const pair=external(data);
  const args=[pair.source_system,pair.external_id];
  const cancel=action==="cancel";
  if (!cancel && action!=="upsert") fail(400,"予約操作が不正です。");
  const old=await sql("SELECT * FROM reservations WHERE source_system=? AND external_id=?",...args).first();
  const pending=await sql(`SELECT id,version,token_id FROM drafts WHERE subtype='reservation' AND status='pending'
    AND json_extract(content,'$.source_system')=? AND json_extract(content,'$.external_id')=?`,...args).first();
  const conflict=()=>fail(409,"外部予約が変更済みか、操作できません。");
  if (old && (old.token_id!==token || !["pending","confirmed"].includes(String(old.status))) ||
      pending && pending.token_id!==token || cancel && !old && !pending) return conflict();
  let customer:unknown=old?.customer_id ?? null;
  let guard="1";
  const params:unknown[]=[];
  if (customer_external_id!==undefined || customer_system!==undefined) {
    await requireFeature(sql,"customer_links");
    const link=external({source_system:customer_system ?? pair.source_system,external_id:customer_external_id});
    const row=await sql("SELECT id,customer_id FROM customer_links WHERE source_system=? AND external_id=?",link.source_system,link.external_id).first();
    if (old && row && customer!==row.customer_id) return conflict();
    if (row) {
      customer=row.customer_id;
      guard="EXISTS(SELECT 1 FROM customer_links WHERE id=? AND customer_id=?)";
      params.push(row.id,customer);
    }
  }
  if (input.customer_id!=null && customer!==null && input.customer_id!==customer) return conflict();
  const content=cancel?null:await reservationDraft(sql,data);
  const direct=!!customer || cancel;
  const actor=String(token);
  const {key,hash,replay}=receipt;
  // Reserve quota and idempotency first. All later writes depend on changes() in this batch.
  if (old || pending) {
    const match=old ?? pending!;
    guard+=` AND EXISTS(SELECT 1 FROM ${old?"reservations":"drafts"} WHERE id=? AND version=?)`;
    params.push(match.id,match.version);
  } else {
    guard+=` AND NOT EXISTS(SELECT 1 FROM reservations WHERE source_system=? AND external_id=?)
      AND NOT EXISTS(SELECT 1 FROM drafts WHERE subtype='reservation' AND status='pending'
        AND json_extract(content,'$.source_system')=? AND json_extract(content,'$.external_id')=?)`;
    params.push(...args,...args);
  }
  const batch=[sql(`INSERT INTO drafts(customer_id,kind,subtype,source,token_id,idempotency_key,payload_hash,status,resolved_at)
    SELECT ?,'note','receipt','agent',?,?,?,'approved',CURRENT_TIMESTAMP WHERE ${guard} AND ${usage}<100
    ON CONFLICT DO NOTHING RETURNING id`,customer,token,key,hash,...params,actor,"submit")];
  if (pending) batch.push(sql(`UPDATE drafts SET status='rejected',resolved_at=CURRENT_TIMESTAMP,version=version+1
    WHERE changes()=1 AND id=?`,pending.id));
  const mine="token_id=? AND idempotency_key=?";
  if (!direct) {
    const raw=JSON.stringify(content);
    batch.push(sql(`UPDATE drafts SET subtype='reservation',status='pending',resolved_at=NULL,content=?,original=?
      WHERE changes()=1 AND ${mine}`,raw,raw,token,key));
  } else if (old || content) {
    // Keep changes to a confirmed service or assignee subject to staff review as well.
    const replace=old && content && (old.starts_at!==content.starts_at || old.ends_at!==content.ends_at ||
      old.status==="confirmed" && (old.courses!==JSON.stringify(content.courses) ||
        old.staff_id!==content.staff_id || old.memo!==content.memo));
    if (cancel || replace) batch.push(sql(`UPDATE reservations SET status='cancelled',version=version+1
      ${replace?",external_id=NULL,source_system=NULL":""} WHERE changes()=1 AND id=?`,old!.id));
    if (content) {
      const fields={...content,courses:JSON.stringify(content.courses),name:"",phone:""};
      const keys=Object.keys(fields);
      batch.push(old && !replace
        ? sql(`UPDATE reservations SET ${keys.map(k=>k+"=?")},version=version+1 WHERE changes()=1 AND id=?`,...Object.values(fields),old.id)
        : sql(`INSERT INTO reservations(customer_id,source,token_id,idempotency_key,${keys})
          SELECT ?,'agent',?,?,${keys.map(()=>"?")} WHERE changes()=1`,customer,token,key,...Object.values(fields)));
    }
    batch.push(sql(`UPDATE drafts SET reservation_id=(SELECT id FROM reservations WHERE source_system=? AND external_id=?)
      WHERE changes()=1 AND ${mine} RETURNING reservation_id`,...args,token,key));
  }
  batch.push(sql(`INSERT INTO audit_events(actor_type,actor_ref,action,target_type,target_id,result)
    SELECT 'agent',?,'submit',CASE WHEN reservation_id IS NULL THEN 'drafts' ELSE 'reservations' END,
      coalesce(reservation_id,id),'ok' FROM drafts WHERE changes()=1 AND ${mine}`,actor,token,key));
  const results=await db.batch<Body>(batch);
  const created=results[0].results[0];
  if (!created) {
    const retry=await replay();
    if (retry) return retry;
    if (await sql(`SELECT 1 WHERE ${usage}>=100`,actor,"submit").first()) fail(429,"本日の投入は100件までです。");
    return conflict();
  }
  return json({id:created.id,reservation_id:results.at(-2)?.results[0]?.reservation_id},{status:201});
}
