import { reservationDraft } from "./agent-reservations.ts";
import { external, linkConflict } from "./links.ts";
import { digest } from "../password.ts";
import { audit, staffActor } from "../audit.ts";
import { type Body, type Context, body, fail, field, json, positive } from "../http.ts";
import { requireFeature } from "./features.ts";
import { visit } from "./visits.ts";
import { validateCounseling } from "./phase0b.ts";
import { taskFields, customerId, visible } from "./tasks.ts";
import { summary } from "./summary.ts";

type SQL=Context["sql"];
type Store=Pick<Context,"db"|"sql">;
const noteKeys=["feature","preference","ng_note","memo"];
const visitKeys=["visited_at","courses","retail_items","course_price","retail_price","memo","counseling_values","staff_id","nomination","channel"];
const marker="[要確認]";
const marked=(value:unknown)=>JSON.stringify(value)?.includes(marker);
const labels:Record<string,string>={webhook:"LINE",manual:"手入力",summary:"要約貼り付け",agent:"エージェント",form:"フォーム",recording:"録音AI"};

// Hash both inputs so opaque keys and already-erased content never need to be retained in plaintext.
export async function submission(sql:SQL,source:string,actor:number,input:Body,operation:string) {
  const key=await digest(field(input,"idempotency_key",200,true));
  const hash=await digest(JSON.stringify([operation,input],(_key,value)=>
    value && typeof value==="object" && !Array.isArray(value)
      ?Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value));
  async function replay() {
    const row=await sql(`SELECT id,payload_hash,status,reservation_id,subtype FROM drafts
      WHERE source=? AND coalesce(token_id,created_by)=? AND idempotency_key=?`,source,actor,key).first();
    if (!row) return null;
    if (row.payload_hash!==hash) fail(409,"同じ冪等キーに異なる内容が指定されています。");
    return json(source==="agent"?{id:row.id,reservation_id:row.subtype==="receipt"?row.reservation_id ?? undefined:undefined}:{id:row.id,status:row.status});
  }
  return {key,hash,replay};
}

export async function cleanup({db,sql}:Store) {
  await db.batch<Body>([
    sql(`UPDATE drafts SET status='expired',resolved_at=datetime(created_at,'+30 days')
      WHERE status='pending' AND created_at<=datetime('now','-30 days')`),
    sql(`UPDATE drafts SET original=NULL,content=NULL,reason=NULL
      WHERE content IS NOT NULL AND resolved_at<=datetime('now','-90 days')`)
  ]);
}

function object(value:unknown):Body {
  if (!value || typeof value!=="object" || Array.isArray(value)) fail(400,"項目をオブジェクトで指定してください。");
  return value as Body;
}
export async function draftFeature(sql:SQL,kind:unknown) {
  if (kind==="task") await requireFeature(sql,"tasks");
  if (kind==="link") await requireFeature(sql,"customer_links");
  if (kind==="reservation") await requireFeature(sql,"reservations");
}
export async function validate(sql:SQL,kind:unknown,input:unknown,previous?:Body,approver?:Context["user"]) {
  const data:Body={...previous,...object(input)};
  if (kind==="reservation") return reservationDraft(sql,data,previous);
  if (kind==="link") {
    await draftFeature(sql,kind);
    const evidence=field(data,"evidence",120,true);
    if (Object.keys(data).some(k=>!["source_system","external_id","evidence"].includes(k)) || /[\r\n@＠]|(?:\d[ -]*){4}/.test(evidence.normalize("NFKC")))
      fail(400,"根拠は個人情報を含めず短く入力してください。");
    return {...external(data),evidence};
  }
  const keys=kind==="visit"?visitKeys:kind==="note"?noteKeys:kind==="task"?["text","due_date"]:null;
  if (!keys || Object.keys(data).some(k=>k!=="review_fields" && !keys.includes(k))) fail(400,"種別または項目が不正です。");
  if (kind==="visit") {
    data.staff_id=data.staff_id ?? approver?.id ?? null;
    const prior={...previous?.counseling_values as Body};
    // Allow confirmation of inactive historical text without permitting a replacement.
    if (data.counseling_values) {
      const incoming=object(data.counseling_values);
      for (const [key,value] of Object.entries(prior)) {
        if (typeof value==="string" && value.includes(marker) && value.replaceAll(marker,"").trim()===incoming[key])
          prior[key]=incoming[key];
      }
    }
    const old=previous && {...previous,counseling_values:JSON.stringify(prior)};
    await validateCounseling({sql,user:approver},data,old);
    visit(data);
  } else if (kind==="note") {
    if (!noteKeys.map(k=>field(data,k,k==="memo"?5000:2000)).some(Boolean)) fail(400,"追記する内容が必要です。");
  } else {
    await requireFeature(sql,"tasks");
    taskFields(data);
  }
  const review=data.review_fields===undefined?[]:data.review_fields;
  const allowed=keys.concat(Object.keys((data.counseling_values ?? {}) as Body).map(k=>"cv_"+k));
  if (!Array.isArray(review) || review.some(k=>typeof k!=="string" || !allowed.includes(k) || k==="counseling_values"))
    fail(400,"要確認の項目を確認してください。");
  if (approver && (review.length || marked(data))) fail(400,"[要確認] の項目を修正するか確認済みにしてください。");
  return data;
}

function removedFlag(before:Body,after:Body) {
  const flags=(value:Body)=>new Set(value.review_fields as string[] | undefined);
  const next=flags(after);
  if ([...flags(before)].some(key=>!next.has(key))) return true;
  const fields=(data:Body):Body=>({...data,...data.counseling_values as Body});
  const current=fields(after);
  return Object.entries(fields(before)).some(([key,value])=>marked(value) &&
    JSON.stringify(value).split(marker).length>JSON.stringify(current[key] ?? "").split(marker).length);
}

export async function customerRow(sql:SQL,id:number|null) {
  if (!id) return null;
  const row=await sql("SELECT * FROM visible_customers WHERE id=?",id).first();
  if (!row) fail(400,"顧客が見つかりません。");
  return row;
}

// Apply only after the conditional transition changed exactly one row in this batch.
async function reflection(ctx:Context,kind:string,data:Body,c:number|null,source:string,duplicate:unknown,row?:Body|null) {
  const {sql,user}=ctx;
  const customer=await customerRow(sql,c);
  if (kind!=="task" && !customer) fail(400,"対象顧客を選んでください。");
  let fields:Body,table:string;
  if (kind==="note" && customer) {
    const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10);
    const changes:Body={};
    for (const k of noteKeys) {
      const value=String(data[k] ?? "").trim();
      if (!value) continue;
      const next=[customer[k],`【${day}・${labels[source]}】\n${value}`].filter(Boolean).join("\n");
      if (next.length>(k==="memo"?5000:2000)) fail(400,"追記すると文字数上限を超えます。内容を短くしてください。");
      changes[k]=next;
    }
    return {table:"customers",version:customer.version,write:sql(`UPDATE customers SET
      ${Object.keys(changes).map(k=>k+"=?")},version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND changes()=1`,
      ...Object.values(changes),c)};
  }
  if (kind==="reservation") {
    fields={...data,courses:JSON.stringify(data.courses),name:"",phone:"",customer_id:c,source,token_id:row?.token_id,idempotency_key:row?.idempotency_key};
    table="reservations";
  } else if (kind==="link") {
    const link=external(data);
    if (link.source_system==="l-harness") await requireFeature(sql,"line");
    fields={customer_id:c,...link,method:"approved",linked_by:user.id};
    table="customer_links";
  } else if (kind==="visit") {
    fields={customer_id:c,...visit(data)};
    if (duplicate!==true && await sql(`SELECT 1 FROM visible_visits WHERE customer_id=?
      AND date(visited_at,'+9 hours')=date(?,'+9 hours') LIMIT 1`,c,fields.visited_at).first())
      fail(409,"同じ日に来店記録があります。重複の可能性を確認し、別の来店として登録してください。");
    table="visits";
  } else {
    fields={customer_id:c,...taskFields(data),source,created_by:user.id};
    table="tasks";
  }
  return {table,version:null,write:sql(`INSERT INTO ${table}(${Object.keys(fields)})
    SELECT ${Object.keys(fields).map(()=>"?")} WHERE changes()=1`,...Object.values(fields))};
}

export async function drafts(ctx:Context,id:number|null,lineName?:string) {
  const {sql,db,user,req,method,url,path}=ctx;
  const actor=staffActor(user.id);
  const paste=path.startsWith("/summary");
  if (paste && method!=="POST") fail(405,"POSTを使用してください。");
  await cleanup(ctx);
  const row=id?await sql("SELECT * FROM drafts WHERE id=?",id).first():null;
  if (id && (!row || row.status==="expired" && user.role!=="owner")) fail(404,"下書きが見つかりません。");
  if (row?.subtype==="receipt") fail(404,"下書きが見つかりません。");
  if (row?.subtype) row.kind=row.subtype;
  if (row?.line_group || row?.source==="form") await requireFeature(sql,"line");
  const lineProposal=row?.kind==="link" && JSON.parse(String(row.original))?.line_name;
  if (lineProposal || lineName) await requireFeature(sql,"line");
  const prospect=row?.line_group && row.kind==="link";
  await draftFeature(sql,row?.kind);
  if (method==="GET") {
    if (row) {
      await audit(db,actor,"read","drafts",{id}).run();
      const {id:key,customer_id,kind,source,token_id,created_by,created_at,reviewed_by,resolved_at,status,reason,version}=row;
      const info=prospect?await sql(`SELECT substr(friend_id,-4) suffix,
        min(CASE WHEN event_type='friend_add' THEN occurred_at END) added_at,
        max(CASE WHEN event_type='message_received' THEN occurred_at END) inquiry_at,
        max(CASE WHEN event_type='tag_change' THEN occurred_at END) tagged_at FROM webhook_events WHERE draft_id=?`,id).first():null;
      return json({id:key,customer_id,kind,source:row.line_group?"webhook":source,line_at:row.line_at,...info,token_id,created_by,created_at,reviewed_by,resolved_at,status,reason,version,
        content:JSON.parse(String(row.content)),original:JSON.parse(String(row.original))});
    }
    const status=url.searchParams.get("status") ?? "pending";
    if (!["pending","approved","rejected",...(user.role==="owner"?["expired"]:[])].includes(status)) fail(403,"表示できません。");
    const offset=(positive(Number(url.searchParams.get("page") ?? 1))-1)*50;
    const filter=`((source!='form' AND json_extract(original,'$.line_name') IS NULL) OR (SELECT enabled FROM feature_flags WHERE key='line')=1) AND (kind!='task' OR (SELECT enabled FROM feature_flags WHERE key='tasks')=1)
      AND (subtype IS NULL OR subtype='link' AND (SELECT enabled FROM feature_flags WHERE key='customer_links')=1
        OR subtype='reservation' AND (SELECT enabled FROM feature_flags WHERE key='reservations')=1)`;
    if (url.searchParams.get("count")==="1") {
      const row=await sql(`SELECT count(*) n FROM drafts WHERE status='pending' AND ${filter}`).first();
      return json({pending:row?.n});
    }
    const [count,list]=await db.batch<Body>([
      sql(`SELECT count(*) n FROM drafts WHERE status='pending' AND ${filter}`),
      sql(`SELECT d.id,coalesce(d.subtype,d.kind) kind,CASE WHEN d.line_group IS NOT NULL THEN 'webhook' ELSE d.source END source,d.created_at,d.status,c.name FROM drafts d LEFT JOIN visible_customers c ON d.customer_id=c.id
        WHERE status=? AND ${filter} ORDER BY d.created_at DESC,d.id DESC LIMIT 51 OFFSET ?`,status,offset),
      audit(db,actor,"list","drafts")
    ]);
    return json({pending:count.results[0].n,items:list.results.slice(0,50),more:list.results.length>50});
  }
  if (method!=="POST") fail(405,"POSTを使用してください。");
  const input=await body(req,260000);
  if (/pk_agent_\d+\.[a-f0-9]{64}/i.test(JSON.stringify(input))) fail(400,"資格情報は保存できません。");
  const groups=paste?await summary(sql,field(input,"text",20000,true)):null;
  if (path==="/summary/preview") return json({items:groups});
  const immediate=path==="/summary/apply";
  const kind=row?.kind ?? input.kind;
  if (typeof kind!=="string") fail(400,"種別を確認してください。");
  if (kind==="reservation" && !row) fail(400,"予約は台帳で作成してください。");
  const source=String(row?.line_group?"webhook":row?.source ?? (paste?"summary":"manual"));
  const action=row?input.action:immediate?"approve":"create";
  if (row && row.status!=="pending") fail(409,"処理済みの下書きです。");
  if (typeof action!=="string" || (row && !["edit","reject","approve"].includes(action))) fail(400,"操作を確認してください。");
  await draftFeature(sql,kind);
  const receipt=!row && input.idempotency_key!==undefined?await submission(sql,source,user.id,input,action):null;
  if (receipt) {
    if (kind==="task") await requireFeature(sql,"tasks");
    const existing=await receipt.replay();
    if (existing) return existing;
  }
  const version=row?positive(input.version):1;
  if (action==="reject") {
    const [r]=await db.batch<Body>([sql(`UPDATE drafts SET status='rejected',reason=?,reviewed_by=?,resolved_at=CURRENT_TIMESTAMP,
      version=version+1 WHERE id=? AND status='pending' AND version=? RETURNING id`,field(input,"reason",2000),user.id,id,version),
      audit(db,actor,"reject","drafts",{id,onMiss:"conflict"})]);
    if (!r.results.length) fail(409,"下書きが変更されています。");
    return json({id,status:"rejected"});
  }
  const approve=action==="approve";
  const c=customerId(input.customer_id===undefined?row?.customer_id:input.customer_id);
  if (row?.customer_id && row.customer_id!==c) fail(400,"確定済みの対象顧客は変更できません。");
  if (kind==="link" && !c) fail(400,"対象顧客を選んでください。");
  const prev:Body|undefined=row?JSON.parse(String(row.content)):undefined;
  const raw=groups?.find(g=>g.kind===kind)?.content;
  if (paste && !raw) fail(400,"振り分け結果を再確認してください。");
  const submitted=raw?{...raw,...object(input.content)}:input.content ?? prev;
  if (raw?.counseling_values && submitted) {
    const fields=object(submitted);
    fields.counseling_values={...object(raw.counseling_values),...object(fields.counseling_values)};
  }
  const friend=prospect?await sql("SELECT friend_id FROM webhook_events WHERE draft_id=? LIMIT 1",id).first():null;
  if (prospect && !friend) fail(409,"通知の保存期限を過ぎています。");
  const data=prospect?{source_system:"l-harness",external_id:friend?.friend_id,evidence:"LINE 見込み客"}
    :await validate(sql,kind,submitted,prev,approve?user:undefined);
  if (lineProposal && (data.external_id!==prev?.external_id || data.source_system!==prev?.source_system))
    fail(400,"LINEの候補を変更するには再検索してください。");
  const content=JSON.stringify(prospect?prev:data);
  const original=JSON.stringify(lineName?{...data,line_name:lineName}:raw ?? input.content ?? data);
  const effect=approve?await reflection(ctx,kind,data,c,source,input.allow_duplicate,row):null;
  if (!approve) await customerRow(sql,c);
  const guard=`${visible} AND (? IS NULL OR EXISTS(SELECT 1 FROM customers WHERE id=? AND version=?))`;
  const args=[c,c,effect?.version ?? null,c,effect?.version ?? null];
  const status=approve?"approved":"pending";
  const reviewer=approve?user.id:null;
  const subtype=kind==="link" || kind==="reservation"?kind:null;
  const mutation=row?sql(`UPDATE drafts SET customer_id=?,content=?,status=?,reviewed_by=?,
    resolved_at=CASE WHEN ? THEN CURRENT_TIMESTAMP END,version=version+1
    WHERE id=? AND version=? AND status='pending' AND ${guard} RETURNING id`,c,content,status,reviewer,+approve,id,version,...args)
    :sql(`INSERT INTO drafts(customer_id,kind,subtype,source,created_by,original,content,status,reviewed_by,resolved_at,idempotency_key,payload_hash)
      SELECT ?,?,?,?,?,?,?,?,?,CASE WHEN ? THEN CURRENT_TIMESTAMP END,?,? WHERE ${guard} ON CONFLICT DO NOTHING RETURNING id`,
      c,subtype?"note":kind,subtype,source,user.id,original,content,status,reviewer,+approve,receipt?.key ?? null,receipt?.hash ?? null,...args);
  const batch=[mutation];
  // Log the draft first so last_insert_rowid still names it for immediate approval.
  const log=(name:string)=>audit(db,actor,name,"drafts",{id,customer:c,insertedId:!id,onMiss:"skip"});
  batch.push(log(String(action)));
  const before=prev ?? raw;
  if (before && JSON.stringify(before)!==content) {
    for (const name of ["edit","confirm"]) {
      if (name==="edit" && action==="edit") continue;
      if (name==="confirm" && !removedFlag(before,data)) continue;
      batch.push(sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,customer_id,result)
        SELECT ?,?,'drafts',target_id,?,'ok' FROM audit_events WHERE id=last_insert_rowid() AND changes()=1`,user.id,name,c));
    }
  }
  if (effect) batch.push(effect.write,audit(db,actor,effect.table==="customers"?"append":"create",effect.table,
    {customer:c,id:effect.table==="customers"?c:null,insertedId:effect.table!=="customers",onMiss:"skip"}));
  if (effect && kind==="reservation") batch.push(sql(`UPDATE drafts SET reservation_id=(
    SELECT id FROM reservations WHERE source_system=? AND external_id=?) WHERE id=? AND changes()=1`,data.source_system,data.external_id,id));
  let result;
  try { [result]=await db.batch<Body>(batch); } catch (error) {
    if (kind==="reservation" && String(error).includes("UNIQUE constraint failed")) fail(409,"同じ外部予約がすでにあります。");
    if (kind==="link" && String(error).includes("UNIQUE constraint failed")) fail(409,linkConflict);
    throw error;
  }
  if (!result.results.length) {
    const existing=await receipt?.replay();
    if (existing) return existing;
    fail(409,"下書きまたは顧客が変更されています。再読み込みしてください。");
  }
  return json({id:result.results[0].id,status},{status:row?200:201});
}
