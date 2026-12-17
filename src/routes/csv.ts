import { type Context, type Body, body, fail, json } from '../http.ts';
import { customer } from './customers.ts';
import { audit, staffActor } from '../audit.ts';
import { readVisit } from './visits.ts';
export const customerColumns=['id','name','kana','gender','birth_date','phone','email','postal_code','address','legacy_code','allergy','allergy_note','ng_note','preference','feature','memo'];
function safe(value: unknown) {
  const text=String(value ?? '');
  return /^[=+\-@'\t\r]/.test(text) ? "'"+text : text;
}
export function encodeCsv(columns: string[], rows: Body[]) {
  return '\uFEFF'+[columns,...rows.map(r=>columns.map(c=>safe(r[c])))].map(r=>r.map(v=>'"'+String(v).replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n';
}
export function parseCsv(text: string) {
  text=text.replace(/^\uFEFF/,'');
  const rows:string[][]=[]; let row:string[]=[], cell='', quoted=false, closed=false;
  for (let i=0;i<text.length;i++) {
    const ch=text[i];
    if (quoted) {
      if (ch==='"') {if (text[i+1]==='"') {cell+='"';i++;} else {quoted=false;closed=true;}}
      else cell+=ch;
    } else if (ch==='"' && !cell && !closed) quoted=true;
    else if (ch===',' || ch==='\n' || ch==='\r') {
      row.push(cell);cell='';closed=false;
      if (ch!==',') {rows.push(row);row=[];if(ch==='\r' && text[i+1]==='\n') i++;}
    } else {if (closed || ch==='"') fail(400,'CSVの引用符が不正です。');cell+=ch;}
    if (rows.length>5001) fail(400,'CSVは5,000行までです。');
  }
  if (quoted) fail(400,'CSVの引用符が閉じていません。');
  if (cell || row.length || closed) {row.push(cell);rows.push(row);}
  if (rows.length-1>5000) fail(400,'CSVは5,000行までです。');
  return rows;
}
async function plan(ctx: Context, csv: string) {
  const [headers,...rows]=parseCsv(csv);
  if (!headers || headers.join(',')!==customerColumns.join(',')) fail(400,'顧客CSVの列が書き出し形式と一致しません。');
  const snapshot=(await ctx.sql(`SELECT c.*,EXISTS(SELECT 1 FROM visible_customers v WHERE v.id=c.id) csv_visible FROM customers c`).all()).results;
  const deleted=new Set((await ctx.sql('SELECT customer_id FROM deletion_jobs UNION SELECT customer_id FROM restored_deletions').all()).results.map(r=>String(r.customer_id)));
  const indexes=new Map<string,Body[]>();
  for (const c of snapshot) for (const key of ['id','legacy_code','phone']) if (c[key]) {
    const k=key+':'+c[key]; const matches=indexes.get(k) ?? [];matches.push(c);indexes.set(k,matches);
  }
  const seen=new Set<string>(), targets=new Set<number>();
  const results=[];
  for (let index=0;index<rows.length;index++) {
    const warnings:string[]=[];
    let error=''; let fields:Body|undefined; let previous:Body|undefined;
    const data:Body=headers.reduce<Body>((r,h,i)=>{r[h]=rows[index][i]?.replace(/^'(?=[=+\-@'\t\r])/,'') ?? '';return r;},{});
    try {
      if (rows[index].length!==headers.length) fail(400,'列数が不正です。');
      if (data.id && (!/^[1-9]\d*$/.test(String(data.id)) || !Number.isSafeInteger(Number(data.id)))) fail(400,'カルテ番号が不正です。');
      for (const key of ['id','legacy_code','phone']) if (data[key]) {
        const value=key+':'+data[key]; if (seen.has(value)) warnings.push(key+' がファイル内で重複'); seen.add(value);
      }
      for (const key of ['id','legacy_code','phone']) if (data[key]) {
        const matches=indexes.get(key+':'+data[key]) ?? [];
        if (matches.length>1) fail(400,'照合先が複数あります。');
        if (matches.length) {previous=matches[0];break;}
      }
      if (previous) {
        const id=Number(previous.id);
        if (!previous.csv_visible) fail(400,'削除済み顧客には取り込めません。');
        if (targets.has(id)) {warnings.push('同じ顧客への複数行');fail(400,'同じ顧客への更新が重複しています。');} targets.add(id);
        if (String(data.id)===String(id) && ((data.name && data.name!==previous.name) || (data.phone && previous.phone && data.phone!==previous.phone))) warnings.push('カルテ番号は一致しますが氏名・電話が異なります。');
      } else if (data.id && deleted.has(String(data.id))) fail(400,'削除済み番号です。');
      const nonempty=Object.entries(data).reduce<Body>((r,[k,v])=>{if(k!=='id' && v!=='') r[k]=v;return r;},{});
      fields=customer({...previous,...nonempty},previous);
    } catch(e) {error=e instanceof Response ? String((await e.json() as Body).error) : '行を読み取れません。';}
    results.push({row:index+2,action:previous ? 'update':'create',id:previous?.id ?? null,version:previous?.version ?? null,warnings,error,fields});
  }
  const bytes=new TextEncoder().encode(JSON.stringify(results));
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
  return {results,hash};
}
export async function csvApi(ctx: Context) {
  const {user,path,method,sql,db,req}=ctx;
  if (user.role!=='owner') fail(403,'オーナー専用です。');
  if (method==='GET' && ['/csv/customers','/csv/visits'].includes(path)) {
    const customers=path.endsWith('customers');
    const columns=customers ? customerColumns : ['id','customer_id','visited_at','courses','retail_items','course_price','retail_price','memo','staff_id','nomination','channel'];
    const rows=(await sql(`SELECT * FROM visible_${customers ? 'customers':'visits'} ORDER BY id`).all()).results;
    if (!customers) {
      const items=(await sql('SELECT key FROM counseling_items ORDER BY sort_order,id').all()).results;
      columns.push(...items.map(i=>'counseling:'+i.key));
      for (const r of rows) {
        const v=readVisit(r); r.courses=JSON.stringify(v.courses);r.retail_items=JSON.stringify(v.retail_items);
        for (const item of items) r['counseling:'+item.key]=(v.counseling_values as Body)[String(item.key)] ?? '';
      }
    }
    await audit(db,staffActor(user.id),'export',customers ? 'customers':'visits').run();
    return new Response(encodeCsv(columns,rows),{headers:{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="${customers ? 'customers':'visits'}.csv"`}});
  }
  if (method!=='POST' || !['/csv/customers/preview','/csv/customers/import'].includes(path)) fail(405,'操作が不正です。');
  const data=await body(req,10_000_000);
  if (typeof data.csv!=='string') fail(400,'CSVが必要です。');
  const {results,hash}=await plan(ctx,data.csv);
  if (path.endsWith('/preview')) return json({hash,total:results.length,create:results.filter(r=>!r.error && r.action==='create').length,update:results.filter(r=>!r.error && r.action==='update').length,rows:results.map(({fields,...r})=>r)});
  if (data.hash!==hash) fail(409,'内容が変わりました。取り込み前の確認をやり直してください。');
  if (!['partial','all'].includes(String(data.mode))) fail(400,'取り込み方法を選択してください。');
  if (data.mode==='all' && results.some(r=>r.error)) return json({imported:0,errors:results.filter(r=>r.error).map(({fields,...r})=>r)});
  const statements=[];
  const valid=results.filter(r=>!r.error);
  const sequence=Number((await sql("SELECT seq FROM sqlite_sequence WHERE name='customers'").first())?.seq ?? 0);
  let nextId=sequence;
  for (const r of valid) if (r.action==='create') r.id=++nextId;
  // Reserve explicit new IDs within the same transaction; a concurrent insertion aborts the batch.
  if (nextId!==sequence) statements.push(sql("SELECT CASE WHEN coalesce((SELECT seq FROM sqlite_sequence WHERE name='customers'),0)=? THEN 1 ELSE json('import_conflict') END",sequence));
  const columns=customerColumns.filter(c=>c!=='id');
  for (const action of ['create','update']) {
    const chunks:typeof valid[]=[];let chunk:typeof valid=[];let size=0;
    for (const r of valid.filter(r=>r.action===action)) {
      const bytes=new TextEncoder().encode(JSON.stringify(r)).length;
      if (size+bytes>900_000 && chunk.length) {chunks.push(chunk);chunk=[];size=0;}
      chunk.push(r);size+=bytes;
    }
    if (chunk.length) chunks.push(chunk);
    for (const rows of chunks) {
      const payload=JSON.stringify(rows);
      if (action==='create') {
        statements.push(sql(`INSERT INTO customers(id,${columns}) SELECT json_extract(value,'$.id'),${columns.map(c=>`json_extract(value,'$.fields.${c}')`)} FROM json_each(?)`,payload));
      } else {
        statements.push(sql(`WITH incoming AS MATERIALIZED (SELECT value,json_extract(value,'$.id') id,json_extract(value,'$.version') version FROM json_each(?))
          UPDATE customers SET ${columns.map(c=>`${c}=(SELECT json_extract(value,'$.fields.${c}') FROM incoming WHERE incoming.id=customers.id)`)},version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id IN (SELECT id FROM incoming WHERE version=customers.version) AND id IN (SELECT id FROM visible_customers)`,payload));
      }
      statements.push(sql("SELECT CASE WHEN changes()=? THEN 1 ELSE json('import_conflict') END",rows.length));
      statements.push(sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
        SELECT ?,'import','customers',json_extract(value,'$.id'),'ok' FROM json_each(?)`,user.id,payload));
    }
  }
  if (statements.length) {try {await db.batch(statements);} catch {fail(409,'取り込み中にデータが変わりました。確認からやり直してください。');}}
  return json({imported:results.filter(r=>!r.error).length,errors:results.filter(r=>r.error).map(({fields,...r})=>r)});
}
