import { identity, type Env } from "./auth.ts";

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
  const raw = await req.text();
  if (raw.length > 40000) fail(413, "入力が大きすぎます。");
  let data;
  try { data = JSON.parse(raw); } catch { fail(400, "JSONが不正です。"); }
  if (!data || typeof data !== "object" || Array.isArray(data)) fail(400, "入力が不正です。");
  return data;
}

async function api(req: Request, db: D1Database, user: Staff) {
  const url = new URL(req.url);
  const path = url.pathname.slice("/api/v1".length);
  const method = req.method;
  if (method !== "GET" && req.headers.get("Origin") !== url.origin) fail(403, "送信元を確認できません。");
  if (method === "GET" && path === "/me") return json(user);

  const search = path === "/customers/search" && method === "POST";
  const match = /^\/customers(?:\/([1-9]\d*)(?:\/(visits)(?:\/([1-9]\d*|draft))?)?)?$/.exec(path);
  if (!match && !search) fail(404, "該当するAPIがありません。");
  const parent = match?.[1] ? positive(Number(match[1])) : null;
  const child = !!match?.[2];
  const draft = match?.[3] === "draft";
  const table = child ? "visits" : "customers";
  const id = child ? (match?.[3] && !draft ? positive(Number(match[3])) : null) : parent;
  const scope = child ? "customer_id=? AND id=?" : "id=?";
  const ids = child ? [parent,id] : [id];
  const sql = (s: string, ...args: unknown[]) => db.prepare(s).bind(...args);
  const audit = (action: string, result: string) => sql(
    "INSERT INTO audit_events(actor_id,action,target_type,target_id,result) VALUES(?,?,?,?,?)",
    user.id, action, table, id ?? parent, result).run();

  if (method === "DELETE" && user.role !== "owner") {
    await audit("delete","denied");
    fail(403, "削除はオーナー専用です。");
  }
  if (child && !await sql("SELECT id FROM customers WHERE id=?",parent).first())
    fail(404,"顧客が見つかりません。");
  if (draft) {
    if (method !== "POST") fail(405,"POSTを使用してください。");
    const fields = visit(await body(req));
    await audit("draft","ok");
    return json({ customer_id: parent, draft: fields, saved: false });
  }
  if (method === "GET" && id) {
    const row = await sql(`SELECT * FROM ${table} WHERE ${scope}`,...ids).first();
    if (!row) fail(404,"対象が見つかりません。");
    await audit("read","ok");
    return json(row);
  }
  if (method === "GET" || search) {
    const page = positive(Number(url.searchParams.get("page") ?? 1));
    const offset = (page-1)*20;
    if (!Number.isSafeInteger(offset)) fail(400,"ページ番号が不正です。");
    const q = search ? field(await body(req),"q",100) : "";
    const query = child
      ? sql("SELECT * FROM visits WHERE customer_id=? ORDER BY visited_at DESC,id DESC LIMIT 21 OFFSET ?",parent,offset)
      : sql(`SELECT id,name,kana,phone FROM customers
        WHERE ?='' OR instr(name,?) OR (?<>'' AND instr(kana,?)) OR instr(phone,?)
        OR instr(lower(email),lower(?)) OR id=?
        ORDER BY id DESC LIMIT 21 OFFSET ?`,q,q,kana(q),kana(q),q,q,q,offset);
    const { results } = await query.all();
    await audit(search ? "search" : "list","ok");
    return json({ items: results.slice(0,20), more: results.length>20 });
  }

  const create = method === "POST" && !id;
  const remove = method === "DELETE";
  if (!create && !(id && (method === "PUT" || remove))) fail(405,"操作が不正です。");
  const data = await body(req);
  let mutation: D1PreparedStatement;
  if (remove) {
    mutation = sql(`DELETE FROM ${table} WHERE ${scope} AND version=? RETURNING id`,...ids,positive(data.version));
  } else {
    // 列名は固定の入力変換関数だけから取得する。
    const fields = child ? { customer_id: parent, ...visit(data) } : customer(data);
    const columns = Object.keys(fields);
    mutation = create
      ? sql(`INSERT INTO ${table}(${columns}) VALUES(${columns.map(()=>"?")}) RETURNING *`,...Object.values(fields))
      : sql(`UPDATE ${table} SET ${columns.map(c=>c+"=?")},version=version+1,updated_at=CURRENT_TIMESTAMP
             WHERE ${scope} AND version=? RETURNING *`,...Object.values(fields),...ids,positive(data.version));
  }
  // 同一トランザクション内で直前の変更件数・採番を記録する。
  const log = sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
    VALUES(?,?,?,coalesce(?,last_insert_rowid()),CASE changes() WHEN 0 THEN 'conflict' ELSE 'ok' END)`,
    user.id,create ? "create" : remove ? "delete" : "update",table,id);
  const [result] = await db.batch([mutation,log]);
  if (!result.results.length) fail(409,"他の職員が更新または削除しました。再読み込みしてください。");
  return json(result.results[0], { status: create ? 201 : 200 });
}

async function handle(req: Request, env: Env) {
  const email = await identity(req, env);
  if (!email) fail(401,"認証が必要です。");
  const user = await env.DB.prepare("SELECT id,display_name,role FROM staff WHERE email=? AND active=1")
    .bind(email).first<Staff>();
  if (!user) fail(403,"職員台帳の登録を確認してください。");
  if (new URL(req.url).pathname.startsWith("/api/v1/")) return api(req,env.DB,user);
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
