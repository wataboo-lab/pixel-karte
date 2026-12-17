import { audit, staffActor } from "../audit.ts";
import { type Context, body, fail, json, positive, itemName } from "../http.ts";

export async function options(ctx: Context, option: RegExpExecArray) {
  const {req,db,user,method,sql} = ctx;
  const id = option[1] ? positive(Number(option[1])) : null;
  if (!id && method === "GET") {
    const [list] = await db.batch([
      sql("SELECT id,kind,label FROM visit_options ORDER BY id"),
      audit(db,staffActor(user.id),"list","visit_options")
    ]);
    return json({items:list.results});
  }
  if (id ? method !== "DELETE" : method !== "POST") fail(405,"操作が不正です。");
  const data = id ? {} : await body(req);
  if (!id && data.kind !== "course" && data.kind !== "retail") fail(400,"候補の種類が不正です。");
  const mutation = id ? sql("DELETE FROM visit_options WHERE id=? RETURNING id",id)
    : sql("INSERT INTO visit_options(kind,label) VALUES(?,?) ON CONFLICT(kind,label) DO NOTHING RETURNING *",
      data.kind,itemName(data.label));
  const [result] = await db.batch([mutation,
    audit(db,staffActor(user.id),id ? "delete":"create","visit_options",{id,insertedId:!id,onMiss:"conflict"})]);
  if (!result.results.length) fail(409,id ? "候補は削除済みです。" : "同じ候補が登録されています。");
  return json(result.results[0],{status:id ? 200:201});
}
