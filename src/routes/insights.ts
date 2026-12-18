import { type Body, type Context, fail, json } from '../http.ts';
import { audit, staffActor } from '../audit.ts';
import { readVisit } from './visits.ts';
export const jstDate=(value: string)=>new Date(value).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'});
const day=(value: string)=>Date.parse(value+'T00:00:00Z')/86400000;
export async function lists(ctx: Context) {
  if (ctx.method!=='GET') fail(405,'GETを使用してください。');
  const days=Number(ctx.url.searchParams.get('days') ?? 90);
  if (!Number.isInteger(days) || days<1 || days>36500) fail(400,'ご無沙汰日数が不正です。');
  const today=jstDate(new Date().toISOString());
  const rows=(await ctx.sql(`SELECT c.*,(SELECT count(*) FROM visible_visits WHERE customer_id=c.id) visit_count,
    (SELECT min(visited_at) FROM visible_visits WHERE customer_id=c.id) first_visit,
    (SELECT max(visited_at) FROM visible_visits WHERE customer_id=c.id) last_visit FROM visible_customers c ORDER BY c.id`).all()).results;
  const items=rows.map(c=>{
    const elapsed=c.last_visit ? day(today)-day(jstDate(String(c.last_visit))) : null;
    const average=Number(c.visit_count)>=3 ? (day(jstDate(String(c.last_visit)))-day(jstDate(String(c.first_visit))))/(Number(c.visit_count)-1) : null;
    return {...c,elapsed_days:elapsed,average_interval:average};
  });
  await audit(ctx.db,staffActor(ctx.user.id),'read','lists').run();
  return json({today,days,dormant:items.filter(c=>c.elapsed_days!==null && c.elapsed_days>=days),
    birthday:items.filter(c=>String((c as Body).birth_date).slice(5,7)===today.slice(5,7)),
    overdue:items.filter(c=>c.average_interval!==null && c.elapsed_days!==null && c.elapsed_days>c.average_interval*1.5)});
}
type Totals={visits:number;course:number;retail:number;total:number;missing_course:number;missing_retail:number;missing_amount:number};
const empty=():Totals=>({visits:0,course:0,retail:0,total:0,missing_course:0,missing_retail:0,missing_amount:0});
export async function reports(ctx: Context) {
  if (ctx.user.role!=='owner') fail(403,'オーナー専用です。');
  if (ctx.method!=='GET') fail(405,'GETを使用してください。');
  const month=ctx.url.searchParams.get('month') ?? jstDate(new Date().toISOString()).slice(0,7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) fail(400,'年月が不正です。');
  const rows=(await ctx.sql(`SELECT v.*,CASE WHEN s.id IS NULL THEN '担当未設定' WHEN s.email=('deleted:' || s.id) THEN '（削除済みスタッフ）' ELSE s.display_name END staff_name,
    CASE WHEN s.id IS NULL THEN 'unset' WHEN s.email=('deleted:' || s.id) THEN 'deleted' ELSE CAST(s.id AS TEXT) END staff_group
    FROM visible_visits v LEFT JOIN staff s ON s.id=v.staff_id WHERE substr(datetime(v.visited_at,'+9 hours'),1,7)=? ORDER BY v.visited_at`,month).all()).results;
  const daily:Record<string,Totals>={}, staff:Record<string,Totals & {name:string}>={}, courses:Record<string,number>={};
  const monthly=empty();
  for (const row of rows) {
    const date=jstDate(String(row.visited_at));
    const group=String(row.staff_group);
    daily[date] ??=empty(); staff[group] ??={...empty(),name:String(row.staff_name)};
    for (const total of [monthly,daily[date],staff[group]]) {
      if (row.course_price===null) total.missing_course++;
      if (row.retail_price===null) total.missing_retail++;
      if (row.course_price===null || row.retail_price===null) total.missing_amount++;
      else {
        total.visits++;
        total.course+=Number(row.course_price);total.retail+=Number(row.retail_price);
        total.total=total.course+total.retail;
      }
    }
    for (const course of new Set(readVisit(row).courses)) courses[String(course)]=(courses[String(course)] ?? 0)+1;
  }
  await audit(ctx.db,staffActor(ctx.user.id),'read','reports').run();
  return json({month,monthly,daily,staff,courses});
}
