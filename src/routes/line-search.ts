import type { Env } from "../auth.ts";
import { audit, staffActor } from "../audit.ts";
import { body, fail, field, json, positive, type Context } from "../http.ts";
import { candidates, lineId } from "../line-identity.ts";
import { drafts } from "./drafts.ts";
import { requireFeature } from "./features.ts";

export function configured(env:Env) {
  try {
    const url=new URL(env.LINE_BRIDGE_ORIGIN!);
    return url.protocol==="https:" && url.origin===env.LINE_BRIDGE_ORIGIN && !!env.LINE_SEARCH_TOKEN;
  } catch {return false;}
}

export async function lineSearch(ctx:Context,env:Env) {
  if (ctx.method!=="POST") fail(405,"POSTを使用してください。");
  for (const key of ["line","customer_links","drafts"]) await requireFeature(ctx.sql,key);
  if (!configured(env)) fail(404,"LINE検索が設定されていません。");
  const input=await body(ctx.req);
  const search=field(input,"search",100,true);
  let items;
  try {
    const result=await (env.BRIDGE?env.BRIDGE.fetch("https://bridge/search",{method:"POST",headers:{Authorization:"Bearer "+env.LINE_SEARCH_TOKEN,"Content-Type":"application/json"},body:JSON.stringify({search})}):fetch(env.LINE_BRIDGE_ORIGIN+"/search",{
      method:"POST",redirect:"manual",signal:AbortSignal.timeout(20000),
      headers:{Authorization:"Bearer "+env.LINE_SEARCH_TOKEN,"Content-Type":"application/json"},
      body:JSON.stringify({search})
    }));
    if (!result.ok) throw new Error("bridge_"+result.status);
    items=candidates((await result.json<{items:unknown}>()).items);
  } catch(e) {console.error("line_search_failed",(e as Error)?.message);fail(502,"LINE検索に失敗しました。設定を確認してください。");}
  await audit(ctx.db,staffActor(ctx.user.id),"search","customer_links").run();
  if (ctx.path==="/line/search") return json({items});
  const selected=items.find(r=>r.id===input.id && r.lineAccountId===input.lineAccountId && r.displayName===input.displayName);
  if (!selected) fail(409,"候補が変わりました。再検索してください。");
  const data={kind:"link",customer_id:positive(input.customer_id),idempotency_key:field(input,"idempotency_key",200,true),
    content:{source_system:"l-harness",external_id:lineId(selected.lineAccountId,selected.id),evidence:"LINE 名前検索・本人確認済み"}};
  return drafts({...ctx,path:"/drafts",req:new Request(ctx.req.url,{method:"POST",
    headers:{"Content-Type":"application/json"},body:JSON.stringify(data)})},null,selected.displayName);
}
