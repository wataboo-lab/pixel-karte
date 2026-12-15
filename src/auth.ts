import { createRemoteJWKSet, jwtVerify } from "jose";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  DEV_USER_EMAIL?: string;
  ACCESS_ISSUER: string;
  ACCESS_AUD: string;
}

let keys: ReturnType<typeof createRemoteJWKSet> | undefined;
let keyIssuer = "";

export async function identity(req: Request, env: Env) {
  const { ACCESS_ISSUER: issuer, ACCESS_AUD: audience } = env;
  const url = new URL(req.url);
  if (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)
      && env.DEV_USER_EMAIL) {
    const email = env.DEV_USER_EMAIL.trim().toLowerCase();
    return { email, issuer: "local", subject: email, issued: 0, nonce: "", token: "" };
  }

  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  const email = req.headers.get("Cf-Access-Authenticated-User-Email")?.toLowerCase();
  if (!token || !email || !audience || audience === "replace-with-application-aud"
      || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)) return null;
  if (!keys || keyIssuer !== issuer) {
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
    keyIssuer = issuer;
  }
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "email"]
    });
    if (typeof payload.email !== "string" || payload.email.toLowerCase() !== email ||
        typeof payload.sub !== "string" || !payload.sub.trim()) return null;
    return { email, issuer, subject: payload.sub, token, issued: payload.iat ?? 0,
      nonce: typeof payload.identity_nonce === "string" ? payload.identity_nonce : "" };
  } catch {
    return null;
  }
}

export type Identity = NonNullable<Awaited<ReturnType<typeof identity>>>;
