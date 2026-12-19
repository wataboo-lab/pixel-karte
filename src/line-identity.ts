// Reserved namespace for account-scoped L Harness identifiers.
export function lineId(account:unknown,id:unknown) {
  const valid=(s:unknown)=>typeof s==="string" && /^[A-Za-z0-9_-]{1,96}$/.test(s);
  if (!valid(account) || !valid(id)) throw new Error("Invalid LINE identifier");
  return "lh:"+account+":"+id;
}

export function lineIcon(value:unknown) {
  return typeof value==="string" && value.length<=2048 && /^https:\/\/(?:profile|obs)\.line-scdn\.net\/[^\s\x00-\x1f]*$/i.test(value)?value:null;
}

export function candidates(rows:unknown,account?:string) {
  if (!Array.isArray(rows)) throw new Error("Invalid list");
  return rows.filter(r=>r && (!account || r.lineAccountId===account) &&
    typeof r.displayName==="string" && r.displayName.trim() && r.displayName.length<=120)
    .map(({id,lineAccountId,displayName,pictureUrl})=>{
      lineId(lineAccountId,id);
      return {id,lineAccountId,displayName,pictureUrl:lineIcon(pictureUrl)};
    });
}
