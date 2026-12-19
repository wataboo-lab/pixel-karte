import { audit } from "../audit.ts";
import { fail, field, json, type Body, type Context } from "../http.ts";
import { digest } from "../password.ts";
import { validate } from "./drafts.ts";
import { requireFeature } from "./features.ts";
import { external } from "./links.ts";

export function dictionary(value:unknown) {
  if (!value || typeof value!=="object" || Array.isArray(value)) fail(400,"項目キーと値を指定してください。");
  const entries=Object.entries(value);
  if (entries.length>100 || entries.some(([key,v])=>!key.trim() || key.length>120 || /[\r\n\0]/.test(key)
      || typeof v!=="string" || v.includes("\0"))) fail(400,"項目キーと値を確認してください。");
  return entries as [string,string][];
}

export async function form(db:D1Database,sql:Context["sql"],id:number,input:Body,usage:string) {
  await requireFeature(sql,"line");
  await requireFeature(sql,"customer_links");
  if (input.schema_version!==1 || Object.keys(input).some(k=>!["schema_version","form_id","response_id","friend_id","friend_name","answers","visited_at"].includes(k)))
    fail(400,"フォームの形式を確認してください。");
  const key=await digest(JSON.stringify(["l-harness",field(input,"form_id",200,true),field(input,"response_id",200,true)]));
  const answers=dictionary(input.answers).sort(([a],[b])=>a<b?-1:a>b?1:0);
  const friend=external({source_system:"l-harness",external_id:input.friend_id}).external_id;
  const friendName=field(input,"friend_name",120);
  const hash=await digest(JSON.stringify([friend,answers,input.visited_at]));
  async function replay() {
    const old=await sql("SELECT id,payload_hash FROM drafts WHERE source='form' AND token_id IS NOT NULL AND idempotency_key=?",key).first();
    if (!old) return;
    if (old.payload_hash!==hash) fail(409,"回答内容の変更を確認してください。");
    return json({id:old.id});
  }
  const old=await replay();
  if (old) return old;
  const mapping=new Map(dictionary(JSON.parse(String((await sql("SELECT mapping FROM line_settings").first())?.mapping))));
  const active=new Set((await sql("SELECT key FROM counseling_items WHERE active=1").all()).results.map(i=>i.key));
  const values=new Map<string,string>(), memo=[];
  for (const [k,v] of answers) {
    if (!v.trim()) continue;
    const target=mapping.get(k);
    if (target && active.has(target)) values.set(target,[values.get(target),v].filter(Boolean).join("\n"));
    else memo.push(k+"："+v);
  }
  if (!values.size && !memo.length) fail(400,"回答が必要です。");
  const content=JSON.stringify(await validate(sql,"visit",{visited_at:input.visited_at ?? new Date().toISOString(),
    counseling_values:Object.fromEntries(values),memo:memo.join("\n"),review_fields:["visited_at"]}));
  const [created]=await db.batch<Body>([
    sql(`INSERT INTO drafts(customer_id,kind,source,token_id,content,original,idempotency_key,payload_hash)
      SELECT (SELECT customer_id FROM customer_links WHERE source_system='l-harness' AND external_id=?),
      'visit','form',?,?,?,?,? WHERE ${usage}<100 ON CONFLICT DO NOTHING RETURNING id`,
      friend,id,content,friendName?JSON.stringify({...JSON.parse(content),friend_name:friendName}):content,key,hash,String(id),"submit"),
    audit(db,{type:"agent",ref:String(id)},"submit","drafts",{insertedId:true,onMiss:"skip"})
  ]);
  if (created.results.length) return json({id:created.results[0].id},{status:201});
  return await replay() ?? fail(429,"本日の投入は100件までです。");
}
