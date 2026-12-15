const $ = selector => document.querySelector(selector);
const dialog = $("dialog"), editor = $("#editor"), detail = $("#detail");
let kanaOnly = false, owner = false, query = "", page = 1, selected = null, generation = 0;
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
    catch (e) { if (!locked) $(dialog.open ? "dialog p" : "#error").textContent = e.message; }
  };
}
function button(label, fn, cls) {
  const b = el("button", label, cls);
  b.onclick = run(fn);
  return b;
}
let locked = false, leavingForReauth = false, actor, timer;
const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("karte-lock") : null;
const pendingKey = "delete-check";
function lock(notify = false, keepCheck = false) {
  if (!keepCheck) {
    leavingForReauth = false;
    try { sessionStorage.removeItem(pendingKey); } catch { /* storage may be disabled */ }
  }
  if (locked) return;
  locked = true;
  clearTimeout(timer);
  generation++;
  listRequest++;
  owner = false;
  selected = actor = null;
  query = "";
  dialog.close();
  editor.onsubmit = null;
  editor.reset();
  $("#fields").replaceChildren();
  $("#search").reset();
  detail.replaceChildren();
  $("#list").replaceChildren();
  const link = el("a","画面をロックしました。再ログイン");
  link.href = "/";
  document.body.replaceChildren(link);
  document.body.hidden = false;
  if (notify) channel?.postMessage("lock");
  try {
    if (notify) localStorage.setItem("karte-lock",crypto.randomUUID());
  } catch { /* storage may be disabled */ }
}
function logout(keepCheck = false) {
  leavingForReauth = keepCheck;
  lock(true,keepCheck);
  location.assign("/cdn-cgi/access/logout");
}
if (channel) channel.onmessage = () => lock();
window.addEventListener("storage", e => { if (e.key === "karte-lock") lock(); });
function resetTimer() {
  if (locked) return;
  clearTimeout(timer);
  timer = setTimeout(()=>logout(), 5*60*1000);
}
for (const name of ["pointerdown","keydown","scroll"]) window.addEventListener(name,resetTimer);
async function api(path, method = "GET", data) {
  if (locked) throw Error();
  let response, result;
  try {
    response = await fetch("/api/v1" + path, {
      method, redirect:"error", cache:"no-store", headers:{"Content-Type":"application/json"}, body:JSON.stringify(data)
    });
    result = await response.json();
  } catch {
    if (!locked) lock(true);
    throw Error();
  }
  if (!locked && [401,403].includes(response.status)) lock(true);
  if (locked) throw Error();
  if (!response.ok) throw Error(result.error);
  return result;
}
async function verify() {
  if (locked || !actor || document.hidden) return;
  try {
    const me = await api("/me");
    if (document.hidden) return;
    if (actor !== me.id || owner !== (me.role==="owner")) lock(true);
    else document.body.hidden = false;
  } catch { if (!locked) lock(true); }
}
document.addEventListener("visibilitychange",()=>{
  if (document.hidden && !locked) document.body.hidden = true;
  else if (!locked) verify();
  else document.body.hidden = false;
});
// Only the same-tab reauthentication departure may retain the deletion check.
window.addEventListener("pagehide",()=>lock(false,leavingForReauth));
setInterval(verify,60000);

async function pending() {
  const jobs = await api("/deletions");
  const box = $("#pending");
  box.replaceChildren();
  for (const job of jobs) {
    box.append(button("消去未完了 No. "+job.customer_id+(job.visit_id ? " 来店 "+job.visit_id : " 顧客")+
      "（来店 "+job.affected+"件）を再試行",async()=>{
        await api("/deletions/"+job.id+"/finish","POST",{});
        await pending();
      },"danger"));
  }
}
async function approve(check) {
  const path = "/customers/"+check.customer_id;
  const c = await api(path);
  const target = path+(check.visit_id ? "/visits/"+check.visit_id : "");
  const label = check.visit_id ? format((await api(target)).visited_at)+" の来店" : "顧客と全来店";
  if (!confirm("No. "+c.id+" "+c.name+" "+label+"（来店 "+check.affected+"件）を削除します。元に戻せません。")) return;
  const job = await api(target,"DELETE",check);
  generation++;
  selected = null;
  detail.replaceChildren(el("p","非表示にしました。消去処理中です。"));
  await list(page);
  try {
    await api("/deletions/"+job.id+"/finish","POST",{});
    detail.replaceChildren(el("p","消去を確認しました。"));
  } finally { await pending(); }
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
  const result = await api("/customers/search?page=" + n, "POST", {q:query,mode:kanaOnly ? "kana":"all"});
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
      const target = path+(isVisit ? "/visits/"+record.id : "");
      const check = await api(target+"/delete-preview","POST",{version:record.version});
      const label = isVisit ? format(record.visited_at)+" の来店" : "顧客と全来店";
      if (!confirm("No. "+id+" "+c.name+" "+label+"（来店 "+check.affected+"件）\n"+
          (check.local ? "ローカル確認に進みます。" : "再認証後、5分以内に同じタブでトップに戻り、確定してください。"))) return;
      if (check.local) return approve(check);
      sessionStorage.setItem(pendingKey,JSON.stringify(check));
      logout(true);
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
  let originalMinute;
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
      originalMinute = input.value = new Date(+d - d.getTimezoneOffset()*60000).toISOString().slice(0,16);
    }
    wrapper.append(input);
    $("#fields").append(wrapper);
  }
  editor.onsubmit = run(async () => {
    const data = Object.fromEntries(new FormData(editor));
    if (parent) data.visited_at = record.id && originalMinute === data.visited_at
      ? record.visited_at : new Date(data.visited_at).toISOString();
    const path = "/customers" + (parent ? "/"+parent+"/visits" : "");
    const save = $("dialog .primary");
    save.disabled = true;
    try {
      const saved = record.id ? await api(path+"/"+record.id,"PUT",{...data,version:record.version})
        : await api(path,"POST",data);
      dialog.close();
      if (!parent) {
        query = "";
        kanaOnly = false;
        $("#search").reset();
        await list();
      }
      await show(parent || saved.id);
    } finally { save.disabled = false; }
  });
  dialog.showModal();
}
$("#search").onsubmit = run(() => { query = $("#search input").value; kanaOnly = $("#search [name=kana]").checked; return list(); });
$("#new").onclick = () => edit({},null);
$("#cancel").onclick = () => dialog.close();
$("#logout").onclick = event => { event.preventDefault(); logout(); };
window.addEventListener("pageshow", e => { if (e.persisted) location.reload(); });
run(async () => {
  const me = await api("/me");
  actor = me.id;
  resetTimer();
  if (!document.hidden) document.body.hidden = false;
  owner = me.role === "owner";
  $("#user").textContent = me.display_name + (owner ? "（オーナー）" : "");
  await list();
  if (owner) {
    await pending();
    const saved = sessionStorage.getItem(pendingKey);
    sessionStorage.removeItem(pendingKey);
    if (saved) await approve(JSON.parse(saved));
  }
})();
