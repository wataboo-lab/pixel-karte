const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
export const random = (size: number) => hex(crypto.getRandomValues(new Uint8Array(size)).buffer);
export const digest = async (s: string) => hex(await crypto.subtle.digest("SHA-256",encoder.encode(s)));
const lifetime = 30*86400;
const cookie = (token: string) => `__Host-karte=${token}; Max-Age=${token ? lifetime : 0}; Path=/; Secure; HttpOnly; SameSite=Lax`;
const invalid = () => Response.json({error:"IDまたはパスワードが違います"},{status:401});

export function loginId(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.-]{3,32}$/.test(value))
    throw Response.json({error:"スタッフIDは半角英数字と - _ . の3〜32文字です。"},{status:400});
  return value;
}

async function derive(password: string, salt: string) {
  const key = await crypto.subtle.importKey("raw",encoder.encode(password),"PBKDF2",false,["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",salt:encoder.encode(salt),iterations:100000},key,256));
}
export async function passwordHash(password: unknown) {
  if (typeof password !== "string" || [...password].length < 8)
    throw Response.json({error:"パスワードは8文字以上にしてください。"},{status:400});
  const salt = random(16);
  return salt + ":" + await derive(password,salt);
}
export function equal(a: string,b: string) {
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(encoder.encode(a),encoder.encode(b));
  // Node Web Crypto (local tests)
  let diff = 0;
  for (let i=0;i<64;i++) diff |= a.charCodeAt(i)^b.charCodeAt(i);
  return diff===0;
}

export async function sessionHash(req: Request) {
  const token = req.headers.get("Cookie")?.match(/(?:^|;\s*)__Host-karte=([a-f0-9]{64})(?:;|$)/)?.[1];
  return token ? digest(token) : null;
}
export async function logout(db: D1Database, hash: string|null) {
  if (hash) await db.prepare("DELETE FROM sessions WHERE token_hash=?").bind(hash).run();
  return Response.json({},{headers:{"Set-Cookie":cookie("")}});
}

export function attempts(db:D1Database) {
  const sql = (s:string,...args:unknown[])=>db.prepare(s).bind(...args);
  const reserve = (k:string,max:number) => sql(`INSERT INTO login_attempts VALUES(?,1,unixepoch()+900)
    ON CONFLICT(key) DO UPDATE SET attempts=attempts+1,until_at=unixepoch()+900
    WHERE attempts<? RETURNING attempts`,k,max);
  return {sql,reserve};
}

export async function reserveReset(db:D1Database,id:number) {
  const {sql,reserve} = attempts(db);
  const [,attempt] = await db.batch([
    sql("DELETE FROM login_attempts WHERE until_at<=unixepoch()"),
    reserve(await digest("owner-reset:"+id),5)
  ]);
  return attempt.results.length > 0;
}

// Reserve attempts before PBKDF2 so parallel requests cannot bypass the limit.
export async function authenticate(req: Request, db: D1Database, id: unknown, password: unknown) {
  const name = typeof id==="string" && /^[A-Za-z0-9_.-]{3,32}$/.test(id) ? id : "";
  const ip = await digest("ip:"+ (req.headers.get("CF-Connecting-IP") || "local"));
  const key = await digest("id:"+name.toLowerCase());
  const {sql,reserve} = attempts(db);
  const [,address] = await db.batch([
    sql("DELETE FROM login_attempts WHERE until_at<=unixepoch()"),reserve(ip,30)
  ]);
  if (!address.results.length) throw invalid();
  const [attempt,rows] = await db.batch<{id:number,password_hash:string}>([reserve(key,5),
    sql("SELECT id,password_hash FROM staff WHERE login_id=? AND active=1",name)]);
  if (!attempt.results.length) throw invalid();
  const row = rows.results[0];
  const hash = String(row?.password_hash || "");
  const [salt,expected] = /^[a-f0-9]{32}:[a-f0-9]{64}$/.test(hash) ? hash.split(":") : ["0".repeat(32),"0".repeat(64)];
  const actual = await derive(typeof password==="string" ? password : "",salt);
  if (!equal(actual,expected) || !hash || typeof password!=="string") throw invalid();
  await db.batch([sql("DELETE FROM login_attempts WHERE key=?",key),
    sql("UPDATE login_attempts SET attempts=attempts-1 WHERE key=? AND attempts>0",ip)]);
  return {id:row.id,hash};
}

export async function login(req: Request,db: D1Database,data: Record<string,unknown>) {
  const {id,hash} = await authenticate(req,db,data.login_id,data.password);
  const token = random(32);
  const [result] = await db.batch([
    db.prepare(`INSERT INTO sessions SELECT ?,id,unixepoch()+? FROM staff
      WHERE id=? AND active=1 AND password_hash=? AND login_id=? RETURNING staff_id`)
      .bind(await digest(token),lifetime,id,hash,data.login_id),
    db.prepare("DELETE FROM sessions WHERE expires<=unixepoch() OR (token_hash=? AND changes()=1)").bind(await sessionHash(req))
  ]);
  if (!result.results.length) throw invalid();
  return Response.json({},{headers:{"Set-Cookie":cookie(token)}});
}
