import { APP_VERSION, SCHEMA_VERSION } from "../version.ts";
import { deletedStaff } from "../staff.ts";
import { audit, staffActor } from "../audit.ts";
import { staffGuard } from "../auth.ts";
import { type Context, body, fail, json } from "../http.ts";

export async function shopName(db: D1Database) {
  const row = await db.prepare("SELECT shop_name FROM settings WHERE id=1").bind().first<{shop_name:string}>();
  return row?.shop_name ?? "";
}

export async function settings(ctx: Context) {
  const {req,db,user,auth,method,path,sql} = ctx;
  if (path === "/settings" && method === "POST") {
    const {shop_name} = await body(req);
    if (typeof shop_name !== "string" || [...shop_name.trim()].length > 50 || /[\x00-\x1f]/.test(shop_name))
      fail(400,"店名・ブランド名は50文字以内の1行で入力してください。");
    const {guard,args} = staffGuard(user.id,auth);
    const [updated] = await db.batch([
      sql(`UPDATE settings SET shop_name=? WHERE id=1 AND ${guard} RETURNING shop_name`,shop_name.trim(),...args),
      audit(db,staffActor(user.id),"update","settings",{id:1,onMiss:"skip"})
    ]);
    if (!updated.results.length) fail(403,"オーナー専用です。");
    return json(updated.results[0]);
  }
  fail(405,"操作が不正です。");
}

export async function statusApi({path,method,user,sql}: Context) {
  if (path==="/diagnostics" && user.role!=="owner") fail(403,"オーナー専用です。");
  if (method!=="GET") fail(405,"操作が不正です。");
  if (path==="/version")
    return json({app_version:APP_VERSION,schema_version:SCHEMA_VERSION,features:[]});
  // Image storage includes pending uploads and removals, matching the quota.
  return json(await sql(`SELECT
    (SELECT count(*) FROM visible_customers) customers,
    (SELECT count(*) FROM visible_visits) visits,
    (SELECT count(*) FROM staff WHERE active=1 AND NOT (${deletedStaff})) staff_active,
    (SELECT count(*) FROM staff WHERE active=0 AND NOT (${deletedStaff})) staff_inactive,
    count(*) images, coalesce(sum(bytes),0) image_bytes,
    (SELECT count(*) FROM deletion_jobs WHERE completed_at IS NULL) pending_deletions
    FROM images`).first());
}
