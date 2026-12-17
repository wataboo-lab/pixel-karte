import type { Body, Context } from "../http.ts";

export async function summary(sql:Context["sql"],text:string) {
  const items=(await sql("SELECT key,label FROM counseling_items WHERE active=1").all()).results;
  const names=new Map(items.map(i=>[String(i.label),String(i.key)]));
  if (names.get("提案・説明したこと")==="proposal_note" && !names.has("提案")) names.set("提案","proposal_note");
  const options=(await sql("SELECT kind,label FROM visit_options").all()).results;
  const note=new Map([["特徴","feature"],["好み","preference"],["NG","ng_note"]]);
  const cv:Body={},visit:Body={},task:Body={},customer:Body={};
  function add(target:Body,key:string,line:string) {
    target[key]=[target[key],line].filter(Boolean).join("\n");
  }
  let heading="";
  for (const raw of text.split(/\r\n?|\n/)) {
    let line=raw.trim();
    if (!line) continue;
    const m=/^【([^】]+)】(.*)$/.exec(line) ?? /^##\s+(.+?)$/.exec(line) ?? /^([^：]+)：(.*)$/.exec(line);
    if (!m && /^(?:#|【)|^[^:]{1,120}:/.test(line)) heading="";
    if (m) {
      heading=m[1].trim();
      if (!names.has(heading) && !note.has(heading) && !["メモ","コース","物販","頼まれもの","料金","コース料金","物販料金"].includes(heading)) {
        heading="";
        add(visit,"memo",line);
        continue;
      }
      line=(m[2] ?? "").trim();
      if (!line) continue;
    }
    if (names.has(heading)) add(cv,names.get(heading)!,line);
    else if (note.has(heading)) add(customer,note.get(heading)!,line);
    else if (heading==="頼まれもの") add(task,"text",line);
    else if (heading==="コース" || heading==="物販") {
      const course=heading==="コース", key=course?"courses":"retail_items";
      const known=options.some(i=>i.kind===(course?"course":"retail") && i.label===line);
      const values=(visit[key] ??= []) as string[];
      values.push(known || line.includes("[要確認]")?line:"[要確認] "+line);
    } else if (["料金","コース料金","物販料金"].includes(heading)) {
      const key=heading==="物販料金"?"retail_price":"course_price";
      const amount=Number(line.replace(/[,円]/g,""));
      if (/^(?:\d+|\d{1,3}(?:,\d{3})+)円?$/.test(line) && Number.isSafeInteger(amount) && visit[key]===undefined)
        visit[key]=amount;
      else add(visit,"memo","[要確認] "+heading+"："+line);
      heading="";
    } else add(visit,"memo",line);
  }
  if (Object.keys(cv).length) visit.counseling_values=cv;
  return [{kind:"visit",content:visit},{kind:"note",content:customer},{kind:"task",content:task}]
    .filter(group=>Object.keys(group.content).length);
}
