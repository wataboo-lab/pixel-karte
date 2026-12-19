import { createRemoteJWKSet, jwtVerify } from "jose";

export interface Env {
  DB: D1Database;
  LINE_BRIDGE_ORIGIN?: string;
  BRIDGE?: Fetcher;
  LINE_SEARCH_TOKEN?: string;
  LINE_WEBHOOK_MASTER?: string;
  IMAGES?: R2Bucket;
  ASSETS: Fetcher;
  DEV_USER_EMAIL?: string;
  ACCESS_ISSUER?: string;
  ACCESS_AUD?: string;
  OWNER_RESET_AUD?: string;
}

let keys: ReturnType<typeof createRemoteJWKSet> | undefined;
let keyIssuer = "";

export async function identity(req: Request, env: Env) {
  const url = new URL(req.url);
  if (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)
      && env.DEV_USER_EMAIL) {
    const email = env.DEV_USER_EMAIL.trim().toLowerCase();
    return { email, issuer: "local", subject: email };
  }

  return accessIdentity(req,env,false);
}

export async function accessIdentity(req: Request, env: Env, reset: boolean) {
  const issuer = env.ACCESS_ISSUER;
  const audience = reset ? env.OWNER_RESET_AUD : env.ACCESS_AUD;
  if (env.OWNER_RESET_AUD && env.OWNER_RESET_AUD === env.ACCESS_AUD) return null;
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  const email = req.headers.get("Cf-Access-Authenticated-User-Email")?.toLowerCase();
  if (!token || (!reset && !email) || !issuer || !audience || audience === "replace-with-application-aud"
      || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)) return null;
  if (!keys || keyIssuer !== issuer) {
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
    keyIssuer = issuer;
  }
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "email"]
    });
    if (!reset && env.OWNER_RESET_AUD && [payload.aud].flat().includes(env.OWNER_RESET_AUD)) return null;
    if (typeof payload.email !== "string" || !payload.email.includes("@") ||
        (email !== undefined && payload.email.toLowerCase() !== email) ||
        typeof payload.sub !== "string" || !payload.sub.trim()) return null;
    return { email:payload.email.toLowerCase(), issuer, subject: payload.sub };
  } catch {
    return null;
  }
}

export type Identity = NonNullable<Awaited<ReturnType<typeof identity>>>;

export type Principal = Identity | { tokenHash:string };
export function staffGuard(id:number, auth:Principal, owner=true) {
  const base = "SELECT 1 FROM staff WHERE id=? AND active=1" + (owner ? " AND role='owner'" : "");
  return "tokenHash" in auth
    ? {guard:`EXISTS (${base} AND EXISTS (SELECT 1 FROM sessions WHERE staff_id=staff.id AND token_hash=? AND expires>unixepoch()))`,args:[id,auth.tokenHash]}
    : {guard:`EXISTS (${base} AND issuer=? AND subject=? AND email=?)`,args:[id,auth.issuer,auth.subject,auth.email]};
}
