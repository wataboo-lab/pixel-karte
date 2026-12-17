import { type Context, type Body, body, fail, field, itemName, json, positive } from '../http.ts';
import { audit, staffActor } from '../audit.ts';
import { deletedStaff } from '../staff.ts';

export async function validateCounseling(ctx: Pick<Context,"sql"> & {user?:Context["user"]}, data: Body, previous?: Body) {
  const {sql,user}=ctx;
  if (data.staff_id === undefined && !previous && user) data.staff_id=user.id;
  if (data.staff_id !== undefined && data.staff_id !== null) {
    positive(data.staff_id);
    if (data.staff_id !== previous?.staff_id && !await sql(`SELECT id FROM staff WHERE id=? AND active=1 AND NOT (${deletedStaff})`,data.staff_id).first())
      fail(400,'担当スタッフを確認してください。');
  }
  if (data.nomination !== undefined && !['','指名','フリー'].includes(String(data.nomination))) fail(400,'指名区分が不正です。');
  const channel=field({...previous,...data},'channel',120);
  if (channel && channel!==previous?.channel && !await sql('SELECT id FROM channel_options WHERE label=?',channel).first())
    fail(400,'来店経路は候補から選択してください。');
  if (data.counseling_values === undefined) return;
  if (!data.counseling_values || typeof data.counseling_values !== 'object' || Array.isArray(data.counseling_values)) fail(400,'カウンセリング項目が不正です。');
  const items=(await sql('SELECT * FROM counseling_items').all()).results;
  const old=JSON.parse(String(previous?.counseling_values ?? '{}'));
  const values=data.counseling_values as Body;
  for (const key of Object.keys(values)) {
    const item=items.find(i=>i.key===key);
    if (!item) fail(400,'不明なカウンセリング項目です。');
    field(values,key,2000);
    if (!item.active && values[key] !== old[key]) fail(400,'無効な項目は変更できません。');
  }
  data.counseling_values={...old,...values};
}

export async function phaseSettings(ctx: Context) {
  const {path,method,sql,db,user,req}=ctx;
  const table=path.startsWith('/counseling-items') ? 'counseling_items' : 'channel_options';
  const idText=path.split('/')[2];
  const id=idText ? positive(Number(idText)) : null;
  if (method==='GET' && !id) return json({items:(await sql(`SELECT * FROM ${table} ORDER BY sort_order,id`).all()).results});
  if (user.role!=='owner') fail(403,'オーナー専用です。');
  if (!['POST','PUT','DELETE'].includes(method) || (method!=='POST' && !id)) fail(405,'操作が不正です。');
  const data=method==='DELETE' ? {} : await body(req);
  let mutation;
  if (table==='channel_options') {
    if (method==='PUT') {
      if (data.move !== undefined) {
        if (!['up','down'].includes(String(data.move))) fail(400,'移動方向が不正です。');
        // Materialize ranks before updating so ties and concurrent requests cannot skip a neighbour.
        mutation=sql(`WITH ordered AS MATERIALIZED (
          SELECT id,row_number() OVER (ORDER BY sort_order,id) rank FROM channel_options
        ), moving AS MATERIALIZED (
          SELECT rank,rank+? destination FROM ordered WHERE id=?
        ) UPDATE channel_options SET sort_order=(SELECT CASE
          WHEN ordered.rank=moving.rank THEN moving.destination
          WHEN ordered.rank=moving.destination THEN moving.rank ELSE ordered.rank END
          FROM ordered,moving WHERE ordered.id=channel_options.id)
        WHERE EXISTS(SELECT 1 FROM ordered,moving WHERE ordered.rank=moving.destination)
        RETURNING *`,data.move==='up' ? -1 : 1,id);
      } else {
        if (!Number.isSafeInteger(data.sort_order)) fail(400,'並び順が不正です。');
        mutation=sql('UPDATE channel_options SET sort_order=? WHERE id=? RETURNING *',data.sort_order,id);
      }
    } else if (method==='DELETE') {
      mutation=sql('DELETE FROM channel_options WHERE id=? RETURNING *',id);
    } else {
      if (id) fail(405,'操作が不正です。');
      mutation=sql('INSERT INTO channel_options(label,sort_order) SELECT ?,coalesce(max(sort_order),0)+1 FROM channel_options WHERE 1 ON CONFLICT DO NOTHING RETURNING *',itemName(data.label));
    }
  } else {
    if (data.key !== undefined) fail(400,'項目キーは変更できません。');
    const old=id ? await sql('SELECT * FROM counseling_items WHERE id=?',id).first() : null;
    if (id && !old) fail(404,'項目が見つかりません。');
    const active=method==='DELETE' ? 0 : data.active ?? old?.active ?? 1;
    if (active!==0 && active!==1) fail(400,'有効状態が不正です。');
    const label=itemName(data.label ?? old?.label);
    const order=data.sort_order ?? old?.sort_order ?? 0;
    if (!Number.isSafeInteger(order)) fail(400,'並び順が不正です。');
    if (await sql('SELECT id FROM counseling_items WHERE label=? AND id<>?',label,id ?? 0).first()) fail(409,'同じ表示名があります。');
    // Count is checked inside the mutation, including concurrent requests.
    const capacity="(?=0 OR (SELECT count(*) FROM counseling_items WHERE active=1 AND id<>?)<10)";
    mutation=id ? sql(`UPDATE counseling_items SET label=?,sort_order=?,active=? WHERE id=? AND ${capacity} RETURNING *`,label,order,active,id,active,id)
      : sql(`INSERT INTO counseling_items(key,label,sort_order,active) SELECT 'item_' || (coalesce((SELECT seq FROM sqlite_sequence WHERE name='counseling_items'),0)+1),?,?,? WHERE ${capacity} RETURNING *`,label,order,active,active,0);
  }
  const [result]=await db.batch([mutation,audit(db,staffActor(user.id),method==='DELETE' ? (table==='counseling_items' ? 'disable':'delete') : id ? 'update':'create',table,{id,insertedId:!id,onMiss:'conflict'})]);
  if (!result.results.length) fail(409,'有効項目は10件までです。重複・削除済みの候補も確認してください。');
  return json(result.results[0]);
}
export async function customerSummary(ctx: Context, id: number) {
  const {sql}=ctx;
  const stats=await sql('SELECT count(*) visit_count,max(visited_at) last_visit FROM visible_visits WHERE customer_id=?',id).first();
  const proposal=await sql(`SELECT visited_at,json_extract(counseling_values,'$.next_proposal') next_proposal FROM visible_visits WHERE customer_id=? AND trim(coalesce(json_extract(counseling_values,'$.next_proposal'),''))<>'' ORDER BY visited_at DESC,id DESC LIMIT 1`,id).first();
  return {...stats,proposal};
}
export async function roster(ctx: Context) {
  return json({items:(await ctx.sql(`SELECT id,CASE WHEN ${deletedStaff} THEN '（削除済みスタッフ）' ELSE display_name END display_name,active,(active=1 AND NOT (${deletedStaff})) selectable FROM staff ORDER BY id`).all()).results});
}
