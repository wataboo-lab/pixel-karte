import { configured, lineSearch } from "./routes/line-search.ts";
import { followups } from "./routes/followups.ts";
import { lineSettings } from "./routes/line.ts";
import { webhook, expireEvents } from "./routes/webhook.ts";
import { links } from "./routes/links.ts";
import { reservations, eraseExpired } from "./routes/reservations.ts";
import { cleanup, drafts } from "./routes/drafts.ts";
import { tasks } from "./routes/tasks.ts";
import { featureGuard, features } from "./routes/features.ts";
import { compare } from "./routes/compare.ts";
import { csvApi } from "./routes/csv.ts";
import { lists, reports } from "./routes/insights.ts";
import { phaseSettings, roster } from "./routes/phase0b.ts";
import { agentEntry, manageTokens } from "./routes/agent.ts";
import { audit, staffActor } from "./audit.ts";
import { imageApi } from "./images.ts";
import { finish } from "./deletion.ts";
import { accessIdentity, identity, type Env, type Principal } from "./auth.ts";
import { login, logout, passwordHash, reserveReset, sessionHash } from "./password.ts";
import { type Staff, body, fail, json, positive } from "./http.ts";
import { customers } from "./routes/customers.ts";
import { options } from "./routes/options.ts";
import { settings, shopName, statusApi } from "./routes/settings.ts";
import { staff } from "./routes/staff.ts";
import { loginPage, resetPage } from "./login-page.ts";

async function api(req: Request, db: D1Database, user: Staff, auth: Principal, env:Env) {
  const {IMAGES:bucket,LINE_WEBHOOK_MASTER:master}=env;
  const url = new URL(req.url);
  const path = url.pathname.slice("/api/v1".length);
  const method = req.method;
  const sql = (s: string, ...args: unknown[]) => db.prepare(s).bind(...args);
  if (method === "GET" && path === "/me")
    return json({...user,shop_name:await shopName(db),images:!!bucket,access:!("tokenHash" in auth) || req.headers.has("Cf-Access-Jwt-Assertion")});
  const ctx = {req,db,user,auth,bucket,url,path,method,sql};
  if (path==="/feature-flags") return features(ctx);
  await featureGuard(ctx);
  if (path==="/line/search" || path==="/line/propose" || path==="/line/link") return lineSearch(ctx,env);
  if (path==="/followups") return followups(ctx);
  if (path==="/line" || path==="/line/key") return lineSettings(ctx,master);
  const link=/^\/customer_links(?:\/([1-9]\d*))?$/.exec(path);
  if (link) return links(ctx,link[1]?positive(Number(link[1])):null,configured(env));
  const booking=/^\/reservations(?:\/([1-9]\d*))?$/.exec(path);
  if (booking) return reservations(ctx,booking[1]?positive(Number(booking[1])):null);
  const work=/^\/(drafts|tasks)(?:\/([1-9]\d*))?$/.exec(path);
  if (work) return (work[1]==="drafts"?drafts:tasks)(ctx,work[2]?positive(Number(work[2])):null);
  if (/^\/summary\/(preview|save|apply)$/.test(path)) return drafts(ctx,null);
  if (path==="/photo-compare") return compare(ctx);
  if (path.startsWith("/csv/")) return csvApi(ctx);
  if (path==="/lists") return lists(ctx);
  if (path==="/reports") return reports(ctx);
  if (/^\/(counseling-items|channel-options)(\/[1-9]\d*)?$/.test(path)) return phaseSettings(ctx);
  if (path==="/visit-staff" && method==="GET") return roster(ctx);
  const tokenRoute = /^\/agent-tokens(?:\/([1-9]\d*))?$/.exec(path);
  if (tokenRoute) return manageTokens(ctx,tokenRoute[1]);
  if (path==="/version" || path==="/diagnostics") return statusApi(ctx);
  if (method === "POST" && path === "/me/password") return staff(ctx);
  if (path==="/images" || path.startsWith("/images/")) return imageApi(req,db,sql,bucket,user,path);
  const option = /^\/visit-options(?:\/([1-9]\d*))?$/.exec(path);
  if (option) return options(ctx,option);
  const job = /^\/deletions\/([1-9]\d*)\/finish$/.exec(path);
  if (job || path === "/deletions" || path === "/staff" || path === "/settings") {
    if (user.role !== "owner") fail(403,"オーナー専用です。");
    if (path === "/settings") return settings(ctx);
    if (path === "/staff") return staff(ctx);
    if (job && method === "POST") {
      await body(req);
      return finish(db,sql,user.id,positive(Number(job[1])),bucket);
    }
    if (path === "/deletions" && method === "GET")
      return json((await sql("SELECT id,customer_id,visit_id,affected FROM deletion_jobs WHERE completed_at IS NULL ORDER BY id LIMIT 50").all()).results);
    fail(405,"操作が不正です。");
  }
  return customers(ctx);
}

async function ownerReset(req:Request, env:Env) {
  const post = req.method==="POST";
  if (!post && req.method!=="GET") fail(405,"操作が不正です。");
  const auth = await accessIdentity(req,env,true);
  const eligible = "email=? AND active=1 AND role='owner'";
  const owner = auth && await env.DB.prepare(`SELECT id FROM staff WHERE ${eligible}`)
    .bind(auth.email).first<{id:number}>();
  const denied = "再設定できません。店舗の管理担当者にご相談ください。";
  if (!post) return resetPage(owner ? null : denied);
  if (!auth || !owner) fail(403,denied);
  if (!await reserveReset(env.DB,owner.id)) fail(429,"15分後にもう一度お試しください。");
  const hash = await passwordHash((await body(req)).password);
  // Recheck eligibility at write time. The 0005 trigger revokes all sessions.
  const [changed] = await env.DB.batch([
    env.DB.prepare(`UPDATE staff SET password_hash=? WHERE id=? AND ${eligible} RETURNING id`)
      .bind(hash,owner.id,auth.email),
    audit(env.DB,staffActor(owner.id),"owner_reset","staff",{id:owner.id,onMiss:"skip"})
  ]);
  if (!changed.results.length) fail(403,denied);
  return json({});
}

async function handle(req: Request, env: Env) {
  const url = new URL(req.url), path = url.pathname;
  if (path==="/api/v1/webhooks/l-harness") return webhook(req,env);
  if (path.startsWith("/api/v1/agent/")) return agentEntry(req,env.DB);
  if ((path.startsWith("/api/") || path==="/owner-reset") && req.method!=="GET" &&
      (req.headers.get("Origin")!==url.origin || req.headers.get("X-Karte")!=="1"))
    fail(403,"送信元を確認できません。");
  if (path==="/owner-reset") return ownerReset(req,env);
  if (req.method==="GET" && path==="/login") return loginPage(await shopName(env.DB));
  if (req.method==="POST" && path==="/api/v1/login") return login(req,env.DB,await body(req));
  const tokenHash = await sessionHash(req);
  if (req.method==="POST" && path==="/api/v1/logout") return logout(env.DB,tokenHash);
  if (req.method==="GET" && ["/login.js","/login.css"].includes(path)) return env.ASSETS.fetch(req);
  if (tokenHash) {
    const user = await env.DB.prepare(`SELECT id,display_name,role,login_id FROM staff JOIN sessions ON staff_id=id
      WHERE token_hash=? AND expires>unixepoch() AND active=1`).bind(tokenHash).first<Staff>();
    if (user) return authorized(req,env,user,{tokenHash});
  }
  const auth = await identity(req, env);
  if (!auth) {
    if (req.method==="GET" && ["/","/index.html"].includes(path)) return loginPage(await shopName(env.DB));
    fail(401,"認証が必要です。");
  }
  const lookup = env.DB.prepare("SELECT id,display_name,role,login_id FROM staff WHERE email=? AND issuer=? AND subject=? AND active=1")
    .bind(auth.email,auth.issuer,auth.subject);
  let user = await lookup.first<Staff>();
  if (!user) {
    // 並行する初回リクエストでも、実際に紐付けた1件だけを記録する。
    const [, , current] = await env.DB.batch<Staff>([
      env.DB.prepare("UPDATE OR IGNORE staff SET subject=? WHERE issuer=? AND email=? AND active=1 AND subject IS NULL")
        .bind(auth.subject,auth.issuer,auth.email),
      audit(env.DB,{type:"staff",binding:auth},"bind_subject","staff"),
      lookup
    ]);
    user = current.results[0];
  }
  if (!user) {
    await env.DB.prepare("INSERT INTO access_events(action,result) VALUES(?,?)").bind("staff_lookup","denied").run();
    const message = "このメールアドレスは有効なスタッフとして登録されていません。店長に登録を依頼してください。";
    if (req.method === "GET" && ["/", "/index.html"].includes(new URL(req.url).pathname)) {
      return new Response(`<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>スタッフ登録の確認 | Pixelカルテ</title>
<main>
  <h1>Pixelカルテ</h1>
  <p>${message}</p>
  <a href="/cdn-cgi/access/logout">ログアウト</a>
</main>
</html>`, {status:403, headers:{"Content-Type":"text/html; charset=utf-8"}});
    }
    fail(403,message);
  }
  return authorized(req,env,user,auth);
}

function auditArea(path:string) {
  if (path==="/api/v1/followups") return "followups";
  if (path.startsWith("/api/v1/line")) return "line_settings";
  for (const [prefix,area] of [["reservations","reservations"],["customer_links","customer_links"],["drafts","drafts"],["summary","drafts"],["tasks","tasks"],["counseling-items","counseling_items"],["channel-options","channel_options"],["feature-flags","feature_flags"],["lists","lists"],["reports","reports"],["csv","csv"],["photo-compare","images"]])
    if (path===`/api/v1/${prefix}` || path.startsWith(`/api/v1/${prefix}/`)) return area;
  if (path.startsWith("/api/v1/agent-tokens")) return "agent_tokens";
  if (path.startsWith("/api/v1/agent/")) return "agent";
  if (path==="/api/v1/version") return "version";
  if (path==="/api/v1/diagnostics") return "diagnostics";
  if (path==="/api/v1/settings") return "settings";
  if (path.startsWith("/api/v1/images")) return "images";
  if (path==="/api/v1/staff" || path==="/api/v1/me/password") return "staff";
  if (path.startsWith("/api/v1/deletions")) return "deletion_jobs";
  if (path.startsWith("/api/v1/visit-options")) return "visit_options";
  return path.includes("/visits") ? "visits" : "customers";
}

async function authorized(req: Request,env: Env,user: Staff,auth: Principal) {
  const path = new URL(req.url).pathname;
  if (path.startsWith("/api/v1/")) {
    try { return await api(req,env.DB,user,auth,env); }
    catch (e) {
      const status = e instanceof Response ? e.status : 500;
      if (status !== 409) {
        const area = auditArea(path);
        const op = ["GET","POST","PUT","DELETE"].includes(req.method) ? req.method : "other";
        const target = /^\/api\/v1\/customers\/([1-9]\d*)(?:\/visits(?:\/([1-9]\d*))?)?(?:\/delete-preview)?$/.exec(path);
        const safeId = (part?: string) => Number.isSafeInteger(Number(part)) ? Number(part) : null;
        const parent = safeId(target?.[1]);
        const visit = area === "visits";
        const action = path.endsWith("/delete-preview") ? "delete_preview" : op.toLowerCase();
        await audit(env.DB,staffActor(user.id),action,area,{
          id:visit ? safeId(target?.[2]) : parent, customer:visit ? parent : null,
          result:status===403 ? "denied" : "failed"
        }).run();
      }
      throw e;
    }
  }
  return env.ASSETS.fetch(req);
}

export default {
  async scheduled(_event:ScheduledController,env:Env) {
    const db=env.DB;
    const sql=(query:string,...args:unknown[])=>db.prepare(query).bind(...args);
    await sql(eraseExpired).run();
    await expireEvents(db);
    await cleanup({db,sql});
  },
  async fetch(req: Request, env: Env) {
    let res;
    try { res = await handle(req,env); }
    catch (e) { res = e instanceof Response ? e : json({error:"処理に失敗しました。再読み込みして確認してください。"},{status:500}); }
    const out = new Response(res.body,res);
    out.headers.set("Cache-Control","private, no-store");
    out.headers.set("Content-Security-Policy",`default-src 'self'; img-src 'self'${configured(env)?" https://profile.line-scdn.net https://obs.line-scdn.net":""}; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    out.headers.set("X-Content-Type-Options","nosniff");
    out.headers.set("Referrer-Policy","no-referrer");
    return out;
  }
};
