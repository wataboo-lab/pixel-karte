import { staffGuard } from "../auth.ts";
import { audit, staffActor } from "../audit.ts";
import { body, fail, field, json, type Context } from "../http.ts";
import { random } from "../password.ts";
import { dictionary } from "./forms.ts";
import { signingKey } from "./webhook.ts";
import { requireFeature } from "./features.ts";

export async function lineSettings(ctx:Context,master?:string) {
  const {db,sql,user,auth,method,path}=ctx;
  if (user.role!=="owner") fail(403,"オーナー専用です。");
  const actor=staffActor(user.id);
  const {guard,args}=staffGuard(user.id,auth);
  const ready=master && master.length>=32;
  if (path==="/line/key" && method==="POST") {
    await requireFeature(sql,"line");
    await body(ctx.req);
    if (!master || !ready) fail(409,"導入担当者に店舗用Secretの設定を依頼してください。");
    const nonce=random(32);
    const [issued]=await db.batch([
      sql(`INSERT INTO webhook_generation(id,nonce,issuer) SELECT 1,?,? WHERE ${guard}
        ON CONFLICT(id) DO UPDATE SET nonce=excluded.nonce,issuer=excluded.issuer RETURNING id`,nonce,user.id,...args),
      audit(db,actor,"rotate","webhook_generation",{onMiss:"skip"})
    ]);
    if (!issued.results.length) fail(403,"オーナー専用です。");
    return json({key:await signingKey(master,nonce)},{status:201});
  }
  if (path==="/line" && method==="GET") {
    const info=await sql(`SELECT mapping,care,last_received,EXISTS(SELECT 1 FROM webhook_generation) issued,
      (SELECT count(*) FROM feature_flags WHERE enabled=1 AND key IN ('line','drafts','customer_links'))=3 enabled,
      (SELECT count(*) FROM webhook_events WHERE state='pending') pending FROM line_settings`).first();
    const counts=await sql(`SELECT
      (SELECT count(*) FROM audit_events WHERE action='sent' AND target_type='followups' AND result='ok'
        AND occurred_at>=datetime('now','+9 hours','start of month','-9 hours')) sent,
      count(*) unsent FROM followups WHERE approved_by IS NOT NULL AND sent_at IS NULL`).first();
    const templates=(await sql("SELECT kind,message FROM followup_templates").all()).results;
    const bridge=(await sql(`SELECT job,pending,state,reported_at,
      reported_at<datetime('now','-20 minutes') stale FROM line_bridge_status ORDER BY job`).all()).results;
    return json({...counts,bridge,connected:!!(ready && info?.enabled && info.issued),issued:!!info?.issued,
      care:JSON.parse(String(info?.care)),last_received:info?.last_received,pending:info?.pending,mapping:JSON.parse(String(info?.mapping)),
      templates:Object.fromEntries(templates.map(t=>[t.kind,t.message]))});
  }
  if (path==="/line" && method==="PUT") {
    const input=await body(ctx.req,260000);
    const mapping=dictionary(input.mapping);
    const items=(await sql("SELECT key FROM counseling_items").all()).results;
    if (mapping.some(([,v])=>!items.some(i=>i.key===v))) fail(400,"カウンセリング項目を確認してください。");
    const batch=[sql(`UPDATE line_settings SET mapping=? WHERE ${guard} RETURNING id`,JSON.stringify(input.mapping),...args)];
    if (input.care!==undefined) {
      const entries=dictionary(input.care);
      if (entries.some(([,text])=>!text.trim() || text.length>500 || /[{}]/.test(text)))
        fail(400,"施術別の案内は差し込みなしで500文字以内にしてください。");
      batch.push(sql("UPDATE line_settings SET care=? WHERE changes()=1",JSON.stringify(input.care)));
    }
    if (input.templates!==undefined) {
      for (const kind of ["thanks","reminder"]) {
        const message=field(Object.fromEntries(dictionary(input.templates)),kind,1000,true);
        if (/[{}]/.test(message.replace(/\{(顧客名|施術名|次回目安日)\}/g,""))) fail(400,"差し込み項目を確認してください。");
        batch.push(sql("UPDATE followup_templates SET message=? WHERE kind=? AND changes()=1",message,kind));
      }
    }
    batch.push(audit(db,actor,"update","line_settings",{onMiss:"skip"}));
    const [updated]=await db.batch(batch);
    if (!updated.results.length) fail(403,"オーナー専用です。");
    return json({});
  }
  fail(405,"操作が不正です。");
}
