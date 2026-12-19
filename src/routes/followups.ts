import { audit, staffActor } from "../audit.ts";
import { body, fail, field, json, positive, type Body, type Context } from "../http.ts";
import { requireFeature } from "./features.ts";

type SQL=Context["sql"];
async function check(sql:SQL) {
  for (const key of ["line","followup","customer_links","drafts"]) await requireFeature(sql,key);
}
const enabled="(SELECT count(*) FROM feature_flags WHERE enabled=1 AND key IN ('line','followup','customer_links','drafts'))=4";
const linked=`SELECT v.id,v.course,v.courses,v.version,c.name,c.version customer_version,l.id link_id,l.external_id
  FROM visible_visits v JOIN visible_customers c ON c.id=v.customer_id
  JOIN customer_links l ON l.customer_id=c.id AND l.source_system='l-harness'`;

export async function followups(ctx:Context) {
  const {db,sql,user,method,url}=ctx;
  await check(sql);
  const actor=staffActor(user.id);
  if (method==="GET") {
    const visit=positive(Number(url.searchParams.get("visit_id")));
    const [rows]=await db.batch([sql(`SELECT id,kind,message,scheduled_at,approved_by,claimed_at,sent_at,link_id IS NULL stopped,
      (SELECT substr(external_id,-4) FROM customer_links WHERE id=followups.link_id) suffix
      FROM followups WHERE visit_id=? ORDER BY id`,visit),audit(db,actor,"list","followups")]);
    return json({items:rows.results});
  }
  if (method!=="POST") fail(405,"操作が不正です。");
  const input=await body(ctx.req);
  if (input.action==="approve") {
    const id=positive(input.id);
    const [approved]=await db.batch([
      sql(`UPDATE followups SET approved_by=? WHERE id=? AND approved_by IS NULL AND ${enabled}
        AND EXISTS(SELECT 1 FROM (${linked}) x WHERE x.id=followups.visit_id AND x.link_id=followups.link_id) RETURNING id`,user.id,id),
      audit(db,actor,"approve","followups",{id,onMiss:"conflict"})
    ]);
    if (!approved.results.length) fail(409,"承認済み、または紐付けが変更されています。");
    return json({id});
  }
  const visit=positive(input.visit_id), kind=input.kind;
  if (kind!=="thanks" && kind!=="reminder") fail(400,"種別を選んでください。");
  const row=await sql(linked+" WHERE v.id=?",visit).first();
  if (!row) fail(409,"先に顧客の l-harness 紐付けを確認してください。");
  const next=field(input,"next_date",10,kind==="reminder");
  if (next && (!/^\d{4}-\d\d-\d\d$/.test(next) || !Number.isFinite(Date.parse(next)) ||
      new Date(next).toISOString().slice(0,10)!==next)) fail(400,"次回目安日を確認してください。");
  const template=String((await sql("SELECT message FROM followup_templates WHERE kind=?",kind).first())?.message);
  if (!next && template.includes("{次回目安日}")) fail(400,"次回目安日を入力してください。");
  const values:Body={顧客名:row.name,施術名:row.course || "施術",次回目安日:next};
  let message=template.replace(/\{(顧客名|施術名|次回目安日)\}/g,(_,k)=>String(values[k]));
  if (kind==="thanks") {
    const care=JSON.parse(String((await sql("SELECT care FROM line_settings").first())?.care));
    const courses:string[]=row.courses?JSON.parse(String(row.courses)):[row.course];
    for (const course of new Set(courses)) if (Object.hasOwn(care,course))
      message+="\n"+course+"："+care[course];
  }
  const time=field(input,"time",5) || "10:00";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail(400,"時刻を確認してください。");
  const date=kind==="thanks"?new Date():new Date(next+"T"+time+":00+09:00");
  if (kind==="reminder" && +date<=Date.now()) fail(400,"未来の日時を指定してください。");
  const [created]=await db.batch<Body>([
    sql(`INSERT INTO followups(visit_id,link_id,kind,message,scheduled_at,created_by)
      SELECT id,link_id,?,?,?,? FROM (${linked}) WHERE id=? AND link_id=? AND version=? AND customer_version=? AND ${enabled}
      ON CONFLICT DO NOTHING RETURNING id`,kind,message,date.toISOString(),user.id,visit,row.link_id,row.version,row.customer_version),
    audit(db,actor,"create","followups",{insertedId:true,onMiss:"conflict"})
  ]);
  if (!created.results.length) fail(409,"作成済み、または来店情報が変更されています。");
  return json(created.results[0],{status:201});
}

export async function delivery(db:D1Database,sql:SQL,token:number,path:string,input:Body,bridge=false) {
  await check(sql);
  const actor={type:"agent" as const,ref:String(token)};
  const valid="EXISTS(SELECT 1 FROM agent_tokens WHERE id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP))";
  const fresh="julianday(f.scheduled_at) BETWEEN julianday('now','-1 day') AND julianday('now')";
  if (path==="/followups/check") {
    const row=await sql(`SELECT 1 FROM followups f JOIN (${linked}) x ON x.id=f.visit_id AND x.link_id=f.link_id
      WHERE f.id=? AND f.claimed_by=? AND f.approved_by IS NOT NULL AND f.sent_at IS NULL AND f.kind='thanks'
      AND x.external_id=? AND f.scheduled_at=? AND ${fresh} AND ${enabled} AND ${valid}`,
      positive(input.id),token,field(input,"external_id",200,true),field(input,"scheduled_at",40,true),token).first();
    return json({approved:!!row});
  }
  if (path==="/followups/report") {
    const id=positive(input.id);
    if (input.sent!==true) fail(400,"送信完了時のみ報告してください。");
    const [result]=await db.batch([sql(`UPDATE followups SET sent_at=CURRENT_TIMESTAMP WHERE id=? AND claimed_by=?
      AND sent_at IS NULL AND ${valid} RETURNING id`,id,token,token),
      audit(db,actor,"sent","followups",{id,onMiss:"skip"})]);
    if (!result.results.length && !await sql("SELECT 1 FROM followups WHERE id=? AND claimed_by=? AND sent_at IS NOT NULL",id,token).first())
      fail(409,"送信結果を照合してください。");
    return json({id});
  }
  const kind=input.kind;
  if (kind!=="thanks" && kind!=="reminder") fail(400,"種別を指定してください。");
  const account=bridge?field(input,"lineAccountId",96,true):"";
  if (bridge && (kind!=="thanks" || !/^[A-Za-z0-9_-]+$/.test(account))) fail(400,"送信対象を確認してください。");
  // Claim one instruction before returning it. Never lease it back on timeout.
  const [rows]=await db.batch<Body>([
    sql(`UPDATE followups SET claimed_by=?,claimed_at=CURRENT_TIMESTAMP
      WHERE ${enabled} AND ${valid} AND id=(SELECT f.id FROM followups f JOIN (${linked}) x
        ON x.id=f.visit_id AND x.link_id=f.link_id WHERE f.kind=? AND f.approved_by IS NOT NULL
        AND f.claimed_at IS NULL AND f.sent_at IS NULL
        ${bridge?`AND ${fresh} AND instr(x.external_id,?)=1`:""} ORDER BY f.scheduled_at,f.id LIMIT 1)
      RETURNING id,(SELECT external_id FROM customer_links WHERE id=followups.link_id) external_id,message,scheduled_at`,token,token,kind,...bridge?["lh:"+account+":"]:[]),
    audit(db,actor,"claim","followups",{onMiss:"skip"})
  ]);
  const row=rows.results[0];
  if (!row) return json({items:{}});
  const {id,...instruction}=row;
  return json({items:{[String(id)]:instruction}});
}
