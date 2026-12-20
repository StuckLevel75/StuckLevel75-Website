// Digital Den inventory: only signed restock interactions and the owner API can write.
export function stockKey(name){return String(name||"").trim().normalize("NFKC").toLowerCase().replace(/\s+/g," ")}
export function quantity(value){const s=String(value??"").trim();if(!/^\d{1,7}$/.test(s))throw Error("Enter a whole stock quantity from 0 to 9,999,999.");return Number(s)}
export function stockState(item){return item.quantity===null?"Not reported":item.quantity===0?"Out of stock":item.quantity<=item.low?"Low stock":"In stock"}
export function catalogRow(input,previous){
 const name=String(input.name||"").trim(),price=String(input.price??"").trim();
 if(!name||name.length>48||/[\r\n\u0000-\u001f]/.test(name))throw Error("Enter a product name up to 48 characters.");
 if(!/^\d{1,7}(?:\.\d{1,2})?$/.test(price))throw Error("Enter a valid price.");
 const amount=previous?(input.updateQuantity===true?quantity(input.quantity):previous.quantity):(String(input.quantity??"").trim()===""?null:quantity(input.quantity));
 const reportedAt=previous?(input.updateQuantity===true?new Date().toISOString():previous.reportedAt??null):(amount===null?null:new Date().toISOString());
 return {id:previous?.id||crypto.randomUUID(),name,priceCents:Math.round(Number(price)*100),low:quantity(input.low??"5"),quantity:amount,reportedAt,visible:input.visible!==false};
}
const money=c=>"$"+(c/100).toLocaleString("en-US",{minimumFractionDigits:c%100?2:0,maximumFractionDigits:2});
const safeName=n=>n.replace(/([\\\x60*_~|<>@])/g,"\\$1");
export function inventoryMessages(items){
 const groups=[
  ["Out of stock","🔴 Out of stock"],
  ["Low stock","🟠 Low stock"],
  ["Not reported","⚪ Awaiting count"],
  ["In stock","🟢 In stock"]
 ];
 const sort=(a,b)=>a.name.localeCompare(b.name,"en",{sensitivity:"base"});
 const count=n=>n.toLocaleString("en-US");
 const staffItems=[...items].sort(sort);
 const units=items.reduce((sum,p)=>sum+(p.quantity??0),0);
 const summary="**"+count(units)+"** "+(items.some(p=>p.quantity===null)?"reported ":"")+(units===1?"unit":"units")+"  •  **"+items.length+"** "+(items.length===1?"product":"products");
 const width=Math.max(2,...items.map(p=>count(p.quantity??0).length));
 const sections=groups.map(([state,label])=>{
  const rows=staffItems.filter(p=>stockState(p)===state);
  if(!rows.length)return "";
  if(state==="Low stock")rows.sort((a,b)=>a.quantity-b.quantity||sort(a,b));
  return "**"+label+"  ·  "+rows.length+"**\n"+rows.map(p=>{
   const qty=p.quantity===null?"—":count(p.quantity);
   const name=p.name.replace(/^iFruit Phone - /,"iFruit · ");
   return "`"+qty.padStart(width)+(p.quantity===null?" ":"×")+"`  **"+safeName(name)+"**  ·  "+money(p.priceCents);
  }).join("\n");
 }).filter(Boolean);
 const lastReport=items.map(p=>p.reportedAt).filter(d=>typeof d==="string"&&Number.isFinite(Date.parse(d))).sort().at(-1);
 const reportLine=lastReport?"\nLast count <t:"+Math.floor(Date.parse(lastReport)/1000)+":R>":"";
 const publicItems=items.filter(p=>p.visible).sort(sort);
 return {
  staff:{embeds:[{title:"📦 Digital Den • Staff inventory",description:summary+reportLine+"\n\n"+(sections.join("\n\n")||"No products configured."),color:0x9d55db,footer:{text:"Digital Den stock list · Last reported quantities"}}],allowed_mentions:{parse:[]}},
  public:{embeds:[{title:"🏷️ Remington's Digital Den | Price List",description:"*Current public pricing*\n\n"+(publicItems.map(p=>"**"+safeName(p.name)+"** — "+money(p.priceCents)).join("\n")||"No products listed."),color:0x9d55db,footer:{text:"Digital Den public price list"}}],allowed_mentions:{parse:[]}}
 };
}
const path="digitalDenInventory/catalog", syncPath="digitalDenInventory/published";
const blank=()=>({items:[],staffChannel:"",publicChannel:""});
export function makeInventory({firebaseToken,firestoreRoot,discord,staffRoleName,restockChannel}){
 const database=firestoreRoot.slice(0,-"/documents".length);
 const documentName=p=>database.replace("https://firestore.googleapis.com/v1/","")+"/documents/"+p;
 const read=async(env,p)=>{
  const r=await fetch(firestoreRoot+"/"+p,{headers:{Authorization:"Bearer "+await firebaseToken(env)}});
  if(r.status===404)return null;if(!r.ok)throw Error("Inventory database read failed.");return r.json();
 };
 const data=d=>d?JSON.parse(d.fields.state.stringValue):null;
 const write=(p,value,doc)=>({update:{name:documentName(p),fields:{state:{stringValue:JSON.stringify(value)}}},currentDocument:doc?{updateTime:doc.updateTime}:{exists:false}});
 async function commit(env,writes){
  const r=await fetch(database+"/documents:commit",{method:"POST",headers:{Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"},body:JSON.stringify({writes})});
  if(!r.ok){if([409,412,400].includes(r.status))throw Error("Inventory changed or could not be saved. Refresh and retry.");throw Error("Inventory database write failed.");}return r.json();
 }
 const get=async env=>{const doc=await read(env,path);return {doc,state:data(doc)||blank()}};
 const staffRoles=roles=>roles.filter(r=>["store owner","store manager","sales associate","trainee"].includes(staffRoleName(r))).map(r=>r.id);
 async function channels(env,state){
  const base="/guilds/"+env.DISCORD_GUILD_ID;
  const [roles,all,bot]=await Promise.all([discord(env,base+"/roles"),discord(env,base+"/channels"),discord(env,"/users/@me")]);
  const ids=staffRoles(roles);
  const privateChannel=all.find(c=>c.id===state.staffChannel&&c.type===0),publicChannel=all.find(c=>c.id===state.publicChannel&&c.type===0);
  const restock=all.find(c=>c.id===restockChannel&&c.type===0);
  if(!privateChannel||!publicChannel||privateChannel.id===publicChannel.id||!restock||privateChannel.id===restock.id||publicChannel.id===restock.id)throw Error("Choose two different dedicated list channels in the Digital Den server.");
  if(privateChannel.parent_id!==restock.parent_id)throw Error("Stock list must be in the staff restock category.");
  const permissions=privateChannel.permission_overwrites||[],everyone=permissions.find(p=>p.type===0&&p.id===env.DISCORD_GUILD_ID);
  const view=1024n;
  const botMember=await discord(env,base+"/members/"+bot.id);
  const botRoles=botMember.roles||[];
  if(!everyone||(BigInt(everyone.deny||"0")&view)===0n||(BigInt(everyone.allow||"0")&view)!==0n)throw Error("Stock channel must explicitly deny View Channel to @everyone.");
  // Security is an approved staff position for stock visibility, not restock authority.
  const security=roles.filter(r=>!r.managed&&["security","security officer"].includes(staffRoleName(r)));
  const viewers=security.length===1?[...ids,security[0].id]:ids;
  // Reject any explicit viewers other than known staff or the bot's own user/managed role.
  for(const p of permissions){if((BigInt(p.allow||"0")&view)===0n)continue;const role=roles.find(r=>r.id===p.id);if(p.type===0&&viewers.includes(p.id))continue;if(p.type===0&&botRoles.includes(p.id)&&role?.managed&&role.tags?.bot_id===bot.id)continue;if(p.type===1&&p.id===bot.id)continue;
   // An explicit owner entry is safe only when Discord confirms the guild owner.
   if(p.type===1&&p.id&&(await discord(env,base)).owner_id===p.id)continue;
   console.warn("Inventory privacy check rejected",p.type===0?String(role?.name||"unknown role"):"member override");throw Error("Stock channel has a non-staff viewing permission. Review its access first.")}
  if(ids.length!==4||ids.some(id=>!permissions.some(p=>p.type===0&&p.id===id&&(BigInt(p.allow||"0")&view)!==0n&&(BigInt(p.deny||"0")&view)===0n)))throw Error("Stock-list must grant viewing access to all four staff roles.");
  return {privateChannel,publicChannel,ids,bot};
 }
 async function save(env,input){
  const {doc,state}=await get(env);
  if(input.action==="stockBatch"){
   const changes=input.changes;
   if(!Array.isArray(changes)||!changes.length||changes.length>25)throw Error("Invalid stock batch.");
   const updates=new Map(),now=new Date().toISOString();
   for(const c of changes){
    const p=state.items.find(x=>x.id===c?.id);
    if(!p||updates.has(p.id)||c.expectedQuantity!==(p.quantity??null)||c.expectedReportedAt!==(p.reportedAt??null))throw Error("Inventory changed or could not be saved. Refresh and retry.");
    updates.set(p.id,{...p,quantity:quantity(c.quantity),reportedAt:now});
   }
   const next={...state,items:state.items.map(p=>updates.get(p.id)||p)};
   await commit(env,[write(path,next,doc)]);return next;
  }
  if(input.action==="configure"){
   const staffChannel=String(input.staffChannel||""),publicChannel=String(input.publicChannel||"");
   if(!/^\d{17,22}$/.test(staffChannel)||!/^\d{17,22}$/.test(publicChannel))throw Error("Enter the two Discord channel IDs.");
   const published=data(await read(env,syncPath));
   if(published&&(published.staff?.id||published.public?.id)&&(state.staffChannel!==staffChannel||state.publicChannel!==publicChannel))throw Error("Published channels cannot be changed here; migrate the existing messages first.");
   const next={...state,staffChannel,publicChannel};await channels(env,next);await commit(env,[write(path,next,doc)]);return next;
  }
  if(input.action==="remove"){
   if(!state.items.some(p=>p.id===input.id))throw Error("Product not found.");
   const next={...state,items:state.items.filter(p=>p.id!==input.id)};await commit(env,[write(path,next,doc)]);return next;
  }
  if(input.action==="product"){
   const previous=state.items.find(p=>p.id===input.id);
   if(input.id&&!previous)throw Error("Product not found.");
   // Only an explicit stock edit changes existing stock; refuse stale counts after a restock report.
   if(previous&&input.updateQuantity===true&&(input.expectedQuantity!==(previous.quantity??null)||input.expectedReportedAt!==(previous.reportedAt??null)))throw Error("Inventory changed or could not be saved. Refresh and retry.");
   const row=catalogRow(input,previous);
   if(state.items.some(p=>p.id!==row.id&&stockKey(p.name)===stockKey(row.name)))throw Error("Product name already exists.");
   if(!previous&&state.items.length>=25)throw Error("Catalog supports up to 25 products.");
   const items=previous?state.items.map(p=>p.id===row.id?row:p):[...state.items,row];
   const next={...state,items};await commit(env,[write(path,next,doc)]);return next;
  }
  throw Error("Unknown inventory action.");
 }
 async function autoConfigure(env){
  const {state}=await get(env);
  if(state.staffChannel&&state.publicChannel){await channels(env,state);return state}
  const all=await discord(env,"/guilds/"+env.DISCORD_GUILD_ID+"/channels");
  const name=c=>String(c.name||"").normalize("NFKC").replace(/^[^a-z]+/i,"").toLowerCase();
  const staff=all.filter(c=>c.type===0&&name(c)==="stock-list"),pub=all.filter(c=>c.type===0&&name(c)==="price-list");
  if(staff.length!==1||pub.length!==1)throw Error("Could not uniquely find stock-list and price-list. Enter the channel IDs on the Inventory tab.");
  return save(env,{action:"configure",staffChannel:staff[0].id,publicChannel:pub[0].id});
 }
 async function sync(env){
  const {state}=await get(env);
  if(!state.staffChannel||!state.publicChannel)return {ok:false,error:"Configure the stock and public price list channels first."};
  const pubDoc=await read(env,syncPath),pub=data(pubDoc)||{};
  if(pub.lease&&pub.expires>Date.now())return {ok:false,error:"A Discord sync is in progress. Try again shortly."};
  if(!state.items.length&&!pub.staff?.id&&!pub.public?.id)return {ok:true,empty:true};
  const lease=crypto.randomUUID();
  await commit(env,[write(syncPath,{...pub,lease,expires:Date.now()+120000},pubDoc)]);
  let saved={...pub,lease,expires:Date.now()+120000};
  async function persist(){
   const current=await read(env,syncPath);
   if(data(current)?.lease!==lease)throw Error("Discord sync lease expired.");
   await commit(env,[write(syncPath,saved,current)]);
  }
  try{
   const latest=(await get(env)).state;
   const {bot}=await channels(env,latest);
   const bodies=inventoryMessages(latest.items);
   for(const [key,channel] of [["staff",latest.staffChannel],["public",latest.publicChannel]]){
    const body=bodies[key],signature=JSON.stringify(body),existing=saved[key];
    if(existing?.signature===signature&&existing.channel===channel&&existing.id)continue;
    const marker=body.embeds[0].footer.text;
    let message;
    if(existing?.id&&existing.channel===channel){try{const savedMessage=await discord(env,"/channels/"+channel+"/messages/"+existing.id);if(savedMessage?.author?.id===bot.id&&savedMessage.embeds?.some(e=>e.footer?.text===marker))message=savedMessage;else throw Error("Stored message does not belong to the inventory list.");}catch(e){if(!String(e.message).includes("HTTP 404"))throw e;}}
    if(!message){const messages=await discord(env,"/channels/"+channel+"/messages?limit=100");message=messages.find(m=>m.author?.id===bot.id&&m.embeds?.some(e=>e.footer?.text===marker));}
    let updated;
    if(message)updated=await discord(env,"/channels/"+channel+"/messages/"+message.id,"PATCH",body);
    else if(existing?.id&&existing.channel===channel){throw Error("Existing list message not found in recent messages. Review it before republishing.");}
    else updated=await discord(env,"/channels/"+channel+"/messages","POST",body);
    saved[key]={channel,id:updated.id,signature};await persist();
   }
   return {ok:true};
  }finally{saved={...saved,lease:"",expires:0};await persist()}
 }
 async function report(env,{item,remaining,record,requestId,requestDoc,productId,actor,completion=false}){
  const {doc,state}=await get(env);
  const product=productId?state.items.find(p=>p.id===productId):state.items.find(p=>stockKey(p.name)===stockKey(item));
  if(!product){if(productId)throw Error("Product was removed. Review the request manually.");return null;}
  const amount=quantity(remaining),now=new Date().toISOString();
  const updated={...product,quantity:amount,reportedAt:now};
  const next={...state,items:state.items.map(p=>p.id===product.id?updated:p)};
  const entry={...record,item:product.name,inventoryProductId:product.id,[completion?"restockedQuantity":"reportedQuantity"]:String(amount)};
  const fields=Object.fromEntries(Object.entries(entry).map(([k,v])=>[k,{stringValue:String(v??"")}]));
  await commit(env,[write(path,next,doc),{update:{name:documentName("digitalDenRestockRequests/"+requestId),fields},currentDocument:requestDoc?{updateTime:requestDoc.updateTime}:{exists:false}}]);
  return entry;
 }
 async function permitted(env,i){
  const roles=await discord(env,"/guilds/"+env.DISCORD_GUILD_ID+"/roles");
  return (i.member?.roles||[]).some(id=>staffRoles(roles).includes(id))||(BigInt(i.member?.permissions||"0")&8n)!==0n;
 }
 async function syncIfNeeded(env){
  const {state}=await get(env);
  if(!state.staffChannel||!state.publicChannel)return;
  const pub=data(await read(env,syncPath))||{};
  if(!state.items.length&&!pub.staff?.id&&!pub.public?.id)return;
  const bodies=inventoryMessages(state.items);
  if(pub.staff?.signature===JSON.stringify(bodies.staff)&&pub.public?.signature===JSON.stringify(bodies.public))return;
  return sync(env);
 }
 return {get,save,sync,report,permitted,syncIfNeeded,autoConfigure,channels};
}
