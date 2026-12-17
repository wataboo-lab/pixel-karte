// Only opaque source identifiers belong in ref. Never pass a name, payload or credential.
type Actor = {type:"staff"; id:number} | {type:"staff"; binding:{issuer:string;subject:string;email:string}}
  | {type:"agent"|"webhook"|"cron"|"system"; ref:string};
export const staffActor = (id:number):Actor => ({type:"staff",id});

type Event = {
  id?:number|null; customer?:number|null; result?:string;
  // Evaluate against the immediately preceding statement within the same D1 batch.
  onMiss?:"skip"|"conflict"|"denied"; insertedId?:boolean;
};

export function audit(db:D1Database, actor:Actor, action:string, area:string, event:Event={}) {
  const binding = "binding" in actor ? actor.binding : null;
  // Staff uses the schema default, also compatible with the previous schema.
  const staff = actor.type==="staff";
  const columns = staff ? "actor_id" : "actor_type,actor_ref";
  const values = staff ? (binding ? "id" : "?") : "?,?";
  const args = staff ? ("id" in actor ? [actor.id] : []) : [actor.type,actor.ref];
  const target = binding ? "id" : event.insertedId ? "CASE WHEN changes()=1 THEN last_insert_rowid() END" : "?";
  const miss = event.onMiss==="skip" ? undefined : event.onMiss;
  const result = miss
    ? "CASE WHEN changes()=0 THEN ? ELSE 'ok' END" : "?";
  const source = binding ? " FROM staff WHERE changes()=1 AND issuer=? AND subject=? AND email=?"
    : event.onMiss==="skip" ? " WHERE changes()=1" : "";
  return db.prepare(`INSERT INTO audit_events(${columns},action,target_type,target_id,customer_id,result)
    SELECT ${values},?,?,${target},?,${result}${source}`).bind(...args,action,area,
      ...(binding || event.insertedId ? [] : [event.id ?? null]),event.customer ?? null,
      miss ?? event.result ?? "ok",
      ...(binding ? [binding.issuer,binding.subject,binding.email] : []));
}
