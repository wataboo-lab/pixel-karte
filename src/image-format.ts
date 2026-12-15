// Accept the browser canvas formats only. Never trust a filename or MIME alone.
function invalid(): never {
  throw Response.json({error:"画像形式または寸法が不正です。長辺1920px以内で保存してください。"},{status:415});
}
function dimensions(width:number,height:number) {
  if (!width || !height || Math.max(width,height)>1920) invalid();
  return {width,height};
}
function jpeg(d:DataView) {
  if (d.byteLength<4 || d.getUint16(0)!==0xffd8 || d.getUint16(d.byteLength-2)!==0xffd9) invalid();
  let size, quant=false, huffman=false;
  for (let i=2;i+4<=d.byteLength;) {
    if (d.getUint8(i++)!==255) invalid();
    const marker=d.getUint8(i++), length=d.getUint16(i);
    if (length<2 || i+length>d.byteLength-2) invalid();
    // Reject EXIF, XMP and comments.
    if (marker===0xc0) {
      if (size || length<11 || d.getUint8(i+2)!==8 || length!==8+3*d.getUint8(i+7)) invalid();
      size=dimensions(d.getUint16(i+5),d.getUint16(i+3));
    } else if (marker===0xdb) quant=length>=67;
    else if (marker===0xc4) huffman=length>=20;
    else if (marker===0xda) {
      if (!size || !quant || !huffman || length<8 || i+length>=d.byteLength-2) invalid();
      for (let j=i+length;j<d.byteLength-2;j++) {
        if (d.getUint8(j)!==255) continue;
        const code=d.getUint8(++j);
        if (code!==0 && (code<0xd0 || code>0xd7)) invalid();
      }
      return size;
    } else if (marker!==0xe0 && marker!==0xe2 && marker!==0xee) invalid();
    i+=length;
  }
  return invalid();
}
const crcTable=Uint32Array.from({length:256},(_,n)=>{
  for (let i=0;i<8;i++) n=(n>>>1)^((n&1)?0xedb88320:0);
  return n;
});
function png(d:DataView, layer:boolean) {
  if (d.byteLength<45 || d.getUint32(0)!==0x89504e47 || d.getUint32(4)!==0x0d0a1a0a) invalid();
  let data=0;
  for (let i=8;i+12<=d.byteLength;) {
    const length=d.getUint32(i), end=i+8+length;
    if (end+4>d.byteLength) invalid();
    const type=d.getUint32(i+4);
    let crc=-1;
    for (let j=i+4;j<end;j++) crc=crcTable[(crc^d.getUint8(j))&255]^(crc>>>8);
    if ((~crc>>>0)!==d.getUint32(end)) invalid();
    if (i===8) {
      if (type!==0x49484452 || length!==13 || d.getUint8(24)!==8 ||
          !(layer?[6]:[2,6]).includes(d.getUint8(25)) || d.getUint16(26) || d.getUint8(28)) invalid();
    } else if (type===0x49444154) data+=length;
    else if (type===0x49454e44 && length===0 && end+4===d.byteLength && data>=8)
      return dimensions(d.getUint32(16),d.getUint32(20));
    else if (![0x73524742,0x67414d41,0x6348524d,0x70485973,0x69434350].includes(type)) invalid();
    i=end+4;
  }
  return invalid();
}
export async function inputImage(req:Request,kind:string) {
  const photo=kind==="photo" || kind==="template";
  if (req.headers.get("content-type")!==(photo?"image/jpeg":"image/png") || !req.body) invalid();
  const limit=5_000_000;
  const reader=req.body.getReader();
  const buffer=new Uint8Array(limit);
  let offset=0;
  while (true) {
    const {done,value}=await reader.read();
    if (done) break;
    if (offset+value.length>limit) {
      void reader.cancel().catch(()=>{});
      throw Response.json({error:"画像は1枚5MBまでです。"},{status:413});
    }
    buffer.set(value,offset);
    offset+=value.length;
  }
  const view=new DataView(buffer.buffer,0,offset);
  return {bytes:buffer.subarray(0,offset),...(photo?jpeg(view):png(view,kind==="annotation"))};
}
