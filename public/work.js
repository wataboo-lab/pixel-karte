const kinds={reservation:"予約",link:"紐付け提案",visit:"来店記録",note:"顧客メモに追記",task:"頼まれもの"};
const sources={webhook:"LINE",manual:"手入力",agent:"エージェント",summary:"要約貼り付け",form:"フォーム",recording:"録音AI"};
const states={pending:"未確認",approved:"承認済み",rejected:"差し戻し",expired:"期限切れ"};
const noteFields=[["feature","特徴"],["preference","好み"],["ng_note","NG"],["memo","メモ"]];
const stamp=s=>s?new Date(s.replace(" ","T")+"Z").toLocaleString("ja-JP"):"—";
const local=d=>new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,16);

export function workScreens({el,row,button,api,owner,actor,format,featureFlags:flags,insightEntry,toggle,visitFields,lines,settings,trackSettings,refresh,edit,optionsFor,visitStaff}) {
  let secret;
  const modal=el("dialog","","work"),error=el("p","","work-error"),body=el("div");
  error.setAttribute("role","alert");
  const close=()=>{
    if (secret) {secret.value="";secret=null;}
    modal.close();body.replaceChildren();error.textContent="";
  };
  const cancel=button("閉じる",close);
  modal.append(row(el("h2","確認・入力"),cancel),error,body);
  modal.oncancel=close;
  document.body.append(modal);
  function open(...nodes) {
    body.replaceChildren(...nodes);
    error.textContent="";
    if (!modal.open) modal.showModal();
    modal.scrollTop=0;
  }
  function input(box,label,value="",type="textarea",choices=[]) {
    const wrap=el("label",label);
    const node=el(type==="textarea"?"textarea":type==="select"?"select":"input");
    if (type==="select") for(const [key,name] of choices) {
      const option=el("option",name);
      option.value=key;
      node.append(option);
    }
    else if (type!=="textarea") node.type=type;
    node.value=value ?? "";
    wrap.append(node);
    box.append(wrap);
    return node;
  }
  function action(name,fn,cls) {
    const b=button(name,async()=>{
      if (modal.hasAttribute("aria-busy")) return;
      modal.setAttribute("aria-busy","true");
      b.disabled=true;
      try {await fn();}
      finally {b.disabled=false;modal.removeAttribute("aria-busy");}
    },cls);
    b.type="button";
    return b;
  }
  async function customer(box,id,changeable) {
    const current=el("p"),results=el("div");
    const label=c=>"No. "+c.id+" "+c.name+"　最終来店 "+(c.last_visit?format(c.last_visit):"なし");
    function pick(c) {
      id=c?.id ?? null;
      current.textContent=c?label(c):"顧客未選択";
      results.replaceChildren();
    }
    box.append(current);
    pick(id?await api("/customers/"+id):null);
    if (!id || changeable) {
      const q=input(box,"顧客検索","","search");
      const search=action("検索",async()=>{
        const {items}=await api("/customers/search","POST",{q:q.value});
        results.replaceChildren(...items.map(c=>action(label(c),()=>pick(c))));
        if (!items.length) results.append(el("p","該当なし"));
      });
      box.append(row(search,action("選択を解除",()=>pick(null))),results);
    }
    return ()=>id;
  }
  async function fields(box,kind,data,reviewable=true,original) {
    const read=[];
    let spec=kind==="task"?[["text","内容"],["due_date","期限",0,"date"]]:noteFields;
    if (kind==="visit") {
      const [items,staff,channels]=await Promise.all(["/counseling-items","/visit-staff","/channel-options"].map(path=>api(path)));
      spec=[...visitFields,...items.items.filter(i=>i.active || Object.hasOwn(data.counseling_values ?? {},i.key))
        .map(i=>["cv_"+i.key,i.label+(i.active?"":"（無効・保持）"),0,"textarea",!i.active])];
      const options={staff:[["","承認者"],...staff.items.filter(s=>s.selectable || s.id===data.staff_id).map(s=>[s.id,s.display_name])],
        nomination:[["","未設定"],["指名","指名"],["フリー","フリー"]],
        hidden:[["","未設定"],...[...new Set([...channels.items.map(c=>c.label),data.channel].filter(Boolean))].map(v=>[v,v])]};
      spec=spec.map(([k,l,m,t,disabled])=>[k,l,m,options[t]?"select":t,disabled,options[t]]);
    }
    for (const [key,label,,type,disabled,choices] of spec) {
      const cv=key.startsWith("cv_"),array=["courses","retail_items"].includes(key);
      const old=cv?data.counseling_values?.[key.slice(3)]:data[key];
      const start=key==="visited_at"?local(old?new Date(old):new Date()):array?(old ?? []).join("\n"):old;
      const node=input(box,label,start,type,choices);
      node.readOnly=!!disabled;
      const initial=cv?original?.counseling_values?.[key.slice(3)]:original?.[key];
      if (initial!=null && initial!=="" && JSON.stringify(initial)!==JSON.stringify(old))
        box.append(el("small","投入時　"+(Array.isArray(initial)?initial.join(" / "):initial)));
      if (reviewable) {
        const flagged=data.review_fields?.includes(key);
        const check=el("input");
        check.type="checkbox";
        check.checked=!!flagged;
        check.setAttribute("aria-label",label+"を要確認にする");
        const labelFlag=el("label","要確認","review-flag");
        labelFlag.prepend(check);
        box.append(labelFlag);
        read.push(out=>{if (check.checked) (out.review_fields ??= []).push(key);});
        if (flagged || node.value.includes("[要確認]")) {
          const clear=action(label+"を確認済みにする",()=>{
            if (node.value.includes("[要確認]")) node.value=node.value.replaceAll("[要確認]","").trim();
            check.checked=false;
            clear.remove();
          });
          box.append(clear);
        }
      }
      read.push(out=>{
        const v=node.value;
        if (cv) {
          if (v || old!==undefined) (out.counseling_values ??= {})[key.slice(3)]=v;
        } else if (key==="visited_at") {
          if (!v) throw Error("来店日時を入力してください。");
          out[key]=old && start===v?old:new Date(v).toISOString();
        } else if (array) out[key]=lines(v);
        else if (type==="number" || key==="staff_id") out[key]=v===""?null:Number(v);
        else out[key]=v;
      });
    }
    return ()=>{const result=reviewable?{review_fields:[]}:{};for(const fn of read) fn(result);return result;};
  }
  const jst=value=>new Date(+new Date(value)+32400000).toISOString().slice(0,16);
  const today=()=>jst(Date.now()).slice(0,10);
  const shift=(day,n)=>new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10);
  const statuses={pending:"仮予約（未確認）",confirmed:"確定",visited:"来店済み",cancelled:"取消",no_show:"無断キャンセル"};
  async function bookingInputs(box,r,day) {
    const start=input(box,"開始（日本時間）",r.starts_at?jst(r.starts_at):day+"T10:00","datetime-local");
    const end=input(box,"終了（日本時間）",r.ends_at?jst(r.ends_at):day+"T11:00","datetime-local");
    const minutes=input(box,"所要時間（分で終了を設定）","","number");
    minutes.min=1;
    minutes.oninput=start.onchange=()=>{
      if (start.value && Number(minutes.value)>0 && Number(minutes.value)<525600)
        end.value=jst(Date.parse(start.value+"+09:00")+Number(minutes.value)*60000);
    };
    end.oninput=()=>{minutes.value="";};
    const courses=input(box,"コース（1行に1件）",(r.courses ?? []).join("\n"));
    const [options,roster]=await Promise.all([api("/visit-options"),api("/visit-staff")]);
    box.append(optionsFor(courses,"course","コース",options.items.filter(o=>o.kind==="course")));
    const staff=input(box,"担当",r.staff_id,"select",[["","未設定"],...roster.items.filter(s=>s.selectable || s.id===r.staff_id).map(s=>[s.id,s.display_name])]);
    const memo=input(box,"メモ",r.memo);
    return ()=>{
      if (!start.value || !end.value) throw Error("開始と終了を入力してください。");
      const time=(value,old)=>old && value===jst(old)?old:value+"+09:00";
      return {starts_at:time(start.value,r.starts_at),ends_at:time(end.value,r.ends_at),courses:lines(courses.value),
        staff_id:Number(staff.value)||null,memo:memo.value};
    };
  }
  async function calendar(panel) {
    let day=today(),days=1,sequence=0;
    const box=el("div","","work calendar");
    panel.append(box);
    async function form(r={},date=day) {
      const sheet=el("div"),path="/reservations"+(r.id?"/"+r.id:"");
      sheet.append(el("h2",r.id?statuses[r.status]:"新しい予約"));
      const save=async(data)=>{
        const method=r.id?"PUT":"POST";
        const payload={version:r.version,...data};
        const {warnings}=await api(path,method,{...payload,preview:true});
        if (warnings.length && !confirm(warnings.join("\n")+"\nこのまま保存しますか？")) return;
        await api(path,method,payload);
        close();
        await render();
        await refresh();
      };
      if (r.id && !["pending","confirmed"].includes(r.status)) {
        if (!r.erased) {
          const reason=input(sheet,"仮予約へ戻す理由（必須）");
          sheet.append(action("仮予約へ戻す",()=>save({status:"pending",reason:reason.value})));
        } else sheet.append(el("p","内容消去済み"));
        return open(sheet);
      }
      const selected=await customer(sheet,r.customer_id,false);
      let name,phone;
      if (!r.customer_id) {
        name=input(sheet,"新規客名（顧客未選択の場合）",r.name,"text");
        phone=input(sheet,"電話番号",r.phone,"tel");
      }
      const read=await bookingInputs(sheet,r,date);
      const choices=r.status==="confirmed"?["confirmed","visited"]:["pending","confirmed"];
      if (r.id) choices.push("cancelled","no_show");
      const state=input(sheet,"状態",r.status || "pending","select",choices.map(k=>[k,statuses[k]]));
      sheet.append(action("保存",()=>save({...read(),status:state.value,customer_id:selected(),name:name?.value,phone:phone?.value}),"primary"));
      open(sheet);
    }
    async function render() {
      const ticket=++sequence;
      const {items}=await api("/reservations?date="+day+"&days="+days);
      if (ticket!==sequence) return;
      const controls=row();
      const go=(next,span=days)=>{day=next;days=span;return render();};
      const pick=input(controls,"表示開始日",day,"date");
      pick.onchange=()=>{if(pick.value) go(pick.value).catch(e=>{box.prepend(el("p",e.message));});};
      controls.append(button("前へ",()=>go(shift(day,-days))),button("今日",()=>go(today())),button("次へ",()=>go(shift(day,days))));
      for (const n of [1,7]) {
        const b=button(n===1?"日表示":"週表示",()=>go(day,n));
        b.setAttribute("aria-pressed",String(days===n));
        controls.append(b);
      }
      box.replaceChildren(controls);
      for(let i=0;i<days;i++) {
        const date=shift(day,i);
        const group=items.filter(r=>jst(r.starts_at).startsWith(date));
        box.append(row(el("h2",date+"　"+group.length+"件"),action("＋ 予約",()=>form({},date),"primary")));
        for(const r of group) {
          const card=el("div","","work-item");
          const time=jst(r.starts_at).slice(11)+" – "+jst(r.ends_at).slice(jst(r.ends_at).startsWith(date)?11:0).replace("T"," ");
          card.append(el("h3",time+"　"+(r.customer_name || r.name || "内容消去済み")),
            el("p",r.erased?statuses[r.status]:statuses[r.status]+" ・ "+(sources[r.source] || "LINE")+" ・ "+(visitStaff.find(s=>s.id===r.staff_id)?.display_name || "担当未設定")),
            el("p",[r.courses.join(" / "),r.phone,r.memo].filter(Boolean).join("\n")));
          const actions=row();
          if (!r.erased) actions.append(action(["pending","confirmed"].includes(r.status)?"編集・状態変更":"仮予約へ戻す",()=>form(r)));
          if (r.status==="confirmed" && !r.visit_id) actions.append(action(r.customer_id?"来店記録を作る":"顧客登録して来店記録を作る",async()=>{
            if (!r.customer_id) {
              const {warnings}=await api("/reservations/"+r.id,"PUT",{version:r.version,preview:true});
              if (warnings.length && !confirm(warnings.join("\n")+"\n新規顧客として登録しますか？")) return;
            }
            edit(r.customer_id?{visited_at:r.starts_at,courses:r.courses,staff_id:r.staff_id}:{name:r.name,phone:r.phone},r.customer_id,r,render);
          },"primary"));
          card.append(actions);
          box.append(card);
        }
      }
      await update("reservations");
    }
    await render();
  }
  function linkInputs(box,data={}) {
    const system=input(box,"システム名（line / instagram / その他の英数字名）",data.source_system ?? "line","text");
    const external=input(box,"外部ID（空白なし、200文字以内）",data.external_id,"text");
    return ()=>({source_system:system.value,external_id:external.value});
  }
  function lineProfile(displayName,pictureUrl,...controls) {
    const profile=el("div","","line-profile");
    if (pictureUrl && /^https:\/\/(?:profile|obs)\.line-scdn\.net\//i.test(pictureUrl)) {
      const icon=el("img");
      icon.alt="";
      icon.width=icon.height=36;
      icon.referrerPolicy="no-referrer";
      icon.onerror=()=>{icon.hidden=true;};
      icon.src=pictureUrl;
      profile.append(icon);
    }
    profile.append(el("span",displayName),...controls);
    return profile;
  }
  async function linePicker(customer_id) {
    const sheet=el("div"),results=el("div"),footer=el("div");
    const warning="表示名やアイコンだけで判断せず、ご本人に確認してください。判断できない場合は閉じてください。";
    const name=input(sheet,"名前で絞り込む","","search");
    name.maxLength=100;
    name.autocomplete="off";
    let revision=0;
    name.oninput=()=>{revision++;results.replaceChildren();footer.replaceChildren();};
    async function load(offset=0) {
      const current=++revision;
      const search=name.value.trim();
      if (!offset) results.replaceChildren();
      footer.replaceChildren(el("p","読み込み中…"));
      let page;
      try {page=await api("/line/search","POST",{search,offset});}
      finally {if (current===revision) footer.replaceChildren();}
      if (current!==revision || !body.contains(sheet)) return;
      const {items,nextOffset}=page;
      if (!offset && !items.length) results.append(el("p","紐付けできるLINE友だちがいません"));
      for (const item of items) {
        const pick=action("選択",()=>{
          const scroll=modal.scrollTop;
          open(el("h3","この人を紐付けますか？"),lineProfile(item.displayName,item.pictureUrl),el("p",warning),
            row(action("一覧に戻る",()=>{open(sheet);modal.scrollTop=scroll;}),
              action("一覧を再取得",()=>{open(sheet);return load();}),action("紐付ける",async()=>{
              await api("/line/link","POST",{...item,customer_id,search});
              close();
              await refresh();
            },"primary")));
        });
        results.append(lineProfile(item.displayName,item.pictureUrl,pick));
      }
      if (nextOffset!=null) footer.append(action("もっと見る",()=>load(nextOffset)));
    }
    sheet.append(action("絞り込む",()=>load()),el("p",warning),results,footer);
    open(sheet);
    await load();
  }
  async function customerWork(box,id) {
    if (flags.customer_links) {
      const {items,lineSearch}=await api("/customer_links?customer_id="+id);
      const line=items.find(link=>link.source_system==="l-harness");
      if (lineSearch && flags.line && !line)
        box.append(action("LINEと紐付ける",()=>linePicker(id)));
      if (line) {
        const profile=lineProfile(line.line_display_name || line.masked_id,line.line_picture_url);
        if (flags.line) profile.append(action("紐付けを解除",async()=>{
          if (!confirm("このLINE友だちとの紐付けを解除しますか？")) return;
          await api("/customer_links/"+line.id,"DELETE");
          await refresh();
        }));
        box.append(el("small",line.line_display_name?"LINE（紐付け時の表示名）":"LINE（紐付け済み）"),profile);
      }
      const area=el("details");
      area.append(el("summary","顧客紐付け "+items.length+"件"));
      for (const link of items) if (link!==line) area.append(row(el("span",link.source_system+" "+link.masked_id+" ・ "+(link.method==="manual"?"手入力":"承認済み")),
        button("解除",async()=>{
          if (!confirm("この紐付けを解除しますか？")) return;
          await api("/customer_links/"+link.id,"DELETE");
          await refresh();
        })));
      area.append(action("＋ 紐付け",()=>{
        const sheet=el("div");
        const read=linkInputs(sheet);
        sheet.append(action("登録",async()=>{
          await api("/customer_links","POST",{customer_id:id,...read()});
          close();
          await refresh();
        },"primary"));
        open(sheet);
      }));
      box.append(area);
    }
    if (flags.reservations) {
      const {items}=await api("/reservations?customer_id="+id);
      const history=el("details");
      const missed=items.filter(r=>r.status==="no_show").length;
      history.append(el("summary","取消 "+(items.length-missed)+"件 ・ 無断キャンセル "+missed+"件"));
      for (const r of items) history.append(el("p",jst(r.starts_at).replace("T"," ")+"　"+statuses[r.status]));
      box.append(history);
    }
  }
  const entries = {};
  function mark(key,pending) {
    const entry=entries[key];
    entry.dataset.pending=String(!!pending);
    const state=key!=="tasks" ? "未確認あり" : "未完了あり";
    entry.setAttribute("aria-label",entry.textContent+(pending ? "、"+state : ""));
    const labels=["メニュー"];
    if (entries.reservations?.dataset.pending==="true") labels.push("未確認の仮予約あり");
    if (entries.drafts?.dataset.pending==="true") labels.push("未確認の下書きあり");
    if (entries.tasks?.dataset.pending==="true") labels.push("未完了のタスクあり");
    toggle.dataset.pending=String(labels.length>1);
    toggle.setAttribute("aria-label",labels.join("、"));
  }
  async function update(key) {
    if (!entries[key]) return;
    try {
      const result=await api("/"+key+"?count=1");
      if (key==="reservations") entries[key].textContent="予約　今日 "+result.today+"件";
      mark(key,result.pending);
    }
    catch(e) {
      if (!e.message.includes("オフ")) throw e;
      mark(key,false);
    }
  }
  async function count() {
    await Promise.all([update("reservations"),update("drafts"),update("tasks")]);
  }
  async function review(box,d,done,paste) {
    const {kind,content,version,id}=d;
    box.append(el("h2",kinds[kind]));
    if (id) {
      if (d.source==="webhook") {
        if (kind==="link") {
          box.append(el("p","見込み客　"+(content.display_name?content.display_name+"　":"")+"友だちID末尾 …"+(d.suffix || "")));
          if (d.added_at) box.append(el("p","友だち追加　"+format(d.added_at)));
          if (d.inquiry_at) box.append(el("p","最終問い合わせ　"+format(d.inquiry_at)));
          if (d.tagged_at) box.append(el("p","タグ変更　"+format(d.tagged_at)));
        } else box.append(el("p","LINE　最終通知 "+format(d.line_at)));
      }
      else box.append(el("small",sources[d.source]+" ・ "+(d.token_id?"トークン "+d.token_id:"スタッフ "+d.created_by)+" ・ "+stamp(d.created_at)));
      if (d.source==="form" && d.original?.friend_name) box.append(el("p","LINE表示名　"+d.original.friend_name));
      if (d.original && kind!=="link" && kind!=="reservation") {
        const original=el("details");
        original.append(el("summary","投入時の原文"),el("pre",JSON.stringify(d.original,null,2)));
        box.append(original);
      }
      if (d.status!=="pending") {
        box.append(el("p",states[d.status]+"　"+stamp(d.resolved_at)+(d.reviewed_by?"　スタッフ "+d.reviewed_by:"")),
          el("pre",content?JSON.stringify(["link","reservation"].includes(kind)?{...content,external_id:"…"}:content,null,2):"内容消去済み"),el("p",d.reason ?? ""));
        return;
      }
    }
    if (kind==="task" && !flags.tasks) {
      box.append(el("p","タスクはオフです。内容を確認してください。"),el("pre",content.text));
      return;
    }
    if (kind==="note") box.append(el("small","日付と出典を付け、入力した欄の末尾に追記します。"));
    const selected=await customer(box,d.customer_id,false);
    let read;
    if (kind==="reservation") {
      box.append(el("p",[content.name,content.phone].filter(Boolean).join("　")),
        el("small","顧客を選んで承認すると仮予約になります。確定は予約台帳で行ってください。"));
      read=await bookingInputs(box,content,today());
    } else if (kind==="link" && d.original?.line_name) {
      box.append(el("p","LINE表示名　"+d.original.line_name+"　ID末尾 …"+content.external_id.slice(-4)),
        el("small","ご本人と紐付け先を確認してから承認してください。"));
      read=()=>content;
    } else if (kind==="link" && d.source==="webhook") {
      box.append(el("p","本人と名前を確認し、紐付ける顧客を選んでください。新規の場合は先に顧客を登録してください。"));
      read=()=>content;
    } else if (kind==="link") {
      const ids=linkInputs(box,content);
      const evidence=input(box,"根拠（個人情報は入力しないでください）",content.evidence);
      read=()=>({...ids(),evidence:evidence.value});
    } else read=await fields(box,kind,content,true,d.original);
    const path=id?"/drafts/"+id:"/drafts";
    const idempotency_key=id?undefined:crypto.randomUUID();
    async function save(approve) {
      const data={idempotency_key,customer_id:selected(),kind,version,content:read(),action:approve?"approve":"edit",text:paste};
      if (kind==="reservation" && approve && data.customer_id) {
        const {warnings}=await api("/reservations","POST",{...data.content,customer_id:data.customer_id,preview:true});
        if (warnings.length && !confirm(warnings.join("\n")+"\nこのまま登録しますか？")) return;
      }
      const send=()=>api(paste?"/summary/"+(approve?"apply":"save"):path,"POST",data);
      try {await send();}
      catch(e) {
        if (!e.message.startsWith("同じ日に来店記録")) throw e;
        if (!confirm(e.message)) return;
        data.allow_duplicate=true;
        await send();
      }
      box.replaceChildren(el("p",kinds[kind]+(approve?"を反映しました。":"を保存しました。")));
      await done();
    }
    const controls=row();
    if (flags.drafts) controls.append(action(id?"編集を保存":"下書き保存",()=>save(false)));
    if (id || paste) controls.append(action(id?"承認して反映":"確認して即反映",()=>save(true),"primary"));
    box.append(controls);
    if (id) {
      const reason=input(box,"差し戻し理由（任意）");
      box.append(action("差し戻し（却下）",async()=>{
        await api(path,"POST",{version,action:"reject",reason:reason.value});
        await done();
      },"danger"));
    }
  }
  if (flags.reservations) entries.reservations=insightEntry("予約",calendar);
  if (flags.drafts) {
    entries.drafts=insightEntry("下書き",async panel=>{
      const list=el("div","","work");
      async function render(status="pending",page=1) {
        const result=await api("/drafts?status="+status+"&page="+page);
        mark("drafts",result.pending);
        list.replaceChildren(el("h2",states[status]));
        async function showDraft(d) {
          const box=el("div");
          await review(box,d,async()=>{close();await render(status,page);if (d.kind==="task") await update("tasks");if (d.kind==="reservation") await update("reservations");await refresh();});
          open(box);
        }
        for (const d of result.items) list.append(action([d.source==="webhook" && d.kind==="link"?"見込み客":kinds[d.kind],d.name || "顧客未選択",sources[d.source],stamp(d.created_at)].join("　"),
          async()=>showDraft(await api("/drafts/"+d.id)),"work-item"));
        if (!result.items.length) list.append(el("p","該当する下書きはありません。"));
        if (page>1) list.append(button("前へ",()=>render(status,page-1)));
        if (result.more) list.append(button("次へ",()=>render(status,page+1)));
        const add=row();
        for (const kind of Object.keys(kinds)) if (kind!=="reservation" && (kind!=="task" || flags.tasks) && (kind!=="link" || flags.customer_links))
          add.append(action("＋ "+kinds[kind],()=>showDraft({kind,content:{}})));
        list.append(add);
      }
      panel.append(row(...Object.keys(states).filter(s=>s!=="expired" || owner).map(s=>button(states[s],()=>render(s)))),list);
      await render();
    });
  }
  if (flags.tasks) entries.tasks=insightEntry("タスク",async panel=>{
    const list=el("div","","work");
    async function edit(t={}) {
      const box=el("div");
      box.append(el("h2","タスク"+(t.id?"編集":"追加")));
      const selected=await customer(box,t.customer_id,true);
      const read=await fields(box,"task",{text:t.content,due_date:t.due_date},false);
      box.append(action("保存",async()=>{
        await api(t.id?"/tasks/"+t.id:"/tasks",t.id?"PUT":"POST",{...read(),customer_id:selected(),version:t.version});
        close();await render();
      },"primary"));
      open(box);
    }
    async function render(done=false) {
      const result=await api("/tasks?done="+Number(done));
      if (!done) mark("tasks",result.items.length);
      list.replaceChildren(el("h2",done?"完了済み":"未完了"));
      for (const t of result.items) {
        const item=el("div","","work-item"),controls=row();
        item.append(el("small",[t.name,t.due_date,t.overdue?"期限超過":"",sources[t.source],done?stamp(t.completed_at):""].filter(Boolean).join("　"),t.overdue?"work-error":""),
          el("p",t.content ?? "内容消去済み"),controls);
        if (!done) controls.append(action("✓ 完了",async()=>{
          await api("/tasks/"+t.id,"POST",{action:"complete",version:t.version});await render();
        }),action("編集",()=>edit(t)));
        if (owner || t.created_by===actor) controls.append(action("削除",async()=>{
          if (confirm("タスクを削除しますか？")) {await api("/tasks/"+t.id,"DELETE");await render(done);}
        },"danger"));
        list.append(item);
      }
      if (!result.items.length) list.append(el("p","該当するタスクはありません。"));
    }
    panel.append(row(button("未完了",()=>render()),button("完了済み",()=>render(true)),action("＋ 追加",()=>edit(),"primary")),list);
    await render();
  });
  function pasteButton(id,time) {
    return action("要約を貼り付け",()=>{
      const box=el("div"),groups=el("div");
      box.append(el("small","顧客音声を外部AIに渡す利用は公式には推奨しません。"));
      const text=input(box,"要約（20,000文字まで）");
      text.rows=7;
      text.oninput=()=>groups.replaceChildren();
      box.append(action("振り分けて確認",async()=>{
        const source=text.value;
        const {items}=await api("/summary/preview","POST",{text:source});
        groups.replaceChildren();
        for(const item of items) {
          const group=el("div","","work-item");
          if (item.kind==="visit" && time?.value) item.content.visited_at=new Date(time.value).toISOString();
          await review(group,{...item,customer_id:id},async()=>{
            if (time && item.kind==="visit") time.closest("dialog")?.close();
            await count();await refresh();
          },source);
          if (source===text.value) groups.append(group);
        }
      }),groups);
      open(box);
    });
  }
  if (flags.summary) {
    const template=el("div","","ai-template");
    const heading=row(el("h3","外部AIへの指示文"));
    template.append(heading);
    const copy=input(template,"","会話に出ていないアレルギー・薬剤名・配合・金額を作らない。不確かなら [要確認] を付ける。見出し形式で出す。例：各項目を改行し、【悩み】【希望】【提案】【次回提案】【メモ】【コース】【コース料金】【物販】【物販料金】【頼まれもの】【特徴】【好み】【NG】のうち該当するものだけを書く。料金は明示された円単位の整数のみ。");
    copy.setAttribute("aria-label","指示文テンプレート");
    copy.readOnly=true;copy.rows=5;
    const notice=el("small");
    heading.append(button("指示文をコピー",async()=>{await navigator.clipboard.writeText(copy.value);notice.textContent="コピーしました。";},"copy"));
    template.append(notice);
    if (owner) settings.append(template);
    else insightEntry("指示文",panel=>panel.append(template),document.querySelector(".account"));
  }
  function hideSecret() {if (secret) close();}
  if (owner) {
    const box=el("div","","work token-box"),tokens=el("div"),fields=el("div","","token-fields");
    box.append(row(el("h3","エージェント用トークン"),action("一覧・失効 →",load,"plain")),fields,tokens);
    const name=input(fields,"用途名","","text");
    const days=input(fields,"有効期限","30","select",[["30","30日"],["90","90日"],["","無期限"]]);
    const bridge=flags.line?input(fields,"資格の種類","agent","select",[["agent","通常"],["bridge","LINEブリッジ専用"]]):null;
    const send=flags.line && flags.followup?input(fields,"承認済みフォローの取得・結果報告","no","select",[["no","許可しない"],["yes","許可する"]]):null;
    trackSettings(settings,()=>!!name.value || days.value!=="30" || bridge?.value==="bridge" || send?.value==="yes",()=>{name.value=""; days.value="30";if(bridge) bridge.value="agent";if(send) send.value="no";});
    async function load() {
      const {items}=await api("/agent-tokens");
      tokens.replaceChildren();
      if (!items.length) tokens.append(el("p","発行済みのトークンはありません。"));
      for(const t of items) tokens.append(row(el("small",t.name+" #"+t.id+"　"+(t.scope?.includes("line:bridge")?"LINEブリッジ専用　":"")+(t.scope?t.scope.includes("followups:deliver")?"フォロー取得可　":"":"権限なし・再発行が必要　")+
        "期限 "+(t.expires_at?stamp(t.expires_at):"なし")+"　最終使用 "+stamp(t.last_used_at)),
        action("失効",async()=>{if (confirm("このトークンを失効しますか？")) {await api("/agent-tokens/"+t.id,"DELETE");await load();}})));
    }
    fields.append(action("トークンを発行",async()=>{
      let result;
      settings.inert=true;
      try {
        result=await api("/agent-tokens","POST",{name:name.value,bridge:bridge?.value==="bridge",followup:send?.value==="yes",expires_days:Number(days.value)||null});
      } finally { settings.inert=false; }
      name.value="";
      days.value="30";
      if (bridge) bridge.value="agent";
      if (send) send.value="no";
      if (document.hidden) {
        await load();
        tokens.prepend(el("p","発行中に画面が非表示になりました。発行した #"+result.id+" を失効して再発行してください。"));
        return;
      }
      const panel=el("div");
      secret=input(panel,"発行直後のみ表示します。安全に保管してください。",result.token);
      secret.readOnly=true;
      panel.append(button("コピー",()=>navigator.clipboard.writeText(secret.value)));
      open(panel);
      await load();
    },"primary"));
    settings.append(box);
  }
  function showKey(value) {
    const panel=el("div");
    secret=input(panel,"署名鍵は今回のみ表示します。連携先へ登録後に閉じてください。",value);
    secret.readOnly=true;
    panel.append(button("コピー",()=>navigator.clipboard.writeText(secret.value)));
    open(panel);
  }
  function followupButton(visit) {
    async function render() {
      const {items}=await api("/followups?visit_id="+visit.id);
      const panel=el("div");
      panel.append(el("h2","来店後フォロー"),el("p",format(visit.visited_at)+"　"+(visit.courses ?? [visit.course]).join(" / ")));
      const next=input(panel,"次回目安日","","date");
      const time=input(panel,"リマインド時刻（日本時間）","10:00","time");
      for (const [kind,label] of [["thanks","お礼・ホームケア"],["reminder","次回来店リマインド"]]) {
        const item=items.find(i=>i.kind===kind);
        panel.append(el("h3",label));
        if (!item) panel.append(action("下書きを作る",async()=>{
          await api("/followups","POST",{visit_id:visit.id,kind,next_date:next.value,time:time.value});
          await render();
        }));
        else {
          panel.append(el("small","送信先　…"+(item.suffix || "解除済み")),el("pre",item.message),el("small","送信予定　"+format(item.scheduled_at)));
          if (item.approved_by || item.stopped) panel.append(el("p",item.sent_at?"送信済み":item.stopped?"紐付け解除・停止":item.claimed_at?"取得済み・報告待ち":"承認済み・未送信"));
          else panel.append(action("承認する",async()=>{
            if (!confirm("宛先・文面・日時を確認し、エージェントへの送信指示を承認しますか？")) return;
            await api("/followups","POST",{action:"approve",id:item.id});
            await render();
          },"primary"));
        }
      }
      open(panel);
    }
    return action("フォローを作る",render,"followup-button");
  }
  return {followupButton,showKey,customerWork,modal,error,count,close,pasteButton,hideSecret};
}
