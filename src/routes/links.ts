import { audit, staffActor } from "../audit.ts";
import { requireFeature } from "./features.ts";
import { lineIcon } from "../line-identity.ts";
import { body, fail, field, json, positive, type Body, type Context } from "../http.ts";

export function external(data:Body) {
  const source_system=field(data,"source_system",60,true).toLowerCase();
  const external_id=field(data,"external_id",400,true);
  if (!/^[a-z0-9_.-]+$/.test(source_system) || data.external_id!==external_id ||
    /[\s\x00-\x1f\x7f]/u.test(external_id) || [...external_id].length>200)
    fail(400,"システム名と外部ID（空白なし、200文字以内）を確認してください。");
  return {source_system,external_id};
}
export const linkConflict="紐付けが競合しています。登録内容を確認してください。";
export async function links(ctx:Context,id:number|null,configured=false) {
  const {db,sql,user,method,url,req}=ctx;
  const actor=staffActor(user.id);
  if (!id && method==="GET") {
    const customer=positive(Number(url.searchParams.get("customer_id")));
    const [rows]=await db.batch<Body>([sql(`SELECT id,source_system,'…'||CASE WHEN length(external_id)>4 THEN substr(external_id,-4) ELSE '' END masked_id,method,linked_at,line_display_name,line_picture_url
      FROM customer_links WHERE customer_id=? ORDER BY source_system`,customer),audit(db,actor,"list","customer_links",{customer})]);
    const lineSearch=configured && !!await sql("SELECT 1 FROM feature_flags WHERE key='line' AND enabled=1").first();
    return json({items:rows.results.map(link=>({...link,line_picture_url:lineIcon(link.line_picture_url)})),lineSearch});
  }
  if (id && method==="DELETE") {
    const link=await sql("SELECT source_system,customer_id FROM customer_links WHERE id=?",id).first<{source_system:string;customer_id:number}>();
    if (link?.source_system==="l-harness") await requireFeature(sql,"line");
    const [result]=await db.batch([sql(`DELETE FROM customer_links WHERE id=? AND customer_id=? AND
      (source_system!='l-harness' OR (SELECT enabled FROM feature_flags WHERE key='line')=1) RETURNING id`,id,link?.customer_id ?? null),
      audit(db,actor,"unlink","customer_links",{id,customer:link?.customer_id,onMiss:"conflict"})]);
    if (!result.results.length) fail(409,"解除済みです。");
    return json({});
  }
  if (id || method!=="POST") fail(405,"操作が不正です。");
  const data=await body(req);
  const c=positive(data.customer_id);
  const {source_system,external_id}=external(data);
  if (source_system==="l-harness") await requireFeature(sql,"line");
  const [result]=await db.batch([sql(`INSERT INTO customer_links(customer_id,source_system,external_id,method,linked_by)
    SELECT id,?,?,'manual',? FROM visible_customers WHERE id=? ON CONFLICT DO NOTHING RETURNING id`,source_system,external_id,user.id,c),
    audit(db,actor,"link","customer_links",{customer:c,insertedId:true,onMiss:"conflict"})]);
  if (!result.results.length) fail(409,linkConflict);
  return json(result.results[0],{status:201});
}
