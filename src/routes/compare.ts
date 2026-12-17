import { type Context, fail, json, positive } from '../http.ts';
import { audit, staffActor } from '../audit.ts';

type ImageRow = { id: number; width: number; height: number };
type PhotoRow = ImageRow & { visit_id: number; customer_id: number; visited_at: string };

export async function compare(ctx: Context) {
  if (ctx.method!=='GET') fail(405,'GETを使用してください。');
  const ids=['left','right'].map(key=>positive(Number(ctx.url.searchParams.get(key))));
  if (ids[0]===ids[1]) fail(400,'異なる写真を2枚選んでください。');
  const photos=[];
  for (const id of ids) {
    const photo=await ctx.sql(`SELECT i.id,i.visit_id,i.width,i.height,v.customer_id,v.visited_at FROM visible_images i JOIN visible_visits v ON v.id=i.visit_id WHERE i.id=? AND i.kind='photo'`,id).first<PhotoRow>();
    if (!photo) fail(404,'写真が見つかりません。');
    const layer=await ctx.sql("SELECT id,width,height FROM visible_images WHERE photo_id=? AND kind='annotation'",id).first<ImageRow>();
    photos.push({...photo,layer});
  }
  if (photos[0].customer_id!==photos[1].customer_id) fail(400,'同じ顧客の写真だけを比較できます。');
  await audit(ctx.db,staffActor(ctx.user.id),'compare','images',{customer:Number(photos[0].customer_id)}).run();
  return json({photos});
}
