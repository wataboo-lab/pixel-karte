import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import worker from '../src/index.ts';
import {encodeCsv,parseCsv,customerColumns} from '../src/routes/csv.ts';
const migrations=readdirSync('migrations').sort().map(f=>readFileSync('migrations/'+f,'utf8'));
function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(migrations.join('\n')+readFileSync('tests/staff.sql','utf8'));
  const DB={prepare(q){const s=db.prepare(q);return {bind:(...a)=>({first:()=>s.get(...a),all:()=>({results:s.all(...a)}),run:()=>s.run(...a)})};},
    batch(statements){db.exec('BEGIN');try{const r=statements.map(s=>s.all());db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
  const raw=(path,method='GET',data,user='owner')=>worker.fetch(new Request('http://localhost/api/v1'+path,{method,headers:{Origin:'http://localhost','X-Karte':'1','Content-Type':'application/json'},body:JSON.stringify(data)}),{DB,DEV_USER_EMAIL:user && user+'@example.test'});
  const call=async(path,method='GET',data,status=200,user='owner')=>{const r=await raw(path,method,data,user);const result=await r.json();assert.equal(r.status,status,JSON.stringify(result));return result;};
  const create=()=>call('/customers','POST',{name:'架空テスト',ng_note:'架空NG',preference:'架空好み',feature:'架空特徴'},201);
  const visit=(data={},id=1)=>call('/customers/'+id+'/visits','POST',{visited_at:'2026-12-01T00:00:00Z',...data},201);
  return {db,DB,raw,call,create,visit};
}
test('0009は既存テーブルを再作成せず8以前の顧客・来店を保持する',()=>{
  const db=new DatabaseSync(':memory:');try {
    db.exec(migrations.slice(0,8).join('\n')+readFileSync('tests/staff.sql','utf8'));
    db.exec("INSERT INTO customers(name,kana,phone,email,address,memo) VALUES('架空','','','','',''); INSERT INTO visits(customer_id,visited_at,course,memo) VALUES(1,'2026-01-01T00:00:00Z','旧','');");
    const roots=db.prepare("SELECT name,rootpage FROM sqlite_schema WHERE type='table'").all();
    db.exec(migrations[8]);
    for(const r of roots) assert.equal(db.prepare('SELECT rootpage FROM sqlite_schema WHERE name=?').get(r.name).rootpage,r.rootpage);
    assert.equal(db.prepare('SELECT name,ng_note FROM customers').get().name,'架空');
    assert.equal(db.prepare('SELECT counseling_values,staff_id,nomination FROM visits').get().counseling_values,'{}');
    assert.equal(db.prepare('SELECT count(*) n FROM counseling_items').get().n,4);
    assert.equal(db.prepare('SELECT sum(enabled) n FROM feature_flags').get().n,4);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally {db.close();}
});
test('顧客固定情報・次回提案の最新非空値・担当初期値・任意項目・過去値保持',async t=>{
  const {call,create,visit}=fixture(t);await create();
  const old=await visit({counseling_values:{next_proposal:'架空次回',concern:'過去値'}});
  assert.equal(old.staff_id,1);
  await visit({visited_at:'2026-12-02T00:00:00Z',counseling_values:{next_proposal:''}},1);
  let c=await call('/customers/1');assert.equal(c.proposal.next_proposal,'架空次回');assert.equal(c.visit_count,2);
  for(const key of ['ng_note','preference','feature']) assert.ok(c[key]);
  const list=await call('/customers');assert.equal(list.items[0].visit_count,2);
  const items=(await call('/counseling-items')).items;
  await call('/counseling-items/'+items[0].id,'PUT',{label:'改名した悩み',active:0});
  const edited=await call('/customers/1/visits/'+old.id,'PUT',{...old,counseling_values:{},memo:'編集'});
  assert.equal(edited.counseling_values.concern,'過去値');
  await call('/customers/1/visits/'+old.id,'PUT',{...edited,counseling_values:{concern:'変更'}},400);
  await visit({staff_id:null,nomination:'フリー',channel:'Instagram'});
  await call('/customers/1/visits','POST',{visited_at:'2026-01-01T00:00:00Z',counseling_values:{unknown:'x'}},400);
  await call('/customers/1/visits','POST',{visited_at:'2026-01-01T00:00:00Z',counseling_values:{request:'x'.repeat(2001)}},400);
  await call('/customers/1/visits','POST',{visited_at:'2026-01-01T00:00:00Z',staff_id:999},400);
  c=await call('/customers/1','PUT',{name:c.name,version:c.version});assert.equal(c.ng_note,'架空NG');
});
test('項目の追加・不変キー・改名・並び替え・重複禁止・10項目上限・監査・経路共有',async t=>{
  const {db,call}=fixture(t);
  const item=await call('/counseling-items','POST',{label:'架空追加'});assert.match(item.key,/^item_\d+$/);
  const renamed=await call('/counseling-items/'+item.id,'PUT',{label:'改名',sort_order:-1});assert.equal(renamed.key,item.key);
  assert.equal((await call('/counseling-items')).items[0].key,item.key);
  await call('/counseling-items/'+item.id,'PUT',{key:'other',label:'変更'},400);
  await call('/counseling-items','POST',{label:'改名'},409);
  for(let i=0;i<5;i++) await call('/counseling-items','POST',{label:'架空'+i});
  await call('/counseling-items','POST',{label:'上限超え'},409);
  await call('/counseling-items/'+item.id,'DELETE');
  await call('/counseling-items','POST',{label:'入れ替え'});
  await call('/counseling-items/'+item.id,'PUT',{active:1},409);
  assert.ok(db.prepare("SELECT count(*) n FROM audit_events WHERE target_type='counseling_items' AND result='ok'").get().n>=9);
  const channel=await call('/channel-options','POST',{label:'架空経路'},200,'owner');
  await call('/channel-options/'+channel.id,'DELETE',undefined,200,'owner');
});
test('JSTの休眠・誕生月・平均間隔、来店0回・削除待ち除外',async t=>{
  const {db,call,create,visit}=fixture(t);await create();
  const today=new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'});
  const date=days=>new Date(Date.parse(today+'T00:00:00Z')-days*86400000-9*3600000).toISOString();
  db.prepare('UPDATE customers SET birth_date=?').run('2000-'+today.slice(5,7)+'-01');
  await visit({visited_at:date(130)});await visit({visited_at:date(110)});await visit({visited_at:date(90)});
  const c=await create();db.prepare('UPDATE customers SET birth_date=? WHERE id=?').run('2000-'+today.slice(5,7)+'-02',c.id);
  let r=await call('/lists');assert.deepEqual(r.dormant.map(c=>c.id),[1]);assert.deepEqual(r.overdue.map(c=>c.id),[1]);assert.equal(r.birthday.length,2);
  assert.equal(r.dormant[0].average_interval,20);
  assert.equal((await call('/lists?days=91')).dormant.length,0);
  assert.equal((await call('/lists?days=0','GET',undefined,400)).error,'ご無沙汰日数が不正です。');
  db.exec('INSERT INTO deletion_jobs(actor_id,customer_id,affected) VALUES(1,1,3)');
  r=await call('/lists');assert.equal(r.dormant.length,0);assert.deepEqual(r.birthday.map(c=>c.id),[2]);
});
test('JST月境界の売上、nullと0円、コース件数、担当未設定と削除済み、削除待ち除外',async t=>{
  const {db,call,create,visit}=fixture(t);await create();
  await visit({visited_at:'2026-11-30T15:00:00Z',courses:['A','B'],course_price:1000,retail_price:0,staff_id:2});
  await visit({visited_at:'2026-12-31T14:59:59Z',courses:['A'],course_price:700,retail_price:null,staff_id:null});
  await visit({visited_at:'2026-12-31T15:00:00Z',course_price:9999,retail_price:0});
  db.exec("UPDATE staff SET email='deleted:' || id,display_name='削除済み',active=0 WHERE id=2");
  const r=await call('/reports?month=2026-12');assert.equal(r.monthly.visits,1);assert.equal(r.monthly.total,1000);assert.equal(r.monthly.missing_amount,1);assert.equal(r.daily['2026-12-01'].total,1000);assert.equal(r.staff.unset.visits,0);assert.equal(r.staff.unset.missing_amount,1);assert.equal(r.staff.deleted.visits,1);assert.deepEqual(r.courses,{A:2,B:1});
  const roster=await call('/visit-staff');assert.equal(roster.items.find(s=>s.id===2).display_name,'（削除済みスタッフ）');
  db.exec('INSERT INTO deletion_jobs(actor_id,customer_id,visit_id,affected) VALUES(1,1,1,1)');assert.equal((await call('/reports?month=2026-12')).monthly.visits,0);
  db.exec('INSERT INTO deletion_jobs(actor_id,customer_id,affected) VALUES(1,1,3)');assert.equal((await call('/reports?month=2026-12')).monthly.visits,0);
});
test('CSV往復は新項目・引用符・改行・数式対策を保持し、確認・空欄保持・警告・部分成功を検証',async t=>{
  const {db,call,raw,create,visit}=fixture(t);const c=await create();
  await call('/customers/1','PUT',{...c,phone:'+81000000000',legacy_code:'OLD',allergy:'has',allergy_note:'架空成分',memo:"'=架空\n\"引用\"",ng_note:'=架空NG'});
  await visit({counseling_values:{concern:'架空悩み',next_proposal:'架空次回'}});
  const response=await raw('/csv/customers');assert.equal(response.status,200);assert.match(response.headers.get('content-disposition'),/attachment/);
  const bytes=new Uint8Array(await response.clone().arrayBuffer());assert.deepEqual([...bytes.slice(0,3)],[239,187,191]);
  const csv=await response.text();assert.match(csv,/'=架空NG/);assert.match(csv,/'\+810/);
  const preview=await call('/csv/customers/preview','POST',{csv});assert.equal(preview.update,1);assert.equal(preview.create,0);
  await call('/csv/customers/import','POST',{csv,mode:'all'},409);
  assert.equal((await call('/csv/customers/import','POST',{csv,hash:preview.hash,mode:'all'})).imported,1);
  const saved=await call('/customers/1');assert.equal(saved.memo,"'=架空\n\"引用\"");assert.equal(saved.ng_note,'=架空NG');assert.equal(saved.phone,'+81000000000');assert.equal(saved.allergy_note,'架空成分');
  const visits=await (await raw('/csv/visits')).text();assert.match(visits,/counseling:next_proposal/);assert.match(visits,/架空次回/);
  const incoming=encodeCsv(customerColumns,[{id:1,name:'別の架空名',phone:'999',ng_note:''},{name:'架空新規',legacy_code:'OLD2'},{name:'',legacy_code:'OLD3'}]);
  const p=await call('/csv/customers/preview','POST',{csv:incoming});assert.equal(p.total,3);assert.ok(p.rows[0].warnings.length);assert.ok(p.rows[2].error);
  assert.equal((await call('/csv/customers/import','POST',{csv:incoming,hash:p.hash,mode:'all'})).imported,0);
  const result=await call('/csv/customers/import','POST',{csv:incoming,hash:p.hash,mode:'partial'});assert.equal(result.imported,2);assert.equal(result.errors[0].row,4);
  assert.equal((await call('/customers/1')).ng_note,'=架空NG');
  const duplicates=encodeCsv(customerColumns,[{id:1,name:'架空'},{id:1,name:'架空'},{name:'架空',phone:'777'},{name:'架空',phone:'777'}]);
  const d=await call('/csv/customers/preview','POST',{csv:duplicates});assert.ok(d.rows[1].warnings.length);assert.ok(d.rows[1].error);assert.ok(d.rows[3].warnings.length);
  assert.ok(db.prepare("SELECT count(*) n FROM audit_events WHERE action='export'").get().n>=2);
  await call('/csv/visits/import','POST',{csv},405);
  const big=encodeCsv(customerColumns,Array.from({length:5001},()=>({name:'架空'})));await call('/csv/customers/preview','POST',{csv:big},400);
  assert.throws(()=>parseCsv('"a"x'),e=>e instanceof Response);
});
test('CSV照合順は番号→旧コード→電話、削除待ち・確定削除番号拒否と確認後の競合検出',async t=>{
  const {db,call,create}=fixture(t);await create();await create();
  db.exec("UPDATE customers SET legacy_code='OLD',phone='111' WHERE id=1;UPDATE customers SET phone='222' WHERE id=2;");
  const csv=encodeCsv(customerColumns,[{legacy_code:'OLD',phone:'222',name:'架空更新'}]);
  const p=await call('/csv/customers/preview','POST',{csv});assert.equal(p.rows[0].id,1);
  db.exec('UPDATE customers SET version=version+1 WHERE id=1');
  await call('/csv/customers/import','POST',{csv,hash:p.hash,mode:'all'},409);
  db.exec('INSERT INTO deletion_jobs(actor_id,customer_id,affected) VALUES(1,1,0)');
  const hidden=await call('/csv/customers/preview','POST',{csv});assert.match(hidden.rows[0].error,/削除/);
  db.exec('DELETE FROM customers WHERE id=1');
  const deleted=await call('/csv/customers/preview','POST',{csv:encodeCsv(customerColumns,[{id:1,name:'架空'}])});assert.match(deleted.rows[0].error,/削除/);
});
test('写真比較は同じ顧客の2枚だけ、注釈を返し削除待ちを除外する',async t=>{
  const {db,call,create,visit}=fixture(t);await create();await create();await visit();await visit({},2);
  db.exec(`INSERT INTO images(object_key,kind,visit_id,bytes,width,height,state) VALUES('p1','photo',1,1,100,100,'active'),('p2','photo',1,1,100,100,'active'),('p3','photo',2,1,100,100,'active');
    INSERT INTO images(object_key,kind,visit_id,photo_id,bytes,width,height,state) VALUES('a1','annotation',1,1,1,100,100,'active');`);
  const r=await call('/photo-compare?left=1&right=2');assert.equal(r.photos.length,2);assert.equal(r.photos[0].layer.id,4);
  await call('/photo-compare?left=1&right=3','GET',undefined,400);await call('/photo-compare?left=1&right=1','GET',undefined,400);
  db.exec('INSERT INTO deletion_jobs(actor_id,customer_id,visit_id,affected) VALUES(1,1,1,1)');await call('/photo-compare?left=1&right=2','GET',undefined,404);
});
test('スタッフ権限と未認証拒否、オプションオフで各API拒否・再オンでデータ保持・監査',async t=>{
  const {db,call,create}=fixture(t);await create();
  for(const [path,method,data] of [['/reports','GET'],['/csv/customers','GET'],['/csv/visits','GET'],['/csv/customers/preview','POST',{csv:''}],['/csv/customers/import','POST',{}],['/counseling-items','POST',{label:'禁止'}],['/counseling-items/1','PUT',{label:'禁止'}],['/counseling-items/1','DELETE'],['/feature-flags','PUT',{key:'lists',enabled:false}]]) {
    await call(path,method,data,403,'staff');await call(path,method,data,401,'');
  }
  for(const [key,paths] of [['lists',['/lists']],['reports',['/reports']],['csv',['/csv/customers','/csv/visits','/csv/customers/preview','/csv/customers/import']],['photo_compare',['/photo-compare?left=1&right=2']]]) {
    await call('/feature-flags','PUT',{key,enabled:false});
    for(const path of paths) await call(path,path.endsWith('preview')||path.endsWith('import') ? 'POST':'GET',path.endsWith('preview')||path.endsWith('import') ? {}:undefined,403);
    await call('/feature-flags','PUT',{key,enabled:true});
  }
  assert.equal((await call('/customers/1')).ng_note,'架空NG');
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE target_type='feature_flags' AND result='ok'").get().n,8);
  assert.equal((await call('/counseling-items','GET',undefined,200,'owner')).items.length,4);
});
test('バックアップ復元で新項目・項目マスター・経路・フラグを保持し後発削除を再適用、旧8も移行可能',t=>{
  const dir=mkdtempSync('/var/tmp/pixel-0b-recovery-');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=n=>dir+'/'+n;writeFileSync(path('key'),randomBytes(32),{mode:0o600});
  const run=(mode,...args)=>JSON.parse(execFileSync(process.execPath,['scripts/recovery.mjs',mode,path('key'),...args]));
  const base=migrations.join('\n')+readFileSync('tests/staff.sql','utf8')+`
    UPDATE store_identity SET id='fictional-store';
    INSERT INTO customers(name,kana,phone,email,address,memo,ng_note,preference,feature) VALUES('架空保持','','','','','','NG','好み','特徴'),('架空削除','','','','','','消す','','');
    INSERT INTO visits(customer_id,visited_at,course,memo,counseling_values,staff_id,nomination,channel) VALUES(1,'2026-12-01T00:00:00Z','','','{"next_proposal":"次回","concern":"悩み"}',2,'指名','架空経路'),(2,'2026-12-01T00:00:00Z','','','{"request":"消す"}',NULL,'','');
    UPDATE counseling_items SET label='改名済み',active=0 WHERE key='concern';
    INSERT INTO channel_options(label,sort_order) VALUES('架空経路',42);UPDATE feature_flags SET enabled=0 WHERE key='csv';`;
  writeFileSync(path('old.sql'),base);run('backup',path('old.sql'),path('old.log'),path('old.enc'));
  writeFileSync(path('new.sql'),base+'INSERT INTO deletion_jobs(actor_id,customer_id,affected) VALUES(1,2,1);');
  const latest=run('backup',path('new.sql'),path('new.log'),path('new.enc'));
  run('restore',path('old.enc'),path('new.log'),path('out'),latest.journal);
  const db=new DatabaseSync(path('out'));t.after(()=>db.close());
  assert.equal(db.prepare('SELECT count(*) n FROM customers').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM visits').get().n,1);
  const c=db.prepare('SELECT * FROM customers').get();assert.equal(c.ng_note,'NG');assert.equal(c.preference,'好み');assert.equal(c.feature,'特徴');
  const v=db.prepare('SELECT * FROM visits').get();assert.deepEqual(JSON.parse(v.counseling_values),{next_proposal:'次回',concern:'悩み'});assert.equal(v.staff_id,2);assert.equal(v.nomination,'指名');assert.equal(v.channel,'架空経路');
  assert.equal(db.prepare("SELECT label,active FROM counseling_items WHERE key='concern'").get().label,'改名済み');assert.equal(db.prepare("SELECT enabled FROM feature_flags WHERE key='csv'").get().enabled,0);assert.equal(db.prepare("SELECT sort_order FROM channel_options WHERE label='架空経路'").get().sort_order,42);
  writeFileSync(path('v8.sql'),migrations.slice(0,8).join('\n')+readFileSync('tests/staff.sql','utf8')+"UPDATE store_identity SET id='fictional-v8';");
  const old=run('backup',path('v8.sql'),path('v8.log'),path('v8.enc'));run('restore',path('v8.enc'),path('v8.log'),path('out8'),old.journal);
  const db8=new DatabaseSync(path('out8'));try{db8.exec(migrations[8]);assert.equal(db8.prepare('SELECT count(*) n FROM counseling_items').get().n,4);assert.equal(db8.prepare('SELECT sum(enabled) n FROM feature_flags').get().n,4);}finally{db8.close();}
});
function domNode(tag='div') {
  const n={tag,children:[],value:'',isConnected:true,dataset:{},style:{setProperty(){}},classList:{add(){},toggle(){}},
    append(...items){for(const i of items) {i.parent=this;this.children.push(i);}},prepend(...items){this.children.unshift(...items);},replaceChildren(...items){this.children=[];this.append(...items);},
    setAttribute(k,v){this[k]=v;},showModal(){this.open=true;},close(){this.open=false;},reset(){},after(){},remove(){this.isConnected=false;},querySelector(){return null;}};
  return n;
}
function descendants(n) {return [n,...n.children.flatMap(descendants)];}
async function uiFixture(t, user='staff') {
  const f=fixture(t), nodes=new Map();let saved;
  const get=k=>{if(!nodes.has(k)) nodes.set(k,domNode());return nodes.get(k);};
  const context={document:{body:domNode(),querySelector:get,querySelectorAll:()=>[],createElement:domNode,addEventListener(){}},window:{scrollTo(){},addEventListener(){}},setInterval(){},location:{origin:'http://localhost',reload(){}},matchMedia:()=>({matches:false}),confirm:()=>true,
    FormData:class {constructor(){return descendants(get('#fields')).filter(n=>n.name).map(n=>[n.name,String(n.value)]);}},
    async fetch(path,options={}) {
      if (path==='/api/v1/me') return Response.json({id:1,role:'staff',shop_name:'架空店'});
      const data=options.body ? JSON.parse(options.body):undefined;
      if (path.includes('/visits') && options.method==='POST') saved=data;
      return f.raw(path.slice('/api/v1'.length),options.method??'GET',data,user);
    }};
  const vm=await import('node:vm');const sandbox=vm.createContext(context);vm.runInContext(readFileSync('public/app.js','utf8'),sandbox);
  for(let i=0;i<10;i++) await new Promise(resolve=>setImmediate(resolve));
  return {...f,get,context,sandbox,saved:()=>saved,flush:async()=>{for(let i=0;i<10;i++) await new Promise(resolve=>setImmediate(resolve));}};
}
test('画面: 前回コピーは料金・コース・物販・メモのみ→通常登録、当日・担当・カウンセリング等は初期値',async t=>{
  const u=await uiFixture(t);await u.create();
  await u.visit({visited_at:'2025-01-01T00:00:00Z',courses:['架空コース'],retail_items:['架空商品'],course_price:0,retail_price:100,memo:'前回架空メモ',staff_id:2,nomination:'指名',channel:'Instagram',counseling_values:{concern:'コピー不可',next_proposal:'前回提案'}});
  u.context.edit({},1);await u.flush();
  const fields=()=>descendants(u.get('#fields'));const input=name=>fields().find(n=>n.name===name);
  const copy=fields().find(n=>n.textContent==='前回をコピー');assert.ok(copy);await copy.onclick();
  assert.equal(input('courses').value,'架空コース');assert.equal(input('retail_items').value,'架空商品');assert.equal(String(input('course_price').value),'0');assert.equal(input('memo').value,'前回架空メモ');
  assert.equal(input('staff_id').value,1);assert.equal(input('channel').value,'');assert.equal(input('nomination').value,'');assert.equal(input('cv_concern').value,'');assert.equal(input('cv_next_proposal').value,'');
  assert.equal(input('visited_at').value.slice(0,10),new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo'}).format(new Date()));
  await u.get('#editor').onsubmit();assert.equal(u.saved().memo,'前回架空メモ');assert.equal(u.saved().staff_id,1);
  const history=await u.call('/customers/1/visits');assert.equal(history.items.length,2);assert.equal(history.items[0].counseling_values.concern,'');
  await u.create();u.context.edit({},2);await u.flush();assert.equal(fields().some(n=>n.textContent==='前回をコピー'),false);
});
test('画面: NG・好み・特徴・非空の次回提案、改名・無効化後の過去値と来店回数を表示',async t=>{
  const u=await uiFixture(t);await u.create();await u.visit({counseling_values:{concern:'架空の過去値',next_proposal:'架空の次回提案'}});await u.visit({visited_at:'2026-12-02T00:00:00Z'});
  await u.call('/counseling-items/1','PUT',{label:'改名した項目',active:0});
  const vm=await import('node:vm');vm.runInContext('counselingItems='+JSON.stringify((await u.call('/counseling-items')).items),u.sandbox);
  await u.context.show(1);
  const text=descendants(u.get('#detail')).map(n=>n.textContent).join('\n');
  for(const word of ['架空NG','架空好み','架空特徴','架空の次回提案','改名した項目　架空の過去値','来店 2回']) assert.ok(text.includes(word),word);
  u.context.edit({},1);assert.equal(descendants(u.get('#fields')).some(n=>n.name==='cv_concern'),false);
});
test('画面: 写真2枚を選ぶと認証APIを経由し、左右の写真に注釈を重ねる',async()=>{
  const body=domNode(), calls=[];
  const el=(tag,text='',cls='')=>{const n=domNode(tag);n.textContent=text;n.className=cls;return n;};
  const context={document:{body,querySelector:()=>domNode()},Image:class {},Blob,createImageBitmap(){}};
  runInNewContext(readFileSync('public/images.js','utf8').replace('export function imageTools','function imageTools'),context);
  const row=(...children)=>{const n=el('div');n.append(...children);return n;};
  const button=(label,fn)=>{const n=el('button',label);n.onclick=fn;return n;};
  const tools=context.imageTools({el,row,button,run:f=>f,owner:false,format:s=>s,api:async path=>{calls.push(path);return {photos:[{id:1,visited_at:'架空日1',layer:{id:3}},{id:2,visited_at:'架空日2',layer:null}]};}});
  const choose=tools.comparison();await choose({id:1},'架空日1');assert.equal(calls.length,0);await choose({id:2},'架空日2');
  assert.deepEqual(calls,['/photo-compare?left=1&right=2']);
  const grid=descendants(tools.modal).find(n=>n.className==='photo-comparison');assert.equal(grid.children.length,2);
  const images=descendants(grid).filter(n=>n.tag==='img');assert.deepEqual(images.map(n=>n.src),['/api/v1/images/1','/api/v1/images/3','/api/v1/images/2']);
});
test('CSV上限の5,000行を確認→一括取り込みし、行ごとの監査を保持する',async t=>{
  const {db,call}=fixture(t);
  const csv=encodeCsv(customerColumns,Array.from({length:5000},(_,i)=>({name:'架空'+i,legacy_code:'F'+i})));
  const p=await call('/csv/customers/preview','POST',{csv});assert.equal(p.create,5000);
  const result=await call('/csv/customers/import','POST',{csv,hash:p.hash,mode:'all'});assert.equal(result.imported,5000);
  assert.equal(db.prepare('SELECT count(*) n FROM customers').get().n,5000);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE action='import'").get().n,5000);
  assert.equal(db.prepare("SELECT name FROM customers WHERE legacy_code='F4999'").get().name,'架空4999');
});
test('CSV確定直前の競合では新規・更新と監査をまとめてロールバックする',async t=>{
  const {db,DB,call,create}=fixture(t);await create();
  const csv=encodeCsv(customerColumns,[{id:1,name:'更新後架空'},{name:'新規架空'}]);
  const p=await call('/csv/customers/preview','POST',{csv});
  const batch=DB.batch;
  DB.batch=statements=>{db.exec('UPDATE customers SET version=version+1 WHERE id=1');return batch(statements);};
  await call('/csv/customers/import','POST',{csv,hash:p.hash,mode:'all'},409);
  assert.equal(db.prepare('SELECT count(*) n FROM customers').get().n,1);
  assert.equal(db.prepare('SELECT name FROM customers').get().name,'架空テスト');
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE action='import'").get().n,0);
});

for (const deleted of [false,true]) {
  const label=deleted ? '削除済み' : '無効化';
  const disable=db=>db.exec(deleted
    ? "UPDATE staff SET email='deleted:' || id,display_name='削除済み',active=0 WHERE id=2"
    : 'UPDATE staff SET active=0 WHERE id=2');
  test(`担当API: ${label}スタッフの新規割当を拒否し、既存担当の保持・解除・変更を許可`,async t=>{
    const {db,call,create,visit}=fixture(t);await create();
    const old=await visit({staff_id:2});const other=await visit({staff_id:1});
    disable(db);
    const staff=(await call('/visit-staff')).items.find(s=>s.id===2);
    assert.equal(staff.selectable,0);
    if (deleted) assert.equal(staff.display_name,'（削除済みスタッフ）');
    const path='/customers/1/visits/';
    await call('/customers/1/visits','POST',{visited_at:old.visited_at,staff_id:2},400);
    await call(path+other.id,'PUT',{...other,staff_id:2},400);
    const kept=await call(path+old.id,'PUT',{...old,memo:'架空編集'});
    assert.equal(kept.staff_id,2);assert.equal(kept.memo,'架空編集');
    const omitted=await call(path+old.id,'PUT',{visited_at:old.visited_at,version:kept.version,memo:'架空省略'});
    assert.equal(omitted.staff_id,2);
    const cleared=await call(path+old.id,'PUT',{...omitted,staff_id:null});
    assert.equal(cleared.staff_id,null);
    await call(path+old.id,'PUT',{...cleared,staff_id:2},400);
    assert.equal((await call(path+old.id,'PUT',{...cleared,staff_id:1})).staff_id,1);
    assert.equal((await visit({staff_id:1})).staff_id,1);
  });
  test(`画面: ${label}スタッフは候補に出さず過去担当の表示と編集保存を保持`,async t=>{
    const u=await uiFixture(t,'owner');await u.create();const old=await u.visit({staff_id:2});
    disable(u.db);
    const roster=(await u.call('/visit-staff')).items;
    const name=roster.find(s=>s.id===2).display_name;
    (await import('node:vm')).runInContext('visitStaff='+JSON.stringify(roster),u.sandbox);
    await u.context.show(1);
    assert.ok(descendants(u.get('#detail')).some(n=>n.textContent?.includes('担当　'+name)));
    const input=()=>descendants(u.get('#fields')).find(n=>n.name==='staff_id');
    u.context.edit({},1);
    assert.deepEqual(input().children.map(n=>String(n.value)),['1','']);
    u.context.edit(old,1);
    assert.equal(String(input().value),'2');
    const current=input().children.find(n=>n.value==='2');
    assert.equal(current.textContent,name);assert.equal(current.hidden,true);
    assert.ok(!current.disabled); // An enabled hidden option remains part of FormData.
    assert.ok(input().children.filter(n=>!n.hidden).every(n=>String(n.value)!=='2'));
    descendants(u.get('#fields')).find(n=>n.name==='memo').value='架空画面編集';
    await u.get('#editor').onsubmit();
    const saved=(await u.call('/customers/1/visits')).items.find(v=>v.id===old.id);
    assert.equal(saved.staff_id,2);assert.equal(saved.memo,'架空画面編集');
  });
}

test('経路: オーナー限定の追加・削除・並び替え、全員の読取と監査',async t=>{
  const {db,call}=fixture(t);
  const initial=(await call('/channel-options','GET',undefined,200,'staff')).items;
  assert.deepEqual(initial.map(i=>i.label),['紹介','Instagram','LINE','Google','ホットペッパー','その他']);
  await call('/channel-options','POST',{label:'架空拒否'},403,'staff');
  await call('/channel-options/1','DELETE',undefined,403,'staff');
  await call('/channel-options/1','PUT',{sort_order:99},403,'staff');
  assert.equal((await call('/channel-options')).items.length,6);
  const added=await call('/channel-options','POST',{label:'架空追加経路'});
  assert.equal((await call('/channel-options')).items.at(-1).id,added.id);
  await call('/channel-options/'+added.id,'PUT',{sort_order:0});
  assert.equal((await call('/channel-options')).items[0].id,added.id);
  await call('/channel-options/'+added.id,'PUT',{sort_order:1.5},400);
  await call('/channel-options/'+added.id,'PUT',{move:'down'});
  assert.equal((await call('/channel-options')).items[1].id,added.id);
  await call('/channel-options/'+added.id,'DELETE');
  const audit=db.prepare("SELECT action,result FROM audit_events WHERE target_type='channel_options' AND result='ok' ORDER BY id").all();
  assert.deepEqual(audit.map(a=>a.action),['create','update','update','delete']);
});
test('経路: 候補外の新規値は拒否、既存値・省略・空・候補への変更は許可',async t=>{
  const {db,call,create,visit}=fixture(t);await create();
  await call('/customers/1/visits','POST',{visited_at:'2026-12-01T00:00:00Z',channel:'架空旧経路'},400);
  const v=await visit({channel:'Instagram'});
  db.prepare('UPDATE visits SET channel=? WHERE id=?').run('架空旧経路',v.id);
  const path='/customers/1/visits/'+v.id;
  let old=await call(path);
  old=await call(path,'PUT',{...old,memo:'架空変更'});assert.equal(old.channel,'架空旧経路');
  const {channel,...omitted}=old;
  old=await call(path,'PUT',omitted);assert.equal(old.channel,'架空旧経路');
  await call(path,'PUT',{...old,channel:'別の架空経路'},400);
  old=await call(path,'PUT',{...old,channel:'LINE'});assert.equal(old.channel,'LINE');
  old=await call(path,'PUT',{...old,channel:''});assert.equal(old.channel,'');
});
test('0010は候補の順序・既存値を保持し列だけを追加する',()=>{
  const db=new DatabaseSync(':memory:');try {
    db.exec(migrations.slice(0,9).join('\n'));
    const before=db.prepare('SELECT * FROM channel_options ORDER BY id').all();
    const root=db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='channel_options'").get().rootpage;
    db.exec(migrations[9]);
    assert.equal(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='channel_options'").get().rootpage,root);
    assert.deepEqual(db.prepare('SELECT id,label FROM channel_options ORDER BY sort_order,id').all(),before);
  }finally{db.close();}
});
test('画面: 経路は隠し値と選択チップ、再タップ解除・未設定・過去値保持',async t=>{
  const u=await uiFixture(t);
  u.context.edit({id:99,channel:'架空旧経路',visited_at:'2026-12-01T00:00:00Z'},1);
  await u.flush();
  const input=descendants(u.get('#fields')).find(n=>n.name==='channel');assert.equal(input.type,'hidden');assert.equal(input.value,'架空旧経路');
  const choices=u.context.channelChoices(input,[{label:'LINE'},{label:'紹介'}],'架空旧経路');
  assert.deepEqual(choices.children.map(n=>n.textContent),['未設定','LINE','紹介','現在値：架空旧経路']);
  assert.equal(choices.children[3]['aria-pressed'],'true');
  await choices.children[1].onclick();assert.equal(input.value,'LINE');assert.equal(choices.children[1]['aria-pressed'],'true');
  await choices.children[1].onclick();assert.equal(input.value,'');assert.equal(choices.children[0]['aria-pressed'],'true');
  await choices.children[2].onclick();await choices.children[0].onclick();assert.equal(input.value,'');
});
