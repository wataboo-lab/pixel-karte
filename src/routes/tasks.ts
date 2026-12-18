import { audit, staffActor } from "../audit.ts";
import { type Body, type Context, body, fail, field, json, positive } from "../http.ts";

export function taskFields(data:Body) {
  const due=field(data,"due_date",10);
  if (due && (!/^\d{4}-\d\d-\d\d$/.test(due) || !Number.isFinite(Date.parse(due)) ||
    new Date(due).toISOString().slice(0,10)!==due)) fail(400,"期限を確認してください。");
  return {content:field(data,"text",2000,true),due_date:due || null};
}

export function customerId(value:unknown) {
  return value==null || value==="" ? null : positive(value);
}
export const visible="(? IS NULL OR EXISTS(SELECT 1 FROM visible_customers WHERE id=?))";

export async function tasks({method,req,sql,user,db,url}:Context,id:number|null) {
  const actor=staffActor(user.id);
  if (!id && method==="GET") {
    if (url.searchParams.get("count")==="1") {
      const row=await sql(`SELECT 1 FROM tasks t WHERE completed_at IS NULL
        AND (t.customer_id IS NULL OR EXISTS(SELECT 1 FROM visible_customers WHERE id=t.customer_id)) LIMIT 1`).first();
      return json({pending:!!row});
    }
    const done=url.searchParams.get("done")==="1";
    const [,list]=await db.batch([
      sql("UPDATE tasks SET content=NULL,due_date=NULL WHERE content IS NOT NULL AND completed_at<=datetime('now','-1 year')"),
      sql(`SELECT t.*,c.name,(due_date<date('now','+9 hours') AND completed_at IS NULL) overdue
        FROM tasks t LEFT JOIN visible_customers c ON c.id=t.customer_id
        WHERE completed_at IS ${done?"NOT":""} NULL AND (t.customer_id IS NULL OR c.id IS NOT NULL)
        ORDER BY ${done?"completed_at DESC":"due_date IS NULL,due_date"},t.id DESC`),
      audit(db,actor,"list","tasks")
    ]);
    return json({items:list.results});
  }
  let write,action;
  if (method==="DELETE" && id) {
    action="delete";
    write=sql("DELETE FROM tasks WHERE id=? AND (created_by=? OR ?='owner') RETURNING id",id,user.id,user.role);
  } else {
    const data=await body(req);
    if (method==="POST" && id && data.action==="complete") {
      action="complete";
      write=sql(`UPDATE tasks SET completed_at=CURRENT_TIMESTAMP,completed_by=?,version=version+1
        WHERE id=? AND version=? AND completed_at IS NULL RETURNING id`,user.id,id,positive(data.version));
    } else {
      const c=customerId(data.customer_id);
      const {content,due_date}=taskFields(data);
      if (!id && method==="POST") {
        action="create";
        write=sql(`INSERT INTO tasks(customer_id,content,due_date,source,created_by)
          SELECT ?,?,?,'manual',? WHERE ${visible} RETURNING id`,c,content,due_date,user.id,c,c);
      } else if (id && method==="PUT") {
        action="edit";
        write=sql(`UPDATE tasks SET customer_id=?,content=?,due_date=?,version=version+1
          WHERE id=? AND version=? AND completed_at IS NULL AND ${visible} RETURNING id`,
          c,content,due_date,id,positive(data.version),c,c);
      } else fail(405,"操作が不正です。");
    }
  }
  const [result]=await db.batch([write,audit(db,actor,action,"tasks",{id,insertedId:!id,onMiss:"conflict"})]);
  if (!result.results.length) {
    if (method==="DELETE") fail(403,"作成者またはオーナーのみ削除できます。");
    fail(409,"対象顧客またはタスクを再確認してください。");
  }
  return json(result.results[0],{status:id?200:201});
}
