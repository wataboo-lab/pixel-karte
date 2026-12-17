const imagePath = item => "/api/v1/images/"+item.id;
function encode(canvas,type="image/png") {
  return new Promise((resolve,reject)=>canvas.toBlob(blob=>{
    if (!blob || blob.size>5_000_000) reject(Error("画像を5MB以内に変換できません。小さい画像をお試しください。"));
    else resolve(blob);
  },type,0.85));
}
async function convert(file) {
  const bitmap=await createImageBitmap(file,{imageOrientation:"from-image"});
  try {
    const canvas=document.createElement("canvas");
    const scale=Math.min(1,1920/Math.max(bitmap.width,bitmap.height));
    canvas.width=Math.max(1,Math.round(bitmap.width*scale));
    canvas.height=Math.max(1,Math.round(bitmap.height*scale));
    const ctx=canvas.getContext("2d");
    ctx.fillStyle="white";
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
    return await encode(canvas,"image/jpeg");
  } finally { bitmap.close(); }
}
async function load(item) {
  if (!item) return null;
  const img=new Image();
  img.src=imagePath(item);
  try { await img.decode(); } catch { throw Error("画像を読み込めません。保存先を確認してください。"); }
  return img;
}

export function imageTools({el,row,button,run,api,owner,format}) {
  const modal=el("dialog","","media");
  modal.id="media";
  document.body.append(modal);
  const error=el("div","","error");
  error.setAttribute("role","alert");
  const close=()=>{
    modal.close();
    modal.replaceChildren();
  };
  modal.oncancel=e=>{
    e.preventDefault();
    if (saving) return;
    const exit=modal.querySelector(".drawing.expanded .expand");
    if (exit) exit.click();
    else close();
  };
  function open(title,...content) {
    show(row(el("h2",title),button("閉じる",close)),error,...content);
  }
  function show(...content) {
    if (!modal.isConnected) return;
    error.textContent="";
    modal.replaceChildren(...content);
    if (!modal.open) modal.showModal();
    modal.scrollTop=0;
  }
  let saving=false;
  async function change(fn,refresh) {
    if (saving) return;
    saving=true;
    const detail=document.querySelector("#detail");
    detail.inert=true;
    modal.inert=true;
    try {
      try { await fn(); }
      finally { await refresh(); }
      close();
    } finally {
      detail.inert=false;
      modal.inert=false;
      saving=false;
    }
  }
  function picker(label,query,refresh,camera=false) {
    const input=el("input");
    input.type="file";
    input.accept="image/*";
    if (camera) input.setAttribute("capture","environment");
    input.onchange=run(async()=>{
      if (!input.files.length) return;
      const file=input.files[0];
      input.value="";
      await change(async()=>api("/images?"+query,"POST",await convert(file)),refresh);
    });
    return button(label,()=>{
      if (query.includes("replace=") && !confirm("写真と元の注釈を差し替えますか？")) return;
      input.click();
    });
  }
  function remove(item,refresh,label=item.kind==="photo"?"取り外す":"削除") {
    return button(label,async()=>{
      if (confirm(item.kind==="template"?"店舗から削除しますか？ 保存済みのメモは残ります。":"画像と付随する注釈を削除しますか？"))
        await change(()=>api("/images/"+item.id,"DELETE"),refresh);
    },"danger");
  }
  function preview(item,layer) {
    const frame=el("span","","preview");
    for (const asset of [item,layer].filter(Boolean)) {
      const img=el("img");
      img.alt="";
      img.loading="lazy";
      img.onerror=()=>{
        if (asset===layer) img.replaceWith(el("small","注釈なし（欠損）"));
        else frame.replaceChildren(el("small","画像なし"));
      };
      img.src=imagePath(asset);
      frame.append(img);
    }
    return frame;
  }
  function thumb(item,layer,label,action) {
    const b=button("",action,"thumb");
    b.append(preview(item,layer),el("span",label));
    return b;
  }
  function storage({bytes,count,quota,templates},refresh) {
    const usage=bytes<1e6 ? Math.ceil(bytes/1000)+" KB" : (bytes/1e6).toLocaleString("ja-JP",{maximumFractionDigits:2})+" MB";
    const bar=row(el("small","店舗の画像　"+count+"件 ・ "+usage+" / 9 GB"),button("テンプレート",()=>{
      const grid=el("div","","gallery");
      templates.forEach((t,i)=>{
        const box=el("div");
        box.append(thumb(t,null,"下地 "+(i+1),()=>open("下地 "+(i+1),preview(t),remove(t,refresh))),remove(t,refresh));
        grid.append(box);
      });
      open("共有テンプレート",row(el("small",templates.length+" / 10枚"),
        ...(templates.length<10?[picker("＋ 画像を追加","kind=template",refresh)]:[])),grid);
    }));
    bar.classList.add("storage");
    if (bytes>=quota) bar.append(el("small","店舗の画像容量が9GBに達したため新規保存できません。"));
    return bar;
  }
  function gallery(v,usage,refresh,lines,comparison) {
    const box=el("div","","gallery");
    const photos=v.images.filter(i=>i.kind==="photo");
    const memo=v.images.find(i=>i.kind==="memo");
    const edit=(photo,existing,template)=>draw(v.id,photo,existing,template,refresh);
    const memoEditor=()=>{
      if (memo || !usage.templates.length) return edit(null,memo);
      const choices=el("div","","gallery");
      usage.templates.forEach((t,i)=>choices.append(thumb(t,null,"下地 "+(i+1),()=>edit(null,null,t))));
      open("メモの下地",button("白紙から描く",()=>edit()),choices);
    };
    const query="kind=photo&visit="+v.id;
    photos.forEach((p,i)=>{
      const layer=v.images.find(a=>a.photo_id===p.id);
      box.append(thumb(p,layer,"写真 "+(i+1)+(layer?"・注釈":""),()=>{
        const actions=[button(layer?"注釈を編集":"注釈を描く",()=>edit(p,layer),"primary")];
        if (owner) {
          if (layer) actions.push(remove(layer,refresh,"注釈を削除"));
          actions.push(picker("差し替え",query+"&replace="+p.id,refresh),remove(p,refresh));
        }
        if (comparison) actions.push(button("比較する写真に選ぶ",()=>comparison(p,v.visited_at)));
        open("施術写真 "+(i+1),el("small",format(v.visited_at)),preview(p,layer),row(...actions));
      }));
    });
    if (memo) box.append(thumb(memo,null,"手書きメモ",()=>open("手書きメモ",preview(memo),
      row(button("再編集",memoEditor,"primary"),...(owner?[remove(memo,refresh)]:[])))));
    const actions=el("div","","image-actions");
    if (lines) actions.append(button("来店詳細",()=>open("来店詳細",
      el("small",format(v.visited_at)),el("p",lines.join("\n") || "—"),el("p",v.memo),gallery(v,usage,refresh))));
    actions.append(el("small","写真 "+photos.length+" / 5"));
    if (photos.length<5) actions.append(picker("撮影",query,refresh,true),picker("ファイル選択",query,refresh));
    if (!memo) actions.append(button("＋ 手書きメモ",memoEditor));
    box.append(actions);
    return box;
  }

  async function draw(visit,photo,existing,template,refresh) {
    const base=photo || template || existing;
    const pad=el("div","","pad");
    const canvas=el("canvas");
    canvas.width=base?.width || 1440;
    canvas.height=base?.height || 1080;
    const ctx=canvas.getContext("2d");
    const color=el("input"), width=el("input");
    color.type="color";
    color.setAttribute("aria-label","ペン色");
    width.type="range";
    width.min=1;
    width.max=20;
    width.value=4;
    width.setAttribute("aria-label","ペンの太さ");
    const strokes=[],redo=[];
    let active;
    const undo=button("元に戻す",()=>{redo.push(strokes.pop()); paint();});
    const forward=button("やり直す",()=>{strokes.push(redo.pop()); paint();});
    const clear=button("クリア",()=>{strokes.push({clear:true}); redo.length=0; paint();});
    const save=button("保存する",async()=>{
      const kind=photo?"annotation":"memo";
      const query="kind="+kind+"&visit="+visit+(photo?"&photo="+photo.id:"")+(existing?"&replace="+existing.id:"");
      const blob=await encode(canvas);
      await change(()=>api("/images?"+query,"POST",blob),refresh);
    },"primary");
    save.disabled=undo.disabled=forward.disabled=clear.disabled=true;
    // A dialog itself cannot enter fullscreen. Keep all controls inside its child.
    const drawing=el("div","","drawing");
    function expand(on) {
      drawing.classList.toggle("expanded",on);
      toggle.textContent=on?"全画面終了":"全画面";
    }
    const toggle=button("全画面",async()=>{
      if (document.fullscreenElement===drawing) {
        await document.exitFullscreen();
      } else if (drawing.classList.contains("expanded")) {
        expand(false);
      } else {
        try {
          await drawing.requestFullscreen();
        } catch {
          // Element fullscreen may be unavailable or denied (e.g. iPhone Safari).
          expand(true);
        }
      }
    },"expand");
    drawing.onfullscreenchange=()=>expand(document.fullscreenElement===drawing);
    const tools=row(color,el("small","太さ"),width);
    tools.classList.add("pens");
    const actions=row(undo,forward,clear,save);
    actions.classList.add("drawing-actions");
    drawing.append(row(el("h2",photo?"写真に注釈":"手書きメモ"),toggle,button("閉じる",close)),
      error,tools,pad,actions);
    show(drawing);
    const [background,prior]=await Promise.all([load(photo || template),load(existing)]);
    if (!pad.isConnected) return;
    // Scale one shared box. Resizing the bitmap would erase the strokes.
    const surface=el("div","","surface");
    surface.style.setProperty("--ratio",canvas.width/canvas.height);
    if (photo) surface.append(background);
    surface.append(canvas);
    pad.append(surface);
    function reset() {
      ctx.clearRect(0,0,canvas.width,canvas.height);
      if (!photo) {
        ctx.fillStyle="white";
        ctx.fillRect(0,0,canvas.width,canvas.height);
        if (background) ctx.drawImage(background,0,0);
      }
    }
    function segment(stroke,a,b) {
      ctx.strokeStyle=stroke.color;
      ctx.lineWidth=stroke.width;
      ctx.lineCap="round";
      ctx.beginPath();
      ctx.moveTo(...a);
      ctx.lineTo(...b);
      ctx.stroke();
    }
    function paint() {
      reset();
      if (prior) ctx.drawImage(prior,0,0);
      let ink=!!prior;
      for (const stroke of strokes) {
        if (stroke.clear) { reset(); ink=false; continue; }
        ink=true;
        stroke.points.forEach((p,i)=>segment(stroke,stroke.points[i-1] || p,p));
      }
      undo.disabled=!strokes.length;
      forward.disabled=!redo.length;
      clear.disabled=!ink;
      save.disabled=!ink || !strokes.length;
    }
    function point(e) {
      const rect=canvas.getBoundingClientRect();
      return [(e.clientX-rect.left)*canvas.width/rect.width,(e.clientY-rect.top)*canvas.height/rect.height];
    }
    canvas.onpointerdown=e=>{
      if (active || e.button!==0) return;
      canvas.setPointerCapture(e.pointerId);
      const p=point(e);
      active={id:e.pointerId,color:color.value,width:+width.value*canvas.width/720,points:[p]};
      segment(active,p,p);
    };
    canvas.onpointermove=e=>{
      if (active?.id!==e.pointerId) return;
      const p=point(e);
      segment(active,active.points.at(-1),p);
      active.points.push(p);
    };
    canvas.onlostpointercapture=e=>{
      if (active?.id!==e.pointerId) return;
      strokes.push(active);
      active=null;
      redo.length=0;
      paint();
    };
    paint();
  }
  function comparison() {
    const chosen=[];
    return async (photo,date)=>{
      if (chosen.some(p=>p.id===photo.id)) return;
      chosen.push({...photo,date});
      if (chosen.length<2) { open("写真比較",el("p","1枚選択しました。閉じて同じ顧客の別の写真を選んでください。")); return; }
      const [left,right]=chosen.splice(0,2);
      const {photos}=await api("/photo-compare?left="+left.id+"&right="+right.id);
      const box=el("div","","photo-comparison");
      for (const p of photos) box.append(row(el("small",format(p.visited_at)),preview(p,p.layer)));
      open("写真比較",box);
    };
  }
  return {storage,gallery,comparison,close,modal,error};
}
