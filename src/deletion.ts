import { purge } from "./images.ts";
import type { Identity } from "./auth.ts";

type SQL = (s: string, ...args: unknown[]) => D1PreparedStatement;
type Target = { customer: number; visit: number | null };
const json = Response.json.bind(Response);

export async function deletion(db: D1Database, sql: SQL, actor: number, auth: Identity,
    target: Target, version: number, challenge?: string) {
  const {customer, visit} = target;
  const type = visit ? "visits" : "customers";
  const log = (action: string) => sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,customer_id,result)
    VALUES(?,?,?,?,?,CASE changes() WHEN 0 THEN 'conflict' ELSE 'ok' END)`,actor,action,type,visit ?? customer,customer);
  // Capture the version, related changes and count in a single snapshot.
  const snapshot = `SELECT c.id customer_id, v.id visit_id, c.visit_revision revision,
    CASE WHEN v.id IS NULL THEN c.version ELSE v.version END version,
    CASE WHEN v.id IS NULL THEN (SELECT count(*) FROM visits WHERE customer_id=c.id) ELSE 1 END affected
    FROM visible_customers c LEFT JOIN visible_visits v ON v.customer_id=c.id AND v.id=?
    WHERE c.id=? AND v.id IS ? AND EXISTS
    (SELECT 1 FROM staff WHERE id=? AND role='owner' AND active=1 AND issuer=? AND subject=? AND email=?)`;
  const args = [visit,customer,visit,actor,auth.issuer,auth.subject,auth.email];
  if (challenge === undefined) {
    const key = crypto.randomUUID();
    const [,result] = await db.batch([
      sql("DELETE FROM deletion_checks WHERE started<unixepoch()-300"),
      // Migration 0002 requires session_hash, but previews no longer store session data.
      sql(`INSERT INTO deletion_checks
        SELECT ?,?,customer_id,visit_id,version,revision,affected,'',unixepoch() FROM (${snapshot}) WHERE version=?
        RETURNING challenge,customer_id,visit_id,version,affected`,key,actor,...args,version),
      log("delete_preview")
    ]);
    if (!result.results.length) return json({error:"対象を再確認してください。"},{status:409});
    return json(result.results[0]);
  }
  const [result] = await db.batch([
    sql(`INSERT INTO deletion_jobs(actor_id,customer_id,visit_id,affected)
      SELECT d.actor_id,d.customer_id,d.visit_id,d.affected FROM deletion_checks d JOIN (${snapshot}) s
      ON d.customer_id=s.customer_id AND d.visit_id IS s.visit_id AND d.version=s.version
      AND d.revision=s.revision AND d.affected=s.affected
      WHERE d.challenge=? AND d.actor_id=? AND d.version=? AND d.started>=unixepoch()-300
      RETURNING id,customer_id,visit_id,affected`,...args,challenge,actor,version),
    log("delete"),sql("DELETE FROM deletion_checks WHERE challenge=? AND actor_id=?",challenge,actor)
  ]);
  if (!result.results.length) return json({error:"確認の期限が切れたか、対象が変更されました。再確認してください。"},{status:409});
  return json(result.results[0],{status:202});
}

export async function finish(db: D1Database, sql: SQL, actor: number, id: number, bucket?: R2Bucket) {
  const pending = `SELECT * FROM deletion_jobs WHERE id=? AND completed_at IS NULL
    AND EXISTS (SELECT 1 FROM staff WHERE id=? AND role='owner' AND active=1)`;
  const args = [id,actor];
  const scope = `visit_id IN (SELECT v.id FROM visits v JOIN (${pending}) j ON j.customer_id=v.customer_id
    AND (j.visit_id IS NULL OR j.visit_id=v.id))`;
  await purge(sql,bucket,scope,args);
  if (await sql(`SELECT 1 FROM images WHERE ${scope} LIMIT 1`,...args).first())
    return json({error:"画像消去中です。時間をおいて再試行してください。"},{status:503});
  const [,,done] = await db.batch([
    sql(`DELETE FROM visits WHERE customer_id=(SELECT customer_id FROM (${pending}))
      AND (SELECT visit_id IS NULL OR visit_id=visits.id FROM (${pending}))`,...args,...args),
    sql(`DELETE FROM customers WHERE id=(SELECT customer_id FROM (${pending}) WHERE visit_id IS NULL)
      AND NOT EXISTS (SELECT 1 FROM visits WHERE customer_id=customers.id)`,...args),
    sql(`UPDATE deletion_jobs AS j SET completed_at=CURRENT_TIMESTAMP WHERE id IN (SELECT id FROM (${pending}))
      AND NOT EXISTS (SELECT 1 FROM visits WHERE customer_id=j.customer_id AND (j.visit_id IS NULL OR id=j.visit_id))
      AND (visit_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM customers WHERE id=j.customer_id)) RETURNING id`,...args),
    sql(`INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
      VALUES(?,'purge','deletion_jobs',?,CASE changes() WHEN 0 THEN 'conflict' ELSE 'ok' END)`,actor,id)
  ]);
  return done.results.length ? json({completed:true}) : json({error:"処理状況を再確認してください。"},{status:409});
}
