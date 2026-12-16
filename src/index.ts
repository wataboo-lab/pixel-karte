import { deletedStaff, eraseStaff, eraseCredentials } from "./staff.ts";
import { imageApi, withImages } from "./images.ts";
import { deletion, finish } from "./deletion.ts";
import { accessIdentity, identity, type Env, staffGuard, type Principal } from "./auth.ts";
import { authenticate, login, loginId, logout, passwordHash, reserveReset, sessionHash } from "./password.ts";
import { loginPage, resetPage } from "./login-page.ts";

type Staff = { login_id:string|null; id: number; display_name: string; role: "staff" | "owner" };
type Body = Record<string, unknown>;
const json = Response.json.bind(Response);
function fail(status: number, error: string): never { throw json({ error }, { status }); }

function positive(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    fail(400, "番号または版が不正です。");
  return value;
}
function field(data: Body, key: string, max: number, required = false) {
  const value = data[key] === undefined ? "" : data[key];
  if (typeof value !== "string" || value.length > max || value.includes("\0") || (required && !value.trim()))
    fail(400, "必須項目と文字数を確認してください。");
  return value.trim();
}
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
function kana(value: string) {
  return value.normalize("NFKC").replace(/\s/g, "").replace(/[ぁ-ゖ]/g,
    c => String.fromCharCode(c.charCodeAt(0) + 96));
}
function price(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    fail(400,"料金は0以上の整数で入力してください。");
  return value;
}
function itemName(label: unknown) {
  const name = field({label},"label",120,true);
  if (/[\r\n]/.test(name)) fail(400,"名称は1件ずつ指定してください。");
  return name;
}
function names(value: unknown) {
  if (!Array.isArray(value)) fail(400,"項目を配列で指定してください。");
  return value.map(itemName);
}
function readVisit(row: Body) {
  return { ...row, courses: row.courses == null ? (row.course ? [row.course] : []) : JSON.parse(String(row.courses)),
    retail_items: JSON.parse(String(row.retail_items)) };
}
function visit(data: Body, previous?: Body) {
  const time = field(data, "visited_at", 32, true);
  const date = new Date(time);
  if (!/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{3})?)?(Z|[+-]\d\d:\d\d)$/.test(time)
    || !Number.isFinite(+date) || new Date(time.slice(0,10)).toISOString().slice(0,10) !== time.slice(0,10))
    fail(400, "来店日時には正しい日付と時差が必要です。");
  const old = previous && readVisit(previous);
  const courses = data.courses !== undefined ? names(data.courses)
    : old && (data.course === undefined || data.course === previous?.course) ? old.courses
    : [field(data,"course",120)].filter(Boolean);
  return { visited_at: date.toISOString(), course: courses.join(" / "), courses: JSON.stringify(courses),
    retail_items: JSON.stringify(data.retail_items === undefined ? old?.retail_items ?? [] : names(data.retail_items)),
    course_price: price(data.course_price === undefined ? previous?.course_price : data.course_price),
    retail_price: price(data.retail_price === undefined ? previous?.retail_price : data.retail_price),
    memo: field(data,"memo",5000) };
}
function customer(data: Body, previous?: Body) {
  const extra = { ...previous, ...data };
  const allergy = extra.allergy === undefined ? "unknown" : field(extra,"allergy",7);
  const allergy_note = field(extra,"allergy_note",2000);
  if (!["unknown","none","has"].includes(allergy) || (allergy === "has" && !allergy_note))
    fail(400,"アレルギーの有無を確認し、ありの場合は内容を入力してください。");
  const birth_date = field(extra,"birth_date",10);
  if (birth_date && (!/^\d{4}-\d\d-\d\d$/.test(birth_date) || !Number.isFinite(Date.parse(birth_date))
    || new Date(birth_date).toISOString().slice(0,10) !== birth_date)) fail(400,"生年月日を確認してください。");
  return { name: field(data,"name",100,true), kana: kana(field(data,"kana",100)),
    gender: field(extra,"gender",40), birth_date, postal_code: field(extra,"postal_code",20),
    legacy_code: field(extra,"legacy_code",100), allergy, allergy_note,
    phone: field(data,"phone",40), email: field(data,"email",254),
    address: field(data,"address",300), memo: field(data,"memo",5000) };
}
async function body(req: Request): Promise<Body> {
  if (req.headers.get("content-type")?.split(";")[0] !== "application/json") fail(415, "JSONが必要です。");
  const limit = 40000;
  if (Number(req.headers.get("Content-Length")) > limit) fail(413,"入力が大きすぎます。");
  const reader = req.body?.getReader();
  if (!reader) fail(400,"本文が必要です。");
  const buffer = new Uint8Array(limit);
  let size = 0;
  while (true) {
    const {value,done} = await reader.read();
    if (done) break;
    if (size + value.byteLength > limit) {
      void reader.cancel().catch(()=>{});
      fail(413,"入力が大きすぎます。");
    }
    buffer.set(value,size);
    size += value.byteLength;
  }
  let data;
  try { data = JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(buffer.subarray(0,size))); } catch { fail(400, "JSONが不正です。"); }
  if (!data || typeof data !== "object" || Array.isArray(data)) fail(400, "入力が不正です。");
  return data;
}

async function shopName(db: D1Database) {
  const row = await db.prepare("SELECT shop_name FROM settings WHERE id=1").bind().first<{shop_name:string}>();
  return row?.shop_name ?? "";
}

async function api(req: Request, db: D1Database, user: Staff, auth: Principal, bucket?: R2Bucket) {
  const url = new URL(req.url);
  const path = url.pathname.slice("/api/v1".length);
  const method = req.method;
  const sql = (s: string, ...args: unknown[]) => db.prepare(s).bind(...args);
  if (method === "GET" && path === "/me")
    return json({...user,shop_name:await shopName(db),images:!!bucket,access:!("tokenHash" in auth) || req.headers.has("Cf-Access-Jwt-Assertion")});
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
      sql("INSERT INTO audit_events(actor_id,action,target_type,target_id,result) SELECT ?,'password','staff',?,'ok' WHERE changes()=1",user.id,user.id)
    ]);
    if (!result.results.length) fail(409,"IDの重複またはスタッフ設定を確認してください。");
    return logout(db,null);
  }
  if (path==="/images" || path.startsWith("/images/")) return imageApi(req,db,sql,bucket,user,path);
  const option = /^\/visit-options(?:\/([1-9]\d*))?$/.exec(path);
  if (option) {
    const id = option[1] ? positive(Number(option[1])) : null;
    if (!id && method === "GET") {
      const [list] = await db.batch([
        sql("SELECT id,kind,label FROM visit_options ORDER BY id"),
        sql("INSERT INTO audit_events(actor_id,action,target_type,result) VALUES(?,'list','visit_options','ok')",user.id)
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
      sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
        VALUES(?,?,'visit_options',CASE changes() WHEN 0 THEN ? ELSE coalesce(?,last_insert_rowid()) END,
        CASE changes() WHEN 0 THEN 'conflict' ELSE 'ok' END)`,user.id,id ? "delete":"create",id,id)]);
    if (!result.results.length) fail(409,id ? "候補は削除済みです。" : "同じ候補が登録されています。");
    return json(result.results[0],{status:id ? 200:201});
  }
  const job = /^\/deletions\/([1-9]\d*)\/finish$/.exec(path);
  if (job || path === "/deletions" || path === "/staff" || path === "/settings") {
    if (user.role !== "owner") fail(403,"オーナー専用です。");
    if (path === "/settings" && method === "POST") {
      const {shop_name} = await body(req);
      if (typeof shop_name !== "string" || [...shop_name.trim()].length > 50 || /[\x00-\x1f]/.test(shop_name))
        fail(400,"店名・ブランド名は50文字以内の1行で入力してください。");
      const {guard,args} = staffGuard(user.id,auth);
      const [updated] = await db.batch([
        sql(`UPDATE settings SET shop_name=? WHERE id=1 AND ${guard} RETURNING shop_name`,shop_name.trim(),...args),
        sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
          SELECT ?,'update','settings',1,'ok' WHERE changes()=1`,user.id)
      ]);
      if (!updated.results.length) fail(403,"オーナー専用です。");
      return json(updated.results[0]);
    }
    if (job && method === "POST") {
      await body(req);
      return finish(db,sql,user.id,positive(Number(job[1])),bucket);
    }
    if (path === "/deletions" && method === "GET")
      return json((await sql("SELECT id,customer_id,visit_id,affected FROM deletion_jobs WHERE completed_at IS NULL ORDER BY id LIMIT 50").all()).results);
    if (path === "/staff" && method === "GET") {
      const [rows] = await db.batch<Body>([
        sql(`SELECT id,display_name,login_id,CASE WHEN instr(email,'@')>0 THEN email ELSE '' END email,role,active,subject IS NULL AS invited FROM staff WHERE NOT (${deletedStaff}) ORDER BY id`),
        sql("INSERT INTO audit_events(actor_id,action,target_type,result) VALUES(?,'list','staff','ok')",user.id)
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
        sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
          VALUES(?,?,'staff',CASE WHEN changes()=1 THEN coalesce(?,last_insert_rowid()) ELSE ? END,
          CASE changes() WHEN 0 THEN 'conflict' ELSE 'ok' END)`, user.id,action,id,id)
      ]);
      if (!result.results.length && action==="delete") fail(409,"削除できませんでした。スタッフ一覧を再読み込みしてください。");
      if (!result.results.length && action==="promote") fail(400,"オーナーに変更する前にメールアドレスを登録してください。");
      if (!result.results.length) fail(409,"スタッフID・メールアドレスの重複またはスタッフ台帳の変更を確認してください。");
      return json(result.results[0]);
    }
    fail(405,"操作が不正です。");
  }
  const suffix = "/delete-preview";
  const preview = path.endsWith(suffix);
  const search = path === "/customers/search" && method === "POST";
  const match = /^\/customers(?:\/([1-9]\d*)(?:\/(visits)(?:\/([1-9]\d*|draft))?)?)?$/.exec(preview ? path.slice(0,-suffix.length) : path);
  if (!match && !search) fail(404, "該当するAPIがありません。");
  const parent = match?.[1] ? positive(Number(match[1])) : null;
  const child = !!match?.[2];
  const draft = match?.[3] === "draft";
  const table = child ? "visits" : "customers";
  const id = child ? (match?.[3] && !draft ? positive(Number(match[3])) : null) : parent;
  const scope = child ? "customer_id=? AND id=?" : "id=?";
  const ids = child ? [parent,id] : [id];
  const audit = (action: string, result: string) => sql(
    "INSERT INTO audit_events(actor_id,action,target_type,target_id,customer_id,result) VALUES(?,?,?,?,?,?)",
    user.id, action, table, id, child ? parent : null, result).run();

  if ((preview || method === "DELETE") && user.role !== "owner")
    fail(403, "削除はオーナー専用です。");
  if (preview || method === "DELETE") {
    if (!parent || !id || draft || (preview && method !== "POST")) fail(405,"操作が不正です。");
    const data = await body(req);
    return deletion(db,sql,user.id,auth,{customer:parent,visit:child ? id : null},
      positive(data.version),preview ? undefined : field(data,"challenge",36,true));
  }
  if (child && !await sql("SELECT id FROM visible_customers WHERE id=?",parent).first())
    fail(404,"顧客が見つかりません。");
  if (draft) {
    if (method !== "POST") fail(405,"POSTを使用してください。");
    const fields = visit(await body(req));
    await audit("draft","ok");
    return json({ customer_id: parent, draft: readVisit(fields), saved: false });
  }
  if (method === "GET" && id) {
    const row = await sql(`SELECT * FROM visible_${table} WHERE ${scope}`,...ids).first();
    if (!row) fail(404,"対象が見つかりません。");
    await audit("read","ok");
    return json(child ? readVisit(bucket ? (await withImages(sql,[row]))[0] : row) : row);
  }
  if (method === "GET" || search) {
    const page = positive(Number(url.searchParams.get("page") ?? 1));
    const offset = (page-1)*20;
    if (!Number.isSafeInteger(offset)) fail(400,"ページ番号が不正です。");
    const filters = search ? await body(req) : {};
    const q = field(filters,"q",100);
    const prefix = kana(q);
    const byKana = filters.mode === "kana" && prefix;
    const upper = prefix + String.fromCodePoint(0x10ffff);
    const query = child
      ? sql("SELECT * FROM visible_visits WHERE customer_id=? ORDER BY visited_at DESC,id DESC LIMIT 21 OFFSET ?",parent,offset)
      : byKana ? sql(`SELECT id,name,kana,phone FROM visible_customers
        WHERE kana>=? AND kana<? ORDER BY kana,id LIMIT 21 OFFSET ?`,prefix,upper,offset)
      : sql(`SELECT id,name,kana,phone FROM visible_customers
        WHERE ?='' OR instr(name,?) OR (?<>'' AND instr(kana,?)) OR instr(phone,?)
        OR instr(lower(email),lower(?)) OR id=? OR instr(lower(legacy_code),lower(?)) OR instr(lower(allergy_note),lower(?))
        ORDER BY id DESC LIMIT 21 OFFSET ?`,q,q,prefix,prefix,q,q,q,q,q,offset);
    const { results } = await query.all();
    await audit(search ? "search" : "list","ok");
    const rows=results.slice(0,20);
    return json({ items: child ? (bucket ? await withImages(sql,rows) : rows).map(readVisit) : rows, more: results.length>20 });
  }

  const create = method === "POST" && !id;
  if (!create && !(id && method === "PUT")) fail(405,"操作が不正です。");
  const data = await body(req);
  // 旧クライアントが送らない新項目を保持。更新時の版照合はSQLでも行う。
  const previous = create ? undefined : await sql(`SELECT * FROM visible_${table} WHERE ${scope}`,...ids).first() ?? undefined;
  const fields = child ? { customer_id: parent, ...visit(data,previous) } : customer(data,previous);
  const columns = Object.keys(fields);
  const mutation = create
    ? sql(`INSERT INTO ${table}(${columns}) SELECT ${columns.map(()=>"?")}
        ${child ? "WHERE EXISTS (SELECT 1 FROM visible_customers WHERE id=?)" : ""} RETURNING *`,
        ...Object.values(fields),...(child ? [parent] : []))
    : sql(`UPDATE ${table} SET ${columns.map(c=>c+"=?")},version=version+1,updated_at=CURRENT_TIMESTAMP
        WHERE ${scope} AND version=? AND id IN (SELECT id FROM visible_${table} WHERE id=?) RETURNING *`,
        ...Object.values(fields),...ids,positive(data.version),id);
  // 同一トランザクション内で直前の変更件数・採番を記録する。
  const log = sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,customer_id,result)
    VALUES(?,?,?,CASE changes() WHEN 0 THEN ? ELSE coalesce(?,last_insert_rowid()) END,?,CASE changes() WHEN 0 THEN 'conflict' ELSE 'ok' END)`,
    user.id,create ? "create" : "update",table,id,id,child ? parent : null);
  const [result] = await db.batch<Body>([mutation,log]);
  if (!result.results.length) fail(409,"他のスタッフが更新または削除しました。再読み込みしてください。");
  return json(child ? readVisit(result.results[0]) : result.results[0], { status: create ? 201 : 200 });
}

async function ownerReset(req:Request, env:Env) {
  const post = req.method==="POST";
  if (!post && req.method!=="GET") fail(405,"操作が不正です。");
  const auth = await accessIdentity(req,env,true);
  const eligible = "email=? AND active=1 AND role='owner'";
  const owner = auth && await env.DB.prepare(`SELECT id FROM staff WHERE ${eligible}`)
    .bind(auth.email).first<{id:number}>();
  const denied = "再設定できません。店舗の管理担当者にご相談ください。";
  if (!post) return resetPage(owner ? null : denied);
  if (!auth || !owner) fail(403,denied);
  if (!await reserveReset(env.DB,owner.id)) fail(429,"15分後にもう一度お試しください。");
  const hash = await passwordHash((await body(req)).password);
  // Recheck eligibility at write time. The 0005 trigger revokes all sessions.
  const [changed] = await env.DB.batch([
    env.DB.prepare(`UPDATE staff SET password_hash=? WHERE id=? AND ${eligible} RETURNING id`)
      .bind(hash,owner.id,auth.email),
    env.DB.prepare(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
      SELECT ?,'owner_reset','staff',?,'ok' WHERE changes()=1`).bind(owner.id,owner.id)
  ]);
  if (!changed.results.length) fail(403,denied);
  return json({});
}

async function handle(req: Request, env: Env) {
  const url = new URL(req.url), path = url.pathname;
  if ((path.startsWith("/api/") || path==="/owner-reset") && req.method!=="GET" &&
      (req.headers.get("Origin")!==url.origin || req.headers.get("X-Karte")!=="1"))
    fail(403,"送信元を確認できません。");
  if (path==="/owner-reset") return ownerReset(req,env);
  if (req.method==="GET" && path==="/login") return loginPage(await shopName(env.DB));
  if (req.method==="POST" && path==="/api/v1/login") return login(req,env.DB,await body(req));
  const tokenHash = await sessionHash(req);
  if (req.method==="POST" && path==="/api/v1/logout") return logout(env.DB,tokenHash);
  if (req.method==="GET" && ["/login.js","/login.css"].includes(path)) return env.ASSETS.fetch(req);
  if (tokenHash) {
    const user = await env.DB.prepare(`SELECT id,display_name,role,login_id FROM staff JOIN sessions ON staff_id=id
      WHERE token_hash=? AND expires>unixepoch() AND active=1`).bind(tokenHash).first<Staff>();
    if (user) return authorized(req,env,user,{tokenHash});
  }
  const auth = await identity(req, env);
  if (!auth) {
    if (req.method==="GET" && ["/","/index.html"].includes(path)) return loginPage(await shopName(env.DB));
    fail(401,"認証が必要です。");
  }
  const lookup = env.DB.prepare("SELECT id,display_name,role,login_id FROM staff WHERE email=? AND issuer=? AND subject=? AND active=1")
    .bind(auth.email,auth.issuer,auth.subject);
  let user = await lookup.first<Staff>();
  if (!user) {
    // 並行する初回リクエストでも、実際に紐付けた1件だけを記録する。
    const [, , current] = await env.DB.batch<Staff>([
      env.DB.prepare("UPDATE OR IGNORE staff SET subject=? WHERE issuer=? AND email=? AND active=1 AND subject IS NULL")
        .bind(auth.subject,auth.issuer,auth.email),
      env.DB.prepare(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
        SELECT id,'bind_subject','staff',id,'ok' FROM staff WHERE changes()=1 AND issuer=? AND subject=? AND email=?`)
        .bind(auth.issuer,auth.subject,auth.email),
      lookup
    ]);
    user = current.results[0];
  }
  if (!user) {
    await env.DB.prepare("INSERT INTO access_events(action,result) VALUES(?,?)").bind("staff_lookup","denied").run();
    const message = "このメールアドレスは有効なスタッフとして登録されていません。店長に登録を依頼してください。";
    if (req.method === "GET" && ["/", "/index.html"].includes(new URL(req.url).pathname)) {
      return new Response(`<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>スタッフ登録の確認 | Pixelカルテ</title>
<main>
  <h1>Pixelカルテ</h1>
  <p>${message}</p>
  <a href="/cdn-cgi/access/logout">ログアウト</a>
</main>
</html>`, {status:403, headers:{"Content-Type":"text/html; charset=utf-8"}});
    }
    fail(403,message);
  }
  return authorized(req,env,user,auth);
}

async function authorized(req: Request,env: Env,user: Staff,auth: Principal) {
  const path = new URL(req.url).pathname;
  if (path.startsWith("/api/v1/")) {
    try { return await api(req,env.DB,user,auth,env.IMAGES); }
    catch (e) {
      const status = e instanceof Response ? e.status : 500;
      if (status !== 409) {
        const area = path === "/api/v1/settings" ? "settings" : path.startsWith("/api/v1/images") ? "images" : (path === "/api/v1/staff" || path === "/api/v1/me/password") ? "staff" : path.startsWith("/api/v1/deletions") ? "deletion_jobs"
          : path.startsWith("/api/v1/visit-options") ? "visit_options" : path.includes("/visits") ? "visits" : "customers";
        const op = ["GET","POST","PUT","DELETE"].includes(req.method) ? req.method : "other";
        const target = /^\/api\/v1\/customers\/([1-9]\d*)(?:\/visits(?:\/([1-9]\d*))?)?(?:\/delete-preview)?$/.exec(path);
        const safeId = (part?: string) => Number.isSafeInteger(Number(part)) ? Number(part) : null;
        const parent = safeId(target?.[1]);
        const visit = area === "visits";
        const action = path.endsWith("/delete-preview") ? "delete_preview" : op.toLowerCase();
        await env.DB.prepare("INSERT INTO audit_events(actor_id,action,target_type,target_id,customer_id,result) VALUES(?,?,?,?,?,?)")
          .bind(user.id,action,area,visit ? safeId(target?.[2]) : parent,visit ? parent : null,
            status===403 ? "denied" : "failed").run();
      }
      throw e;
    }
  }
  return env.ASSETS.fetch(req);
}

export default {
  async fetch(req: Request, env: Env) {
    let res;
    try { res = await handle(req,env); }
    catch (e) { res = e instanceof Response ? e : json({error:"処理に失敗しました。再読み込みして確認してください。"},{status:500}); }
    const out = new Response(res.body,res);
    out.headers.set("Cache-Control","private, no-store");
    out.headers.set("Content-Security-Policy","default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    out.headers.set("X-Content-Type-Options","nosniff");
    out.headers.set("Referrer-Policy","no-referrer");
    return out;
  }
};
