import type { Principal } from "./auth.ts";

export type Staff = { login_id:string|null; id: number; display_name: string; role: "staff" | "owner" };
export type Body = Record<string, unknown>;
export const json = Response.json.bind(Response);
export function fail(status: number, error: string): never { throw json({ error }, { status }); }

export function positive(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    fail(400, "番号または版が不正です。");
  return value;
}
export function field(data: Body, key: string, max: number, required = false) {
  const value = data[key] === undefined ? "" : data[key];
  if (typeof value !== "string" || value.length > max || value.includes("\0") || (required && !value.trim()))
    fail(400, "必須項目と文字数を確認してください。");
  return value.trim();
}
export function itemName(label: unknown) {
  const name = field({label},"label",120,true);
  if (/[\r\n]/.test(name)) fail(400,"名称は1件ずつ指定してください。");
  return name;
}
export async function body(req: Request, limit = 40000): Promise<Body> {
  if (req.headers.get("content-type")?.split(";")[0] !== "application/json") fail(415, "JSONが必要です。");
  const bytes=await rawBody(req,limit);
  let data;
  try { data = JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(bytes)); } catch { fail(400, "JSONが不正です。"); }
  if (!data || typeof data !== "object" || Array.isArray(data)) fail(400, "入力が不正です。");
  if (/pk_agent_\d+\.[a-f0-9]{64}/i.test(JSON.stringify(data))) fail(400,"資格情報は保存できません。");
  return data;
}

export async function rawBody(req:Request,limit:number) {
  if (Number(req.headers.get("Content-Length")) > limit) fail(413,"入力が大きすぎます。");
  const reader = req.body?.getReader();
  if (!reader) fail(400,"本文が必要です。");
  const buffer = new Uint8Array(limit);
  let size = 0;
  while (true) {
    const {value,done} = await reader.read();
    if (done) break;
    if (size + value.byteLength > limit) {
      void reader.cancel().catch(()=>{});
      fail(413,"入力が大きすぎます。");
    }
    buffer.set(value,size);
    size += value.byteLength;
  }
  return buffer.subarray(0,size);
}

export type Context = {
  req: Request; db: D1Database; user: Staff; auth: Principal; bucket?: R2Bucket;
  url: URL; path: string; method: string;
  sql: (query:string,...args:unknown[]) => D1PreparedStatement;
};
