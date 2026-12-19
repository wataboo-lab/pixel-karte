// Reserved namespace for account-scoped L Harness identifiers.
export function lineId(account:unknown,id:unknown) {
  const valid=(s:unknown)=>typeof s==="string" && /^[A-Za-z0-9_-]{1,96}$/.test(s);
  if (!valid(account) || !valid(id)) throw new Error("Invalid LINE identifier");
  return "lh:"+account+":"+id;
}

export function candidates(rows:unknown,account?:string) {
  if (!Array.isArray(rows)) throw new Error("Invalid list");
  return rows.filter(r=>r && (!account || r.lineAccountId===account) &&
    typeof r.displayName==="string" && r.displayName.trim() && r.displayName.length<=120)
    .slice(0,20).map(({id,lineAccountId,displayName,pictureUrl})=>{
      lineId(lineAccountId,id);
      const icon=typeof pictureUrl==="string" && /^https:\/\/(?:profile|obs)\.line-scdn\.net\//i.test(pictureUrl);
      return {id,lineAccountId,displayName,pictureUrl:icon?pictureUrl:null};
    });
}
