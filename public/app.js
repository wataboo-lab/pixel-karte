const $ = selector => document.querySelector(selector);
const dialog = $("dialog"), editor = $("#editor"), detail = $("#detail");
let owner = false, query = "", page = 1, selected = null, generation = 0;
function el(tag, text = "", cls = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = cls;
  return node;
}
function row(...children) {
  const box = el("div", "", "row");
  box.append(...children);
  return box;
}
function run(fn) {
  return async event => {
    event?.preventDefault();
    const error = $(dialog.open ? "dialog p" : "#error");
    error.textContent = "";
    try { await fn(); }
    catch (e) { $(dialog.open ? "dialog p" : "#error").textContent = e.message; }
  };
}
function button(label, fn, cls) {
  const b = el("button", label, cls);
  b.onclick = run(fn);
  return b;
}
async function api(path, method = "GET", data) {
  const response = await fetch("/api/v1" + path, {
    method, redirect: "error", headers: {"Content-Type":"application/json"}, body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}
function pager(n, more, change) {
  const bar = row();
  if (n > 1) bar.append(button("前へ", () => change(n - 1)));
  bar.append(el("small", n + " ページ"));
  if (more) bar.append(button("次へ", () => change(n + 1)));
  return bar;
}
let listRequest = 0;
async function list(n = 1) {
  const request = ++listRequest;
  const result = await api("/customers/search?page=" + n, "POST", {q:query});
  if (request !== listRequest) return;
  if (!result.items.length && n > 1) return list(n-1);
  page = n;
  const nav = $("#list");
  nav.replaceChildren();
  for (const c of result.items) {
    const b = button(c.name, () => show(c.id));
    b.dataset.id = c.id;
    b.setAttribute("aria-current", String(c.id === selected));
    b.append(el("small", [`No. ${c.id}`, c.kana, c.phone].filter(Boolean).join("　")));
    nav.append(b);
  }
  if (!result.items.length) nav.append(el("p","該当する顧客はいません。"));
  if (n > 1 || result.more) nav.append(pager(n,result.more,list));
}
async function show(id, n = 1) {
  const current = ++generation;
  const path = "/customers/" + id;
  const [c, history] = await Promise.all([api(path),api(path+"/visits?page="+n)]);
  if (generation !== current) return;
  if (n > 1 && !history.items.length) return show(id,n-1);
  selected = id;
  for (const b of document.querySelectorAll("[data-id]"))
    b.setAttribute("aria-current", String(Number(b.dataset.id) === id));
  function actions(record, isVisit) {
    const buttons = [button("編集", () => edit(record,isVisit ? id : null))];
    if (owner) buttons.push(button("削除", async () => {
      const target = isVisit ? format(record.visited_at)+" の来店記録" : c.name+" さんとすべての来店記録";
      if (!confirm(target+"を削除します。元に戻せません。")) return;
      await api(path+(isVisit ? "/visits/"+record.id : ""), "DELETE", {version:record.version});
      if (isVisit) return show(id,n);
      generation++;
      selected = null;
      detail.replaceChildren(el("p","顧客を削除しました。"));
      await list(page);
    },"danger"));
    return buttons;
  }
  detail.replaceChildren(el("small","カルテ No. "+id), row(el("h2",c.name),...actions(c,false)));
  const dl = el("dl");
  for (const [key,label] of customerFields.slice(1)) dl.append(el("dt",label),el("dd",c[key] || "—"));
  detail.append(dl,row(el("h2","来店履歴"),button("＋ 来店登録",()=>edit({},id),"primary")));
  if (!history.items.length) detail.append(el("p","来店記録はまだありません。"));
  for (const v of history.items) {
    const entry = el("article");
    entry.append(el("small",format(v.visited_at)),row(el("h3",v.course),...actions(v,true)),el("p",v.memo));
    detail.append(entry);
  }
  if (n > 1 || history.more) detail.append(pager(n,history.more,p=>show(id,p)));
  if (matchMedia("(max-width:760px)").matches) detail.scrollIntoView();
}
const format = value => new Date(value).toLocaleString("ja-JP",{dateStyle:"medium",timeStyle:"short"});
const memo = ["memo","メモ",5000,"textarea"];
const customerFields = [["name","氏名",100],["kana","フリガナ",100],["phone","電話",40,"tel"],
  ["email","メール",254,"email"],["address","住所",300],memo];
const visitFields = [["visited_at","来店日時（端末の現地時刻）",0,"datetime-local"],["course","コース",120],memo];
function edit(record, parent) {
  $("dialog h2").textContent = (parent ? "来店記録" : "顧客情報") + (record.id ? "の編集" : "の登録");
  $("dialog p").textContent = "";
  $("#fields").replaceChildren();
  for (const [key,label,max,type] of parent ? visitFields : customerFields) {
    const required = ["name","course","visited_at"].includes(key);
    const wrapper = el("label", label+(required ? " *" : ""));
    const input = el(type === "textarea" ? "textarea" : "input");
    if (type === "textarea") input.rows = 4;
    else input.type = type || "text";
    input.name = key;
    input.required = required;
    if (max) input.maxLength = max;
    input.value = record[key] || "";
    if (key === "visited_at") {
      const d = record.id ? new Date(record[key]) : new Date();
      input.value = new Date(+d - d.getTimezoneOffset()*60000).toISOString().slice(0,16);
    }
    wrapper.append(input);
    $("#fields").append(wrapper);
  }
  editor.onsubmit = run(async () => {
    const data = Object.fromEntries(new FormData(editor));
    if (parent) data.visited_at = new Date(data.visited_at).toISOString();
    const path = "/customers" + (parent ? "/"+parent+"/visits" : "");
    const save = $("dialog .primary");
    save.disabled = true;
    try {
      const saved = record.id ? await api(path+"/"+record.id,"PUT",{...data,version:record.version})
        : await api(path,"POST",data);
      dialog.close();
      if (!parent) {
        query = "";
        $("#search").reset();
        await list();
      }
      await show(parent || saved.id);
    } finally { save.disabled = false; }
  });
  dialog.showModal();
}
$("#search").onsubmit = run(() => { query = $("#search input").value; return list(); });
$("#new").onclick = () => edit({},null);
$("#cancel").onclick = () => dialog.close();
$("#logout").onclick = () => document.body.replaceChildren();
window.addEventListener("pageshow", e => { if (e.persisted) location.reload(); });
run(async () => {
  const me = await api("/me");
  owner = me.role === "owner";
  $("#user").textContent = me.display_name + (owner ? "（オーナー）" : "");
  await list();
})();
