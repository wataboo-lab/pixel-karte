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
let media;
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
  media?.close();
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
    else {
      showShopName(me.shop_name);
      document.body.hidden = false;
    }
  } catch { if (!locked) lock(true); }
}
document.addEventListener("visibilitychange",()=>{
  if (document.hidden && !locked) {
    document.body.hidden = true;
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

function showShopName(name = "") {
  const title = $("#shop-name");
  const input = $("#shop-settings input");
  if (owner && input.value === title.textContent) input.value = name;
  title.textContent = name;
}

function staffAdmin() {
  const input = $("#shop-settings input"), status = $("#shop-settings [role=status]");
  input.oninput = () => { status.textContent = ""; };
  $("#shop-settings").onsubmit = run(async()=>{
    status.textContent = "";
    const shop_name = input.value.trim();
    if ([...shop_name].length > 50) throw Error("店名・ブランド名は50文字以内で入力してください。");
    const save = $("#shop-settings button");
    save.disabled = input.disabled = true;
    try {
      const result = await api("/settings","POST",{shop_name});
      showShopName(result.shop_name);
      input.value = result.shop_name;
      status.textContent = "保存しました。";
    } finally { save.disabled = input.disabled = false; }
  });
  const panel = $("#staff-admin"), form = $("#invite"), roster = $("#staff-list");
  const notice = $("#invite p");
  const roleInput = $("#invite select"), emailInput = $("#invite input[name=email]");
  roleInput.onchange = () => { emailInput.required = roleInput.value==="owner"; };
  form.onreset = () => { emailInput.required = false; };
  // Optional status must not trigger the session lock on a network error.
  async function showVersion() {
    const label = $("#version-status");
    label.textContent = "接続確認中…";
    try {
      const response = await fetch("/api/v1/version",{method:"GET",redirect:"error",cache:"no-store"});
      if (!response.ok) throw Error();
      const {app_version,schema_version} = await response.json();
      if (typeof app_version!=="string" || !Number.isInteger(schema_version)) throw Error();
      label.textContent = "接続中　アプリ "+app_version+"　スキーマ "+schema_version;
    } catch {
      label.textContent = "接続状態・版を確認できませんでした。";
    }
  }
  const entry = button("設定",async()=>{
    await refresh();
    input.value = $("#shop-name").textContent;
    status.textContent = "";
    notice.textContent = "";
    $("main").hidden = $("#pending").hidden = entry.hidden = true;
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
  $("#staff-back").onclick = () => {
    panel.hidden = true;
    $("main").hidden = $("#pending").hidden = entry.hidden = false;
    roster.replaceChildren();
    form.reset();
    window.scrollTo(0,0);
  };
  async function refresh() {
    const members = await api("/staff");
    roster.replaceChildren(...members.map(member=>{
      const {id,display_name,email,role,active,invited} = member;
      const card = el("div","","staff-member");
      const name = el("b",display_name + (id===actor ? "（自分）" : ""));
      const state = !active ? "無効" : "有効";
      card.append(row(name,el("small",role==="owner" ? "オーナー" : "スタッフ"),
        el("span",state,"staff-state")),el("small","ID　"+(member.login_id || "未設定")+(email ? "　"+email : "")));
      if (role==="owner" && !email)
        card.append(el("p","メール未登録のため、パスワードを自分で再設定できません。別のオーナーに登録を依頼してください。","error"));
      if (id===actor) {
        card.append(row(button(member.login_id ? "ID・パスワード変更" : "ID・パスワード設定",()=>credentials(member))));
        return card;
      }
      function control(label,action,detail="") {
        return button(label,async()=>{
          if (!confirm(display_name+"（"+(member.login_id || email)+"）を"+label+"しますか？"+detail)) return;
          await api("/staff","POST",{id,action});
          await refresh();
        });
      }
      const controls = row(active ? control("無効化","disable") : control("再有効化","enable"),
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
      card.append(controls);
      return card;
    }));
  }
  form.onsubmit = run(async()=>{
    const data = Object.fromEntries(new FormData(form));
    if (data.role==="owner" && !confirm("設定変更と削除ができるオーナーとして追加しますか？")) return;
    const submit = $("#invite button");
    submit.disabled = true;
    notice.textContent = "";
    try {
      await api("/staff","POST",data);
      form.reset();
      notice.textContent = "追加しました。";
      handoff(data);
      await refresh();
    } finally { submit.disabled = false; }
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
  const has = c.allergy === "has";
  const status = el("div","アレルギー　"+(allergies[c.allergy] || "未確認"),has ? "allergy warning":"allergy");
  if (c.allergy_note) status.append(el("p",c.allergy_note));
  detail.append(status);
  const dl = el("dl");
  for (const [key,label] of customerFields.slice(1)) if (!key.startsWith("allergy")) dl.append(el("dt",label),el("dd",c[key] || "—"));
  detail.append(dl,row(el("h2","来店履歴"),button("＋ 来店登録",()=>edit({},id),"primary")));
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
    if (media) entry.append(media.gallery(v,usage,refresh,lines));
    detail.append(entry);
  }
  if (n > 1 || history.more) detail.append(pager(n,history.more,p=>show(id,p)));
  if (matchMedia("(max-width:760px)").matches) detail.scrollIntoView();
}
const format = value => new Date(value).toLocaleString("ja-JP",{dateStyle:"medium",timeStyle:"short"});
const memo = ["memo","メモ",5000,"textarea"];
const allergies = {unknown:"未確認",none:"なし",has:"あり"};
const customerFields = [["name","氏名",100],["kana","フリガナ",100],
  ["allergy","アレルギー",0,"select"],["allergy_note","アレルギー内容（ありの場合は必須）",2000,"textarea"],
  ["gender","性別",40],["birth_date","生年月日",0,"date"],["phone","電話",40,"tel"],
  ["email","メール",254,"email"],["postal_code","郵便番号",20],["address","住所",300],["legacy_code","旧コード",100],memo];
const visitFields = [["visited_at","来店日時（端末の現地時刻）",0,"datetime-local"],
  ["courses","コース",0,"textarea"],["course_price","コース料金（円）",0,"number"],
  ["retail_items","物販",0,"textarea"],["retail_price","物販料金（円）",0,"number"],memo];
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
function edit(record, parent) {
  $("dialog h2").textContent = (parent ? "来店記録" : "顧客情報") + (record.id ? "の編集" : "の登録");
  $("dialog p").textContent = "";
  $("#fields").replaceChildren();
  let originalMinute;
  const inputs = {};
  const groups = [];
  for (const [key,label,max,type] of parent ? visitFields : customerFields) {
    const required = ["name","visited_at"].includes(key);
    const wrapper = el("label", label+(required ? " *" : ""));
    const input = inputs[key] = el(["textarea","select"].includes(type) ? type : "input");
    if (type === "textarea") input.rows = key === "memo" ? 4 : 2;
    else if (type === "select") {
      for (const [value,text] of Object.entries(allergies)) {
        const option = el("option",text);
        option.value = value;
        input.append(option);
      }
    } else input.type = type || "text";
    input.name = key;
    input.required = required;
    if (max) input.maxLength = max;
    input.value = record[key] ?? (key === "allergy" ? "unknown" : "");
    if (type === "number") { input.min = 0; input.step = 1; input.inputMode = "numeric"; }
    if (key === "courses" || key === "retail_items") {
      const course = key === "courses";
      input.value = (record[key] ?? (course && record.course ? [record.course] : [])).join("\n");
      input.placeholder = "候補を選択、または1行に1件入力";
      groups.push({input,kind:course ? "course":"retail",label,wrapper});
    }
    if (key === "visited_at") {
      const d = record.id ? new Date(record[key]) : new Date();
      originalMinute = input.value = new Date(+d - d.getTimezoneOffset()*60000).toISOString().slice(0,16);
    }
    wrapper.append(input);
    $("#fields").append(wrapper);
  }
  if (parent) {
    if (media) $("#fields").append(el("small","写真・手書きは保存後に来店履歴で追加できます。"));
    run(async()=>{
      const {items} = await api("/visit-options");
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
      for (const key of ["courses","retail_items"]) {
        // 旧コースに改行が含まれていても、未編集なら元の1件を保持する。
        const original = record[key] ?? (key === "courses" && record.course ? [record.course] : []);
        if (record.id && data[key] === original.join("\n").replace(/\r\n?/g,"\n")) delete data[key];
        else data[key] = lines(data[key]);
      }
      for (const key of ["course_price","retail_price"]) data[key] = data[key] === "" ? null : Number(data[key]);
    }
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
  $("#fields").scrollTop = 0;
}
$("#search").onsubmit = run(() => { query = $("#search input").value; kanaOnly = $("#search [name=kana]").checked; return list(); });
$("#new").onclick = () => edit({},null);
$("#cancel").onclick = () => dialog.close();
$("#logout").onclick = event => { event.preventDefault(); return logout(); };
window.addEventListener("pageshow", e => { if (e.persisted) location.reload(); });
run(async () => {
  const me = await api("/me");
  actor = me.id;
  showShopName(me.shop_name);
  access = me.access;
  $(".account").append(button(me.login_id ? "パスワード変更" : "ID・パスワード設定",()=>credentials(me)));
  if (!document.hidden) document.body.hidden = false;
  owner = me.role === "owner";
  if (me.images) {
    const {imageTools}=await import("./images.js");
    if (locked) return;
    media=imageTools({el,row,button,run,api,owner,format});
  }
  $("#user").textContent = me.display_name + (owner ? "（オーナー）" : "");
  await list();
  if (owner) { staffAdmin(); await pending(); }
})();
