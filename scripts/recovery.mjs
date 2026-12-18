import { recoveryTables } from "./recovery-tables.mjs";
import { deletedStaff, eraseStaff, eraseCredentials } from "../src/staff.ts";
// Node 24. Only trusted, store-controlled D1 SQL dumps. No network or cloud credentials.
import { DatabaseSync } from "node:sqlite";
import { readFileSync,writeFileSync,realpathSync,statSync } from "node:fs";
import { createCipheriv,createDecipheriv,randomBytes,createHash } from "node:crypto";
import { basename,dirname,resolve,relative,join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../",import.meta.url));
function check(ok) { if (!ok) throw Error("invalid recovery input"); }
function outside(path) {
  check(relative(root,path).startsWith("../"));
}
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function seal(key,kind,data) {
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",key,iv);
  cipher.setAAD(Buffer.from(kind));
  const encrypted=cipher.update(data);
  return Buffer.concat([iv,encrypted,cipher.final(),cipher.getAuthTag()]);
}
function open(key,kind,data) {
  const cipher=createDecipheriv("aes-256-gcm",key,data.subarray(0,12));
  cipher.setAAD(Buffer.from(kind));
  cipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]);
}
function has(db,name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
const tables=Object.entries(recoveryTables);
function ledger(db) {
  const stores=db.prepare("SELECT id FROM store_identity").all();
  check(stores.length===1);
  const deleted=db.prepare(`SELECT customer_id,coalesce(visit_id,0) visit_id FROM deletion_jobs
    UNION SELECT customer_id,visit_id FROM restored_deletions`).all();
  const seq=db.prepare("SELECT name,seq FROM sqlite_sequence").all()
    .filter(row=>recoveryTables[row.name]?.sequence);
  const options=has(db,"visit_options") ? db.prepare("SELECT id FROM visit_options").all().map(row=>row.id) : undefined;
  const images=has(db,"images") ? db.prepare("SELECT object_key FROM visible_images").all().map(row=>row.object_key) : undefined;
  const removedStaff=db.prepare(`SELECT id FROM staff WHERE ${deletedStaff}`).all().map(row=>row.id);
  // A previously unassigned draft may have been linked and erased after this snapshot.
  const work={};
  for (const table of ["drafts","tasks"]) if (has(db,table))
    work[table]=db.prepare(table==="drafts"
      ? "SELECT id,content IS NULL erased,status,resolved_at FROM drafts"
      : "SELECT id,content IS NULL erased,completed_at FROM tasks").all();
  if (has(db,"reservations")) {
    work.reservations=db.prepare("SELECT id,erased,status FROM reservations").all();
    work.customer_links=db.prepare("SELECT id FROM customer_links").all();
  }
  if (has(db,"followups")) {
    work.followups=db.prepare("SELECT id,claimed_at,sent_at FROM followups").all();
    work.events=db.prepare("SELECT event_key FROM webhook_events").all().map(r=>r.event_key);
  }
  return {work,store:stores[0].id,deleted,seq,options,images,removedStaff};
}
function verify(db) {
  check(db.prepare("PRAGMA integrity_check").get().integrity_check==="ok");
  check(!db.prepare("PRAGMA foreign_key_check").get());
  for (const [name,policy] of tables) if (!policy.since) check(has(db,name));
  if (has(db,"settings")) {
    const rows=db.prepare("SELECT id,shop_name FROM settings").all();
    check(rows.length===1 && rows[0].id===1 && typeof rows[0].shop_name==="string");
  }
  if (has(db,"visit_options")) {
    db.prepare("SELECT gender,birth_date,postal_code,legacy_code,allergy,allergy_note FROM customers LIMIT 0").all();
    db.prepare("SELECT courses,course_price,retail_items,retail_price FROM visits LIMIT 0").all();
  }
  if (has(db,"counseling_items")) {
    for (const name of ["channel_options","feature_flags"]) check(has(db,name));
    db.prepare("SELECT ng_note,preference,feature FROM customers LIMIT 0").all();
    db.prepare("SELECT counseling_values,staff_id,nomination,channel FROM visits LIMIT 0").all();
    check(!db.prepare("SELECT 1 FROM visits WHERE NOT json_valid(counseling_values) OR json_type(counseling_values)!='object'").get());
    check(db.prepare("SELECT count(*) n FROM counseling_items WHERE active=1").get().n<=10);
  }
  if (tables.some(([name,p])=>p.since===13 && has(db,name))) {
    for (const [name,p] of tables) if (p.since===13) check(has(db,name));
    db.prepare("SELECT line_group,line_at FROM drafts LIMIT 0").all();
  }
  if (has(db,"reservations") || has(db,"customer_links")) {
    check(has(db,"reservations") && has(db,"customer_links"));
    db.prepare("SELECT subtype,reservation_id FROM drafts LIMIT 0").all();
  }
  if (has(db,"drafts") || has(db,"tasks")) {
    check(has(db,"drafts") && has(db,"tasks"));
    db.prepare("SELECT expires_at FROM agent_tokens LIMIT 0").all();
  }
  if (has(db,"images")) {
    db.prepare("SELECT object_key,kind,visit_id,photo_id,bytes,width,height,state FROM images LIMIT 0").all();
    check(!db.prepare(`SELECT 1 FROM visible_images a WHERE a.kind='annotation' AND NOT EXISTS
      (SELECT 1 FROM visible_images p WHERE p.id=a.photo_id AND p.kind='photo' AND p.visit_id=a.visit_id
        AND p.width=a.width AND p.height=a.height)`).get());
  }
  return tables.filter(([name,p])=>p.count && has(db,name)).map(([t])=>db.prepare("SELECT count(*) n FROM "+t).get().n);
}
function replay(db,current) {
  const old=ledger(db);
  check(current.store===old.store);
  const keys=new Set(current.deleted.map(x=>x.customer_id+"/"+x.visit_id));
  check(old.deleted.every(x=>keys.has(x.customer_id+"/"+x.visit_id)));
  db.exec("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; BEGIN; UPDATE staff SET active=0;");
  for (const [name,{mode}] of tables) {
    if (mode==="restore" || !has(db,name)) continue;
    if (mode==="discard") db.exec("DELETE FROM "+name);
    else if (mode==="revoke") db.exec(`UPDATE ${name} SET revoked_at=CURRENT_TIMESTAMP WHERE revoked_at IS NULL`);
    else check(false);
  }
  if (old.work.followups) {
    check(current.work.followups && current.work.events);
    const latest=new Map(current.work.followups.map(r=>[r.id,r]));
    for (const {id} of old.work.followups) {
      const row=latest.get(id);
      if (!row) db.prepare("DELETE FROM followups WHERE id=?").run(id);
      else if (row.claimed_at) db.prepare("UPDATE followups SET claimed_at=?,sent_at=? WHERE id=?").run(row.claimed_at,row.sent_at,id);
    }
    const events=new Set(current.work.events);
    for (const key of old.work.events) if (!events.has(key))
      db.prepare("DELETE FROM webhook_events WHERE event_key=?").run(key);
    db.exec("UPDATE feature_flags SET enabled=0 WHERE key IN ('line','followup')");
  }
  const removedStaff=new Set(current.removedStaff ?? []);
  check(old.removedStaff.every(id=>removedStaff.has(id)));
  const passwords=db.prepare("SELECT 1 FROM pragma_table_info('staff') WHERE name='password_hash'").get();
  const erase=db.prepare(`UPDATE staff SET ${eraseStaff}${passwords ? ","+eraseCredentials : ""} WHERE id=?`);
  for (const id of removedStaff) erase.run(id);
  if (old.images) {
    check(Array.isArray(current.images));
    const retained=new Set(current.images);
    const remove=db.prepare("DELETE FROM images WHERE object_key=?");
    for (const key of old.images) if (!retained.has(key)) remove.run(key);
    db.exec("DELETE FROM images WHERE id NOT IN (SELECT id FROM visible_images)");
  }
  if (old.options) {
    check(Array.isArray(current.options));
    const retained=new Set(current.options);
    const remove=db.prepare("DELETE FROM visit_options WHERE id=?");
    for (const id of old.options) if (!retained.has(id)) remove.run(id);
  }
  for (const table of ["drafts","tasks"]) if (old.work[table]) {
    check(Array.isArray(current.work?.[table]));
    const retained=new Map(current.work[table].map(r=>[r.id,r]));
    const remove=db.prepare("DELETE FROM "+table+" WHERE id=?");
    const erase=db.prepare(table==="drafts"
      ? "UPDATE drafts SET content=NULL,original=NULL,reason=NULL,status=?,resolved_at=? WHERE id=?"
      : "UPDATE tasks SET content=NULL,due_date=NULL,completed_at=? WHERE id=?");
    for (const {id} of old.work[table]) {
      if (!retained.has(id)) remove.run(id);
      else {
        const entry=retained.get(id);
        if (entry.erased) {
          if (table==="drafts") erase.run(entry.status,entry.resolved_at,id);
          else erase.run(entry.completed_at,id);
        }
      }
    }
  }
  // Reapply unlink and expiry, including guests deleted after assignment.
  for (const table of ["customer_links","reservations"]) if (old.work[table]) {
    check(Array.isArray(current.work?.[table]));
    const retained=new Map(current.work[table].map(r=>[r.id,r]));
    const remove=db.prepare("DELETE FROM "+table+" WHERE id=?");
    for (const row of old.work[table]) {
      const latest=retained.get(row.id);
      if (!latest) remove.run(row.id);
      else if (latest.erased) db.prepare(`UPDATE reservations SET name='',phone='',memo='',courses='[]',
        staff_id=NULL,reopen_reason=NULL,source_system=NULL,external_id=NULL,erased=1,status=? WHERE id=?`).run(latest.status,row.id);
    }
  }
  for (const {customer_id:c,visit_id:v} of current.deleted) {
    db.prepare("INSERT OR IGNORE INTO restored_deletions VALUES(?,?)").run(c,v);
    if (old.images) db.prepare(`DELETE FROM images WHERE visit_id IN
      (SELECT id FROM visits WHERE customer_id=? AND (?=0 OR id=?))`).run(c,v,v);
    if (v) {
      db.prepare("DELETE FROM visits WHERE id=? AND customer_id=?").run(v,c);
      check(!db.prepare("SELECT 1 FROM visits WHERE id=?").get(v));
    } else {
      for (const table of ["drafts","tasks","reservations","customer_links"]) if (old.work[table])
        db.prepare("DELETE FROM "+table+" WHERE customer_id=?").run(c);
      db.prepare("DELETE FROM visits WHERE customer_id=?").run(c);
      db.prepare("DELETE FROM customers WHERE id=?").run(c);
      check(!db.prepare("SELECT 1 FROM customers WHERE id=?").get(c));
    }
  }
  for (const {name,seq} of current.seq) {
    const row=db.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").get(name);
    if (row) {
      check(row.seq<=seq);
      db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name=?").run(seq,name);
    } else db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)").run(name,seq);
  }
  db.exec("UPDATE deletion_jobs SET completed_at=CURRENT_TIMESTAMP WHERE completed_at IS NULL; COMMIT; VACUUM;");
  return verify(db);
}
function main([mode,keyPath,input,journal,output,expected]) {
  process.umask(0o077);
  for (const p of [keyPath,input,journal,output]) outside(join(realpathSync(dirname(resolve(p))),basename(p)));
  for (const p of [keyPath,input,...(mode==="restore"?[journal]:[])]) outside(realpathSync(p));
  check(!(statSync(keyPath).mode & 0o077));
  const key=readFileSync(keyPath);
  check(key.length===32);
  const write=(path,data)=>writeFileSync(path,data,{flag:"wx",mode:0o600});
  const db=new DatabaseSync(":memory:");
  if (mode==="backup") {
    const sql=readFileSync(input);
    db.exec(sql.toString());
    const counts=verify(db);
    const log=seal(key,"journal",JSON.stringify(ledger(db)));
    const snapshot=seal(key,"snapshot",sql);
    write(journal,log);
    write(output,snapshot);
    console.log(JSON.stringify({counts,journal:sha(log),snapshot:sha(snapshot)}));
  } else {
    check(mode==="restore");
    const log=readFileSync(journal);
    check(sha(log)===expected);
    const current=JSON.parse(open(key,"journal",log));
    db.exec(open(key,"snapshot",readFileSync(input)).toString());
    const counts=replay(db,current);
    const bytes=db.serialize();
    write(output,bytes);
    console.log(JSON.stringify({counts,sha256:sha(bytes)}));
  }
}
try { main(process.argv.slice(2)); }
catch { console.error("処理失敗。入力・鍵・世代・整合性・新規出力先を確認してください。公開禁止。"); process.exitCode=1; }
