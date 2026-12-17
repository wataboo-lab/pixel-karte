import { type Body, body, fail, field, itemName, json } from "../http.ts";

function price(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    fail(400,"料金は0以上の整数で入力してください。");
  return value;
}
function names(value: unknown) {
  if (!Array.isArray(value)) fail(400,"項目を配列で指定してください。");
  return value.map(itemName);
}
export function readVisit(row: Body) {
  return { ...row, courses: row.courses == null ? (row.course ? [row.course] : []) : JSON.parse(String(row.courses)),
    counseling_values: typeof row.counseling_values === "object" ? row.counseling_values : JSON.parse(String(row.counseling_values ?? "{}")),
    retail_items: JSON.parse(String(row.retail_items)) };
}
export function visit(data: Body, previous?: Body) {
  const time = field(data, "visited_at", 32, true);
  const date = new Date(time);
  if (!/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{3})?)?(Z|[+-]\d\d:\d\d)$/.test(time)
    || !Number.isFinite(+date) || new Date(time.slice(0,10)).toISOString().slice(0,10) !== time.slice(0,10))
    fail(400, "来店日時には正しい日付と時差が必要です。");
  const old = previous && readVisit(previous);
  const courses = data.courses !== undefined ? names(data.courses)
    : old && (data.course === undefined || data.course === previous?.course) ? old.courses
    : [field(data,"course",120)].filter(Boolean);
  return { visited_at: date.toISOString(), course: courses.join(" / "), courses: JSON.stringify(courses),
    retail_items: JSON.stringify(data.retail_items === undefined ? old?.retail_items ?? [] : names(data.retail_items)),
    course_price: price(data.course_price === undefined ? previous?.course_price : data.course_price),
    retail_price: price(data.retail_price === undefined ? previous?.retail_price : data.retail_price),
    memo: field(data,"memo",5000),
    counseling_values: JSON.stringify(data.counseling_values ?? old?.counseling_values ?? {}),
    staff_id: data.staff_id === undefined ? previous?.staff_id ?? null : data.staff_id,
    nomination: field({...previous,...data},"nomination",10), channel: field({...previous,...data},"channel",120) };
}

export async function draftVisit(req: Request, parent: number, audit: (action:string,result:string)=>Promise<unknown>) {
  if (req.method !== "POST") fail(405,"POSTを使用してください。");
  const fields = visit(await body(req));
  await audit("draft","ok");
  return json({ customer_id: parent, draft: readVisit(fields), saved: false });
}
