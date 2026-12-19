import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

function node() {
  return {
    children:[],append(...items){this.children.push(...items)},
    prepend(...items){this.children.unshift(...items)},
    replaceChildren(...items){this.children=items},
    reset(){this.cleared=true},close(){this.open=false},showModal(){this.open=true},
    setAttribute(k,v){this[k]=v},getAttribute(k){return this[k]},dataset:{},
    querySelectorAll(selector) {
      return this.children.flatMap(c=>[...(c.className?.split(" ").includes(selector.slice(1)) ? [c] : []),...c.querySelectorAll(selector)]);
    },
    contains(target){return this===target || this.children.some(c=>c.contains(target))},
    focus(){this.focused=true}
  };
}
async function tab(channels=[], fetch, confirm=()=>false) {
  const nodes=new Map();
  function get(selector) {
    if (!nodes.has(selector)) nodes.set(selector,node());
    return nodes.get(selector);
  }
  const html=readFileSync("public/index.html","utf8");
  for (const [,id] of html.matchAll(/<button aria-controls="([^"]+)"><svg/g)) {
    const item=node();
    item.setAttribute("aria-controls",id);
    get("#"+id).id=id;
    get("#settings-nav").append(item);
  }
  get("#staff-admin").hidden=true;
  get("#invite").elements=[];
  const events={};
  const state={status:200};
  const context={
    window:{scrollTo(){},addEventListener(name,fn){events[name]=fn}},
    document:{body:node(),createElement:node,querySelector:get,querySelectorAll:()=>[],
      addEventListener(name,fn){events[name]=fn}},
    location:{origin:"https://shop.invalid",assign(path){state.path=path}},
    localStorage:{setItem(){}},crypto:{randomUUID:()=>"test-lock"},confirm,
    setTimeout(){},clearTimeout(){},setInterval(){},matchMedia:()=>({matches:false}),
    BroadcastChannel:class {
      constructor(){channels.push(this)}
      postMessage(){for(const other of channels) if(other!==this) other.onmessage()}
    },
    FormData:class {
      constructor(){return get("#fields").children.map(x=>[x.children[0].name,x.children[0].value])}
    },
    async fetch(path,options) {
      if (options.method==="PUT") state.saved=JSON.parse(options.body);
      return Response.json(path.endsWith("/me") ? {id:1,role:"staff",access:true} : {items:[]},{status:state.status});
    }
  };
  if (fetch) context.fetch=fetch;
  const workSource=readFileSync("public/work.js","utf8").replace("export function workScreens","function workScreens");
  runInNewContext(workSource,context);
  await runInNewContext(readFileSync("public/app.js","utf8").replace('const {workScreens}=await import("./work.js");',''),context);
  return {get,context,events,state};
}

test("別タブのログアウトで入力と詳細を消し、遅延応答を再表示しない",async()=>{
  const channels=[];
  const a=await tab(channels), b=await tab(channels);
  b.context.edit({name:"架空"},null);
  b.get("#detail").append(node());
  let release;
  b.context.fetch=()=>new Promise(resolve=>{release=resolve});
  const inFlight=b.context.list();
  await a.get("#logout").onclick({preventDefault(){}});
  release(Response.json({items:[{id:1,name:"架空"}]}));
  await assert.rejects(inFlight);
  assert.equal(a.state.path,"/cdn-cgi/access/logout");
  assert.equal(b.get("#editor").onsubmit,null);
  assert.ok(b.get("#search").cleared);
  for (const id of ["#fields","#detail","#list"]) assert.equal(b.get(id).children.length,0);
  assert.equal(b.context.document.body.children[0].href,"/");
});

test("復帰時の失効はロックし、来店時刻を触らない編集では精度を保つ",async()=>{
  const {context,get,state}=await tab();
  const visited_at="2026-01-01T00:00:59.876Z";
  context.edit({id:1,version:1,visited_at,course:"架空"},1);
  await get("#editor").onsubmit();
  assert.equal(state.saved.visited_at,visited_at);
  state.status=401;
  await context.verify();
  assert.equal(context.document.body.children[0].href,"/");
});


for (const visit of [false,true]) {
  test((visit ? "来店" : "顧客")+"削除は確認1回で確定し、キャンセル時はプレビューで止まる",async()=>{
    const calls=[], confirmations=[], channels=[];
    const target="/api/v1/customers/1"+(visit ? "/visits/2" : "");
    const check={customer_id:1,visit_id:visit ? 2 : null,version:visit ? 2 : 1,
      affected:visit ? 1 : 3,challenge:"fictional-check"};
    const fetch=async(path,options)=>{
      calls.push([path,options.method,options.body && JSON.parse(options.body)]);
      return Response.json(path.endsWith("/me") ? {id:1,role:"owner"} :
        path.endsWith("/delete-preview") ? check :
        options.method==="DELETE" ? {id:7} :
        path.endsWith("/customers/1") ? {id:1,name:"架空",version:1} :
        path.includes("/visits?") ? {items:[{id:2,version:2,visited_at:"2026-01-01T00:00:00Z",course:"架空"}]} :
        path.endsWith("/deletions") ? [] : {items:[]});
    };
    const a=await tab(channels,fetch,message=>{
      confirmations.push(message);
      return confirmations.length===2;
    });
    const other=await tab(channels);
    await a.context.show(1);
    const detail=a.get("#detail");
    const container=visit ? detail.children.at(-1) : detail;
    const remove=container.children[1].children.find(x=>x.textContent==="削除");
    calls.length=0;
    await remove.onclick();
    const preview=[target+"/delete-preview","POST",{version:check.version}];
    assert.deepEqual(calls,[preview]);
    assert.equal(confirmations.length,1);
    assert.match(confirmations[0],visit ? /No. 1 架空.*の来店（来店 1件）/ : /No. 1 架空.*顧客と全来店（来店 3件）/);
    await remove.onclick();
    assert.equal(confirmations.length,2);
    assert.deepEqual(calls.slice(1,3),[preview,[target,"DELETE",{version:check.version,challenge:check.challenge}]]);
    assert.ok(calls.some(([path,method])=>path==="/api/v1/deletions/7/finish" && method==="POST"));
    assert.equal(detail.children[0].textContent,"消去を確認しました。");
    assert.equal(a.state.path,undefined);
    assert.equal(other.get("#search").cleared,undefined);
  });
}

test("離脱・ログアウト・別タブ通知で表示と入力を消す",async()=>{
  for (const event of ["pagehide","logout","channel","storage"]) {
    const channels=[], t=await tab(channels);
    t.context.edit({name:"架空"},null);
    t.get("#detail").append(node());
    if (event==="pagehide") t.events.pagehide();
    if (event==="logout") t.get("#logout").onclick({preventDefault(){}});
    if (event==="channel") channels[0].onmessage();
    if (event==="storage") t.events.storage({key:"karte-lock"});
    assert.equal(t.context.document.body.children[0].href,"/",event);
    for (const id of ["#fields","#detail","#list"]) assert.equal(t.get(id).children.length,0,event);
  }
});

test("顧客編集ではアレルギーありの場合だけ内容が必須",async()=>{
  const {context,get}=await tab();
  context.edit({name:"架空"},null);
  const inputs=Object.fromEntries(get("#fields").children.map(x=>[x.children[0].name,x.children[0]]));
  assert.equal(inputs.allergy.value,"unknown");
  for (const value of ["has","none","unknown"]) {
    inputs.allergy.value=value;
    inputs.allergy.onchange();
    assert.equal(inputs.allergy_note.required,value==="has");
  }
});

test("来店編集で改行入り旧コースを保持し、複数物販・0円と空欄を送信",async()=>{
  const {context,get,state}=await tab();
  context.edit({id:1,version:1,visited_at:"2026-01-01T00:00:00Z",course:"旧\n施術"},1);
  const inputs=Object.fromEntries(get("#fields").children.map(x=>[x.children[0].name,x.children[0]]));
  inputs.retail_items.value="商品A\n商品B";
  inputs.course_price.value="0";
  await get("#editor").onsubmit();
  assert.equal(state.saved.courses,undefined);
  assert.deepEqual(state.saved.retail_items,["商品A","商品B"]);
  assert.equal(state.saved.course_price,0);
  assert.equal(state.saved.retail_price,null);
});

test("スタッフ管理で本人のメール未登録も警告し、オーナー追加時だけメール必須",async()=>{
  const {get}=await tab([],async path=>Response.json(
    path.endsWith("/me") ? {id:1,role:"owner"} :
    path.endsWith("/staff") ? [{id:1,role:"owner",active:true,email:"",display_name:"架空"}] :
    path.endsWith("/deletions") ? [] : {items:[]}));
  await get(".account").children.find(b=>b.textContent==="設定").onclick();
  assert.ok(get("#staff-list").children[0].children.some(el=>el.textContent?.includes("メール未登録")));
  const role=get("#invite select");
  for (const value of ["owner","staff"]) {
    role.value=value;
    role.onchange();
    assert.equal(get("#invite input[name=email]").required,value==="owner");
  }
});

test("店名保存で見出しが更新され、スタッフにも初回・復帰時に文字列として表示される",async()=>{
  let shop_name="架空美容室";
  const open=role=>tab([],async(path,options)=>{
    if (path.endsWith("/me")) return Response.json({id:1,role,shop_name});
    if (path.endsWith("/settings")) {
      shop_name=JSON.parse(options.body).shop_name;
      return Response.json({shop_name});
    }
    return Response.json(path.endsWith("/deletions") ? [] : {items:[]});
  });
  const staff=await open("staff"), owner=await open("owner");
  assert.equal(staff.get("#shop-name").textContent,shop_name);
  assert.equal(staff.get("#shop-settings").onsubmit,undefined);
  assert.ok(!staff.get(".account").children.some(b=>b.textContent==="設定"));
  owner.get("#shop-settings input").value="<b>架空</b>";
  await owner.get("#shop-settings").onsubmit();
  assert.equal(owner.get("#shop-name").textContent,"<b>架空</b>");
  await staff.context.verify();
  assert.equal(staff.get("#shop-name").textContent,"<b>架空</b>");
});

test("設定のスタッフ削除は名前・IDと取り消し不可を確認し、承認後だけ一覧を更新する",async()=>{
  const me={id:1,role:"owner",active:true,display_name:"架空 店長"};
  const members=[me,{id:2,role:"staff",active:true,display_name:"架空 新人",login_id:"demo-2"}];
  const messages=[],posts=[];
  const {get}=await tab([],async(path,options)=>{
    if (path.endsWith("/staff")) {
      if (options.method==="GET") return Response.json(members);
      posts.push(JSON.parse(options.body));
      return Response.json(members.pop());
    }
    return Response.json(path.endsWith("/me") ? me : path.endsWith("/deletions") ? [] : {items:[]});
  },message=>messages.push(message)===2);
  await get(".account").children.find(b=>b.textContent==="設定").onclick();
  const roster=get("#staff-list");
  const controls=i=>roster.children[i].children.at(-1).children;
  assert.ok(!controls(0).some(b=>b.textContent==="削除"));
  assert.ok(controls(1).some(b=>b.textContent==="無効化"));
  const remove=controls(1).find(b=>b.textContent==="削除");
  await remove.onclick();
  assert.match(messages[0],/架空 新人.*demo-2.*取り消せません/s);
  assert.equal(posts.length,0);
  await remove.onclick();
  assert.deepEqual(posts,[{id:2,action:"delete"}]);
  assert.equal(roster.children.length,1);
});

async function menuTab(role,flags) {
  const pending={drafts:0,tasks:false}, counts=[];
  const tabState=await tab([],async path=>{
    if (path.endsWith("/me")) return Response.json({id:1,role,login_id:"fake"});
    if (path.endsWith("/feature-flags")) return Response.json({flags});
    if (path.endsWith("/deletions")) return Response.json([]);
    if (path.includes("/lists?")) return Response.json({birthday:[],overdue:[],dormant:[]});
    const key=path.match(/\/(reservations|drafts|tasks)\?count=1$/)?.[1];
    if (key) {counts.push(key);return Response.json({pending:pending[key],today:3});}
    return Response.json({items:[]});
  });
  assert.equal(tabState.get("#error").textContent,"");
  return {...tabState,pending,counts};
}

test("メニューの順序と権限、機能オフ、ロゴのリンク先",async()=>{
  const html=readFileSync("public/index.html","utf8");
  assert.match(html,/<a id="home" href="\/">[^]*?Pixelカルテ\s*<span id="shop-name"><\/span>\s*<\/strong><\/a>/);
  assert.match(html,/id="menu" hidden>\s*<h2>業務<\/h2>\s*<div id="features"><\/div>\s*<h2>分析・データ<\/h2>\s*<div id="analytics"><\/div>\s*<h2>アカウント<\/h2>\s*<div class="account"><\/div>\s*<a [^>]*id="logout">ログアウト/);
  const all={drafts:true,tasks:true,lists:true,reports:true,csv:true,summary:true};
  const labels=({get})=>[...get("#features").children,...get("#analytics").children,...get(".account").children].map(b=>b.textContent);
  assert.deepEqual(labels(await menuTab("owner",all)),["下書き","タスク","リスト","集計","CSV","パスワード変更","設定"]);
  const staff=await menuTab("staff",all);
  assert.deepEqual(labels(staff),["下書き","タスク","リスト","パスワード変更","指示文"]);
  assert.ok(!staff.get(".identity").children.some(b=>b.textContent==="指示文"));
  assert.deepEqual(labels(await menuTab("staff",{...all,summary:false})),["下書き","タスク","リスト","パスワード変更"]);
  const off=await menuTab("owner",{drafts:false,tasks:false});
  assert.deepEqual(labels(off),["パスワード変更","設定"]);
  assert.deepEqual(off.counts,[]);
});

test("メニューは外側・Escape・項目選択で閉じ、リスト名と順序を表示する",async()=>{
  const {get,events,context}=await menuTab("staff",{lists:true});
  const toggle=get("#menu-toggle"), menu=get("#menu"), item=get("#features").children[0];
  menu.hidden=true;
  menu.append(get("#features"));
  item.closest=()=>item;
  for (const close of [()=>events.click({target:node()}),()=>events.keydown({key:"Escape"}),()=>events.click({target:item})]) {
    toggle.onclick();
    assert.equal(toggle["aria-expanded"],"true");
    close();
    assert.equal(menu.hidden,true);
    assert.equal(toggle["aria-expanded"],"false");
  }
  assert.ok(toggle.focused);
  await item.onclick();
  const [,filters,content]=context.document.body.children.at(-1).children;
  assert.equal(filters.children[0].textContent,"ご無沙汰日数");
  assert.equal(filters.children[1]["aria-label"],"ご無沙汰日数");
  assert.deepEqual(content.children.map(n=>n.textContent),["今月の誕生月","該当なし","平均来店間隔の1.5倍超過","該当なし","ご無沙汰リスト","該当なし"]);
});

test("赤丸は有効な下書き・タスクのいずれかが残る間だけ表示する",async()=>{
  for (const flags of [{drafts:true,tasks:true},{drafts:false,tasks:true},{drafts:true,tasks:false}]) {
    const {get,context,pending,counts}=await menuTab("staff",flags);
    const enabled=Object.keys(flags).filter(k=>flags[k]);
    assert.deepEqual(counts,enabled);
    for (const [drafts,tasks] of [[2,false],[2,true],[0,true],[0,false]]) {
      Object.assign(pending,{drafts,tasks});
      await context.verify();
      assert.equal(get("#menu-toggle").dataset.pending,String(enabled.some(k=>pending[k])));
      assert.deepEqual(get("#features").children.map(b=>b.dataset.pending),enabled.map(k=>String(!!pending[k])));
    }
    assert.ok(counts.every(k=>flags[k]));
  }
});

async function settingsTab(confirm,write) {
  const result=await tab([],async(path,options)=>{
    if (options.method!=="GET" && !path.includes("/search")) return write(path,options);
    if (path.endsWith("/me")) return Response.json({id:1,role:"owner",shop_name:"架空店"});
    if (path.endsWith("/version")) return Response.json({app_version:"0.5.0",schema_version:13});
    if (path.endsWith("/staff") || path.endsWith("/deletions")) return Response.json([]);
    if (path.endsWith("/feature-flags")) return Response.json({flags:{lists:true,drafts:false}});
    if (path.endsWith("/counseling-items") || path.endsWith("/channel-options"))
      return Response.json({items:[1,2].map(id=>({id,sort_order:id,label:"架空"+id,key:"key_"+id,active:1}))});
    return Response.json({items:[]});
  },confirm);
  const {get}=result;
  await get(".account").children.find(b=>b.textContent==="設定").onclick();
  assert.equal(get("#error").textContent,"");
  const tabs=get("#settings-nav").children;
  return {...result,tabs,select:id=>tabs.find(t=>t["aria-controls"]===id).onclick()};
}

test("設定は7画面を切り替え、未保存の店名は移動をキャンセルすると残り、破棄すると戻る",async()=>{
  let discard=false;
  const {get,tabs,events,select}=await settingsTab(()=>discard);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(tabs.map(t=>t["aria-controls"]),["shop-settings","members","counseling","channels","ai-settings","line-settings","options"]);
  assert.equal(tabs[0]["aria-current"],"true");
  assert.match(get("#version-status").textContent,/接続中.*アプリ 0.5.0.*スキーマ 13/s);
  const input=get("#shop-settings input");
  input.value="架空店🌸";
  input.oninput();
  assert.equal(get("#shop-length").textContent,"4 / 50");
  let prevented=false;
  events.beforeunload({preventDefault(){prevented=true}});
  assert.ok(prevented);
  select("members");
  assert.equal(input.value,"架空店🌸");
  assert.equal(get("#shop-settings").hidden,false);
  discard=true;
  select("members");
  assert.equal(input.value,"架空店");
  assert.equal(get("#shop-settings").hidden,true);
  assert.equal(tabs[1]["aria-current"],"true");
  assert.equal(tabs.filter(t=>t["aria-current"]==="true").length,1);
  get("#staff-back").onclick();
  assert.equal(get("#staff-admin").hidden,true);
});

test("カウンセリング項目の並び替えと改名は保存まで送信せず、一部失敗後は未保存分だけ再試行",async()=>{
  const calls=[];
  const {get,select}=await settingsTab(()=>false,(path,options)=>{
    const data=JSON.parse(options.body);
    calls.push([path,data]);
    if (calls.length===2) return Response.json({error:"架空エラー"},{status:409});
    return Response.json({...data,id:Number(path.split("/").at(-1))});
  });
  select("counseling");
  const [heading,status,,,list]=get("#counseling").children;
  const [order,label,,check]=list.children[0].children;
  assert.equal(order.children[0].draggable,true);
  label.value="架空改名";label.oninput();
  check.children[0].checked=false;check.children[0].onchange();
  await order.children.at(-1).onclick();
  assert.equal(list.children[1].children[1].value,"架空改名");
  assert.equal(calls.length,0);
  await heading.children[1].onclick();
  assert.match(status.textContent,/一部/);
  assert.deepEqual(calls[0],["/api/v1/counseling-items/1",{sort_order:2,label:"架空改名",active:0}]);
  await heading.children[1].onclick();
  assert.equal(calls.length,3);
  assert.deepEqual(calls[1],calls[2]);
  assert.equal(status.textContent,"保存しました。");
});

test("来店経路は削除・追加を保存まで保留し、オプションは変更したスイッチだけ送信",async()=>{
  const calls=[];
  const {get,select}=await settingsTab(()=>true,(path,options)=>{
    const data=options.body ? JSON.parse(options.body) : {};
    calls.push([path,options.method,data]);
    return Response.json({...data,id:3,sort_order:3});
  });
  select("channels");
  const [heading,,,list,add]=get("#channels").children;
  await list.children[0].children.at(-1).onclick();
  add.children[0].value="架空紹介";
  await add.children[1].onclick();
  assert.equal(calls.length,0);
  await heading.children[1].onclick();
  assert.deepEqual(calls,[["/api/v1/channel-options/1","DELETE",{}],["/api/v1/channel-options","POST",{label:"架空紹介"}]]);
  select("options");
  const options=get("#options").children;
  const switches=options.slice(2,-1).map(label=>label.children[0]);
  assert.equal(switches.length,12);
  assert.ok(switches.every(input=>input.role==="switch"));
  switches[0].checked=false;
  await options[0].children[1].onclick();
  assert.deepEqual(calls.slice(2),[["/api/v1/feature-flags","PUT",{key:"lists",enabled:false}]]);
});

test("業務と分析・データは別グループで、空のグループ見出しを隠す",async()=>{
  const {get}=await menuTab("owner",{reports:true,csv:true,lists:true});
  assert.deepEqual(get("#features").children.map(b=>b.textContent),["リスト"]);
  assert.deepEqual(get("#analytics").children.map(b=>b.textContent),["集計","CSV"]);
  const staff=await menuTab("staff",{reports:true,csv:true});
  assert.equal(staff.get("#features").children.length,0);
  assert.equal(staff.get("#analytics").children.length,0);
  assert.match(readFileSync("public/style.css","utf8"),/#menu h2:has\(\+ :empty\)\s*\{ display: none/);
});

test("業務の先頭に今日の予約件数、仮予約の赤丸はメニューと予約項目の両方に表示",async()=>{
  const {get,context,pending}=await menuTab("staff",{reservations:true,drafts:true,tasks:true,lists:true});
  const entries=get("#features").children;
  assert.deepEqual(entries.map(b=>b.textContent),["予約　今日 3件","下書き","タスク","リスト"]);
  for (const value of [1,0]) {
    pending.reservations=value;
    await context.verify();
    for (const node of [entries[0],get("#menu-toggle")]) assert.equal(node.dataset.pending,String(!!value));
  }
});

test("LINE連携の設定に接続・未処理・今月の通数と無料枠の注意を表示する",async()=>{
  const {get,context,select}=await settingsTab(()=>true);
  context.fetch=async path=>{
    assert.equal(path,"/api/v1/line");
    return Response.json({connected:true,issued:true,pending:3,last_received:"2026-12-01 01:00:00",sent:175,unsent:5,
      bridge:[{job:"thanks",pending:2,state:"stopped",reported_at:"2026-12-01 01:00:00",stale:1}],
      mapping:{question:"key_1"},care:{},templates:{thanks:"架空のお礼",reminder:"架空の案内"}});
  };
  select("line-settings");
  await new Promise(resolve=>setImmediate(resolve));
  const strings=n=>[n.textContent,...n.children.flatMap(strings)];
  const text=strings(get("#line-settings")).join(" ");
  assert.equal(get("#error").textContent,"");
  assert.match(text,/LINEブリッジ.*予約　未報告.*お礼　未処理 2件.*送信停止・要照合.*報告が途絶えています.*自動再送はしません/s);
  assert.match(text,/接続中.*署名鍵を交換.*未処理の通知　3件.*今月の送信済み　175件.*承認済み未送信　5件.*無料枠（月200通）/s);
});

test("設定画面の共有用ログインURLとコピー操作を維持する",async()=>{
  const {get,context}=await settingsTab(()=>true);
  const html=readFileSync("public/index.html","utf8");
  assert.match(html,/共有用ログインURL[\s\S]*id="login-url" readonly[\s\S]*id="copy-login-url"/);
  let copied;
  context.navigator={clipboard:{writeText:value=>{copied=value;}}};
  await get("#copy-login-url").onclick();
  assert.equal(copied,"https://shop.invalid/");
});

test("顧客画面のLINE候補を自動表示し、追加・絞り込み・確認後の直接登録と解除ができる",async()=>{
  const {context}=await menuTab("staff",{customer_links:true,line:true,drafts:true});
  const calls=[],flags={customer_links:true,drafts:false,line:false};
  let saved=[],refreshes=0;
  let configured=true;
  const item={displayName:"架空の候補",id:"friend",lineAccountId:"shop",pictureUrl:"https://profile.line-scdn.net/example"};
  const work=context.workScreens({...context,featureFlags:flags,insightEntry(){},refresh:()=>{refreshes++;},api:async(path,method,data)=>{
    calls.push({path,data});
    if (path==="/line/search") {
      if (data.search==="該当なし") return {items:[]};
      if (data.offset===50) return {items:[{...item,displayName:"架空追加"}]};
      return {items:[item],nextOffset:50};
    }
    if (path==="/line/link") saved=[{id:5,source_system:"l-harness",line_display_name:item.displayName,line_picture_url:item.pictureUrl}];
    if (method==="DELETE") saved=[];
    return {items:saved,lineSearch:configured};
  }});
  const tree=n=>[n,...n.children.flatMap(tree)];
  const find=(box,text)=>tree(box).find(n=>n.textContent===text);
  const box=node(),label="LINEと紐付ける";
  await work.customerWork(box,1);
  assert.ok(!find(box,label));
  flags.line=true;
  configured=false;
  await work.customerWork(box,1);
  assert.ok(!find(box,label));
  configured=true;
  await work.customerWork(box,1);
  const modal=work.modal;
  modal.hasAttribute=k=>!!modal[k];
  modal.removeAttribute=k=>delete modal[k];
  context.confirm=()=>true;
  await find(box,label).onclick();
  assert.equal(calls.at(-1).data.search,"");
  await find(modal,"もっと見る").onclick();
  assert.ok(find(modal,"架空追加"));
  assert.ok(find(modal,item.displayName));
  const name=find(modal,"名前で絞り込む").children[0];
  name.value="該当なし";
  name.oninput();
  await find(modal,"絞り込む").onclick();
  assert.ok(find(modal,"紐付けできるLINE友だちがいません"));
  name.value="架空";
  name.oninput();
  await find(modal,"絞り込む").onclick();
  assert.equal(calls.at(-1).data.search,"架空");
  await find(modal,"選択").onclick();
  assert.ok(find(modal,"この人を紐付けますか？"));
  assert.ok(find(modal,item.displayName));
  assert.ok(tree(modal).some(n=>n.src===item.pictureUrl));
  assert.ok(!calls.some(call=>call.path==="/line/link"));
  await find(modal,"紐付ける").onclick();
  assert.equal(calls.at(-1).path,"/line/link");
  assert.equal(calls.at(-1).data.id,item.id);
  assert.equal(refreshes,1);
  const linked=node();
  flags.line=false;
  await work.customerWork(linked,1);
  assert.ok(find(linked,item.displayName));
  const icon=tree(linked).find(n=>n.src===item.pictureUrl);
  icon.onerror();
  assert.ok(icon.hidden);
  assert.ok(!find(linked,"紐付けを解除"));
  flags.line=true;
  linked.replaceChildren();
  await work.customerWork(linked,1);
  assert.ok(!find(linked,label));
  context.confirm=()=>false;
  await find(linked,"紐付けを解除").onclick();
  assert.equal(refreshes,1);
  context.confirm=()=>true;
  await find(linked,"紐付けを解除").onclick();
  assert.equal(calls.at(-1).path,"/customer_links/5");
  assert.equal(refreshes,2);
  assert.ok(!calls.some(call=>call.path==="/line/propose"));
});
