import { type Context, body, fail, json } from '../http.ts';
import { audit, staffActor } from '../audit.ts';
export async function featureGuard(ctx: Context) {
  const key=ctx.path==='/lists' ? 'lists' : ctx.path==='/reports' ? 'reports' : ctx.path.startsWith('/csv/') ? 'csv' : ctx.path==='/photo-compare' ? 'photo_compare' : null;
  if (key) await requireFeature(ctx.sql,key);
  const area=ctx.path.split("/")[1];
  if (["tasks","drafts","summary","reservations","customer_links"].includes(area)) await requireFeature(ctx.sql,area);
  if (ctx.path==="/summary/save") await requireFeature(ctx.sql,"drafts");
}
export async function features(ctx: Context) {
  const {method,sql,user,db,req}=ctx;
  if (method==='GET') {
    const flags:Record<string,boolean>={};
    for (const row of (await sql('SELECT * FROM feature_flags ORDER BY key').all()).results) flags[String(row.key)]=!!row.enabled;
    return json({flags});
  }
  if (user.role!=='owner') fail(403,'オーナー専用です。');
  if (method!=='PUT') fail(405,'操作が不正です。');
  const {key,enabled}=await body(req);
  if (typeof key!=='string' || typeof enabled!=='boolean') fail(400,'設定値が不正です。');
  const [changed]=await db.batch([sql('UPDATE feature_flags SET enabled=? WHERE key=? RETURNING *',enabled ? 1:0,key),audit(db,staffActor(user.id),'update','feature_flags',{onMiss:'conflict'})]);
  if (!changed.results.length) fail(400,'不明な機能です。');
  return json(changed.results[0]);
}

export async function requireFeature(sql:Context["sql"], key:string) {
  const flag=await sql("SELECT enabled FROM feature_flags WHERE key=?",key).first();
  if (!flag?.enabled)
    throw json({error:"この機能は設定でオフになっています。",code:"feature_disabled"},{status:403});
}
