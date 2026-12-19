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
function errorBox() {
  if (work?.modal.open) return work.error;
  if (media?.modal.open) return media.error;
  return $(dialog.open ? "dialog p" : "#error");
}
function run(fn) {
  return async event => {
    event?.preventDefault();
    errorBox().textContent = "";
    try { await fn(); }
    catch (e) { if (!locked) errorBox().textContent = e.message; }
  };
}
function button(label, fn, cls) {
  const b = el("button", label, cls);
  b.onclick = run(fn);
  return b;
}
let work;
let media;
let compareSelection;
let insightPanels = [];
let counselingItems = [], visitStaff = [], featureFlags = {};
let locked = false, actor, access;
const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("karte-lock") : null;
function lock(notify = false) {
  if (locked) return;
  locked = true;
  generation++;
  listRequest++;
  owner = false;
  selected = actor = null;
  query = "";
  work?.close();
  media?.close();
  for (const panel of insightPanels) panel.replaceChildren();
  insightPanels=[];
  compareSelection=null;
  dialog.close();
  $("#credentials").close();
  $("#handoff").close();
  $("#handoff textarea").value = "";
  $("#invite").reset();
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
async function logout() {
  lock(true);
  try {
    const response = await fetch("/api/v1/logout",{method:"POST",headers:{"X-Karte":"1"},redirect:"error"});
    if (!response.ok) throw Error();
    location.assign(access ? "/cdn-cgi/access/logout" : "/");
  } catch {
    const retry = el("button","ログアウトに失敗しました。再試行");
    retry.onclick = logout;
    document.body.replaceChildren(retry);
  }
}
if (channel) channel.onmessage = () => lock();
window.addEventListener("storage", e => { if (e.key === "karte-lock") lock(); });
async function api(path, method = "GET", data) {
  if (locked) throw Error();
  let response, result;
  try {
    const binary = typeof Blob !== "undefined" && data instanceof Blob;
    response = await fetch("/api/v1" + path, {
      method, redirect:"error", cache:"no-store", headers:{"X-Karte":"1","Content-Type":binary ? data.type : "application/json"}, body:binary ? data : JSON.stringify(data)
    });
    result = await response.json();
  } catch {
    if (!locked) lock(true);
    throw Error();
  }
  if (!locked && [401,403].includes(response.status) && result.code!=="feature_disabled") lock(true);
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
    else {
      showShopName(me.shop_name);
      document.body.hidden = false;
      await work?.count();
    }
  } catch { if (!locked) lock(true); }
}
document.addEventListener("visibilitychange",()=>{
  if (document.hidden && !locked) {
    document.body.hidden = true;
    work?.hideSecret();
    if ($("#handoff").open) $("#handoff").close();
  }
  else if (!locked) verify();
  else document.body.hidden = false;
});
window.addEventListener("pagehide",()=>lock());
setInterval(verify,60000);

function handoff({login_id,password}) {
  if (locked) return;
  const box = $("#handoff"), text = $("#handoff textarea"), copy = $("#handoff .primary");
  text.value = `Pixelカルテ
ログインURL: ${location.origin}/login
ID: ${login_id}
初期パスワード: ${password}
ログイン後にパスワードを変更してください。`;
  copy.textContent = "案内文をコピー";
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text.value);
      copy.textContent = "コピーしました";
    } catch {
      text.select();
      copy.textContent = "選択範囲をコピーしてください";
    }
  };
  $("#handoff button").onclick = () => box.close();
  const timeout = setTimeout(()=>box.close(),60000);
  box.onclose = () => { clearTimeout(timeout); text.value = ""; copy.onclick = null; };
  box.showModal();
}
function credentials(member,refresh,idOnly=false) {
  const self = member.id===actor, box = $("#credentials"), form = $("#credentials form");
  const {login_id,current_password,password} = form.elements;
  const error = $("#credentials p"), save = $("#credentials .primary");
  $("#credentials h2").textContent = member.display_name+" ／ "+(idOnly ? "ID変更" :
    !member.login_id ? "ID・パスワード設定" : self ? "パスワード変更" : "パスワード再設定");
  error.textContent = "";
  login_id.value = member.login_id || "";
  login_id.readOnly = !!member.login_id && (self ? !owner : !idOnly);
  current_password.parentElement.hidden = current_password.disabled = !self || !member.login_id;
  password.parentElement.hidden = password.disabled = idOnly;
  $("#credentials button").onclick = () => box.close();
  box.onclose = () => { form.reset(); form.onsubmit = null; };
  form.onsubmit = async event => {
    event.preventDefault();
    save.disabled = true;
    const data = Object.fromEntries(new FormData(form));
    try {
      if (self) {
        await api("/me/password","POST",data);
        lock(true);
        location.replace(access ? "/login" : "/");
      } else {
        await api("/staff","POST",{id:member.id,action:"credentials",...data});
        box.close();
        if (!idOnly) handoff(data);
        await refresh();
      }
    } catch (e) { if (!locked) (box.open ? error : errorBox()).textContent = e.message; }
    finally { save.disabled = false; }
  };
  box.showModal();
}

let leaveSettings = () => true;
let savingSettings = false;
const settingsPages = new Map();
function trackSettings(box, dirty, reset) {
  settingsPages.set(box,{dirty,reset});
}
function countShopName() {
  $("#shop-length").textContent = [...($("#shop-settings input").value || "")].length+" / 50";
}
function showShopName(name = "") {
  const title = $("#shop-name");
  const input = $("#shop-settings input");
  if (owner && input.value === title.textContent) input.value = name;
  title.textContent = name;
  countShopName();
}

function staffAdmin() {
  const input = $("#shop-settings input"), status = $("#shop-settings [role=status]");
  input.oninput = () => { countShopName(); status.textContent = ""; };
  function resetShop() {
    input.value = $("#shop-name").textContent;
    status.textContent = "";
    countShopName();
  }
  trackSettings($("#shop-settings"),()=>input.value!==$("#shop-name").textContent,resetShop);
  $("#shop-settings").onsubmit = run(async()=>{
    status.textContent = "";
    const shop_name = input.value.trim();
    if ([...shop_name].length > 50) throw Error("店名・ブランド名は50文字以内で入力してください。");
    const save = $("#shop-settings button");
    savingSettings = save.disabled = input.disabled = true;
    try {
      const result = await api("/settings","POST",{shop_name});
      showShopName(result.shop_name);
      input.value = result.shop_name;
      countShopName();
      status.textContent = "保存しました。";
    } finally { savingSettings = save.disabled = input.disabled = false; }
  });
  const panel = $("#staff-admin"), form = $("#invite"), roster = $("#staff-list");
  const notice = $("#invite p");
  const roleInput = $("#invite select"), emailInput = $("#invite input[name=email]");
  roleInput.onchange = () => { emailInput.required = roleInput.value==="owner"; };
  form.onreset = () => { emailInput.required = false; };
  const add = $("#add-staff");
  function showInvite(open) {
    form.hidden = !open;
    add.setAttribute("aria-expanded",String(open));
    add.textContent = open ? "追加を閉じる" : "＋ スタッフを追加";
  }
  add.onclick = () => showInvite(form.hidden);
  trackSettings($("#members"),()=>Array.from(form.elements).some(field=>
    field.name && field.value!==(field.name==="role" ? "staff" : "")),()=>{
    form.reset();
    showInvite(false);
    notice.textContent="";
  });
  const tabs = $("#settings-nav").children;
  let current = $("#shop-settings");
  function dirty() { return settingsPages.get(current)?.dirty(); }
  function discard() {
    if (savingSettings || current.inert || (dirty() && !confirm("未保存の変更を破棄して移動しますか？"))) return false;
    settingsPages.get(current)?.reset();
    $("#error").textContent="";
    return true;
  }
  function selectPage(next) {
    current.hidden=true;
    current=next;
    current.hidden=false;
    if (current.id==="line-settings") void run(lineSettings)();
    for (const tab of tabs) tab.setAttribute("aria-current",String(tab.getAttribute("aria-controls")===current.id));
    window.scrollTo(0,0);
  }
  for (const tab of tabs) tab.onclick=()=>{
    const next=$("#"+tab.getAttribute("aria-controls"));
    if (next!==current && discard()) selectPage(next);
  };
  window.addEventListener("beforeunload",event=>{
    if (!locked && !panel.hidden && (savingSettings || current.inert || dirty())) {
      event.preventDefault();
      event.returnValue=true;
    }
  });
  // Optional status must not trigger the session lock on a network error.
  async function showVersion() {
    const label = $("#version-status");
    label.textContent = "";
    try {
      const response = await fetch("/api/v1/version",{method:"GET",redirect:"error",cache:"no-store"});
      if (!response.ok) throw Error();
      const {app_version,schema_version} = await response.json();
      if (typeof app_version!=="string" || !Number.isInteger(schema_version)) throw Error();
      label.textContent = "接続中\nアプリ "+app_version+"　スキーマ "+schema_version;
    } catch {
      label.textContent = "";
    }
  }
  const entry = button("設定",async()=>{
    if (panel.hidden===false || entry.disabled) return;
    entry.disabled=true;
    try { await refresh(); } finally { entry.disabled=false; }
    resetShop();
    selectPage($("#shop-settings"));
    notice.textContent = "";
    for (const screen of insightPanels) screen.hidden=true;
    $("main").hidden = $("#pending").hidden = true;
    panel.hidden = false;
    void showVersion();
    window.scrollTo(0,0);
  });
  $(".account").append(entry);
  const loginUrl = $("#login-url");
  loginUrl.value = location.origin + "/";
  $("#copy-login-url").onclick = async () => {
    try { await navigator.clipboard.writeText(loginUrl.value); }
    catch { loginUrl.select(); document.execCommand("copy"); }
    $("#copy-status").textContent = "コピーしました。";
  };
  leaveSettings = () => {
    if (panel.hidden) return true;
    if (!discard()) return false;
    panel.hidden = true;
    $("main").hidden = $("#pending").hidden = entry.hidden = false;
    roster.replaceChildren();
    window.scrollTo(0,0);
    return true;
  };
  $("#staff-back").onclick = leaveSettings;
  async function refresh() {
    const members = await api("/staff");
    roster.replaceChildren(...members.map(member=>{
      const {id,display_name,email,role,active,invited} = member;
      const card = el("div","","staff-member");
      const name = el("b",display_name + (id===actor ? "（自分）" : ""));
      const state = !active ? "無効" : "有効";
      const line=el("div","","member-grid");
      function editSelf() {
        if (savingSettings) return;
        if (settingsPages.get($("#members")).dirty()) {
          if (!confirm("スタッフ追加の入力を破棄して本人のログイン情報を変更しますか？")) return;
          settingsPages.get($("#members")).reset();
        }
        credentials(member,refresh);
      }
      const edit=button("編集",async()=>{
        if (id===actor) return editSelf();
        if (role==="owner" && !email) throw Error("先に「…」からメールを登録してください。");
        const next=prompt("スタッフの名前を編集",display_name)?.trim();
        if (!next || next===display_name) return;
        await api("/staff","POST",{id,display_name:next,role,active,...(email ? {email} : {})});
        await refresh();
      },"edit-member");
      const more=button("…",()=>{
        controls.hidden=!controls.hidden;
        more.setAttribute("aria-expanded",String(!controls.hidden));
      },"plain");
      more.setAttribute("aria-label",display_name+"のその他の操作");
      more.setAttribute("aria-expanded","false");
      line.append(name,el("span",member.login_id || "未設定"),el("span",role==="owner" ? "オーナー" : "スタッフ"),
        el("span",state,"staff-state"),edit,more);
      card.append(line);
      if (role==="owner" && !email)
        card.append(el("p","メール未登録のため、パスワードを自分で再設定できません。別のオーナーに登録を依頼してください。","error"));
      const controls=row();
      controls.hidden=true;
      if (email) controls.append(el("small",email));
      card.append(controls);
      if (id===actor) {
        controls.append(button(member.login_id ? "ID・パスワード変更" : "ID・パスワード設定",editSelf));
        return card;
      }
      function control(label,action,detail="") {
        return button(label,async()=>{
          if (!confirm(display_name+"（"+(member.login_id || email)+"）を"+label+"しますか？"+detail)) return;
          await api("/staff","POST",{id,action});
          await refresh();
        });
      }
      controls.append(active ? control("無効化","disable") : control("再有効化","enable"),
        role==="owner" ? control("スタッフに変更","demote") : control("オーナーに変更","promote","\n設定変更と削除が可能になります。"));
      controls.prepend(button(member.login_id ? "パスワード再設定" : "ID・パスワード設定",()=>credentials(member,refresh)));
      if (!email) controls.append(button("メール登録",async()=>{
        const address = prompt(display_name+" さん本人のメールアドレスを入力してください。")?.trim();
        if (!address || !confirm(address+" を登録しますか？オーナーはこのメールでパスワードを再設定できます。")) return;
        await api("/staff","POST",{id,action:"email",email:address});
        await refresh();
      }));
      if (member.login_id) controls.prepend(button("ID変更",()=>credentials(member,refresh,true)));
      if (access && email && !invited) controls.append(control("紐付け解除","unlink","\n旧セッションの失効を確認してください。次の有効なログインで再び紐付きます。"));
      controls.append(button("削除",async()=>{
        const login = member.login_id || "未設定（内部ID "+id+"）";
        if (!confirm(display_name+" さん（スタッフID　"+login+"）を削除しますか？\n全端末でログアウトします。この操作は取り消せません。")) return;
        await api("/staff","POST",{id,action:"delete"});
        await refresh();
      },"danger"));
      return card;
    }));
  }
  form.onsubmit = run(async()=>{
    const data = Object.fromEntries(new FormData(form));
    if (data.role==="owner" && !confirm("設定変更と削除ができるオーナーとして追加しますか？")) return;
    const submit = $("#invite button");
    savingSettings = submit.disabled = form.inert = true;
    notice.textContent = "";
    try {
      await api("/staff","POST",data);
      form.reset();
      notice.textContent = "追加しました。";
      handoff(data);
      await refresh();
    } finally { savingSettings = submit.disabled = form.inert = false; }
  });
}

async function pending() {
  const jobs = await api("/deletions");
  const box = $("#pending");
  box.replaceChildren();
  if (media) {
    const {remaining}=await api("/images/cleanup");
    if (remaining) box.append(button("画像消去未完了 "+remaining+"件を再試行",async()=>{
      await api("/images/cleanup","POST");
      await pending();
      if (selected) await show(selected);
    }));
  }
  for (const job of jobs) {
    box.append(button("消去未完了 No. "+job.customer_id+(job.visit_id ? " 来店 "+job.visit_id : " 顧客")+
      "（来店 "+job.affected+"件）を再試行",async()=>{
        await api("/deletions/"+job.id+"/finish","POST",{});
        await pending();
      },"danger"));
  }
}
async function deleteRecord(target, {challenge,version}) {
  const job = await api(target,"DELETE",{challenge,version});
  generation++;
  selected = null;
  detail.replaceChildren(el("p","非表示にしました。消去処理中です。"));
  await list(page);
  await work?.count();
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
    const b = button("", () => show(c.id));
    b.dataset.id = c.id;
    b.setAttribute("aria-current", String(c.id === selected));
    b.append(el("span", c.name), el("small", "No. " + c.id, "number"));
    if (c.kana) b.append(el("small", c.kana, "kana"));
    b.append(el("small","最終来店 "+(c.last_visit ? format(c.last_visit) : "—")+" / "+(c.visit_count ?? 0)+"回"));
    if (c.phone) b.append(el("small", c.phone, "phone"));
    nav.append(b);
  }
  if (!result.items.length) nav.append(el("p","該当する顧客はいません。"));
  if (n > 1 || result.more) nav.append(pager(n,result.more,list));
}
async function show(id, n = 1) {
  const current = ++generation;
  const path = "/customers/" + id;
  const [c, history, usage] = await Promise.all([api(path),api(path+"/visits?page="+n),media && api("/images")]);
  if (generation !== current) return;
  if (n > 1 && !history.items.length) return show(id,n-1);
  if (selected!==id) compareSelection=media && featureFlags.photo_compare ? media.comparison() : null;
  selected = id;
  for (const b of document.querySelectorAll("[data-id]"))
    b.setAttribute("aria-current", String(Number(b.dataset.id) === id));
  function actions(record, isVisit) {
    const buttons = [button("編集", () => edit(record,isVisit ? id : null))];
    if (owner) buttons.push(button("削除", async () => {
      const target = path+(isVisit ? "/visits/"+record.id : "");
      const check = await api(target+"/delete-preview","POST",{version:record.version});
      const label = isVisit ? format(record.visited_at)+" の来店" : "顧客と全来店";
      if (!confirm("カルテ No. "+id+" "+c.name+" "+label+"（来店 "+check.affected+"件）を削除します。元に戻せません。")) return;
      await deleteRecord(target,check);
    },"danger"));
    return buttons;
  }
  detail.replaceChildren(el("small","カルテ No. "+id), row(el("h2",c.name),...actions(c,false)));
  detail.append(el("small","最終来店　"+(c.last_visit ? format(c.last_visit) : "—")+"　来店 "+(c.visit_count ?? 0)+"回","visit-summary"));
  for (const [key,label] of [["ng_note","NG・注意事項"],["preference","好み"],["feature","顧客の特徴"]])
    if (c[key]) detail.append(el("div",label+"　"+c[key],"allergy warning"));
  if (c.proposal) detail.append(el("div","次回提案　"+c.proposal.next_proposal+"（"+format(c.proposal.visited_at)+"）","allergy"));
  const has = c.allergy === "has";
  const status = el("div","アレルギー　"+(allergies[c.allergy] || "未確認"),has ? "allergy warning":"allergy");
  if (c.allergy_note) status.append(el("p",c.allergy_note));
  detail.append(status);
  const dl = el("dl");
  for (const [key,label] of customerFields.slice(1)) if (!key.startsWith("allergy") && !["ng_note","preference","feature"].includes(key)) dl.append(el("dt",label),el("dd",c[key] || "—"));
  detail.append(dl);
  if (work && (featureFlags.reservations || featureFlags.customer_links)) {
    const extra=el("div","","work");
    detail.append(extra);
    await work.customerWork(extra,id);
    if (generation!==current) return;
  }
  detail.append(row(el("h2","来店履歴"),button("＋ 来店登録",()=>edit({},id),"primary")));
  if (work && featureFlags.summary) detail.append(work.pasteButton(id));
  const refresh=async()=>{
    if (selected===id) await show(id,n);
    if (owner) await pending();
  };
  if (media) detail.append(media.storage(usage,refresh));
  if (!history.items.length) detail.append(el("p","来店記録はまだありません。"));
  else {
    const headings = el("div", "", "visit-headings");
    for (const label of ["来店日時","コース・物販","メモ","操作"]) headings.append(el("span",label));
    detail.append(headings);
  }
  for (const v of history.items) {
    const entry = el("article");
    const lines = [];
    for (const [label,items,amount] of [["コース",v.courses ?? [v.course],v.course_price],["物販",v.retail_items ?? [],v.retail_price]]) {
      if (items.length || amount != null)
        lines.push(label+"　"+items.join(" / ")+(amount == null ? "" : "　"+amount.toLocaleString("ja-JP")+"円"));
    }
    entry.append(el("small",format(v.visited_at)),row(el("h3",lines.join("\n") || "—"),...actions(v,true)),el("p",v.memo));
    const notes=el("div","","visit-notes");
    notes.append(el("small","担当　"+(visitStaff.find(i=>i.id===v.staff_id)?.display_name || "未設定")+"　"+(v.nomination || "未設定")+"　"+(v.channel || "")));
    for (const [key,value] of Object.entries(v.counseling_values ?? {})) if (value)
      notes.append(el("p",(counselingItems.find(i=>i.key===key)?.label || key)+"　"+value));
    if (work && featureFlags.line && featureFlags.followup && featureFlags.customer_links && featureFlags.drafts)
      notes.append(work.followupButton(v));
    entry.append(notes);
    if (media) entry.append(media.gallery(v,usage,refresh,lines,featureFlags.photo_compare ? compareSelection : null));
    detail.append(entry);
  }
  if (n > 1 || history.more) detail.append(pager(n,history.more,p=>show(id,p)));
  if (matchMedia("(max-width:760px)").matches) detail.scrollIntoView();
}
const format = value => new Date(value).toLocaleString("ja-JP",{timeZone:"Asia/Tokyo",dateStyle:"medium",timeStyle:"short"});
const memo = ["memo","メモ",5000,"textarea"];
const allergies = {unknown:"未確認",none:"なし",has:"あり"};
const customerFields = [["name","氏名",100],["kana","フリガナ",100],
  ["allergy","アレルギー",0,"select"],["allergy_note","アレルギー内容（ありの場合は必須）",2000,"textarea"],
  ["ng_note","NG・注意事項",2000,"textarea"],["preference","好み",2000,"textarea"],["feature","顧客の特徴",2000,"textarea"],
  ["gender","性別",40],["birth_date","生年月日",0,"date"],["phone","電話",40,"tel"],
  ["email","メール",254,"email"],["postal_code","郵便番号",20],["address","住所",300],["legacy_code","旧コード",100],memo];
const visitFields = [["visited_at","来店日時（端末の現地時刻）",0,"datetime-local"],
  ["courses","コース",0,"textarea"],["course_price","コース料金（円）",0,"number"],
  ["retail_items","物販",0,"textarea"],["retail_price","物販料金（円）",0,"number"],["staff_id","担当スタッフ",0,"staff"],["nomination","指名区分",0,"nomination"],["channel","来店経路",120,"hidden"],memo];
const lines = value => value.split("\n").map(x=>x.trim()).filter(Boolean);

function optionsFor(input, kind, title, items) {
  const box = el("div","","choices");
  const choices = el("div","","chips");
  const manage = el("details");
  const summary = el("summary",title+"候補の管理（店舗共有）");
  const name = el("input");
  name.placeholder = "新しい候補名";
  name.setAttribute("aria-label",title+"候補名");
  name.maxLength = 120;
  const add = button("追加",async()=>{
    const option = await api("/visit-options","POST",{kind,label:name.value});
    items.push(option);
    name.value = "";
    render();
  });
  add.type = "button";
  name.onkeydown = e => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); add.click(); }
  };
  const list = el("div");
  manage.append(summary,row(name,add),list);
  box.append(choices,manage);
  function render() {
    choices.replaceChildren();
    list.replaceChildren();
    for (const item of items) {
      const toggle = button(item.label,()=>{
        const selected = lines(input.value);
        input.value = (selected.includes(item.label) ? selected.filter(x=>x!==item.label) : [...selected,item.label]).join("\n");
        sync();
      });
      toggle.type = "button";
      choices.append(toggle);
      const remove = button("削除",async()=>{
        if (!confirm("店舗の候補から「"+item.label+"」を削除します。来店記録は残ります。")) return;
        await api("/visit-options/"+item.id,"DELETE");
        items = items.filter(x=>x.id!==item.id);
        render();
      },"danger");
      remove.type = "button";
      list.append(row(el("span",item.label),remove));
    }
    sync();
  }
  function sync() {
    const selected = lines(input.value);
    for (const b of choices.children) {
      const on = selected.includes(b.textContent);
      b.setAttribute("aria-pressed",String(on));
    }
  }
  input.oninput = sync;
  render();
  return box;
}
function edit(record, parent, booking, reload) {
  $("dialog h2").textContent = (parent ? "来店記録" : "顧客情報") + (record.id ? "の編集" : "の登録");
  $("dialog p").textContent = "";
  $("#fields").replaceChildren();
  let originalMinute, copiedVisit;
  const inputs = {};
  const groups = [];
  for (const [key,label,max,type] of parent ? [...visitFields,...counselingItems.filter(i=>i.active).map(i=>["cv_"+i.key,i.label,2000,"textarea"])] : customerFields) {
    const required = ["name","visited_at"].includes(key);
    const wrapper = el(key === "channel" ? "div" : "label", label+(required ? " *" : ""));
    const input = inputs[key] = el(["textarea","select","staff","nomination"].includes(type) ? (["staff","nomination"].includes(type) ? "select" : type) : "input");
    if (type === "textarea") input.rows = key === "memo" ? 4 : 2;
    else if (["select","staff","nomination"].includes(type)) {
      const choices = type==="staff" ? Object.fromEntries([["","未設定"],...visitStaff.filter(i=>i.selectable).map(i=>[i.id,i.display_name])]) : type==="nomination" ? {"":"未設定","指名":"指名","フリー":"フリー"} : allergies;
      // Keep historical assignees as the current value without offering them for selection.
      if (type === "staff" && record.id && record.staff_id != null) {
        const current = visitStaff.find(i=>i.id===record.staff_id && !i.selectable);
        if (current) {
          const option = el("option",current.display_name);
          option.value = String(current.id);
          option.hidden = true;
          input.append(option);
        }
      }
      for (const [value,text] of Object.entries(choices)) {
        const option = el("option",text);
        option.value = value;
        input.append(option);
      }
    } else input.type = type || "text";
    input.name = key;
    input.required = required;
    if (max) input.maxLength = max;
    input.value = key.startsWith("cv_") ? record.counseling_values?.[key.slice(3)] ?? "" : record[key] ?? (key === "allergy" ? "unknown" : key === "staff_id" && !record.id && !booking ? actor : "");
    if (type === "number") { input.min = 0; input.step = 1; input.inputMode = "numeric"; }
    if (key === "courses" || key === "retail_items") {
      const course = key === "courses";
      input.value = (record[key] ?? (course && record.course ? [record.course] : [])).join("\n");
      input.placeholder = "候補を選択、または1行に1件入力";
      groups.push({input,kind:course ? "course":"retail",label,wrapper});
    }
    if (key === "visited_at") {
      const d = record.id || booking ? new Date(record[key]) : new Date();
      originalMinute = input.value = new Date(+d + (booking ? 32400000 : -d.getTimezoneOffset()*60000)).toISOString().slice(0,16);
    }
    wrapper.append(input);
    $("#fields").append(wrapper);
  }
  if (parent) {
    if (!booking && !record.id && work && featureFlags.summary) $("#fields").prepend(work.pasteButton(parent,inputs.visited_at));
    if (!record.id) run(async()=>{
      const history=await api("/customers/"+parent+"/visits");
      if (history.items?.length && inputs.memo.isConnected) {
        const copy=button("前回をコピー",()=>{
          const previous=copiedVisit=history.items[0];
          for (const key of ["courses","retail_items","course_price","retail_price","memo"])
            { inputs[key].value=Array.isArray(previous[key]) ? previous[key].join("\n") : previous[key] ?? ""; inputs[key].oninput?.(); }
        });
        copy.type="button";
        $("#fields").prepend(copy);
      }
    })();
    if (media) $("#fields").append(el("small","写真・手書きは保存後に来店履歴で追加できます。"));
    run(async()=>{
      const {items} = await api("/visit-options");
      const channels=await api("/channel-options");
      if (inputs.channel.isConnected) {
        inputs.channel.after(channelChoices(inputs.channel,channels.items ?? [],record.channel));
      }
      for (const {input,kind,label,wrapper} of groups) {
        if (wrapper.isConnected) wrapper.after(optionsFor(input,kind,label,items.filter(item=>item.kind===kind)));
      }
    })();
  } else {
    inputs.allergy.onchange = () => { inputs.allergy_note.required = inputs.allergy.value === "has"; };
    inputs.allergy.onchange();
  }
  editor.onsubmit = run(async () => {
    const data = Object.fromEntries(new FormData(editor));
    if (parent) {
      data.staff_id=data.staff_id ? Number(data.staff_id) : null;
      data.counseling_values={};
      for (const key of Object.keys(data)) if (key.startsWith("cv_")) { data.counseling_values[key.slice(3)]=data[key]; delete data[key]; }
      for (const key of ["courses","retail_items"]) {
        // 旧コースに改行が含まれていても、未編集なら元の1件を保持する。
        const source = record.id ? record : copiedVisit ?? record;
        const original = source[key] ?? (key === "courses" && source.course ? [source.course] : []);
        if ((record.id || copiedVisit) && data[key] === original.join("\n").replace(/\r\n?/g,"\n")) {
          if (record.id) delete data[key]; else data[key]=original;
        } else data[key] = lines(data[key]);
      }
      for (const key of ["course_price","retail_price"]) data[key] = data[key] === "" ? null : Number(data[key]);
    }
    if (parent) data.visited_at = (record.id || booking) && originalMinute === data.visited_at
      ? record.visited_at : new Date(data.visited_at+(booking?"+09:00":"")).toISOString();
    if (booking) Object.assign(data,{reservation_id:booking.id,reservation_version:booking.version});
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
      if (booking) {
        await reload();
        if (!parent) {
          const next={...booking,customer_id:saved.id,version:booking.version+1};
          edit({visited_at:next.starts_at,courses:next.courses,staff_id:next.staff_id},saved.id,next,reload);
        }
      }
      await show(parent || saved.id);
    } finally { save.disabled = false; }
  });
  dialog.showModal();
  $("#fields").scrollTop = 0;
}
$("#search").onsubmit = run(() => { query = $("#search input").value; kanaOnly = $("#search [name=kana]").checked; return list(); });
$("#new").onclick = () => edit({},null);
$("#cancel").onclick = () => dialog.close();
const menu = $("#menu"), toggle = $("#menu-toggle");
function setMenu(open) {
  menu.hidden = !open;
  toggle.setAttribute("aria-expanded", String(open));
}
toggle.onclick = () => setMenu(menu.hidden);
document.addEventListener("click", event => {
  if (menu.hidden || toggle.contains(event.target)) return;
  if (menu.contains(event.target)) {
    if (!event.target.closest("button, a")) return;
    if (menu.contains(document.activeElement)) toggle.focus();
  }
  setMenu(false);
});
document.addEventListener("keydown", event => {
  if (!menu.hidden && event.key === "Escape") {
    setMenu(false);
    toggle.focus();
  }
});
$("#logout").onclick = event => { event.preventDefault(); if (leaveSettings()) return logout(); };
window.addEventListener("pageshow", e => { if (e.persisted) location.reload(); });
run(async () => {
  const me = await api("/me");
  actor = me.id;
  showShopName(me.shop_name);
  access = me.access;
  $(".account").append(button(me.login_id ? "パスワード変更" : "ID・パスワード設定",()=>{if (leaveSettings()) credentials(me);}));
  if (!document.hidden) document.body.hidden = false;
  owner = me.role === "owner";
  if (me.images) {
    const {imageTools}=await import("./images.js");
    if (locked) return;
    media=imageTools({el,row,button,run,api,owner,format});
  }
  $("#user").textContent = me.display_name + (owner ? "（オーナー）" : "");
  await list();
  const masters=await Promise.all([api("/counseling-items"),api("/visit-staff")]);
  counselingItems=masters[0].items ?? []; visitStaff=masters[1].items ?? [];
  const flags=await api("/feature-flags"); featureFlags=flags.flags ?? {};
  if (Object.hasOwn(featureFlags,"drafts")) {
    const {workScreens}=await import("./work.js");
    if (locked) return;
    work=workScreens({el,row,button,api,owner,actor,format,featureFlags,insightEntry,toggle,visitFields,lines,
      edit,optionsFor,visitStaff,settings:$("#ai-settings"),trackSettings,refresh:async()=>{await list(page);if(selected) await show(selected);}});
    await work.count();
  }
  insightScreens();
  if (owner) {
    counselingSettings();
    await channelSettings();
    optionSettings();
    staffAdmin();
    await pending();
  }
})();

function table(headers,rows) {
  const t=el("table"), head=el("tr");
  for (const title of headers) head.append(el("th",title)); t.append(head);
  for (const values of rows) {const tr=el("tr");for(const value of values) tr.append(el("td",String(value ?? '—')));t.append(tr);}
  return t;
}
function insightEntry(label,build,container=$("#features")) {
  const panel=el("section","","insights"); panel.hidden=true; document.body.append(panel); insightPanels.push(panel);
  const entry=button(label,async()=>{
    if (!leaveSettings()) return;
    for (const screen of insightPanels) screen.hidden=true;
    $("#staff-admin").hidden=true;
    $("main").hidden=true; panel.hidden=false;
    panel.replaceChildren(row(el("h1",label),button("顧客一覧に戻る",()=>{panel.hidden=true;panel.replaceChildren();$("main").hidden=false;})));
    await build(panel);
  });
  container.append(entry);
  return entry;
}
function insightScreens() {
  if (featureFlags.lists) insightEntry("リスト",async panel=>{
    const days=el("input"); days.type="number";days.min=1;days.max=36500;days.value=90;days.setAttribute("aria-label","ご無沙汰日数");
    const content=el("div");
    async function render() {
      const data=await api("/lists?days="+days.value);content.replaceChildren();
      for (const [key,title] of [["birthday","今月の誕生月"],["overdue","平均来店間隔の1.5倍超過"],["dormant","ご無沙汰リスト"]]) {
        content.append(el("h2",title));
        for (const c of data[key]) content.append(button(c.name+" / No. "+c.id+" / 最終来店 "+(c.last_visit ? format(c.last_visit):"—")+" / "+c.visit_count+"回",async()=>{panel.hidden=true;$("main").hidden=false;await show(c.id);}));
        if (!data[key].length) content.append(el("p","該当なし"));
      }
    }
    panel.append(row(el("span","ご無沙汰日数"),days,button("更新",render)),content);await render();
  });
  if (owner && featureFlags.reports) insightEntry("集計",async panel=>{
    const month=el("input");month.type="month";month.value=new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Tokyo"}).slice(0,7);month.setAttribute("aria-label","集計年月");
    const content=el("div");
    const labels=["金額入力済件数","コース料金","物販料金","合計","金額未入力件数","コース未入力","物販未入力"];
    const values=t=>[t.visits,t.course,t.retail,t.total,t.missing_amount,t.missing_course,t.missing_retail];
    async function render() {
      const r=await api("/reports?month="+month.value);content.replaceChildren(el("h2",r.month+" 月次集計"),table(labels,[values(r.monthly)]),el("h2","日別"),table(["日付",...labels],Object.entries(r.daily).map(([k,v])=>[k,...values(v)])),el("h2","担当別"),table(["担当",...labels],Object.values(r.staff).map(v=>[v.name,...values(v)])),el("h2","コース別件数"),table(["コース","件数"],Object.entries(r.courses)));
    }
    panel.append(row(month,button("表示",render),button("当月",async()=>{month.value=new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Tokyo"}).slice(0,7);await render();}),button("先月",async()=>{const d=new Date();const parts=d.toLocaleDateString("sv-SE",{timeZone:"Asia/Tokyo"}).split("-");month.value=new Date(Date.UTC(+parts[0],+parts[1]-2,1)).toISOString().slice(0,7);await render();})),content);await render();
  },$("#analytics"));
  if (owner && featureFlags.csv) insightEntry("CSV",async panel=>{
    async function download(kind) {
      const response=await fetch("/api/v1/csv/"+kind,{cache:"no-store",redirect:"error"});
      if (!response.ok) {const error=await response.json();if ([401,403].includes(response.status) && error.code!=="feature_disabled") lock(true);throw Error(error.error || "CSVを書き出せません。");}
      const blob=await response.blob();if(locked) return;
      const url=URL.createObjectURL(blob), link=el("a");link.href=url;link.download=kind+".csv";link.click();URL.revokeObjectURL(url);
    }
    panel.append(row(button("顧客CSVを書き出す",()=>download("customers")),button("来店CSVを書き出す",()=>download("visits"))));
    const file=el("input");file.type="file";file.accept=".csv,text/csv";file.setAttribute("aria-label","顧客CSV取り込み");
    const preview=el("div");let csv="",plan;
    file.onchange=run(async()=>{
      if (!file.files?.length) return;
      if (file.files[0].size>9_000_000) throw Error("CSVファイルが大きすぎます。");
      csv=await file.files[0].text(); plan=await api("/csv/customers/preview","POST",{csv});
      const mode=el("select");for(const [value,title] of [["all","失敗行があれば全体を止める"],["partial","成功する行だけ取り込む"]]) {const o=el("option",title);o.value=value;mode.append(o);}
      preview.replaceChildren(el("p","全 "+plan.total+"件 / 新規 "+plan.create+"件 / 更新 "+plan.update+"件"),table(["行番号","処理","警告","エラー"],plan.rows.map(r=>[r.row,r.action,r.warnings.join(" / "),r.error])),mode,button("確認して取り込む",async()=>{
        const result=await api("/csv/customers/import","POST",{csv,hash:plan.hash,mode:mode.value});
        preview.replaceChildren(el("p",result.imported+"件取り込みました。"),table(["行番号","理由"],result.errors.map(r=>[r.row,r.error])));csv="";file.value="";await list();
      }));
    });panel.append(el("h2","顧客CSVを取り込む"),file,preview);
  },$("#analytics"));
}

function channelChoices(input, items, current) {
  const choices=el("div",undefined,"chips channel-choices");
  choices.setAttribute("role","group");choices.setAttribute("aria-label","来店経路");
  const values=[["","未設定"],...items.map(i=>[i.label,i.label])];
  if (current && !items.some(i=>i.label===current)) values.push([current,"現在値："+current]);
  const buttons=[];
  function sync() {for (const [chip,value] of buttons) chip.setAttribute("aria-pressed",String(input.value===value));}
  for (const [value,label] of values) {
    const chip=button(label,()=>{input.value=input.value===value ? "" : value;sync();});
    chip.type="button";buttons.push([chip,value]);choices.append(chip);
  }
  sync();return choices;
}

function settingsHeading(box,title,save) {
  const heading=el("div","","settings-title"), status=el("p");
  status.setAttribute("role","status");
  heading.append(el("h2",title),button("変更を保存",async()=>{
    if (savingSettings) return;
    savingSettings=box.inert=true;
    status.textContent="";
    try {
      await save();
      status.textContent="保存しました。";
    } finally { savingSettings=box.inert=false; }
  },"primary"));
  box.append(heading,status);
  box.oninput=()=>{status.textContent="";};
  return status;
}

function counselingSettings() {
  orderedSettings($("#counseling"),counselingItems,true);
}
async function channelSettings() {
  orderedSettings($("#channels"),(await api("/channel-options")).items ?? [],false);
}

function orderedSettings(box,initial,counseling) {
  const path=counseling ? "/counseling-items" : "/channel-options";
  const list=el("div"), candidate=el("input");
  const saved=new Map(initial.map(item=>[item.id,item]));
  let items,dragged;
  const status=settingsHeading(box,counseling ? "カウンセリング項目" : "来店経路",save);
  box.append(el("p",counseling ? "有効にできる項目は10件までです。" : "来店記録で選択できる来店経路を設定します。"));
  if (counseling) {
    const head=el("div","","counsel-grid headings");
    for (const text of ["表示順","項目名","項目キー","有効"]) head.append(el("span",text));
    box.append(head);
  }
  box.append(list);
  function baseline() {
    return [...saved.values()].sort((a,b)=>a.sort_order-b.sort_order || a.id-b.id);
  }
  function reset() {
    candidate.value="";
    items=baseline().map(item=>({...item}));
    status.textContent="";
    render();
  }
  trackSettings(box,()=>{
    const original=baseline();
    return !!candidate.value || original.length!==items.length || items.some(({id,label,active},i)=>
      id!==original[i].id || label!==original[i].label || active!==original[i].active);
  },reset);
  function move(from,to) {
    if (from===to || from<0 || to<0 || to>=items.length) return;
    items.splice(to,0,...items.splice(from,1));
    status.textContent="";
    render();
    const buttons=list.children[to].querySelectorAll(".move");
    const preferred=buttons[to<from ? 0 : 1];
    (preferred.disabled ? buttons[to<from ? 1 : 0] : preferred).focus();
  }
  function render() {
    list.replaceChildren();
    items.forEach((item,i)=>{
      const line=el("div","",counseling ? "counsel-grid setting-line" : "channel-line setting-line");
      const order=el("div","","order"), handle=el("span","⠿","handle");
      handle.draggable=true;
      handle.title="ドラッグで並び替え";
      handle.ondragstart=e=>{dragged=item;e.dataTransfer.setData("text/plain",String(i));};
      handle.ondragend=()=>{dragged=null;};
      line.ondragover=e=>{if (dragged) e.preventDefault();};
      line.ondrop=e=>{
        if (!dragged) return;
        e.preventDefault();
        move(items.indexOf(dragged),i);
        dragged=null;
      };
      order.append(handle);
      if (counseling) order.append(el("span",String(i+1)));
      for (const delta of [-1,1]) {
        const arrow=button(delta<0?"↑":"↓",()=>move(i,i+delta),"plain move");
        arrow.disabled=!items[i+delta];
        arrow.setAttribute("aria-label",(item.label || "項目"+(i+1))+(delta<0?"を上へ":"を下へ"));
        order.append(arrow);
      }
      line.append(order);
      if (counseling) {
        const label=el("input"), active=el("input"), check=el("label","","enable-item");
        label.value=item.label;
        label.maxLength=120;
        label.placeholder="新しい項目名";
        label.setAttribute("aria-label","項目名 "+(i+1));
        label.oninput=()=>{item.label=label.value;};
        active.type="checkbox";
        active.checked=!!item.active;
        active.setAttribute("aria-label","項目 "+(i+1)+" を有効にする");
        active.onchange=()=>{item.active=Number(active.checked);};
        check.append(active);
        line.append(label,el("small",item.key || "保存時に発行"),check);
      } else line.append(el("span",item.label));
      if (!counseling || !item.id) {
        const remove=button("",()=>{
          if (item.id && !confirm(item.label+"を候補から削除しますか？過去の記録は保持されます。")) return;
          items.splice(i,1);
          status.textContent="";
          render();
        },"plain trash");
        remove.setAttribute("aria-label",(item.label || "新しい項目")+"を削除");
        line.append(remove);
      }
      list.append(line);
    });
  }
  if (counseling) {
    box.append(button("＋ 項目を追加",()=>{
      items.push({label:"",active:Number(items.filter(x=>x.active).length<10)});
      status.textContent="";
      render();
      list.lastElementChild.querySelector("input").focus();
    },"add-item"));
  } else {
    candidate.maxLength=120;
    candidate.placeholder="新しい来店経路";
    candidate.setAttribute("aria-label","追加する来店経路");
    box.append(row(candidate,button("＋ 候補を追加",addChannel)));
  }
  function addChannel() {
    const label=candidate.value.trim();
    if (!label || items.some(item=>item.label===label)) throw Error("重複しない来店経路を入力してください。");
    items.push({label});
    candidate.value="";
    status.textContent="";
    render();
  }
  async function save() {
    if (candidate.value) addChannel();
    const names=items.map(item=>item.label.trim());
    if (names.includes("") || new Set(names).size!==items.length) throw Error("空欄または重複している名前を確認してください。");
    if (counseling && items.filter(item=>item.active).length>10) throw Error("有効にできる項目は10件までです。");
    // Each request commits separately. Retain successful IDs and the remaining edits on retry.
    let committed=0;
    try {
      if (!counseling) for (const id of saved.keys()) {
        if (items.some(item=>item.id===id)) continue;
        await api(path+"/"+id,"DELETE");
        saved.delete(id);
        committed++;
      }
      const original=baseline();
      const reordered=items.some((item,i)=>item.id && item.id!==original[i]?.id);
      const changes=items.map((item,i)=>({
        item,sort_order:reordered ? i+1 : item.sort_order ?? (original.at(-1)?.sort_order ?? 0)+i-original.length+1
      }));
      // Free active slots before enabling additional items.
      if (counseling) changes.sort((a,b)=>a.item.active-b.item.active);
      for (const {item,sort_order} of changes) {
        const old=saved.get(item.id);
        const data=counseling || old ? {sort_order} : {};
        if (counseling || !old) data.label=item.label.trim();
        if (counseling) data.active=item.active;
        if (old && Object.keys(data).every(key=>old[key]===data[key])) continue;
        const result=old ? await api(path+"/"+item.id,"PUT",data) : await api(path,"POST",data);
        saved.set(result.id,result);
        Object.assign(item,result);
        committed++;
        if (!counseling && !old && reordered && result.sort_order!==sort_order) {
          const moved=await api(path+"/"+result.id,"PUT",{sort_order});
          saved.set(result.id,moved);
          Object.assign(item,moved);
        }
      }
      reset();
    } catch (error) {
      if (committed) {
        render();
        status.textContent="一部を保存しました。残りの変更を確認して再度保存してください。";
      }
      throw error;
    } finally {
      if (counseling) counselingItems=baseline();
    }
  }
  reset();
}

function optionSettings() {
  const box=$("#options"), inputs=new Map();
  let changed=false;
  const status=settingsHeading(box,"オプション設定",async()=>{
    for (const [key,input] of inputs) {
      if (input.checked===!!featureFlags[key]) continue;
      await api("/feature-flags","PUT",{key,enabled:input.checked});
      featureFlags[key]=input.checked;
      status.textContent="一部を保存しました。残りの変更を確認してください。";
      changed=true;
    }
    if (changed) reset();
  });
  for (const [key,label] of [["lists","リスト"],["reports","集計"],["csv","CSV書き出し・取り込み"],["photo_compare","写真比較"],["drafts","下書き・承認"],["summary","要約貼り付け"],["agent","エージェント投入"],["tasks","タスク"],["reservations","予約台帳"],["customer_links","顧客紐付け"],["line","LINE連携"],["followup","来店後フォロー"]]) {
    const input=el("input");
    input.type="checkbox";
    input.setAttribute("role","switch");
    inputs.set(key,input);
    const wrapper=el("label",label,"setting-line feature-switch");
    wrapper.append(input);
    box.append(wrapper);
  }
  box.append(el("small","保存後に画面を再読み込みします。オフにしても保存済みデータは保持されます。下書きオフ時はエージェント投入と下書き保存が停止し、要約は即反映のみ使えます。タスク・予約台帳・顧客紐付けをオフにすると、それぞれの下書きも停止します。"));
  function reset() {
    for (const [key,input] of inputs) input.checked=!!featureFlags[key];
    if (changed) {
      changed=false;
      setTimeout(()=>location.reload(),0);
    }
    status.textContent="";
  }
  trackSettings(box,()=>[...inputs].some(([key,input])=>input.checked!==!!featureFlags[key]),reset);
  reset();
}

async function lineSettings() {
  const box=$("#line-settings");
  box.replaceChildren();
  box.inert=true;
  let info;
  try {info=await api("/line");} finally {box.inert=false;}
  const pairs=el("div"), messages={}, fields=[], careRows=[], careBox=el("div");
  function read() {
    const entries=fields.map(({key,target})=>[key.value.trim(),target.value]);
    return {care:Object.fromEntries(careRows.map(r=>[r.course.value.trim(),r.text.value])),mapping:Object.fromEntries(entries),templates:Object.fromEntries(Object.entries(messages).map(([k,v])=>[k,v.value]))};
  }
  let saved;
  settingsHeading(box,"LINE連携",async()=>{
    const data=read();
    if (Object.keys(data.mapping).length!==fields.length || Object.hasOwn(data.mapping,"")) throw Error("フォーム項目キーの空欄・重複を確認してください。");
    if (Object.keys(data.care).length!==careRows.length || Object.hasOwn(data.care,"")) throw Error("施術名の空欄・重複を確認してください。");
    await api("/line","PUT",data);
    saved=JSON.stringify(data);
  });
  box.append(el("h3","直接Webhook"));
  const state=el("p",info.connected?"接続中":"未接続");
  box.append(row(state,button(info.issued?"署名鍵を交換":"署名鍵を発行",async()=>{
    if (!featureFlags.line) throw Error("オプション設定でLINE連携をオンにしてください。");
    if (!confirm("署名鍵を発行しますか？以前の鍵はすぐに無効になります。")) return;
    box.inert=true;
    try {
      const {key}=await api("/line/key","POST",{});
      if (document.hidden) throw Error("画面が非表示になりました。鍵を交換してください。");
      work.showKey(key);
      state.textContent=featureFlags.drafts && featureFlags.customer_links?"接続中":"未接続";
      box.querySelector(".row button").textContent="署名鍵を交換";
    } finally {box.inert=false;}
  })),el("small","受信にはLINE連携・下書き・顧客紐付けと署名鍵の設定が必要です。"),
    el("p","最終取得日時　"+(info.last_received?format(info.last_received.replace(" ","T")+"Z"):"未取得")),
    el("p","未処理の通知　"+info.pending+"件"));
  box.append(el("h3","LINEブリッジ"));
  const states={ok:"正常",disabled:"無効",retry:"再確認待ち",stopped:"送信停止・要照合",reporting:"送信済み・報告待ち"};
  for (const [job,label] of [["reservations","予約"],["forms","フォーム"],["thanks","お礼"]]) {
    const report=info.bridge?.find(r=>r.job===job);
    if (!report) {box.append(el("p",label+"　未報告"));continue;}
    const {pending,state,reported_at,stale}=report;
    box.append(el("p",label+"　未処理 "+pending+"件　"+states[state]+"　最終報告 "+
      format(reported_at.replace(" ","T")+"Z")+(stale?"（報告が途絶えています）":""),
      stale || state==="stopped" || state==="retry"?"error":""));
    if (state==="stopped") box.append(el("small","指示と送信履歴を照合してください。自動再送はしません。"));
  }
  box.append(el("h3","送信指示"),el("p","今月の送信済み　"+info.sent+"件　／　承認済み未送信　"+info.unsent+"件"));
  if (info.sent+info.unsent>=180) box.append(el("p","無料枠（月200通）に近づいています。ほかの配信も含め、残り通数を確認してください。","error"));
  function add(k="",v="") {
    const line=el("div","","line-pair"),key=el("input"),target=el("select");
    key.value=k;
    key.placeholder="フォーム項目キー";
    key.setAttribute("aria-label","フォーム項目キー");
    target.setAttribute("aria-label","カウンセリング項目");
    for (const item of counselingItems.filter(i=>i.active || i.key===v)) {
      const option=el("option",item.label+(item.active?"":"（無効）"));
      option.value=item.key;
      target.append(option);
    }
    if (v) target.value=v;
    const pair={key,target};
    fields.push(pair);
    line.append(key,target,button("削除",()=>{line.remove();fields.splice(fields.indexOf(pair),1);}));
    pairs.append(line);
  }
  box.append(el("h3","フォーム項目の対応"),el("small","対応のない回答は来店メモに入ります。"),pairs,button("＋ 対応を追加",()=>add()));
  for (const [k,v] of Object.entries(info.mapping)) add(k,v);
  box.append(el("h3","送信文テンプレート"),el("small","差し込みは {顧客名} {施術名} {次回目安日} のみ。カルテ本文や健康情報は入力しないでください。"));
  for (const [k,title] of [["thanks","お礼・ホームケア"],["reminder","次回来店リマインド"]]) {
    const label=el("label",title),text=messages[k]=el("textarea");
    text.value=info.templates[k];
    text.maxLength=1000;
    label.append(text);
    box.append(label);
  }
  function addCare(name="",value="") {
    const line=el("div","","line-pair"),course=el("input"),text=el("textarea");
    course.value=name;
    course.placeholder="施術名";
    course.setAttribute("aria-label","施術名");
    text.value=value;
    text.placeholder="ホームケア案内";
    text.setAttribute("aria-label","ホームケア案内");
    text.maxLength=500;
    const entry={course,text};
    careRows.push(entry);
    line.append(course,text,button("削除",()=>{line.remove();careRows.splice(careRows.indexOf(entry),1);}));
    careBox.append(line);
  }
  box.append(el("h3","施術別ホームケア"),el("small","来店記録の施術名と一致した案内をお礼の末尾に加えます。"),careBox,button("＋ 案内を追加",()=>addCare()));
  for (const [name,value] of Object.entries(info.care)) addCare(name,value);
  saved=JSON.stringify(read());
  trackSettings(box,()=>saved!==JSON.stringify(read()) || fields.length!==Object.keys(read().mapping).length || careRows.length!==Object.keys(read().care).length,()=>box.replaceChildren());
}
