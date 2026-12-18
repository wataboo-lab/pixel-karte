import { audit, staffActor } from "../audit.ts";
import { body, fail, field, json, positive, type Body, type Context } from "../http.ts";
import { customerId, visible } from "./tasks.ts";
import { validateCounseling } from "./phase0b.ts";
import { visit } from "./visits.ts";

export const eraseExpired=`UPDATE reservations SET name='',phone='',memo='',courses='[]',staff_id=NULL,
  reopen_reason=NULL,external_id=NULL,source_system=NULL,erased=1,version=version+1
  WHERE erased=0 AND status IN ('visited','cancelled','no_show')
  AND date(starts_at,'+9 hours','+2 years')<=date('now','+9 hours')`;

export async function bookingFields(sql:Context["sql"],data:Body,old?:Body) {
  const staff_id=customerId(data.staff_id);
  await validateCounseling({sql},{staff_id},old);
  const {visited_at:starts_at,courses}=visit({visited_at:data.starts_at,courses:data.courses ?? []});
  const {visited_at:ends_at}=visit({visited_at:data.ends_at});
  if (ends_at<=starts_at) fail(400,"終了日時は開始日時より後にしてください。");
  return {starts_at,ends_at,courses,staff_id,memo:field(data,"memo",5000),
    name:field(data,"name",100),phone:field(data,"phone",40)};
}
const columns="r.id,r.version,r.customer_id,r.name,r.phone,r.starts_at,r.ends_at,r.courses,r.staff_id,r.memo,r.source,r.status,r.visit_id,r.erased";
const read=(r:Body)=>r.erased
  ? {id:r.id,starts_at:r.starts_at,ends_at:r.ends_at,status:r.status,erased:1,courses:[]}
  : {...r,courses:JSON.parse(String(r.courses))};
const transitions:Record<string,string[]>={pending:["confirmed","cancelled","no_show"],confirmed:["visited","cancelled","no_show"]};

export async function reservations(ctx:Context,id:number|null) {
  const {sql,db,user,req,url,method}=ctx;
  const actor=staffActor(user.id);
  if (method!=="GET" || url.searchParams.get("count")!=="1" || id) await sql(eraseExpired).run();
  if (method==="GET") {
    const p=url.searchParams;
    if (!id && p.get("count")==="1") return json(await sql(`SELECT
      EXISTS(SELECT 1 FROM reservations WHERE status='pending' AND starts_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now')) pending,
      count(*) today FROM reservations WHERE date(starts_at,'+9 hours')=date('now','+9 hours') AND status NOT IN ('cancelled','no_show')`).first());
    const c=p.get("customer_id");
    const day=p.get("date") ?? new Date(Date.now()+32400000).toISOString().slice(0,10);
    const start=Date.parse(day+"T00:00:00+09:00");
    const days=Number(p.get("days") ?? 1);
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(start) ||
      new Date(start+32400000).toISOString().slice(0,10)!==day || ![1,7].includes(days)) fail(400,"表示期間を確認してください。");
    const query=id?sql(`SELECT ${columns},CASE WHEN r.erased=0 THEN c.name END customer_name FROM reservations r LEFT JOIN visible_customers c ON c.id=r.customer_id WHERE r.id=?`,id):
      c?sql("SELECT starts_at,status FROM reservations WHERE customer_id=? AND status IN ('cancelled','no_show') ORDER BY starts_at DESC",positive(Number(c))):
      sql(`SELECT ${columns},CASE WHEN r.erased=0 THEN c.name END customer_name FROM reservations r LEFT JOIN visible_customers c ON c.id=r.customer_id
        WHERE starts_at>=? AND starts_at<? ORDER BY starts_at,r.id`,new Date(start).toISOString(),new Date(start+days*86400000).toISOString());
    const [rows]=await db.batch<Body>([query,audit(db,actor,id?"read":"list","reservations",{id})]);
    if (id && !rows.results.length) fail(404,"予約が見つかりません。");
    return json(id?read(rows.results[0]):{items:c?rows.results:rows.results.map(read)});
  }
  if (method!==(id?"PUT":"POST")) fail(405,"操作が不正です。");
  const input=await body(req);
  const old=id?await sql("SELECT * FROM reservations WHERE id=?",id).first():null;
  if (id && !old) fail(404,"予約が見つかりません。");
  if (old && (old.erased || old.version!==positive(input.version))) fail(409,"変更または内容消去済みです。");
  const status=input.status ?? old?.status ?? "pending";
  const reopen=old && !transitions[String(old.status)];
  const allowed=old?(reopen?["pending"]:[old.status,...transitions[String(old.status)]]):["pending","confirmed"];
  if (typeof status!=="string" || !allowed.includes(status)) fail(400,"予約状態を確認してください。");
  const reason=reopen?field(input,"reason",500,true):old?.reopen_reason ?? null;
  const customer_id=customerId(input.customer_id===undefined?old?.customer_id:input.customer_id);
  if (old?.customer_id && old.customer_id!==customer_id) fail(400,"対象顧客は変更できません。");
  const data={...old,courses:old?JSON.parse(String(old.courses)):[],...input};
  const fields={...await bookingFields(sql,data,old ?? undefined),customer_id,status,reopen_reason:reason};
  if (!customer_id && !fields.name) fail(400,"顧客を選択するか新規客名を入力してください。");
  if (customer_id) fields.name=fields.phone="";
  const warnings=[];
  if (fields.staff_id && !["cancelled","no_show"].includes(status) && await sql(`SELECT 1 FROM reservations
    WHERE staff_id=? AND id<>? AND status NOT IN ('cancelled','no_show') AND starts_at<? AND ends_at>? LIMIT 1`,
    fields.staff_id,id ?? 0,fields.ends_at,fields.starts_at).first()) warnings.push("同じ担当の予約と時間が重なっています。");
  const digits=fields.phone.normalize("NFKC").replace(/\D/g,"");
  if (digits && await sql(`SELECT 1 FROM visible_customers WHERE replace(replace(replace(replace(phone,'-',''),' ',''),'(',''),')','')=? LIMIT 1`,digits).first())
    warnings.push("同じ電話番号の既存顧客がいます。顧客を確認してください。");
  if (input.preview===true) return json({warnings});
  const keys=Object.keys(fields);
  const mutation=id?sql(`UPDATE reservations SET ${keys.map(k=>k+"=?")},version=version+1 WHERE id=? AND version=? AND ${visible} RETURNING id,version,status`,
    ...Object.values(fields),id,input.version,customer_id,customer_id):
    sql(`INSERT INTO reservations(${keys}) SELECT ${keys.map(()=>"?")} WHERE ${visible} RETURNING id,version,status`,...Object.values(fields),customer_id,customer_id);
  const [result]=await db.batch<Body>([mutation,audit(db,actor,reopen?"reopen":id?"update":"create","reservations",
    {id,customer:customer_id,insertedId:!id,onMiss:"conflict"})]);
  if (!result.results.length) fail(409,"顧客または予約が変更されています。");
  return json({...result.results[0],warnings},{status:id?200:201});
}
