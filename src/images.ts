import { inputImage } from "./image-format.ts";

type SQL = (s:string,...args:unknown[])=>D1PreparedStatement;
const json=Response.json.bind(Response);
function fail(status:number,error:string):never { throw json({error},{status}); }
const fields="id,kind,photo_id,width,height";
const expired="state='upload' AND started<unixepoch()-3600";
const pending="(state='remove' OR ("+expired+"))";
const quota=9_000_000_000;

export async function withImages(sql:SQL, rows:Record<string,unknown>[]) {
  if (!rows.length) return rows;
  const images=await sql(`SELECT visit_id,${fields} FROM visible_images WHERE visit_id IN
    (${rows.map(()=>"?")}) ORDER BY id`,...rows.map(v=>v.id)).all();
  return rows.map(v=>({...v,images:images.results.filter(i=>i.visit_id===v.id)}));
}

// Only retire immutable keys. A failed delete or D1 acknowledgement leaves a retryable row.
export async function purge(sql:SQL,bucket:R2Bucket|undefined,scope:string,args:unknown[]) {
  await sql(`UPDATE images SET state='remove' WHERE ${expired} AND (${scope})`,...args).run();
  const rows=await sql(`SELECT id,object_key FROM images WHERE state='remove' AND (${scope}) LIMIT 80`,...args)
    .all<{id:number;object_key:string}>();
  if (!rows.results.length) return;
  if (!bucket) fail(503,"画像の消去が未完了です。IMAGESの設定を確認してください。");
  try {
    await bucket.delete(rows.results.map(r=>r.object_key));
    await sql(`DELETE FROM images WHERE state='remove' AND id IN (${rows.results.map(()=>"?")})`,
      ...rows.results.map(r=>r.id)).run();
  } catch { fail(503,"画像の消去が未完了です。オーナーが再試行してください。"); }
}

export async function imageApi(req:Request,db:D1Database,sql:SQL,bucket:R2Bucket|undefined,
    user:{id:number;role:string},path:string) {
  const params=new URL(req.url).searchParams;
  const match=/^\/images\/([1-9]\d*)$/.exec(path);
  const id=match?Number(match[1]):null;
  const log=(action:string,target:number|null)=>sql(
    "INSERT INTO audit_events(actor_id,action,target_type,target_id,result) VALUES(?,?,'images',?,'ok')",user.id,action,target);
  if (id!==null && !Number.isSafeInteger(id)) fail(400,"番号が不正です。");
  if (path==="/images/cleanup") {
    if (user.role!=="owner") fail(403,"オーナー専用です。");
    if (req.method==="POST") {
      await purge(sql,bucket,"1",[]);
      await log("purge",null).run();
    } else if (req.method!=="GET") fail(405,"操作が不正です。");
    return json(await sql(`SELECT count(*) remaining FROM images WHERE ${pending}`).first());
  }
  if (!bucket) fail(503,"画像機能が無効です。");
  if (req.method==="GET" && path==="/images") {
    const [usage,templates]=await db.batch<Record<string,unknown>>([
      sql("SELECT count(*) count,coalesce(sum(bytes),0) bytes FROM images"),
      sql(`SELECT ${fields} FROM visible_images WHERE kind='template' ORDER BY id`),log("list",null)]);
    return json({...usage.results[0],quota,templates:templates.results});
  }
  if (id && req.method==="GET") {
    const row=await sql("SELECT kind,object_key FROM visible_images WHERE id=?",id).first<{kind:string;object_key:string}>();
    if (!row) fail(404,"画像がありません。");
    const image=await bucket.get(row.object_key);
    if (!image) fail(404,"画像がありません。");
    await log("read",id).run();
    return new Response(image.body,{headers:{"Content-Type":["photo","template"].includes(row.kind)?"image/jpeg":"image/png",
      "Cross-Origin-Resource-Policy":"same-origin"}});
  }
  const cleanup="id=? OR photo_id=?";
  if (id && req.method==="DELETE") {
    const [changed]=await db.batch([
      sql(`UPDATE images SET state='remove' WHERE id IN (SELECT id FROM visible_images
        WHERE id=? AND (kind='template' OR ?='owner')) RETURNING id`,id,user.role),
      sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
        VALUES(?,'delete','images',?,CASE changes() WHEN 0 THEN 'denied' ELSE 'ok' END)`,user.id,id)]);
    if (!changed.results.length) fail(403,"削除権限または画像を確認してください。");
    await purge(sql,bucket,cleanup,[id,id]);
    return json({deleted:true});
  }
  if (path!=="/images" || req.method!=="POST") fail(405,"操作が不正です。");
  const kind=params.get("kind") || "";
  const number=(key:string)=>{
    const value=params.get(key);
    if (value===null) return null;
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) fail(400,"番号が不正です。");
    return Number(value);
  };
  const visit=number("visit"), photo=number("photo"), old=number("replace");
  if (!["template","photo","annotation","memo"].includes(kind) || (kind==="template")!==(visit===null)
      || (kind==="annotation")!==(photo!==null) || (kind==="template" && old)) fail(400,"画像の関連先を確認してください。");
  if (kind==="photo" && old && user.role!=="owner") fail(403,"写真の差し替えはオーナー専用です。");
  const {bytes,width,height}=await inputImage(req,kind);
  const key=crypto.randomUUID();
  // Check both before writing R2 and at publication: the visit or prior layer may have changed.
  const valid=`(? IS NULL OR EXISTS(SELECT 1 FROM visible_visits WHERE id=?))
    AND (? IS NULL OR EXISTS(SELECT 1 FROM visible_images WHERE id=? AND kind='photo' AND visit_id=? AND width=? AND height=?))
    AND (? IS NULL OR EXISTS(SELECT 1 FROM visible_images WHERE id=? AND visit_id=? AND kind=? AND photo_id IS ?))
    AND (SELECT count(*) FROM images WHERE state='active' AND visit_id IS ? AND kind=? AND photo_id IS ?
      AND id IS NOT ?) < ?`;
  const args=[visit,visit,photo,photo,visit,width,height,old,old,visit,kind,photo,
    visit,kind,photo,old,kind==="template"?10:kind==="photo"?5:1];
  const row=await sql(`INSERT INTO images(object_key,kind,visit_id,photo_id,replaces,bytes,width,height)
    SELECT ?,?,?,?,?,?,?,? WHERE (SELECT coalesce(sum(bytes),0) FROM images)<=? AND ${valid} RETURNING id`,
    key,kind,visit,photo,old,bytes.length,width,height,quota-bytes.length,...args).first<{id:number}>();
  if (!row) {
    const usage=await sql("SELECT coalesce(sum(bytes),0) total FROM images").first<{total:number}>();
    if (usage && usage.total+bytes.length>quota) fail(413,"店舗の画像容量が9GBを超えるため保存できません。");
    fail(422,"枚数上限（写真5枚・テンプレート10枚）または対象の変更を確認してください。");
  }
  let saved;
  try {
    if (!await bucket.put(key,bytes)) fail(503,"画像を保存できませんでした。");
    const [result]=await db.batch([
      sql(`UPDATE images SET state='active' WHERE id=? AND state='upload' AND ${valid} RETURNING ${fields}`,row.id,...args),
      sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
        VALUES(?,'save','images',?,CASE changes() WHEN 0 THEN 'conflict' ELSE 'ok' END)`,user.id,row.id)]);
    saved=result.results[0];
    if (!saved) fail(409,"対象が変更されました。再読み込みしてください。");
  } catch (error) {
    // Never remove a committed image if only the acknowledgement was lost.
    await sql("UPDATE images SET state='remove' WHERE id=? AND state='upload'",row.id).run();
    await purge(sql,bucket,"id=?",[row.id]);
    throw error;
  }
  if (old) {
    try { await purge(sql,bucket,cleanup,[old,old]); }
    catch { fail(503,"新しい画像は保存済みです。旧画像の消去をオーナーが再試行してください。"); }
  }
  return json(saved,{status:201});
}
