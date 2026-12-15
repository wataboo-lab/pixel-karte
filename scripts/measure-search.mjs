// Isolated workerd via Wrangler's Miniflare. No persistent bindings.
import { getPlatformProxy } from "wrangler";
import {readFileSync} from "node:fs";
const mf=await getPlatformProxy({persist:false});
try {
  const db=mf.env.DB;
  for (const name of ["0001_initial","0002_stage1","0003_fields"]) {
    const sql=readFileSync("migrations/"+name+".sql","utf8").replace(/^--.*$/gm,"");
    for (const statement of sql.split(/;\s*\n(?=CREATE|ALTER|INSERT|UPDATE|$)/).map(x=>x.trim()).filter(Boolean))
      await db.prepare(statement).run();
  }
  await db.prepare(`WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<10000)
    INSERT INTO customers(name,kana,phone,email,address,memo)
    SELECT '架空',CASE WHEN n<11 THEN 'カナ' ELSE 'テスト' END||n,'','','','' FROM nums`).run();
  for (const suffix of ["WHERE instr(kana,'カナ') ORDER BY id DESC","WHERE kana>='カナ' AND kana<'カニ' ORDER BY kana,id"]) {
    const {results,meta}=await db.prepare("SELECT id,name,kana,phone FROM visible_customers "+suffix+" LIMIT 21").all();
    console.log({suffix,hits:results.length,rows_read:meta.rows_read});
  }
} finally { await mf.dispose(); }
