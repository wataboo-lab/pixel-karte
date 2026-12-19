import type { Env } from "../auth.ts";
import { audit, staffActor } from "../audit.ts";
import { body, fail, field, json, positive, type Context } from "../http.ts";
import { candidates, lineId } from "../line-identity.ts";
import { drafts } from "./drafts.ts";
import { requireFeature } from "./features.ts";
import { linkConflict } from "./links.ts";

export function configured(env:Env) {
  try {
    const url=new URL(env.LINE_BRIDGE_ORIGIN!);
    return !!env.BRIDGE && url.protocol==="https:" && url.origin===env.LINE_BRIDGE_ORIGIN && !!env.LINE_SEARCH_TOKEN;
  } catch {return false;}
}

async function page(env:Env,search:string,offset:number,limit:number,id?:string) {
  try {
    const init:RequestInit={
      method:"POST",redirect:"manual",signal:AbortSignal.timeout(20000),
      headers:{Authorization:"Bearer "+env.LINE_SEARCH_TOKEN,"Content-Type":"application/json"},
      body:JSON.stringify({search,offset,limit,id})
    };
    const result=await env.BRIDGE!.fetch("https://bridge/search",init);
    if (!result.ok) throw new Error("Bridge");
    const data=await result.json<{items:unknown;hasNextPage:boolean}>();
    const items=candidates(data.items);
    if (data.hasNextPage && items.length!==limit) throw new Error("Incomplete page");
    return {items,hasNextPage:data.hasNextPage};
  } catch {fail(502,"LINE友だちを取得できませんでした。設定を確認してください。");}
}

export async function lineSearch(ctx:Context,env:Env) {
  const {db,sql,user,path}=ctx;
  if (ctx.method!=="POST") fail(405,"POSTを使用してください。");
  for (const key of ["line","customer_links"]) await requireFeature(sql,key);
  if (path==="/line/propose") await requireFeature(sql,"drafts");
  if (!configured(env)) fail(404,"LINE友だち一覧が設定されていません。");
  const input=await body(ctx.req);
  const search=field(input,"search",100);
  const actor=staffActor(user.id);
  if (path==="/line/search") {
    let offset=input.offset===undefined || input.offset===0?0:positive(input.offset);
    const count=await sql("SELECT count(*) total FROM customer_links WHERE source_system='l-harness'").first<{total:number}>();
    const limit=Math.min(5000,51+(count?.total ?? 0));
    const items=[];
    let nextOffset=null;
    for (;;) {
      const batch=await page(env,search,offset,limit);
      const ids=batch.items.map(item=>lineId(item.lineAccountId,item.id));
      const linked=await sql(`SELECT external_id FROM customer_links WHERE source_system='l-harness'
        AND external_id IN (SELECT value FROM json_each(?))`,JSON.stringify(ids)).all();
      const excluded=new Set(linked.results.map(row=>row.external_id));
      for (const [index,item] of batch.items.entries()) {
        if (excluded.has(ids[index])) continue;
        if (items.length===50) {nextOffset=offset+index;break;}
        items.push(item);
      }
      if (nextOffset!==null || !batch.hasNextPage) break;
      offset+=batch.items.length;
    }
    await requireFeature(sql,"line");
    await requireFeature(sql,"customer_links");
    await audit(db,actor,"search","customer_links").run();
    return json({items,nextOffset});
  }
  const customer=positive(input.customer_id);
  const {items}=await page(env,search,0,1,field(input,"id",96,true));
  const selected=items.find(item=>item.id===input.id && item.lineAccountId===input.lineAccountId && item.displayName===input.displayName);
  if (!selected || (path==="/line/link" && selected.pictureUrl!==(input.pictureUrl ?? null))) {
    await audit(db,actor,"search","customer_links",{customer,result:"conflict"}).run();
    fail(409,"候補が変わりました。一覧を再取得してください。");
  }
  if (path==="/line/link") {
    const [result]=await db.batch([sql(`INSERT INTO customer_links(customer_id,source_system,external_id,method,linked_by,line_display_name,line_picture_url)
      SELECT id,'l-harness',?,'manual',?,?,? FROM visible_customers WHERE id=?
      AND (SELECT count(*) FROM feature_flags WHERE enabled=1 AND key IN ('line','customer_links'))=2
      ON CONFLICT DO NOTHING RETURNING id`,lineId(selected.lineAccountId,selected.id),user.id,selected.displayName,selected.pictureUrl,customer),
      audit(db,actor,"link","customer_links",{customer,insertedId:true,onMiss:"conflict"})]);
    if (!result.results.length) fail(409,linkConflict);
    return json(result.results[0],{status:201});
  }
  const data={kind:"link",customer_id:customer,idempotency_key:field(input,"idempotency_key",200,true),
    content:{source_system:"l-harness",external_id:lineId(selected.lineAccountId,selected.id),evidence:"LINE 友だち一覧・本人確認済み"}};
  return drafts({...ctx,path:"/drafts",req:new Request(ctx.req.url,{method:"POST",
    headers:{"Content-Type":"application/json"},body:JSON.stringify(data)})},null,selected.displayName);
}
