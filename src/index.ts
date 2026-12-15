import { deletion, finish } from "./deletion.ts";
import { identity, type Env, type Identity } from "./auth.ts";

type Staff = { id: number; display_name: string; role: "staff" | "owner" };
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
function kana(value: string) {
  return value.normalize("NFKC").replace(/\s/g, "").replace(/[ぁ-ゖ]/g,
    c => String.fromCharCode(c.charCodeAt(0) + 96));
}
function visit(data: Body) {
  const time = field(data, "visited_at", 32, true);
  const date = new Date(time);
  if (!/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{3})?)?(Z|[+-]\d\d:\d\d)$/.test(time)
    || !Number.isFinite(+date) || new Date(time.slice(0,10)).toISOString().slice(0,10) !== time.slice(0,10))
    fail(400, "来店日時には正しい日付と時差が必要です。");
  return { visited_at: date.toISOString(), course: field(data,"course",120,true), memo: field(data,"memo",5000) };
}
function customer(data: Body) {
  return { name: field(data,"name",100,true), kana: kana(field(data,"kana",100)),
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

async function api(req: Request, db: D1Database, user: Staff, auth: Identity) {
  const url = new URL(req.url);
  const path = url.pathname.slice("/api/v1".length);
  const method = req.method;
  if (method !== "GET" && req.headers.get("Origin") !== url.origin) fail(403, "送信元を確認できません。");
  if (method === "GET" && path === "/me") return json(user);

  const sql = (s: string, ...args: unknown[]) => db.prepare(s).bind(...args);
  const job = /^\/deletions\/([1-9]\d*)\/finish$/.exec(path);
  if (job || path === "/deletions" || path === "/staff") {
    if (user.role !== "owner") fail(403,"オーナー専用です。");
    if (job && method === "POST") {
      await body(req);
      return finish(db,sql,user.id,positive(Number(job[1])));
    }
    if (path === "/deletions" && method === "GET")
      return json((await sql("SELECT id,customer_id,visit_id,affected FROM deletion_jobs WHERE completed_at IS NULL ORDER BY id LIMIT 50").all()).results);
    if (path === "/staff" && method === "POST") {
      const data = await body(req);
      const role = field(data,"role",5,true);
      if (!["owner","staff"].includes(role) || typeof data.active !== "boolean") fail(400,"職員設定が不正です。");
      const id = data.id === undefined ? null : positive(data.id);
      if (id === user.id) fail(403,"本人の変更は別のオーナーが行います。");
      const values = [field(data,"email",254,true).toLowerCase(),field(data,"display_name",100,true),
        auth.issuer,field(data,"subject",255,true),role,Number(data.active)];
      const guard = "EXISTS (SELECT 1 FROM staff WHERE id=? AND role='owner' AND active=1 AND issuer=? AND subject=?)";
      const args = [user.id,auth.issuer,auth.subject];
      const [result] = await db.batch([
        id ? sql(`UPDATE staff SET email=?,display_name=?,issuer=?,subject=?,role=?,active=? WHERE id=? AND ${guard} RETURNING id`,...values,id,...args)
          : sql(`INSERT INTO staff(email,display_name,issuer,subject,role,active) SELECT ?,?,?,?,?,? WHERE ${guard} RETURNING id`,...values,...args),
        sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
          VALUES(?,?,'staff',coalesce(?,last_insert_rowid()),CASE changes() WHEN 0 THEN 'conflict' ELSE 'ok' END)`,
          user.id,(id ? "change_" : "register_")+role+(data.active ? "_active":"_inactive"),id)
      ]);
      if (!result.results.length) fail(409,"職員台帳を再確認してください。");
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
    return json({ customer_id: parent, draft: fields, saved: false });
  }
  if (method === "GET" && id) {
    const row = await sql(`SELECT * FROM visible_${table} WHERE ${scope}`,...ids).first();
    if (!row) fail(404,"対象が見つかりません。");
    await audit("read","ok");
    return json(row);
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
        OR instr(lower(email),lower(?)) OR id=?
        ORDER BY id DESC LIMIT 21 OFFSET ?`,q,q,kana(q),kana(q),q,q,q,offset);
    const { results } = await query.all();
    await audit(search ? "search" : "list","ok");
    return json({ items: results.slice(0,20), more: results.length>20 });
  }

  const create = method === "POST" && !id;
  if (!create && !(id && method === "PUT")) fail(405,"操作が不正です。");
  const data = await body(req);
  const fields = child ? { customer_id: parent, ...visit(data) } : customer(data);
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
  const [result] = await db.batch([mutation,log]);
  if (!result.results.length) fail(409,"他の職員が更新または削除しました。再読み込みしてください。");
  return json(result.results[0], { status: create ? 201 : 200 });
}

async function handle(req: Request, env: Env) {
  const auth = await identity(req, env);
  if (!auth) fail(401,"認証が必要です。");
  const user = await env.DB.prepare("SELECT id,display_name,role FROM staff WHERE email=? AND issuer=? AND subject=? AND active=1")
    .bind(auth.email,auth.issuer,auth.subject).first<Staff>();
  if (!user) {
    await env.DB.prepare("INSERT INTO access_events(action,result) VALUES(?,?)").bind("staff_lookup","denied").run();
    fail(403,"職員台帳の登録を確認してください。");
  }
  const path = new URL(req.url).pathname;
  if (path.startsWith("/api/v1/")) {
    try { return await api(req,env.DB,user,auth); }
    catch (e) {
      const status = e instanceof Response ? e.status : 500;
      if (status !== 409) {
        const area = path === "/api/v1/staff" ? "staff" : path.startsWith("/api/v1/deletions") ? "deletion_jobs"
          : path.includes("/visits") ? "visits" : "customers";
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
