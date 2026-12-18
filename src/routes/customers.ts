import { requireFeature } from "./features.ts";
import { customerSummary, validateCounseling } from "./phase0b.ts";
import { audit, staffActor } from "../audit.ts";
import { withImages } from "../images.ts";
import { deletion } from "../deletion.ts";
import { draftVisit, readVisit, visit } from "./visits.ts";
import { type Context, body, fail, json, type Body, field, positive } from "../http.ts";

export function kana(value: string) {
  return value.normalize("NFKC").replace(/\s/g, "").replace(/[ぁ-ゖ]/g,
    c => String.fromCharCode(c.charCodeAt(0) + 96));
}
export function customer(data: Body, previous?: Body) {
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
    ng_note: field(extra,"ng_note",2000), preference: field(extra,"preference",2000), feature: field(extra,"feature",2000),
    phone: field(data,"phone",40), email: field(data,"email",254),
    address: field(data,"address",300), memo: field(data,"memo",5000) };
}

export async function customers(ctx: Context) {
  const {req,db,user,auth,method,path,sql,url,bucket} = ctx;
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
  const record = (action:string,result:string) =>
    audit(db,staffActor(user.id),action,table,{id,customer:child ? parent : null,result}).run();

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
  if (draft) return draftVisit(req,parent!,record);
  if (method === "GET" && id) {
    const row = await sql(`SELECT * FROM visible_${table} WHERE ${scope}`,...ids).first();
    if (!row) fail(404,"対象が見つかりません。");
    await record("read","ok");
    return json(child ? readVisit(bucket ? (await withImages(sql,[row]))[0] : row) : {...row,...await customerSummary(ctx,parent!)});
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
      : byKana ? sql(`SELECT id,name,kana,phone,(SELECT count(*) FROM visible_visits WHERE customer_id=visible_customers.id) visit_count,(SELECT max(visited_at) FROM visible_visits WHERE customer_id=visible_customers.id) last_visit FROM visible_customers
        WHERE kana>=? AND kana<? ORDER BY kana,id LIMIT 21 OFFSET ?`,prefix,upper,offset)
      : sql(`SELECT id,name,kana,phone,(SELECT count(*) FROM visible_visits WHERE customer_id=visible_customers.id) visit_count,(SELECT max(visited_at) FROM visible_visits WHERE customer_id=visible_customers.id) last_visit FROM visible_customers
        WHERE ?='' OR instr(name,?) OR (?<>'' AND instr(kana,?)) OR instr(phone,?)
        OR instr(lower(email),lower(?)) OR id=? OR instr(lower(legacy_code),lower(?)) OR instr(lower(allergy_note),lower(?))
        ORDER BY id DESC LIMIT 21 OFFSET ?`,q,q,prefix,prefix,q,q,q,q,q,offset);
    const { results } = await query.all();
    await record(search ? "search" : "list","ok");
    const rows=results.slice(0,20);
    return json({ items: child ? (bucket ? await withImages(sql,rows) : rows).map(readVisit) : rows, more: results.length>20 });
  }

  const create = method === "POST" && !id;
  if (!create && !(id && method === "PUT")) fail(405,"操作が不正です。");
  const data = await body(req,child ? 100000 : 40000);
  // 旧クライアントが送らない新項目を保持。更新時の版照合はSQLでも行う。
  const previous = create ? undefined : await sql(`SELECT * FROM visible_${table} WHERE ${scope}`,...ids).first() ?? undefined;
  if (child) await validateCounseling(ctx,data,previous);
  const fields = child ? { customer_id: parent, ...visit(data,previous) } : customer(data,previous);
  const columns = Object.keys(fields);
  const linked=data.reservation_id!==undefined;
  if (linked) {
    await requireFeature(sql,"reservations");
    if (!create) fail(400,"登録時のみ予約を指定できます。");
  }
  const booking=linked?positive(data.reservation_id):null;
  const guard=linked?` AND EXISTS(SELECT 1 FROM reservations WHERE id=? AND version=? AND customer_id IS ?
    AND status='confirmed' AND visit_id IS NULL)`:"";
  const mutation = create
    ? sql(`INSERT INTO ${table}(${columns}) SELECT ${columns.map(()=>"?")}
        WHERE 1 ${child ? "AND EXISTS (SELECT 1 FROM visible_customers WHERE id=?)" : ""}${guard} RETURNING *`,
        ...Object.values(fields),...(child ? [parent] : []),...(linked?[booking,positive(data.reservation_version),parent]:[]))
    : sql(`UPDATE ${table} SET ${columns.map(c=>c+"=?")},version=version+1,updated_at=CURRENT_TIMESTAMP
        WHERE ${scope} AND version=? AND id IN (SELECT id FROM visible_${table} WHERE id=?) RETURNING *`,
        ...Object.values(fields),...ids,positive(data.version),id);
  // 同一トランザクション内で直前の変更件数・採番を記録する。
  const log = audit(db,staffActor(user.id),create ? "create" : "update",table,
    {id,insertedId:create,customer:child ? parent : null,onMiss:"conflict"});
  const batch=[mutation];
  if (linked) batch.push(sql(`UPDATE reservations SET ${child?"visit_id=last_insert_rowid(),status='visited'":"customer_id=last_insert_rowid(),name='',phone=''"},version=version+1
    WHERE id=? AND changes()=1`,booking));
  batch.push(log);
  const [result] = await db.batch<Body>(batch);
  if (!result.results.length) fail(409,"他のスタッフが更新または削除しました。再読み込みしてください。");
  return json(child ? readVisit(result.results[0]) : result.results[0], { status: create ? 201 : 200 });
}
