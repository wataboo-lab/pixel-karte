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
async function tab(channels=[]) {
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
