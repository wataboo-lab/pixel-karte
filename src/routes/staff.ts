import { audit, staffActor } from "../audit.ts";
import { deletedStaff, eraseStaff, eraseCredentials } from "../staff.ts";
import { staffGuard } from "../auth.ts";
import { authenticate, loginId, logout, passwordHash } from "../password.ts";
import { type Context, body, fail, json, type Body, field, positive } from "../http.ts";

function staffEmail(data:Body, required:boolean) {
  const email = field(data,"email",254).toLowerCase();
  if (required && !email) fail(400,"メールアドレスは必須です。");
  const [local,domain,...extra] = email.split("@");
  if (email && (extra.length || !domain?.includes(".") || local.length>64 ||
      !/^[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+)*$/.test(local) ||
      domain.split(".").some(label=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))))
    fail(400,"メールアドレスを確認してください。");
  return email;
}

export async function staff(ctx: Context) {
  const {req,db,user,auth,method,path,sql} = ctx;
  if (method === "POST" && path === "/me/password") {
    const data = await body(req);
    const name = loginId(data.login_id ?? user.login_id);
    if (user.login_id && user.role!=="owner" && name!==user.login_id) fail(403,"オーナー専用です。");
    let previous = null;
    if (user.login_id) {
      try {
        const verified = await authenticate(req,db,user.login_id,data.current_password);
        if (verified.id!==user.id) fail(409,"再ログインしてください。");
        previous = verified.hash;
      } catch (e) {
        if (e instanceof Response && e.status===401) fail(400,"現在のパスワードを確認し、時間をおいてお試しください。");
        throw e;
      }
    }
    const {guard,args} = staffGuard(user.id,auth,false);
    const [result] = await db.batch([
      sql(`UPDATE OR IGNORE staff SET login_id=?,password_hash=? WHERE id=? AND password_hash IS ?
        AND (login_id IS NULL OR login_id=? OR role='owner') AND ${guard} RETURNING id`,
        name,await passwordHash(data.password),user.id,previous,name,...args),
      audit(db,staffActor(user.id),"password","staff",{id:user.id,onMiss:"skip"})
    ]);
    if (!result.results.length) fail(409,"IDの重複またはスタッフ設定を確認してください。");
    return logout(db,null);
  }
  if (path === "/staff" && method === "GET") {
    const [rows] = await db.batch<Body>([
      sql(`SELECT id,display_name,login_id,CASE WHEN instr(email,'@')>0 THEN email ELSE '' END email,role,active,subject IS NULL AS invited FROM staff WHERE NOT (${deletedStaff}) ORDER BY id`),
      audit(db,staffActor(user.id),"list","staff")
    ]);
    return json(rows.results.map(row=>({...row,active:!!row.active,invited:!!row.invited})));
  }
  if (path === "/staff" && method === "POST") {
    const data = await body(req);
    const id = data.id === undefined ? null : positive(data.id);
    if (id === user.id) fail(403,"本人の変更は別のオーナーが行います。");
    const {guard,args} = staffGuard(user.id,auth);
    const issuer = "issuer" in auth ? auth.issuer : null;
    let change: D1PreparedStatement, action: string;
    const target = `id=? AND NOT (${deletedStaff})`;
    if (id && data.action==="delete") {
      action = "delete";
      // Recheck the acting owner and the remaining owner in the same write.
      change = sql(`UPDATE staff SET ${eraseStaff},${eraseCredentials}
        WHERE ${target} AND ${guard} AND (role!='owner' OR active=0 OR EXISTS (
          SELECT 1 FROM staff AS other WHERE other.id<>staff.id AND other.active=1 AND other.role='owner'
        )) RETURNING id`,id,...args);
    } else if (id && data.action==="credentials") {
      const name = loginId(data.login_id);
      action = data.password===undefined ? "change_id" : "reset_password";
      const hash = data.password===undefined ? null : await passwordHash(data.password);
      change = sql(`UPDATE OR IGNORE staff SET login_id=?,password_hash=coalesce(?,password_hash)
        WHERE ${target} AND (password_hash IS NOT NULL OR ? IS NOT NULL) AND ${guard} RETURNING id`,
        name,hash,id,hash,...args);
    } else if (id && data.action==="email") {
      action = "register_email";
      change = sql(`UPDATE OR IGNORE staff SET email=? WHERE ${target} AND instr(email,'@')=0 AND ${guard} RETURNING id`,
        staffEmail(data,true),id,...args);
    } else if (data.action !== undefined) {
      const actions = new Map([
        ["enable","active=1"],["disable","active=0"],["promote","role='owner'"],
        ["demote","role='staff'"],["unlink","subject=NULL,issuer=coalesce(?,issuer)"]
      ]);
      action = field(data,"action",10,true);
      const assignment = actions.get(action);
      if (!id || !assignment) fail(400,"スタッフ操作が不正です。");
      const emailGuard = action==="promote" ? " AND instr(email,'@')>1" : "";
      change = sql(`UPDATE staff SET ${assignment} WHERE ${target}${emailGuard} AND ${guard} RETURNING id`,
        ...(action==="unlink" ? [issuer] : []),id,...args);
    } else {
      const role = field(data,"role",5,true);
      const active = !id && data.active === undefined ? true : data.active;
      if (!["owner","staff"].includes(role) || typeof active !== "boolean") fail(400,"スタッフ設定が不正です。");
      const email = staffEmail(data,role==="owner");
      const subject = data.subject === undefined ? null : field(data,"subject",255,true);
      // Legacy NOT NULL UNIQUE column. A non-address cannot match an Access email.
      const values = [id && data.email===undefined ? null : email || "no-email:"+crypto.randomUUID(),field(data,"display_name",100,true),role,Number(active)];
      action = (id ? "change_" : "register_")+role+(active ? "_active":"_inactive");
      change = id
        ? sql(`UPDATE OR IGNORE staff SET email=coalesce(?,email),display_name=?,role=?,active=?,
            issuer=CASE WHEN ? IS NULL THEN issuer ELSE ? END,subject=coalesce(?,subject)
            WHERE ${target} AND ${guard} RETURNING id`,...values,subject,issuer,subject,id,...args)
        : sql(`INSERT OR IGNORE INTO staff(email,display_name,role,active,issuer,subject,login_id,password_hash)
            SELECT ?,?,?,?,?,?,?,? WHERE ${guard} RETURNING id`,...values,email ? issuer : null,subject,
            loginId(data.login_id),await passwordHash(data.password),...args);
    }
    const [result] = await db.batch([
      change,
      audit(db,staffActor(user.id),action,"staff",{id,insertedId:!id,onMiss:"conflict"})
    ]);
    if (!result.results.length && action==="delete") fail(409,"削除できませんでした。スタッフ一覧を再読み込みしてください。");
    if (!result.results.length && action==="promote") fail(400,"オーナーに変更する前にメールアドレスを登録してください。");
    if (!result.results.length) fail(409,"スタッフID・メールアドレスの重複またはスタッフ台帳の変更を確認してください。");
    return json(result.results[0]);
  }
  fail(405,"操作が不正です。");
}
