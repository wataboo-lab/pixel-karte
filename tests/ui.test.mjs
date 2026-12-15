import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

function node() {
  return {
    children:[],append(...items){this.children.push(...items)},
    replaceChildren(...items){this.children=items},
    reset(){this.cleared=true},close(){this.open=false},showModal(){this.open=true},
    setAttribute(){},dataset:{}
  };
}
function storage() {
  const values=new Map();
  return {getItem:key=>values.get(key) ?? null,
    setItem(key,value){values.set(key,String(value))},removeItem(key){values.delete(key)}};
}
async function tab(channels=[], sessionStorage=storage(), fetch, confirm=()=>false) {
  const nodes=new Map();
  function get(selector) {
    if (!nodes.has(selector)) nodes.set(selector,node());
    return nodes.get(selector);
  }
  const events={};
  const state={status:200};
  const context={
    window:{addEventListener(name,fn){events[name]=fn}},
    document:{body:node(),createElement:node,querySelector:get,querySelectorAll:()=>[],
      addEventListener(name,fn){events[name]=fn}},
    location:{assign(path){state.path=path}},
    sessionStorage,localStorage:storage(),crypto:{randomUUID:()=>"test-lock"},confirm,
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
      return Response.json(path.endsWith("/me") ? {id:1,role:"staff"} : {items:[]},{status:state.status});
    }
  };
  if (fetch) context.fetch=fetch;
  await runInNewContext(readFileSync("public/app.js","utf8"),context);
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
  a.get("#logout").onclick({preventDefault(){}});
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


test("再認証削除は離脱後も同じタブで確定確認し、確認前に削除しない",async()=>{
  const channels=[], saved=storage(), otherStorage=storage();
  const check={customer_id:1,version:1,affected:0,challenge:"fictional-check",local:false};
  const calls=[], confirmations=[];
  const fetch=async(path,options)=>{
    calls.push([path,options.method]);
    return Response.json(path.endsWith("/me") ? {id:1,role:"owner"} :
      path.endsWith("/delete-preview") ? check :
      path.endsWith("/customers/1") ? {id:1,name:"架空",version:1} :
      path.endsWith("/deletions") ? [] : {items:[]});
  };
  const a=await tab(channels,saved,fetch,()=>true);
  const b=await tab(channels,otherStorage);
  otherStorage.setItem("delete-check",JSON.stringify(check));
  await a.context.show(1);
  const actions=a.get("#detail").children[1].children;
  let release;
  const originalFetch=a.context.fetch;
  a.context.fetch=(path,options)=>path.endsWith("/me") ?
    new Promise(resolve=>{release=resolve}) : originalFetch(path,options);
  const verifying=a.context.verify();
  await actions.find(x=>x.textContent==="削除").onclick();
  release(Response.json({error:"expired"},{status:401}));
  await verifying;
  assert.equal(a.state.path,"/cdn-cgi/access/logout");
  a.events.pagehide();
  assert.equal(saved.getItem("delete-check"),JSON.stringify(check));
  assert.equal(otherStorage.getItem("delete-check"),null);
  for (const t of [a,b]) {
    assert.equal(t.context.document.body.children[0].href,"/");
    for (const id of ["#fields","#detail","#list"]) assert.equal(t.get(id).children.length,0);
  }
  await tab([],saved,fetch,message=>{confirmations.push(message);return false});
  assert.equal(confirmations.length,1);
  assert.match(confirmations[0],/架空.*削除/);
  assert.equal(saved.getItem("delete-check"),null);
  assert.ok(!calls.some(([,method])=>method==="DELETE"));
  saved.setItem("delete-check",JSON.stringify(check));
  const resumed=await tab([],saved,fetch,()=>true);
  assert.equal(calls.filter(([,method])=>method==="DELETE").length,1);
  assert.ok(calls.some(([path,method])=>path==="/api/v1/deletions/1/finish" && method==="POST"));
  assert.equal(resumed.get("#detail").children[0].textContent,"消去を確認しました。");
  assert.equal(saved.getItem("delete-check"),null);
});

test("通常の離脱・ログアウトと別タブ通知は再認証の保存値を消す",async()=>{
  for (const event of ["pagehide","logout","channel","storage"]) {
    const saved=storage(), channels=[], t=await tab(channels,saved);
    saved.setItem("delete-check","fictional-check");
    if (event!=="pagehide") t.context.logout(true);
    if (event==="pagehide") t.events.pagehide();
    if (event==="logout") t.get("#logout").onclick({preventDefault(){}});
    if (event==="channel") channels[0].onmessage();
    if (event==="storage") t.events.storage({key:"karte-lock"});
    t.events.pagehide();
    assert.equal(saved.getItem("delete-check"),null,event);
  }
});
