import { audit, staffActor } from "../audit.ts";
import { staffGuard } from "../auth.ts";
import { body, fail, field, json, positive, type Context } from "../http.ts";
import { attempts, digest, equal, random } from "../password.ts";

export async function manageTokens({req,db,user,auth,sql,method}:Context, part?:string) {
  if (user.role!=="owner") fail(403,"オーナー専用です。");
  const {guard,args}=staffGuard(user.id,auth);
  if (!part && method==="POST") {
    const data=await body(req);
    const name=field(data,"name",80,true);
    if (data.scope!==undefined || /[\r\n]|pk_agent_/i.test(name)) fail(400,"用途を確認してください。");
    // Public lookup ID is independent of the 256-bit secret.
    const id=parseInt(random(6),16)+1;
    const token="pk_agent_"+id+"."+random(32);
    const [created]=await db.batch([
      sql(`INSERT INTO agent_tokens(id,name,token_hash) SELECT ?,?,? WHERE ${guard} RETURNING id`,
        id,name,await digest(token),...args),
      audit(db,staffActor(user.id),"issue","agent_tokens",{id,onMiss:"skip"})
    ]);
    if (!created.results.length) fail(403,"オーナー専用です。");
    return json({id,token},{status:201});
  }
  if (part && method==="DELETE") {
    const id=positive(Number(part));
    const [changed]=await db.batch([
      sql(`UPDATE agent_tokens SET revoked_at=CURRENT_TIMESTAMP
        WHERE id=? AND revoked_at IS NULL AND ${guard} RETURNING id`,id,...args),
      audit(db,staffActor(user.id),"revoke","agent_tokens",{id,onMiss:"skip"})
    ]);
    if (!changed.results.length) fail(404,"対象が見つかりません。");
    return json({});
  }
  fail(405,"操作が不正です。");
}

// No cookie fallback, browser CSRF exemption only inside this closed namespace.
export async function agentEntry(req:Request,db:D1Database) {
  const deny=():never=>fail(401,"認証が必要です。");
  const {sql,reserve}=attempts(db);
  const ip=await digest("agent-ip:"+(req.headers.get("CF-Connecting-IP") || "local"));
  const [,address]=await db.batch([
    sql("DELETE FROM login_attempts WHERE until_at<=unixepoch()"),reserve(ip,30)
  ]);
  if (!address.results.length) deny();
  const match=/^Bearer (pk_agent_([1-9]\d{0,14})\.[a-f0-9]{64})$/.exec(req.headers.get("Authorization") || "");
  if (!match) return deny();
  const id=Number(match[2]);
  const key=await digest("agent-id:"+id);
  const [attempt,rows]=await db.batch<{token_hash:string}>([reserve(key,5),
    sql("SELECT token_hash FROM agent_tokens WHERE id=? AND revoked_at IS NULL",id)]);
  const expected=rows.results[0]?.token_hash;
  if (!equal(await digest(match[1]),expected ?? "0".repeat(64)) || !expected || !attempt.results.length) deny();
  const [used]=await db.batch([
    sql("UPDATE agent_tokens SET last_used_at=CURRENT_TIMESTAMP WHERE id=? AND revoked_at IS NULL RETURNING id",id),
    audit(db,{type:"agent",ref:String(id)},"request","agent",{result:"denied",onMiss:"skip"}),
    sql("DELETE FROM login_attempts WHERE key=?",key),
    sql("UPDATE login_attempts SET attempts=attempts-1 WHERE key=? AND attempts>0",ip)
  ]);
  if (!used.results.length) deny();
  fail(403,"許可されていない操作です。");
}
