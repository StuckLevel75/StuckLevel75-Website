import {makeInventory,quantity} from "./inventory.mjs";
// Deploy this file to Cloudflare Worker digital-den-auth (not GitHub Pages).
// Required secrets: DISCORD_CLIENT_SECRET, FIREBASE_SERVICE_ACCOUNT, SESSION_SIGNING_SECRET (random 32+ chars).
// Required text vars: DISCORD_CLIENT_ID, DISCORD_GUILD_ID, WEBSITE_URL.
const ORIGIN = "https://stucklevel75.com";
const CALLBACK = "https://digital-den-auth.dburghagen.workers.dev/callback";
const encoder = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const unb64url = s => Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/").padEnd(Math.ceil(s.length/4)*4,"=")),c=>c.charCodeAt(0));
const json = (data,status=200,headers={}) => new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store",...headers}});
const redirect = (url,cookie) => new Response(null,{status:302,headers:{Location:url,"Cache-Control":"no-store",...(cookie?{"Set-Cookie":cookie}:{})}});
const cookie = (name,value,maxAge=600) => `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
const cookieValue = (request,name) => (request.headers.get("Cookie")||"").split(";").map(s=>s.trim()).find(s=>s.startsWith(name+"="))?.slice(name.length+1);
async function hmac(secret,value) {
  const key=await crypto.subtle.importKey("raw",encoder.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign","verify"]);
  return b64url(await crypto.subtle.sign("HMAC",key,encoder.encode(value)));
}
async function signPayload(secret,payload) {
  const body=b64url(encoder.encode(JSON.stringify(payload)));
  return body+"."+await hmac(secret,body);
}
async function readPayload(secret,token) {
  if(typeof token!=="string"||token.length>4000)return null;
  const [body,signature,...rest]=token.split(".");
  if(!body||!signature||rest.length)return null;
  const expected=await hmac(secret,body);
  const a=encoder.encode(signature),b=encoder.encode(expected);
  if(a.length!==b.length)return null;
  let diff=0;for(let i=0;i<a.length;i++)diff|=a[i]^b[i];
  if(diff)return null;
  try { const payload=JSON.parse(new TextDecoder().decode(unb64url(body)));
    return payload.exp>Date.now()&&payload.exp<=Date.now()+600000&&payload.aud==="dd-apply"&&/^\d{15,22}$/.test(payload.discordId)?payload:null;
  } catch{return null;}
}
let cachedAuth=null;
async function firebaseToken(env) {
  if(cachedAuth&&cachedAuth.exp>Date.now()+60000)return cachedAuth.value;
  const sa=JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  if(!sa.client_email||!sa.private_key||!sa.project_id)throw Error("Invalid Firebase service account");
  const now=Math.floor(Date.now()/1000);
  const head=b64url(encoder.encode(JSON.stringify({alg:"RS256",typ:"JWT"})));
  const claims=b64url(encoder.encode(JSON.stringify({iss:sa.client_email,sub:sa.client_email,aud:"https://oauth2.googleapis.com/token",scope:"https://www.googleapis.com/auth/datastore",iat:now,exp:now+3600})));
  const keyData=sa.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,"");
  const key=await crypto.subtle.importKey("pkcs8",Uint8Array.from(atob(keyData),c=>c.charCodeAt(0)),{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"]);
  const assertion=head+"."+claims+"."+b64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",key,encoder.encode(head+"."+claims)));
  const resp=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({grant_type:"urn:ietf:params:oauth:grant-type:jwt-bearer",assertion})});
  if(!resp.ok)throw Error("Firebase authorization failed");
  const data=await resp.json();cachedAuth={value:data.access_token,exp:Date.now()+(data.expires_in||3600)*1000};return cachedAuth.value;
}
const fv = v => typeof v==="string"?{stringValue:v}:typeof v==="boolean"?{booleanValue:v}:Array.isArray(v)?{arrayValue:{values:v.map(fv)}}:v&&typeof v==="object"?{mapValue:{fields:Object.fromEntries(Object.entries(v).map(([k,val])=>[k,fv(val)]))}}:{nullValue:null};
async function sendApplicationReceipt(env,path,discordId,headers) {
 let status="failed";
 try {
  if(!env.DISCORD_BOT_TOKEN)throw Error("Bot token missing");
  const send=async(endpoint,body)=>{
   const response=await fetch("https://discord.com/api/v10"+endpoint,{method:"POST",signal:AbortSignal.timeout(5000),headers:{Authorization:"Bot "+env.DISCORD_BOT_TOKEN,"Content-Type":"application/json"},body:JSON.stringify(body)});
   if(!response.ok)throw Error("Discord HTTP "+response.status);
   return response.json();
  };
  const dm=await send("/users/@me/channels",{recipient_id:discordId});
  await send("/channels/"+dm.id+"/messages",{content:"**Application Received**\n\nThank you for applying to Remington's Digital Den! We have received your application, and our management team will review it.\n\nYou will receive another message once a decision has been made. We appreciate your interest in joining our team!",allowed_mentions:{parse:[]}});
  status="sent";
 }catch(e){console.error("Application receipt DM",e.message)}
 try {
  const saved=await fetch(path+"?updateMask.fieldPaths=receiptStatus",{method:"PATCH",signal:AbortSignal.timeout(5000),headers:{...headers,"Content-Type":"application/json"},body:JSON.stringify({fields:{receiptStatus:fv(status)}})});
  if(!saved.ok)console.error("Receipt status save failed",saved.status);
 }catch(e){console.error("Receipt status save failed",e.message)}
 return status;
}


async function applicationReviewChannel(env,repair=false){
 const guild=env.DISCORD_GUILD_ID,base="/guilds/"+guild;
 const [roles,channels,bot]=await Promise.all([loaAPI(env,base+"/roles"),loaAPI(env,base+"/channels"),loaAPI(env,"/users/@me")]);
 const owner=roles.filter(r=>staffRoleName(r)==="store owner"),manager=roles.filter(r=>staffRoleName(r)==="store manager");
 if(owner.length!==1||manager.length!==1||!bot?.id)throw Error("Application alerts require the Store Owner and Store Manager roles.");
 const matches=channels.filter(c=>c.type===0&&/^application[-\s]+alerts?$/.test(staffRoleName(c)));
 if(matches.length!==1)throw Error("Expected one existing application-alert channel. Check its name in Discord.");
 const channel=matches[0],view=1024n,botAccess=248832n,managerAccess=66560n;
 const botRoles=roles.filter(r=>r.managed&&r.tags?.bot_id===bot.id).map(r=>r.id);
 const allowed=new Set([owner[0].id,manager[0].id,bot.id,...botRoles]);
 const visible=o=>(BigInt(o.allow||"0")&view)!==0n;
 const privateChannel=overwrites=>overwrites.some(o=>o.id===guild&&o.type===0&&(BigInt(o.deny||"0")&view)!==0n&&!visible(o))&&!overwrites.some(o=>visible(o)&&(!allowed.has(o.id)||o.id===guild))&&[owner[0].id,manager[0].id].every(id=>overwrites.some(o=>o.id===id&&o.type===0&&visible(o)&&(BigInt(o.deny||"0")&view)===0n));
 const before=channel.permission_overwrites||[];
 if(repair){
  // Preserve all unrelated permission bits and the existing channel/category/messages.
  const map=new Map(before.map(o=>[o.id,{id:o.id,type:o.type,allow:String(o.allow||"0"),deny:String(o.deny||"0")}]));
  function setBits(id,type,grant,deny){
   const o=map.get(id)||{id,type,allow:"0",deny:"0"};
   if(o.type!==type)throw Error("Unexpected Discord permission overwrite type.");
   o.allow=((BigInt(o.allow)|grant)&~deny).toString();
   o.deny=((BigInt(o.deny)|deny)&~grant).toString();
   map.set(id,o);
  }
  for(const o of map.values())if(!allowed.has(o.id)){
   // Clear only explicit View Channel allows. @everyone deny protects ordinary members.
   o.allow=(BigInt(o.allow)&~view).toString();
  }
  setBits(guild,0,0n,view);
  setBits(owner[0].id,0,managerAccess,0n);
  setBits(manager[0].id,0,managerAccess,0n);
  setBits(bot.id,1,botAccess,0n);
  const next=[...map.values()];
  if(!privateChannel(next))throw Error("Could not safely prepare private application-alert permissions.");
  const normalized=a=>JSON.stringify(a.map(o=>({id:o.id,type:o.type,allow:String(o.allow||"0"),deny:String(o.deny||"0")})).sort((a,b)=>a.id.localeCompare(b.id)));
  if(normalized(before)!==normalized(next)){
   try{await loaAPI(env,"/channels/"+channel.id,"PATCH",{permission_overwrites:next})}catch(e){throw Error("Discord could not update application-alert permissions: "+e.message+". Check that the bot can Manage Channels and Manage Roles.")}
  }
  const verified=await loaAPI(env,"/channels/"+channel.id);
  if(verified.id!==channel.id||!privateChannel(verified.permission_overwrites||[])||!verified.permission_overwrites?.some(o=>o.id===bot.id&&o.type===1&&(BigInt(o.allow||"0")&botAccess)===botAccess&&(BigInt(o.deny||"0")&botAccess)===0n))throw Error("Application-alert permissions could not be verified. No application was sent.");
 }else if(!privateChannel(before))throw Error("Application-alert needs private management permissions. Click Update Discord on the Discord tab, then retry Test Application.");
 return channel.id;
}
function applicationControls(test=false){
 const options=[["accept","Accept application"],["deny","Deny application"],["archive","Archive application"],["delete","Delete application"]];
 return [{type:1,components:[{type:3,custom_id:test?"ddapp:test":"ddapp:manage",placeholder:"Manage application",min_values:1,max_values:1,options:options.map(([value,label])=>({label,value}))}]}];
}
function applicationStatusStyle(f,test=false){
 const status=test?"pending":f.status?.stringValue||"pending";
 return status==="accepted"?{mark:"🟢",color:0x2ecc71,label:"ACCEPTED"}:status==="denied"?{mark:"🔴",color:0xe74c3c,label:"DENIED"}:{mark:"🟡",color:0xf1c40f,label:"PENDING"};
}
function applicationStatus(f,test=false){
 const {mark,label}=applicationStatusStyle(f,test);
 if(test)return mark+" PENDING · TEST ONLY — no real applicant";
 return mark+" "+(f.archived?.booleanValue?"ARCHIVED · ":"")+label+" | Discord: "+(f.discordId?.stringValue?"linked":"not linked")+" | DM: "+(f.notificationStatus?.stringValue||"not sent")+" | Receipt: "+(f.receiptStatus?.stringValue||"not sent")+(f.roleStatus?.stringValue?" | Role: "+f.roleStatus.stringValue:"");
}
function applicationEmbeds(f,test=false){
 const get=k=>f[k]?.stringValue||"";
 const extras=(f.extraAnswers?.arrayValue?.values||[]).map(v=>[v.mapValue?.fields?.question?.stringValue||"Additional question",v.mapValue?.fields?.answer?.stringValue||""]);
 const phone=extras.find(x=>x[0]===APPLICATION_QUESTIONS[0]);
 const rows=[["1. What is your full in-character name?",get("name")],["2. What is your Discord username?",get("contact")],["3. What days and times are you usually in the city?",get("availability")],...(phone?[["4. "+phone[0],phone[1]]]:[]),[phone?"5. Have you worked for any other businesses in the city? If so, where?":"Previous business experience",get("experience")],[phone?"6. Why do you want to work at Remington's Digital Den?":"Why Digital Den?",get("reason")],...extras.filter(x=>x!==phone).map(([q,a],i)=>[phone?(i+7)+". "+q:q,a]),["Discord account verification",get("discordId")?(get("discordUsername")+" ("+get("discordId")+")"):"Not verified"]];
 const title=test?"TEST — Remington's Digital Den Application":"📋 Remington's Digital Den | Job Application";
 const footer={text:"Remington's Digital Den • Private management review"};
 const fields=[];
 // Split on Unicode code points, keep every character of every stored answer.
 for(const [q,a] of rows){
  let part="",n=0;const flush=()=>{fields.push({name:(q.slice(0,238)+(n?" (continued)":"")).slice(0,256),value:part||"Not answered",inline:false});part="";n++};
  for(const ch of a||"Not answered"){if(part.length+ch.length>1000)flush();part+=ch}if(part)flush();
 }
 const out=[];let embed={title,description:applicationStatus(f,test),color:applicationStatusStyle(f,test).color,footer,fields:[]},size=title.length+embed.description.length+footer.text.length;
 for(const field of fields){
  const cost=field.name.length+field.value.length;
  if(embed.fields.length>=25||size+cost>5300){out.push(embed);embed={title:title+" (continued)",color:applicationStatusStyle(f,test).color,footer,fields:[]};size=embed.title.length+footer.text.length;}
  embed.fields.push(field);size+=cost;
 }
 if(embed.fields.length)out.push(embed);
 return out;
}
async function sendApplicationCopy(env,channel,f,key,test=false){
 const embeds=applicationEmbeds(f,test),messages=[];
 const marker=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key))).slice(0,12),b=>b.toString(16).padStart(2,"0")).join("");
 for(const embed of embeds)embed.footer.text+=" • "+marker;
 try{
  for(let i=0;i<embeds.length;i++){
   const nonce=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key+":"+i))).slice(0,12),b=>b.toString(16).padStart(2,"0")).join("");
   const body={nonce,enforce_nonce:true,content:i===0?(test?"@everyone — TEST application (no real applicant).":"@everyone — New job application received."):"",allowed_mentions:{parse:i===0?["everyone"]:[]},embeds:[embeds[i]],...(i===0?{components:applicationControls(test)}:{})};
   const message=await loaAPI(env,"/channels/"+channel+"/messages","POST",body);
   if(!message?.id)throw Error("Discord did not return a message ID.");
   messages.push(message);
  }
 }catch(e){
  // Roll back only messages created by this send, not any earlier applications.
  for(const m of messages)await loaAPI(env,"/channels/"+channel+"/messages/"+m.id,"DELETE").catch(()=>{});
  throw Error("Discord application delivery failed: "+e.message);
 }
 return {...messages[0],partIds:messages.map(m=>m.id),marker};
}
async function testApplicationReview(env){
 const data={name:"Test Applicant",contact:"test-applicant (sample)",experience:"Sample: prior retail experience in the city.",availability:"Sample: evenings and weekends.",reason:"I enjoy helping customers find the products they need and would like to contribute to a reliable team. I would follow store policies, communicate with management, and provide friendly in-character service.",extraAnswers:APPLICATION_QUESTIONS.map((question,i)=>({question,answer:["555-0100 (fictional)","I would calmly listen to the customer's concern, acknowledge the issue, check the store policy and available options, and ask management for assistance if the problem cannot be resolved within my authority.","I would ask what the customer needs, explain the differences between suitable products, provide accurate prices, and allow the customer to make their own decision without pressure or misleading claims.","I would decline the offer and explain that I must follow the approved store prices and sales procedures. I would document the incident and notify management if the customer continues to request an unauthorized deal.","Yes, I agree.","Yes","This is a test application generated by management. No action is required."][i]}))};
 if(!validate(data))throw Error("Sample application validation failed.");
 const channel=await applicationReviewChannel(env);
 const fields=Object.fromEntries(Object.entries(data).map(([k,v])=>[k,fv(v)]));
 const message=await sendApplicationCopy(env,channel,fields,"test-"+crypto.randomUUID(),true);
 return {ok:true,messageId:message.id,channel};
}
async function postApplicationReview(env,path,headers){
 const read=await fetch(path,{headers,signal:AbortSignal.timeout(10000)});
 if(!read.ok)throw Error("Application not found.");
 const record=await read.json(),f=record.fields||{};
 if(f.businessId?.stringValue!=="digital-den")throw Error("Application not found.");
 const old=f.applicationDiscordStatus?.stringValue;
 if(f.notificationStatus?.stringValue==="sending"||f.receiptStatus?.stringValue==="sending")throw Error("Application notification is in progress. Refresh and retry.");
 if(old==="sent")return {ok:true,alreadySent:true};
 if(old==="sending")throw Error("Delivery is already in progress. Refresh before retrying.");
 const patch=async(fields,version)=>{const q=new URLSearchParams();for(const k of Object.keys(fields))q.append("updateMask.fieldPaths",k);if(version)q.set("currentDocument.updateTime",version);const r=await fetch(path+"?"+q,{method:"PATCH",headers:{...headers,"Content-Type":"application/json"},signal:AbortSignal.timeout(10000),body:JSON.stringify({fields})});if(!r.ok)throw Error("Application changed or could not be saved.");return r.json()};
 await patch({applicationDiscordStatus:fv("sending")},record.updateTime);
 let sent=false;
 try{
  const channel=await applicationReviewChannel(env);
  const message=await sendApplicationCopy(env,channel,f,record.name);
  sent=true;
  await patch({applicationDiscordStatus:fv("sent"),applicationDiscordMessageId:fv(message.id),applicationDiscordChannelId:fv(channel),applicationDiscordPartIds:fv(message.partIds),applicationDiscordMarker:fv(message.marker)});
  return {ok:true};
 }catch(e){
  if(!sent)await patch({applicationDiscordStatus:fv("failed")}).catch(()=>{});
  throw e;
 }
}
async function applicationArchiveAction(env,request){
 const d=await request.json();
 if(d.action==="test")return testApplicationReview(env);
 if(d.action==="setup")return {ok:true,channel:await applicationReviewChannel(env,true)};
 if(typeof d.id!=="string"||!/^[A-Za-z0-9_-]{1,200}$/.test(d.id)||!["archive","restore","send"].includes(d.action))return {error:"Invalid application action.",status:400};
 const path="https://firestore.googleapis.com/v1/projects/stucklevel75/databases/(default)/documents/applications/"+encodeURIComponent(d.id);
 const headers={Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"};
 if(d.action==="send")return postApplicationReview(env,path,headers);
 const read=await fetch(path,{headers,signal:AbortSignal.timeout(10000)});
 if(!read.ok)return {error:"Application not found.",status:404};
 const r=await read.json(),f=r.fields||{};
 if(f.businessId?.stringValue!=="digital-den")return {error:"Application not found.",status:404};
 if(f.archivedHistory?.booleanValue===true&&d.action==="restore")return {error:"Rejected application history is retained for review; a new application is required to reapply.",status:409};
 if([f.applicationDiscordStatus?.stringValue,f.notificationStatus?.stringValue,f.receiptStatus?.stringValue].includes("sending"))return {error:"An application notification is being sent. Refresh and try again.",status:409};
 const archive=d.action==="archive";
 const q=new URLSearchParams({"currentDocument.updateTime":r.updateTime});for(const k of ["archived","archivedAt"])q.append("updateMask.fieldPaths",k);
 const response=await fetch(path+"?"+q,{method:"PATCH",headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({fields:{archived:fv(archive),archivedAt:archive?{timestampValue:new Date().toISOString()}:{nullValue:null}}})});
 if(!response.ok)return {error:"Application changed. Refresh and retry.",status:409};
 return {ok:true};
}

async function submit(env,payload,data,ctx) {
  const sa=JSON.parse(env.FIREBASE_SERVICE_ACCOUNT),project=sa.project_id;
  if(project!=="stucklevel75")throw Error("Firebase project mismatch");
  const access=await firebaseToken(env);
  const root=`https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents`;
  const headers={Authorization:"Bearer "+access};
  const business=await fetch(root+"/businesses/digital-den",{headers});
  if(!business.ok)throw Error("Could not check hiring status");
  const record=await business.json();
  if(record.fields?.hiringOpen?.booleanValue!==true||record.fields?.status?.stringValue==="past")return {error:"Applications are closed",status:403};
  if(!payload&&record.fields?.discordVerificationRequired?.booleanValue!==false)return {error:"Discord verification expired. Please verify again.",status:403};
  const name=payload?"digital-den_discord_"+payload.discordId:"digital-den_unverified_"+crypto.randomUUID();
  const values={businessId:"digital-den",applicantUid:payload?"discord:"+payload.discordId:"unverified:"+name,discordId:payload?.discordId||"",discordUsername:payload?.username||"",discordVerified:!!payload,name:data.name,contact:data.contact,experience:data.experience,reason:data.reason,availability:data.availability,extraAnswers:data.extraAnswers,status:"pending",receiptStatus:payload?"sending":"awaiting_link",applicationDiscordStatus:"pending"};
  const fields=Object.fromEntries(Object.entries(values).map(([k,v])=>[k,fv(v)]));
  fields.createdAt={timestampValue:new Date().toISOString()};
  // Firestore createDocument fails with ALREADY_EXISTS, preventing duplicate submissions.
  const response=await fetch(root+"/applications?documentId="+encodeURIComponent(name),{method:"POST",headers:{...headers,"Content-Type":"application/json"},body:JSON.stringify({fields})});
  if(response.status===409)return {error:"You have already applied.",status:409};
  if(!response.ok)throw Error("Could not save application");
  ctx.waitUntil((async()=>{const path=root+"/applications/"+encodeURIComponent(name);if(payload)await sendApplicationReceipt(env,path,payload.discordId,headers);await postApplicationReview(env,path,headers).catch(e=>console.error("Application review delivery",e.message));})());
  return {ok:true};
}
const APPLICATION_QUESTIONS=["What is your in-city phone number?","A customer is upset about a purchase. How would you handle the situation while staying in character?","A customer is unsure what to buy. How would you help them choose a product without pressuring them?","A customer offers you extra money to make an unauthorized sale or discount. What would you do?","Do you agree to remain at the store at all times while clocked in? Failure to follow this policy will result in immediate termination.","Can you commit to clocking in for at least five hours per month?","Is there anything else you would like management to know?"];
function validate(d) {
 if(!d||typeof d!=="object")return false;
 const limits={name:[2,80],contact:[3,120],experience:[1,1200],reason:[150,1200],availability:[1,500]};
 for(const [key,[min,max]] of Object.entries(limits))if(typeof d[key]!=="string"||d[key].trim().length<min||d[key].length>max)return false;
 const a=d.extraAnswers;
 if(!Array.isArray(a)||a.length!==APPLICATION_QUESTIONS.length)return false;
 return a.every((v,i)=>v&&v.question===APPLICATION_QUESTIONS[i]&&typeof v.answer==="string"&&v.answer.length<=1200&&(i===0?v.answer.trim().length>=1&&v.answer.length<=80:i>=1&&i<=3?v.answer.trim().length>=150:i===4?["Yes, I agree.","No, I do not agree."].includes(v.answer):i===5?["Yes","No"].includes(v.answer):true));
}
// Assign the purpose role and, when configured, the default Member role.
// Discord requires the bot to have Manage Roles and sit above each target role.
async function assignDiscordRoles(env,discordId,purpose) {
  if(!env.DISCORD_BOT_TOKEN)throw Error("DISCORD_BOT_TOKEN is not configured");
  const purposeRole=purpose==="contact"?"1572468132562337803":"1572467945097920664";
  const roles=["1572372330707947791",purposeRole];
  for(const roleId of new Set(roles)) {
    const response=await fetch(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${discordId}/roles/${roleId}`,{
      method:"PUT",signal:AbortSignal.timeout(8000),headers:{Authorization:"Bot "+env.DISCORD_BOT_TOKEN}
    });
    if(!response.ok)throw Error("Discord role assignment failed for role "+roleId+" (HTTP "+response.status+")");
  }
}
function validateInquiry(d) {
  return d && typeof d==="object" && [["businessName",2,120],["contactName",2,80],["discord",2,120],["message",10,2000]].every(([key,min,max])=>typeof d[key]==="string"&&d[key].trim().length>=min&&d[key].length<=max);
}
async function submitInquiry(env,payload,data) {
  const access=await firebaseToken(env);
  const root="https://firestore.googleapis.com/v1/projects/stucklevel75/databases/(default)/documents";
  const fields=Object.fromEntries(Object.entries({
    businessId:"digital-den",senderUid:"discord:"+payload.discordId,
    discordId:payload.discordId,discordUsername:payload.username||"",
    businessName:data.businessName,contactName:data.contactName,
    discord:data.discord,message:data.message,status:"new"
  }).map(([k,v])=>[k,fv(v)]));
  fields.createdAt={timestampValue:new Date().toISOString()};
  const response=await fetch(root+"/partnershipInquiries?documentId="+encodeURIComponent("digital-den_discord_"+payload.discordId),{
    method:"POST",headers:{Authorization:"Bearer "+access,"Content-Type":"application/json"},body:JSON.stringify({fields})
  });
  if(response.status===409)return {error:"You have already sent an inquiry. Contact staff on Discord for follow-up.",status:409};
  if(!response.ok)throw Error("Firestore inquiry creation failed");
  return {ok:true};
}
// Read-only diagnostics. Only the Firebase administrator can request these checks.
async function linkApplicantDiscord(env,request,ctx,actor="Bm2XwQBXXEePFaaMfLs5K5ck0HB2") {
 const d=await request.json();
 if(!d||typeof d.id!=="string"||!/^[A-Za-z0-9_-]{1,200}$/.test(d.id)||typeof d.discordId!=="string"||!/^\d{17,20}$/.test(d.discordId)||!["preview","confirm"].includes(d.action))return {error:"Enter a valid Discord user ID.",status:400};
 const root="https://firestore.googleapis.com/v1/projects/stucklevel75/databases/(default)/documents";
 const headers={Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"};
 const path=root+"/applications/"+encodeURIComponent(d.id);
 const read=await fetch(path,{headers,signal:AbortSignal.timeout(12000)});
 if(read.status===404)return {error:"Application not found.",status:404};
 if(!read.ok)throw Error("Application lookup failed");
 const record=await read.json(),f=record.fields||{};
 if(f.businessId?.stringValue!=="digital-den")return {error:"Application not found.",status:404};
 if(f.discordId?.stringValue)return {error:"This application already has a linked Discord account.",status:409};
 if(f.notificationStatus?.stringValue==="sending")return {error:"A decision is being processed. Refresh and try again.",status:409};
 if(!env.DISCORD_BOT_TOKEN) return {error:"Discord bot is not configured.",status:503};
 const memberResponse=await fetch("https://discord.com/api/v10/guilds/"+env.DISCORD_GUILD_ID+"/members/"+d.discordId,{headers:{Authorization:"Bot "+env.DISCORD_BOT_TOKEN},signal:AbortSignal.timeout(12000)});
 if(memberResponse.status===404)return {error:"This user is not a member of the Digital Den Discord server.",status:404};
 if(!memberResponse.ok)return {error:"Discord membership check failed. Try again later.",status:502};
 const member=await memberResponse.json(),user=member.user;
 if(!user||user.id!==d.discordId||user.bot||user.system||typeof user.username!=="string")return {error:"This account cannot be linked to an applicant.",status:400};
 const profile={discordId:user.id,username:user.username,displayName:member.nick||user.global_name||user.username};
 // Detect existing links before preview and again before confirmation.
 const query=await fetch(root+":runQuery",{method:"POST",headers,signal:AbortSignal.timeout(12000),body:JSON.stringify({structuredQuery:{from:[{collectionId:"applications"}],where:{fieldFilter:{field:{fieldPath:"discordId"},op:"EQUAL",value:fv(user.id)}}}})});
 if(!query.ok)throw Error("Duplicate link check failed");
 const matches=await query.json();
 if(matches.some(row=>row.document?.fields?.businessId?.stringValue==="digital-den"&&row.document.name!==record.name&&row.document.fields?.archivedHistory?.booleanValue!==true))return {error:"This Discord account is already linked to another Digital Den application.",status:409};
 if(d.action==="preview"){
  const proof=await signPayload(env.SESSION_SIGNING_SECRET,{aud:"dd-manual-link",applicationId:d.id,discordId:user.id,username:user.username,version:record.updateTime,exp:Date.now()+120000});
  return {ok:true,profile,proof};
 }
 const [body,sig,...rest]=typeof d.proof==="string"&&d.proof.length<4000?d.proof.split("."):[];
 if(!body||!sig||rest.length)return {error:"Preview the Discord account again.",status:400};
 const expected=await hmac(env.SESSION_SIGNING_SECRET,body);
 let diff=sig.length^expected.length;for(let i=0;i<expected.length;i++)diff|=expected.charCodeAt(i)^(sig.charCodeAt(i)||0);
 if(diff)return {error:"Invalid confirmation. Preview again.",status:400};
 let proof;try{proof=JSON.parse(new TextDecoder().decode(unb64url(body)))}catch{return {error:"Invalid confirmation.",status:400}}
 if(proof.aud!=="dd-manual-link"||proof.applicationId!==d.id||proof.discordId!==user.id||proof.username!==user.username||proof.version!==record.updateTime||proof.exp<=Date.now())return {error:"The application or Discord account changed, or confirmation expired. Preview again.",status:409};
 const sendReceipt=(f.status?.stringValue||"pending")==="pending"&&f.receiptStatus?.stringValue!=="sent";
 const fields={...(sendReceipt?{receiptStatus:fv("sending")}:{receiptStatus:fv(f.receiptStatus?.stringValue||"not_sent")}),discordId:fv(user.id),discordUsername:fv(user.username),discordVerified:fv(true),discordVerificationMethod:fv("manual"),discordLinkedBy:fv(actor),discordLinkedAt:{timestampValue:new Date().toISOString()}};
 // A create-only reservation prevents two manual links racing for the same account.
 const reservation=root+"/digitalDenDiscordLinks/"+user.id;
 const commit=await fetch(root+":commit",{method:"POST",headers,signal:AbortSignal.timeout(12000),body:JSON.stringify({writes:[
 {update:{name:reservation.slice("https://firestore.googleapis.com/v1/".length),fields:{applicationId:fv(d.id)}},currentDocument:{exists:false}},
 {update:{name:record.name,fields},updateMask:{fieldPaths:Object.keys(fields)},currentDocument:{updateTime:record.updateTime}}
 ]})});
 if(!commit.ok){if([400,409,412].includes(commit.status))return {error:"The account is already reserved or the application changed. Refresh before retrying.",status:409};throw Error("Could not save Discord link")}
 if(sendReceipt)ctx.waitUntil(sendApplicationReceipt(env,path,user.id,headers));
 return {ok:true,profile};
}

async function applicationDecision(env,request,actor="Bm2XwQBXXEePFaaMfLs5K5ck0HB2") {
 const d=await request.json();
 if(typeof d.id!=="string"||! /^[A-Za-z0-9_-]{1,200}$/.test(d.id)||!["accepted","denied"].includes(d.status)||typeof d.message!=="string"||!d.message.trim()||d.message.length>1900)return {error:"Invalid decision or message",status:400};
 const root="https://firestore.googleapis.com/v1/projects/stucklevel75/databases/(default)/documents/applications/"+encodeURIComponent(d.id);
 const headers={Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"};
 const read=await fetch(root,{headers});if(!read.ok)return {error:"Application not found",status:404};
 const record=await read.json(),f=record.fields||{};
 if(f.businessId?.stringValue!=="digital-den")return {error:"Application not found",status:404};
 if(f.archived?.booleanValue===true)return {error:"Restore the application before making a decision.",status:409};
 if([f.applicationDiscordStatus?.stringValue,f.receiptStatus?.stringValue,f.notificationStatus?.stringValue].includes("sending"))return {error:"Application delivery is in progress. Refresh and retry.",status:409};
 const old=f.status?.stringValue||"pending";
 if(d.retry===true&&old!==d.status)return {error:"Save the decision first",status:409};
 if(d.retry!==true&&old===d.status)return {error:"Decision already saved. Use resend if needed.",status:409};
 const patch=async(fields,version)=>{const q=new URLSearchParams();for(const k of Object.keys(fields))q.append("updateMask.fieldPaths",k);if(version)q.set("currentDocument.updateTime",version);const r=await fetch(root+"?"+q,{method:"PATCH",headers,body:JSON.stringify({fields})});if(!r.ok)throw Error("Application changed or could not be saved");return r.json()};
 const saved=await patch({status:fv(d.status),reviewedAt:{timestampValue:new Date().toISOString()},reviewedBy:fv(actor),notificationStatus:fv("sending"),notificationMessage:fv(d.message)},record.updateTime);
 const id=f.discordId?.stringValue||"";
 let delivery="not_verified",roleStatus="not_applicable";
 const api=async(path,method="GET",body)=>{const r=await fetch("https://discord.com/api/v10"+path,{method,signal:AbortSignal.timeout(10000),headers:{Authorization:"Bot "+env.DISCORD_BOT_TOKEN,"Content-Type":"application/json"},...(body?{body:JSON.stringify(body)}:{})});if(!r.ok)throw Error("Discord HTTP "+r.status);return r.status===204?null:r.json()};
 if(/^\d{15,22}$/.test(id)){
  if(d.status==="accepted"){try{
   const base="/guilds/"+env.DISCORD_GUILD_ID;
   const roles=await api(base+"/roles"),employee=roles.filter(r=>staffRoleName(r)==="sales associate"),trainees=roles.filter(r=>staffRoleName(r)==="trainee");
   if(employee.length!==1||trainees.length>1||employee[0].managed)throw Error("Sales Associate or Trainee role configuration ambiguous");
   let trainee=trainees[0];if(!trainee)trainee=await api(base+"/roles","POST",{name:"📚 Trainee",color:16711680,permissions:employee[0].permissions});
   if(trainee.managed)throw Error("Trainee role is managed");
   await api(base+"/roles/"+trainee.id,"PATCH",{name:"📚 Trainee",color:16711680,permissions:employee[0].permissions});
   const channels=await api(base+"/channels");
   for(const ch of channels){const overwrites=ch.permission_overwrites||[],source=overwrites.find(o=>o.type===0&&o.id===employee[0].id),target=overwrites.find(o=>o.type===0&&o.id===trainee.id);if(source&&(!target||source.allow!==target.allow||source.deny!==target.deny))await api("/channels/"+ch.id+"/permissions/"+trainee.id,"PUT",{type:0,allow:source.allow,deny:source.deny});else if(!source&&target)await api("/channels/"+ch.id+"/permissions/"+trainee.id,"DELETE")}
   await api(base+"/members/"+id+"/roles/"+trainee.id,"PUT");await api(base+"/members/"+id+"/roles/1572467945097920664","DELETE");roleStatus="assigned";
  }catch(e){console.error("Trainee assignment",e.message);roleStatus="failed"}}
  try{const dm=await api("/users/@me/channels","POST",{recipient_id:id});await api("/channels/"+dm.id+"/messages","POST",{content:d.message,allowed_mentions:{parse:[]}});delivery="sent"}catch(e){console.error("Application DM",e.message);delivery="failed"}
 }
 const finalized=await patch({notificationStatus:fv(delivery),roleStatus:fv(roleStatus)},saved.updateTime);
 try{
 if(d.status==="denied"&&delivery==="sent"){
  const historyName=finalized.name.slice(0,finalized.name.lastIndexOf("/")+1)+"archived_"+crypto.randomUUID();
  const writes=[{update:{name:historyName,fields:{...finalized.fields,archived:fv(true),archivedHistory:fv(true),archivedAt:{timestampValue:new Date().toISOString()}}},currentDocument:{exists:false}},{delete:finalized.name,currentDocument:{updateTime:finalized.updateTime}}];
  if(f.discordVerificationMethod?.stringValue==="manual"){
   const reservationName="projects/stucklevel75/databases/(default)/documents/digitalDenDiscordLinks/"+id;
   const reservation=await fetch("https://firestore.googleapis.com/v1/"+reservationName,{headers,signal:AbortSignal.timeout(10000)});
   if(reservation.ok){const link=await reservation.json();if(link.fields?.applicationId?.stringValue===d.id)writes.push({delete:reservationName,currentDocument:{updateTime:link.updateTime}})}
   else if(reservation.status!==404)return {ok:true,delivery,roleStatus,deleted:false,warning:"Rejection sent; automatic archive could not check the Discord link."};
  }
  const removed=await fetch("https://firestore.googleapis.com/v1/projects/stucklevel75/databases/(default)/documents:commit",{method:"POST",headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({writes})});
  if(!removed.ok)return {ok:true,delivery,roleStatus,deleted:false,warning:"Rejection sent; automatic archive failed. The original application is retained."};
  return {ok:true,delivery,roleStatus,deleted:false,archived:true};
 }
 return {ok:true,delivery,roleStatus,deleted:false};
 }finally{
  if(!actor.startsWith("discord:")&&f.applicationDiscordMarker?.stringValue){
   try{
    const channel=await applicationReviewChannel(env);
    if(channel===f.applicationDiscordChannelId?.stringValue)await applicationMessageRefresh(env,channel,f.applicationDiscordMessageId?.stringValue);
   }catch(e){console.error("Application status display",e.message)}
  }
 }
}


async function verifyAdminToken(env,token) {
  if(typeof token!=="string"||token.length>5000)return false;
  const parts=token.split(".");
  if(parts.length!==3)return false;
  try {
    const header=JSON.parse(new TextDecoder().decode(unb64url(parts[0])));
    const claims=JSON.parse(new TextDecoder().decode(unb64url(parts[1])));
    const project=JSON.parse(env.FIREBASE_SERVICE_ACCOUNT).project_id;
    const now=Math.floor(Date.now()/1000);
    if(header.alg!=="RS256"||!header.kid||claims.aud!==project||claims.iss!=="https://securetoken.google.com/"+project||claims.sub!=="Bm2XwQBXXEePFaaMfLs5K5ck0HB2"||claims.exp<=now||claims.iat>now||claims.auth_time>now)return false;
    const keysResponse=await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
    if(!keysResponse.ok)return false;
    const keys=await keysResponse.json();
    const jwk=keys.keys?.find(k=>k.kid===header.kid);
    if(!jwk)return false;
    const key=await crypto.subtle.importKey("jwk",jwk,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5",key,unb64url(parts[2]),encoder.encode(parts[0]+"."+parts[1]));
  }catch{return false;}
}
async function botDiagnostics(env) {
  const roles=[{name:"Member",id:"1572372330707947791"},{name:"Job Applicant",id:"1572467945097920664"},{name:"Business Contact",id:"1572468132562337803"}];
  if(!env.DISCORD_BOT_TOKEN)return {ok:false,error:"Bot token is missing in Cloudflare."};
  const headers={Authorization:"Bot "+env.DISCORD_BOT_TOKEN};
  const [botResponse,guildResponse,rolesResponse]=await Promise.all([
    fetch("https://discord.com/api/v10/users/@me",{headers}),
    fetch("https://discord.com/api/v10/guilds/"+env.DISCORD_GUILD_ID+"/members/"+encodeURIComponent((await (await fetch("https://discord.com/api/v10/users/@me",{headers})).json()).id),{headers}),
    fetch("https://discord.com/api/v10/guilds/"+env.DISCORD_GUILD_ID+"/roles",{headers})
  ]);
  if(!botResponse.ok)return {ok:false,error:"Discord rejected the bot token (HTTP "+botResponse.status+")."};
  if(!guildResponse.ok||!rolesResponse.ok)return {ok:false,error:"Bot cannot access server or roles (HTTP "+guildResponse.status+"/"+rolesResponse.status+")."};
  const bot=await botResponse.json(),member=await guildResponse.json(),guildRoles=await rolesResponse.json();
  const botRoles=guildRoles.filter(r=>member.roles.includes(r.id));
  const highest=Math.max(0,...botRoles.map(r=>r.position));
  const admin=botRoles.some(r=>(BigInt(r.permissions)&8n)!==0n);
  const manage=admin||botRoles.some(r=>(BigInt(r.permissions)&(1n<<28n))!==0n);
  const checks=roles.map(r=>{
    const found=guildRoles.find(x=>x.id===r.id);
    return {name:r.name,exists:!!found,assignable:!!found&&manage&&highest>found.position,reason:!found?"Role not found":!manage?"Bot needs Manage Roles":highest<=found.position?"Move the bot's highest role above this role":"Ready"};
  });
  return {ok:checks.every(r=>r.assignable),botName:bot.username,manageRoles:manage,roles:checks};
}

const ANNOUNCEMENT_CHANNELS={public:"1572372341806338219",staff:"1572372383161909290",restock:"1572372357748891648"};
const ANNOUNCEMENT_COLLECTION="digitalDenAnnouncements";
const firestoreRoot="https://firestore.googleapis.com/v1/projects/stucklevel75/databases/(default)/documents";
const fieldValue=value=>typeof value==="string"?{stringValue:value}:typeof value==="boolean"?{booleanValue:value}:{nullValue:null};
const fromFields=fields=>Object.fromEntries(Object.entries(fields||{}).map(([k,v])=>[k,v.stringValue??v.booleanValue??null]));
async function announcementStore(env,path,method="GET",body) {
 const access=await firebaseToken(env);
 const response=await fetch(firestoreRoot+"/"+ANNOUNCEMENT_COLLECTION+path,{method,signal:AbortSignal.timeout(10000),headers:{Authorization:"Bearer "+access,...(body?{"Content-Type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});
 if(!response.ok){if(response.status===404)return null;throw Error("Announcement database request failed (HTTP "+response.status+")")}
 return method==="DELETE"?{}:response.json();
}
function announcementData(value) {return {fields:Object.fromEntries(Object.entries(value).map(([k,v])=>[k,fieldValue(v)]))};}
async function discordAnnouncement(env,channel,id,method,body) {
 if(!env.DISCORD_BOT_TOKEN)throw Error("Discord bot token is not configured");
 const response=await fetch("https://discord.com/api/v10/channels/"+ANNOUNCEMENT_CHANNELS[channel]+"/messages"+(id?"/"+encodeURIComponent(id):""),{
  method,signal:AbortSignal.timeout(10000),headers:{Authorization:"Bot "+env.DISCORD_BOT_TOKEN,...(body?{"Content-Type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})
 });
 if(method==="DELETE"&&response.status===404)return {alreadyMissing:true};
 if(!response.ok)throw Error("Discord "+method+" failed (HTTP "+response.status+"). Check the bot message and channel.");
 return method==="DELETE"?{}:response.json();
}

const STAFF_PING_PATH=firestoreRoot+"/digitalDenDiscordConfig/staffPingRole";
const STAFF_POSITIONS=["store owner","store manager","sales associate","trainee","security officer","security"];
const STAFF_ROLE_NAME="Staff";
async function staffPingDocument(env,path=STAFF_PING_PATH){
 const r=await fetch(path,{headers:{Authorization:"Bearer "+await firebaseToken(env)},signal:AbortSignal.timeout(10000)});
 if(r.status===404)return null;if(!r.ok)throw Error("Staff role status could not be read.");return r.json();
}
async function staffPingPatch(env,doc,values,path=STAFF_PING_PATH){
 const q=new URLSearchParams(doc?{"currentDocument.updateTime":doc.updateTime}:{"currentDocument.exists":"false"});
 for(const k of Object.keys(values))q.append("updateMask.fieldPaths",k);
 const r=await fetch(path+"?"+q,{method:"PATCH",headers:{Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"},body:JSON.stringify(announcementData(values)),signal:AbortSignal.timeout(10000)});
 if(r.status===409||r.status===412)return null;
 if(!r.ok)throw Error("Staff role status could not be saved.");return r.json();
}
function staffPositionIds(roles){
 const groups=["store owner","store manager","sales associate","trainee","security"].map(name=>roles.filter(r=>!r.managed&&(name==="security"?["security","security officer"].includes(staffRoleName(r)):staffRoleName(r)===name)));
 if(groups.some(g=>g.length>1)||groups.slice(0,3).some(g=>g.length!==1))throw Error("Staff position roles are missing or ambiguous. Review Discord roles.");
 return new Set(groups.flat().map(r=>r.id));
}
function findStaffPingRole(roles,channels){
 const matches=roles.filter(r=>staffRoleName(r)==="staff");
 if(matches.length>1)throw Error("Multiple Staff roles exist. Review Discord roles.");
 const role=matches[0];
 if(role&&(role.managed||BigInt(role.permissions||"0")!==0n||channels.some(c=>(c.permission_overwrites||[]).some(o=>o.type===0&&o.id===role.id&&(BigInt(o.allow||"0")!==0n||BigInt(o.deny||"0")!==0n)))))throw Error("The existing Staff role has permissions or channel overrides. Keep the ping role permission-free.");
 return role;
}
async function staffPingSnapshot(env){
 const base="/guilds/"+env.DISCORD_GUILD_ID;
 const [roles,channels,bot]=await Promise.all([loaAPI(env,base+"/roles"),loaAPI(env,base+"/channels"),loaAPI(env,"/users/@me")]);
 const positions=staffPositionIds(roles),role=findStaffPingRole(roles,channels);
 return {base,roles,channels,bot,positions,role};
}
async function syncStaffPing(env,force=false){
 const oldDoc=await staffPingDocument(env),old=fromFields(oldDoc?.fields);
 const now=Date.now();
 if(Date.parse(old.leaseUntil||"")>now)return {ok:false,status:"syncing",roleId:old.roleId||"",message:"Staff role sync is already running."};
 if(!force&&Date.parse(old.lastAttemptAt||"")>now-15*60000)return {ok:old.status==="ready",...old};
 let claim=await staffPingPatch(env,oldDoc,{status:"syncing",lastAttemptAt:new Date(now).toISOString(),leaseUntil:new Date(now+4*60000).toISOString()});
 if(!claim)return {ok:false,status:"syncing",message:"Staff role sync is already running."};
 let roleId=old.roleId||"";
 try{
  const cfg=await staffPingSnapshot(env);
  let role=cfg.role;
  if(!role)role=await loaAPI(env,cfg.base+"/roles","POST",{name:STAFF_ROLE_NAME,permissions:"0",mentionable:false,hoist:false});
  if(!role?.id)throw Error("Discord did not create the Staff role.");
  roleId=role.id;
  if(role.name!==STAFF_ROLE_NAME||role.mentionable)role=await loaAPI(env,cfg.base+"/roles/"+role.id,"PATCH",{name:STAFF_ROLE_NAME,mentionable:false});
  claim=await staffPingPatch(env,claim,{roleId});
  if(!claim)throw Error("Staff role sync changed; retry.");
  const members=[];let after="";
  for(let page=0;page<20;page++){
   let batch;
   try{batch=await loaAPI(env,cfg.base+"/members?limit=1000"+(after?"&after="+encodeURIComponent(after):""))}catch(e){throw Error("Staff role exists, but member listing failed. Enable the bot's Server Members Intent and retry ("+e.message+").")}
   if(!Array.isArray(batch))throw Error("Discord member listing was incomplete.");
   members.push(...batch);
   if(batch.length<1000){after="";break}
   const last=batch[batch.length-1]?.user?.id;if(!last||last===after)throw Error("Discord member listing was incomplete.");after=last;
  }
  if(after)throw Error("Staff member list exceeds the safe sync limit.");
  const changes=[];
  let employees=0;
  for(const m of members){
   if(!m.user?.id||!Array.isArray(m.roles))throw Error("Discord member listing was incomplete.");
   const shouldHave=!m.user.bot&&m.roles.some(id=>cfg.positions.has(id));
   const has=m.roles.includes(roleId);
   if(shouldHave)employees++;
   if(shouldHave!==has)changes.push({id:m.user.id,add:shouldHave});
  }
  // Remove former employees before adding current ones; never change position roles.
  changes.sort((a,b)=>Number(a.add)-Number(b.add));
  for(const c of changes.slice(0,20))await loaAPI(env,cfg.base+"/members/"+c.id+"/roles/"+roleId,c.add?"PUT":"DELETE");
  const complete=changes.length<=20;
  const status=complete?"ready":"pending",message=complete?"@Staff synced to "+employees+" employee(s).":"@Staff sync is continuing in batches.";
  const saved=await staffPingPatch(env,claim,{roleId,status,message,employeeCount:String(employees),leaseUntil:"",lastAttemptAt:complete?new Date().toISOString():"",...(complete?{lastSyncedAt:new Date().toISOString()}:{})});
  if(!saved)throw Error("Staff role sync status changed; retry.");
  return {ok:complete,status,roleId,message,employeeCount:String(employees)};
 }catch(e){
  const message=String(e.message||"Staff role sync failed.").slice(0,500);
  if(claim)await staffPingPatch(env,claim,{roleId,status:"error",message,leaseUntil:""}).catch(()=>{});
  console.error("Staff ping role sync",message);
  return {ok:false,status:"error",roleId,message};
 }
}
const MANAGEMENT_PATH=firestoreRoot+"/digitalDenDiscordConfig/managementPingRole";
async function syncManagementPing(env){
 const base="/guilds/"+env.DISCORD_GUILD_ID;
 const doc=await staffPingDocument(env,MANAGEMENT_PATH),old=fromFields(doc?.fields);
 if(Date.parse(old.leaseUntil||"")>Date.now())return;
 let lease=await staffPingPatch(env,doc,{status:"syncing",leaseUntil:new Date(Date.now()+240000).toISOString()},MANAGEMENT_PATH);
 if(!lease)return;
 let roleId=old.roleId||"";
 try{
  const [guild,roles,channels]=await Promise.all([loaAPI(env,base),loaAPI(env,base+"/roles"),loaAPI(env,base+"/channels")]);
  const managers=roles.filter(r=>!r.managed&&staffRoleName(r)==="store manager");
  if(!guild.owner_id||managers.length!==1)throw Error("Cannot verify owner and Store Manager role.");
  const matches=roles.filter(r=>staffRoleName(r)==="management");
  if(matches.length>1||matches.some(r=>r.id!==roleId))throw Error("An existing Management role needs review.");
  if(roleId&&!matches.length)throw Error("Management role was removed or renamed.");
  const role=matches[0]||await loaAPI(env,base+"/roles","POST",{name:"Management",permissions:"0",mentionable:false,hoist:false});
  if(!role?.id||role.managed||role.mentionable||role.permissions!=="0"||channels.some(c=>(c.permission_overwrites||[]).some(o=>o.id===role.id)))throw Error("Management role needs permission review.");
  roleId=role.id;
  lease=await staffPingPatch(env,lease,{roleId},MANAGEMENT_PATH);
  if(!lease)throw Error("Management sync changed.");
  const changes=[];let count=0,owner=false,after="";
  for(let page=0;page<20;page++){
   const batch=await loaAPI(env,base+"/members?limit=1000"+(after?"&after="+encodeURIComponent(after):""));
   if(!Array.isArray(batch))throw Error("Incomplete member listing.");
   for(const m of batch){
    if(!m.user?.id||!Array.isArray(m.roles))throw Error("Incomplete member record.");
    const isOwner=m.user.id===guild.owner_id;
    const wanted=!m.user.bot&&(isOwner||m.roles.includes(managers[0].id));
    if(wanted){count++;if(isOwner)owner=true}
    if(wanted!==m.roles.includes(roleId))changes.push({id:m.user.id,add:wanted});
   }
   if(batch.length<1000){after="";break}
   after=batch.at(-1).user.id;
  }
  if(!owner||after)throw Error("Incomplete management membership.");
  changes.sort((a,b)=>Number(a.add)-Number(b.add));
  for(const c of changes.slice(0,15))await loaAPI(env,base+"/members/"+c.id+"/roles/"+roleId,c.add?"PUT":"DELETE");
  const complete=changes.length<=15;
  const result=await staffPingPatch(env,lease,{roleId,status:complete?"ready":"pending",memberCount:String(count),leaseUntil:"",message:"",lastAttemptAt:new Date().toISOString()},MANAGEMENT_PATH);
  if(complete&&result&&(!old.roleId||changes.length||old.status!=="ready"))console.log("Management role synced",roleId,"members",count,"changes",changes.length);
 }catch(e){
  if(lease)await staffPingPatch(env,lease,{status:"error",message:String(e.message).slice(0,200),leaseUntil:""},MANAGEMENT_PATH).catch(()=>{});
  throw e;
 }
}
async function staffPingForAnnouncement(env){
 let state=fromFields((await staffPingDocument(env))?.fields);
 if(state.status!=="ready"){
  const result=await syncStaffPing(env,true);
  if(!result.ok)throw Error(result.message||"Wait for Staff role sync or use Sync Staff Role.");
  state=result;
 }
 const cfg=await staffPingSnapshot(env);
 if(!cfg.role||cfg.role.id!==state.roleId)throw Error("Staff role changed. Sync Staff Role and retry.");
 const channel=cfg.channels.find(c=>c.id===ANNOUNCEMENT_CHANNELS.staff&&c.type===0);
 if(!channel)throw Error("Private Staff Updates channel is missing.");
 const view=1024n,overwrites=channel.permission_overwrites||[],everyone=overwrites.find(o=>o.id===env.DISCORD_GUILD_ID&&o.type===0);
 const botRoles=cfg.roles.filter(r=>r.managed&&r.tags?.bot_id===cfg.bot?.id).map(r=>r.id);
 const allowed=new Set([...cfg.positions,cfg.role.id,cfg.bot?.id,...botRoles]);
 const visible=o=>(BigInt(o.allow||"0")&view)!==0n;
 if(!everyone||(BigInt(everyone.deny||"0")&view)===0n||visible(everyone)||overwrites.some(o=>visible(o)&&!allowed.has(o.id)))throw Error("Private Staff Updates is not restricted to staff. Review the channel's View Channel permissions before publishing a sale.");
 // A permission-free Staff role is for pings only; existing position roles retain their channel access.
 const missing=cfg.roles.filter(r=>cfg.positions.has(r.id)&&(BigInt(r.permissions||"0")&8n)===0n&&!overwrites.some(o=>o.type===0&&o.id===r.id&&visible(o)&&(BigInt(o.deny||"0")&view)===0n));
 if(missing.length)throw Error("Private Staff Updates needs View Channel access for: "+missing.map(r=>r.name).join(", ")+". Update the existing staff channel permissions.");
 // A non-mentionable role prevents public spam. The bot must be allowed to mention roles.
 const member=await loaAPI(env,cfg.base+"/members/"+cfg.bot.id);
 const basePerm=cfg.roles.filter(r=>r.id===env.DISCORD_GUILD_ID||member.roles.includes(r.id)).reduce((p,r)=>p|BigInt(r.permissions||"0"),0n);
 if((basePerm&8n)===0n){
  let perms=(basePerm&~BigInt(everyone.deny||"0"))|BigInt(everyone.allow||"0"),allow=0n,deny=0n;
  for(const o of overwrites.filter(o=>o.type===0&&member.roles.includes(o.id))){allow|=BigInt(o.allow||"0");deny|=BigInt(o.deny||"0")}
  perms=(perms&~deny)|allow;
  const userOverride=overwrites.find(o=>o.type===1&&o.id===cfg.bot.id);
  if(userOverride)perms=(perms&~BigInt(userOverride.deny||"0"))|BigInt(userOverride.allow||"0");
  if((perms&131072n)===0n)throw Error("The bot needs Mention Everyone, Here, and All Roles permission in Private Staff Updates.");
 }
 return cfg.role.id;
}
function saleExpiryLabel(iso){return "<t:"+Math.floor(Date.parse(iso)/1000)+":F> (<t:"+Math.floor(Date.parse(iso)/1000)+":R>)";}
function discordBody(item,roleId="",expired=false,notify=true){
 const sale=item.type==="sale",title=sale?(expired?"🔴 EXPIRED · ":"🟢 SALE · ")+item.title:item.title;
 const mention=notify&&!expired?item.mention:"none";
 const content=mention==="everyone"?"@everyone":mention==="staff"&&roleId?"<@&"+roleId+">":"";
 const embed={title:title.slice(0,256),...(item.message?{description:item.message}:{}),color:sale?(expired?0xe74c3c:0x2ecc71):0x9d55db,footer:{text:"Remington's Digital Den"}};
 if(sale){
  embed.fields=[{name:expired?"Sale ended":"Sale ends",value:saleExpiryLabel(item.expiresAt)},...(expired?[{name:"Status",value:"Expired — stop using this ad."}]:[{name:"Copy & paste ad",value:"```\n"+item.adText+"\n```"}])];
 }
 return {content,allowed_mentions:{parse:mention==="everyone"?["everyone"]:[],roles:mention==="staff"&&roleId?[roleId]:[]},embeds:[embed]};
}
async function announcementPatch(env,doc,values){
 const id=doc.name.split("/").pop(),q=new URLSearchParams({"currentDocument.updateTime":doc.updateTime});
 for(const key of Object.keys(values))q.append("updateMask.fieldPaths",key);
 const r=await fetch(firestoreRoot+"/"+ANNOUNCEMENT_COLLECTION+"/"+id+"?"+q,{method:"PATCH",headers:{Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"},body:JSON.stringify(announcementData(values)),signal:AbortSignal.timeout(10000)});
 if(r.status===409||r.status===412)return null;
 if(!r.ok)throw Error("Announcement status could not be saved.");return r.json();
}
async function expireSale(env,doc,roleId){
 const item=fromFields(doc.fields),id=doc.name.split("/").pop(),now=Date.now();
 if(item.type!=="sale"||item.expirationPending!==true||!["published","expired","expiring"].includes(item.status)||!(Date.parse(item.expiresAt)<=now)||Date.parse(item.expirationLeaseUntil||"")>now)return;
 let claim=await announcementPatch(env,doc,{status:item.status==="published"?"expiring":item.status,expirationLeaseUntil:new Date(now+4*60000).toISOString()});
 if(!claim)return;
 try{
  if(item.status!=="expired"){
   try{await discordAnnouncement(env,"staff",item.discordMessageId,"PATCH",discordBody(item,"",true,false))}
   catch(e){if(!String(e.message).includes("HTTP 404"))throw e}
   claim=await announcementPatch(env,claim,{status:"expired",updatedAt:new Date().toISOString()});
   if(!claim)return;
  }
  roleId=roleId||await staffPingForAnnouncement(env);
  const marker="Sale expiry · "+id;
  // Recover a sent reminder after a transient Firestore failure without pinging twice.
  const recent=await loaAPI(env,"/channels/"+ANNOUNCEMENT_CHANNELS.staff+"/messages?limit=100");
  const prior=recent.find(m=>m.embeds?.some(e=>e.footer?.text===marker)&&m.author?.bot);
  let alertId=prior?.id||"";
  if(!alertId){
   const sent=await discordAnnouncement(env,"staff","","POST",{nonce:id.replace(/-/g,"").slice(0,24),enforce_nonce:true,content:"<@&"+roleId+"> Sale expired — stop using this ad.",allowed_mentions:{parse:[],roles:[roleId]},embeds:[{title:"🔴 "+item.title.slice(0,250),description:"This sale has ended. Do not post its ad or use its sale pricing.",color:0xe74c3c,fields:[{name:"Expired",value:saleExpiryLabel(item.expiresAt)}],footer:{text:marker}}]});
   alertId=sent.id;
  }
  if(!alertId)throw Error("Discord did not return an expiry alert ID.");
  await announcementPatch(env,claim,{expirationPending:false,expirationLeaseUntil:"",expiryAlertId:alertId,expiryAlertSentAt:new Date().toISOString(),expirationError:""});
 }catch(e){
  if(claim)await announcementPatch(env,claim,{expirationLeaseUntil:"",expirationError:String(e.message||"Sale expiration failed.").slice(0,300)}).catch(()=>{});
  console.error("Sale expiration",id,e.message);
 }
}
async function saleAnnouncementTick(env){
 const headers={Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"};
 const q=await fetch(firestoreRoot+":runQuery",{method:"POST",headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({structuredQuery:{from:[{collectionId:ANNOUNCEMENT_COLLECTION}],where:{fieldFilter:{field:{fieldPath:"expirationPending"},op:"EQUAL",value:{booleanValue:true}}}}})});
 if(!q.ok)throw Error("Sale expiration query failed (HTTP "+q.status+").");
 const due=(await q.json()).map(x=>x.document).filter(d=>d&&Date.parse(d.fields?.expiresAt?.stringValue||"")<=Date.now()&&!(Date.parse(d.fields?.expirationLeaseUntil?.stringValue||"")>Date.now())).slice(0,10);
 if(!due.length)return;
 for(const doc of due)await expireSale(env,doc,"");
}
async function handleAnnouncement(env,request){
 const url=new URL(request.url),parts=url.pathname.split("/").filter(Boolean),id=parts[2]||"",method=request.method;
 if(method==="GET"&&!id){
  const docs=[];let page="";
  do{const result=await announcementStore(env,"?pageSize=100"+(page?"&pageToken="+encodeURIComponent(page):""));docs.push(...(result?.documents||[]));page=result?.nextPageToken||""}while(page);
  return {items:docs.map(d=>({id:d.name.split("/").pop(),...fromFields(d.fields)})).sort((a,b)=>(b.updatedAt||"").localeCompare(a.updatedAt||""))};
 }
 if(!["POST","PATCH","DELETE"].includes(method))return {error:"Unsupported action",status:405};
 if(id&&!/^[a-f0-9-]{36}$/.test(id))return {error:"Invalid announcement",status:400};
 const existing=id?await announcementStore(env,"/"+id):null;
 if(id&&!existing)return {error:"Announcement not found",status:404};
 const old=existing?fromFields(existing.fields):null;
 if(old&&(old.status==="expiring"||Date.parse(old.expirationLeaseUntil||"")>Date.now()||old.status==="expired"&&old.expirationPending===true))return {error:"This sale is being expired. Refresh in a few minutes.",status:409};
 if(method==="DELETE"){
  if(["published","expired"].includes(old?.status)&&old.discordMessageId)await discordAnnouncement(env,old.channel,old.discordMessageId,"DELETE");
  await announcementStore(env,"/"+id,"DELETE");return {ok:true};
 }
 if(Number(request.headers.get("Content-Length")||0)>12000)return {error:"Message too large",status:413};
 const data=await request.json(),title=typeof data.title==="string"?data.title.trim():"",message=typeof data.message==="string"?data.message.trim():"";
 const type=data.type==="sale"?"sale":"announcement",sale=type==="sale";
 const channel=sale?"staff":data.channel,mention=sale?"staff":data.mention||"none",action=data.action||"draft";
 const adText=sale&&typeof data.adText==="string"?data.adText:"";
 const expiresAt=sale&&typeof data.expiresAt==="string"&&Number.isFinite(Date.parse(data.expiresAt))?new Date(data.expiresAt).toISOString():"";
 if(title.length>(sale?238:256)||message.length>4000||adText.length>990||!["public","staff"].includes(channel)||!["none","everyone","staff"].includes(mention)||mention==="staff"&&channel!=="staff"||!["draft","publish"].includes(action))return {error:"Check the title, message length, ad length, channel, and notification.",status:400};
 if(action==="publish"){
  if(!title)return {error:"Enter a title before publishing.",status:400};
  if(!sale&&!message)return {error:"Enter a message before publishing.",status:400};
  if(sale&&(!adText.trim()||adText.includes("```")||!expiresAt||Date.parse(expiresAt)<=Date.now()))return {error:"Enter a future sale expiration and copy-ready ad (1–990 characters, no triple backticks).",status:400};
 }else if(!title&&!message&&!adText.trim()&&!expiresAt)return {error:"Enter some content before saving a draft.",status:400};
 if(old?.status==="expired")return {error:"Expired sales cannot be republished. Create a new sale.",status:409};
 if(old?.status==="published"&&(channel!==old.channel||type!==(old.type||"announcement")))return {error:"Published announcements cannot change channel or type.",status:400};
 if(old?.status==="published"&&action==="draft")return {error:"Published announcements cannot become drafts.",status:400};
 const now=new Date().toISOString(),record={type,title,message,channel,mention,adText,expiresAt,status:action==="publish"?"published":"draft",updatedAt:now,createdAt:old?.createdAt||now,discordMessageId:old?.discordMessageId||"",expirationPending:sale&&action==="publish",expirationLeaseUntil:"",expirationError:"",expiryAlertId:"",expiryAlertSentAt:""};
 if(action==="publish"){
  const roleId=mention==="staff"?await staffPingForAnnouncement(env):"";
  const sent=await discordAnnouncement(env,channel,old?.discordMessageId||"",old?.discordMessageId?"PATCH":"POST",discordBody(record,roleId,false,!old?.discordMessageId));
  record.discordMessageId=sent.id;
 }
 const target=id||crypto.randomUUID();
 const q=new URLSearchParams(existing?{"currentDocument.updateTime":existing.updateTime}:{"currentDocument.exists":"false"});
 for(const k of Object.keys(record))q.append("updateMask.fieldPaths",k);
 await announcementStore(env,"/"+target+"?"+q,"PATCH",announcementData(record));
 return {ok:true,id:target,item:{...record,id:target}};
}


const RESTOCK_CHANNEL="1572372357748891648";
const RESTOCK_MANAGER_ROLE="1572372322092974154";
const RESTOCK_COLLECTION="digitalDenRestockRequests";
const inventory=makeInventory({firebaseToken,firestoreRoot,discord:loaAPI,staffRoleName,restockChannel:RESTOCK_CHANNEL});
const restockReply=(data,status=200)=>json(data,status);
const restockMessage=(content,ephemeral=true)=>({type:4,data:{content,flags:ephemeral?64:0,allowed_mentions:{parse:[]}}});
function restockButtons(id,status) {
 return [{type:1,components:["approved","denied","restocked"].map(action=>({type:2,style:action==="approved"?3:action==="denied"?4:1,label:action==="approved"?"Approve":action==="denied"?"Deny":"Restocked",custom_id:"restock:"+action+":"+id,disabled:status!=="pending"&&!(status==="approved"&&action==="restocked")}))}];
}
function restockEmbed(item) {
 return [{title:"Restock Request",color:item.status==="restocked"?0x2ecc71:item.status==="denied"?0xe74c3c:0x9d55db,fields:[{name:"Item",value:item.item},...(item.reportedQuantity!==undefined&&item.reportedQuantity!==null?[{name:"Remaining stock",value:String(item.reportedQuantity)}]:[]),{name:"Requested by",value:"<@"+item.requester+">"},{name:"Status",value:item.status.charAt(0).toUpperCase()+item.status.slice(1)}],footer:{text:"Remington's Digital Den"}}];
}
async function restockFirestore(env,id,method="GET",value) {
 const access=await firebaseToken(env),url=firestoreRoot+"/"+RESTOCK_COLLECTION+"/"+encodeURIComponent(id);
 const response=await fetch(url,{method,headers:{Authorization:"Bearer "+access,...(value?{"Content-Type":"application/json"}:{})},...(value?{body:JSON.stringify(announcementData(value))}:{})});
 if(response.status===404)return null;
 if(!response.ok)throw Error("Restock database error HTTP "+response.status);
 return response.json();
}
function restockUser(interaction) {return interaction.member?.user?.id||interaction.user?.id||"";}
function isRestockManager(interaction,env) {
 const roles=interaction.member?.roles||[];
 return roles.includes(RESTOCK_MANAGER_ROLE)||(BigInt(interaction.member?.permissions||"0")&8n)!==0n||restockUser(interaction)===env.RESTOCK_OWNER_ID;
}
async function verifyDiscordInteraction(request,env,body) {
 const signature=request.headers.get("X-Signature-Ed25519"),timestamp=request.headers.get("X-Signature-Timestamp");
 const pub=env.DISCORD_PUBLIC_KEY;
 if(!signature||!timestamp||!pub||!/^([0-9a-f]{2}){64}$/i.test(signature)||!/^([0-9a-f]{2}){32}$/i.test(pub)||!/^[0-9]{10}$/.test(timestamp)||Math.abs(Date.now()/1000-Number(timestamp))>300)return false;
 try {
  const bytes=hex=>Uint8Array.from(hex.match(/../g),x=>parseInt(x,16));
  const key=await crypto.subtle.importKey("raw",bytes(pub),{name:"Ed25519"},false,["verify"]);
  return await crypto.subtle.verify("Ed25519",key,bytes(signature),encoder.encode(timestamp+body));
 }catch{return false}
}

// LOA requests use their own collection and Discord channel.
const LOA_COLLECTION="digitalDenLOARequests";
async function loaAPI(env,path,method="GET",body){
 const r=await fetch("https://discord.com/api/v10"+path,{method,signal:AbortSignal.timeout(10000),headers:{Authorization:"Bot "+env.DISCORD_BOT_TOKEN,"Content-Type":"application/json"},...(body?{body:JSON.stringify(body)}:{})});
 if(method==="DELETE"&&r.status===404)return null;
 if(!r.ok)throw Error("Discord HTTP "+r.status);
 return r.status===204?null:r.json();
}
async function loaConfig(env){
 const base="/guilds/"+env.DISCORD_GUILD_ID;
 const [roles,channels]=await Promise.all([loaAPI(env,base+"/roles"),loaAPI(env,base+"/channels")]);
 const one=n=>{const a=roles.filter(r=>staffRoleName(r)===n);if(a.length!==1)throw Error("Missing or duplicate "+n);return a[0].id};
 const ch=channels.filter(c=>c.type===0&&c.name==="📅・loa-requests");
 if(ch.length!==1)throw Error("LOA channel missing or duplicated");
 return {channel:ch[0].id,role:one("loa"),managers:[one("store owner"),one("store manager")],staff:[one("sales associate"),one("trainee")]};
}
async function loaStore(env,id,method="GET",record,version){
 const headers={Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"};
 const q=version?("?currentDocument.updateTime="+encodeURIComponent(version)):method==="PATCH"?"?currentDocument.exists=false":"";
 const r=await fetch(firestoreRoot+"/"+LOA_COLLECTION+"/"+id+q,{method,headers,...(record?{body:JSON.stringify(announcementData(record))}:{})});
 if(!r.ok)throw Error("LOA database HTTP "+r.status);return r.json();
}
function loaBody(id,r){
 const pending=r.status==="pending",approved=r.status==="approved";
 return {content:"",embeds:[{title:"Leave of Absence Request",color:pending?0x9d55db:0x2ecc71,fields:[{name:"Employee",value:"<@"+r.requester+">"},{name:"Start date (UTC)",value:loaDisplay(r.start),inline:true},{name:"Return date (UTC)",value:loaDisplay(r.end),inline:true},{name:"Reason",value:r.reason},{name:"Status",value:r.status}],footer:{text:"Remington's Digital Den"}}],components:[{type:1,components:[{type:2,style:3,label:"Approve",custom_id:"loa:approved:"+id,disabled:!pending},{type:2,style:4,label:"Deny",custom_id:"loa:denied:"+id,disabled:!pending},{type:2,style:1,label:"End LOA Early",custom_id:"loa:ended:"+id,disabled:!approved}]}],allowed_mentions:{parse:[]}};
}
async function loaDM(env,id,content){try{const dm=await loaAPI(env,"/users/@me/channels","POST",{recipient_id:id});await loaAPI(env,"/channels/"+dm.id+"/messages","POST",{content,allowed_mentions:{parse:[]}});return true}catch(e){console.error("LOA DM",e.message);return false}}
async function loaPanel(env){
 const cfg=await loaConfig(env);
 const path="/channels/"+cfg.channel+"/messages";
 const messages=await loaAPI(env,path+"?limit=100");
 if(messages.some(m=>m.author?.bot&&m.components?.some(row=>row.components?.some(b=>b.custom_id==="loa:open"))))return {ok:true,existing:true};
 await loaAPI(env,path,"POST",{embeds:[{title:"📅 Staff Leave of Absence",description:"Need time away? Click below to submit a leave request. Use MM/DD/YYYY for dates (UTC). The return date is your first day back. Only share information appropriate for the staff channel.",color:0x9d55db}],components:[{type:1,components:[{type:2,style:1,label:"Request LOA",emoji:{name:"📅"},custom_id:"loa:open"}]}],allowed_mentions:{parse:[]}});
 return {ok:true};
}
function loaDisplay(s){return s.slice(5,7)+"/"+s.slice(8,10)+"/"+s.slice(0,4)}
function loaParse(s){const m=/^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s||"");return m?m[3]+"-"+m[1]+"-"+m[2]:""}
function loaDate(s){return /^\d{4}-\d{2}-\d{2}$/.test(s)&&!isNaN(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s}
async function loaFollow(env,i,ctx){
 const id=i.data?.custom_id||"";
 // Opening the modal must respond immediately; membership is rechecked on submit.
 if(i.guild_id!==env.DISCORD_GUILD_ID)return restockReply(restockMessage("Wrong server."));
 if(i.type===3&&id==="loa:open")return restockReply({type:9,data:{custom_id:"loa:submit",title:"Request Leave of Absence",components:[["start","Start date (MM/DD/YYYY)",1,10],["end","Return date (MM/DD/YYYY)",1,10],["reason","Reason for leave",2,500]].map(([custom_id,label,style,max_length])=>({type:1,components:[{type:4,custom_id,label,style,max_length,required:true}]}))}});
 ctx.waitUntil((async()=>{
 let result;
 try{
 const cfg=await loaConfig(env),roles=i.member?.roles||[],manager=cfg.managers.some(r=>roles.includes(r)),staff=manager||cfg.staff.some(r=>roles.includes(r));
 if(i.channel_id!==cfg.channel||!staff)throw Error("Staff LOA channel only.");
 const requester=restockUser(i),today=new Date().toISOString().slice(0,10),path="/channels/"+cfg.channel+"/messages";
 if(i.type===5&&id==="loa:submit"){
  const v=Object.fromEntries((i.data.components||[]).flatMap(row=>row.components||[]).map(x=>[x.custom_id,x.value.trim()]));
  v.start=loaParse(v.start);v.end=loaParse(v.end);
  if(!loaDate(v.start)||!loaDate(v.end)||v.start<today||v.end<=v.start||!v.reason||v.reason.length>500)throw Error("Use valid dates, with return after start, and enter a reason.");
  // One outstanding request per employee; terminal records may be replaced.
  const key=requester;let old=null;try{old=await loaStore(env,key)}catch(e){if(!e.message.endsWith("404"))throw e}
  if(old&&["pending","approved"].includes(fromFields(old.fields).status))throw Error("You already have an outstanding LOA.");
  const record={requester,start:v.start,end:v.end,reason:v.reason,status:"pending",messageId:"",roleApplied:"false"};
  const saved=await loaStore(env,key,"PATCH",record,old?.updateTime);
  const message=await loaAPI(env,path,"POST",{...loaBody(key,record),content:cfg.managers.map(r=>"<@&"+r+">").join(" ")+" New LOA request",allowed_mentions:{parse:[],roles:cfg.managers}});
  record.messageId=message.id;await loaStore(env,key,"PATCH",record,saved.updateTime);
  const sent=await loaDM(env,requester,"Your Digital Den LOA request has been received and is pending management review.");
  result="LOA submitted."+(sent?"":" DM could not be delivered.");
 }else{
  const match=/^loa:(approved|denied|ended):(\d{17,22})$/.exec(id);
  if(i.type!==3||!match||!manager)throw Error("Only management can update LOA requests.");
  const [,action,key]=match,doc=await loaStore(env,key),record=fromFields(doc.fields);
  if(record.messageId!==i.message?.id||record.status!==(action==="ended"?"approved":"pending"))throw Error("Request already handled or message mismatch.");
  if(action==="approved"&&record.end<=today)throw Error("Return date has already passed.");
  const next={...record,status:action,handledBy:requester};
  const saved=await loaStore(env,key,"PATCH",next,doc.updateTime);
  if(action==="approved"&&record.start<=today){await loaAPI(env,"/guilds/"+env.DISCORD_GUILD_ID+"/members/"+key+"/roles/"+cfg.role,"PUT");const member=await loaAPI(env,"/guilds/"+env.DISCORD_GUILD_ID+"/members/"+key);if(!member.roles.includes(cfg.role))throw Error("LOA role not present after assignment; scheduled check will retry");next.roleApplied="true";await loaStore(env,key,"PATCH",next,saved.updateTime)}
  if(action==="ended")await loaAPI(env,"/guilds/"+env.DISCORD_GUILD_ID+"/members/"+key+"/roles/"+cfg.role,"DELETE");
  if(action==="approved")await loaAPI(env,path+"/"+record.messageId,"PATCH",loaBody(key,next));else await loaAPI(env,path+"/"+record.messageId,"DELETE");
  const sent=await loaDM(env,key,"Your Digital Den LOA has been "+(action==="ended"?"ended early":action)+". Dates: "+loaDisplay(record.start)+" to "+loaDisplay(record.end)+" (UTC).");
  result="LOA "+action+"."+(sent?"":" DM could not be delivered.");
 }
 }catch(e){console.error("LOA action",e.message);result="LOA: "+e.message+" Check request status before retrying."}
 try{await fetch("https://discord.com/api/v10/webhooks/"+i.application_id+"/"+i.token+"/messages/@original",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({content:result,allowed_mentions:{parse:[]}})})}catch(e){console.error("LOA response",e.message)}
 })());
 return restockReply({type:5,data:{flags:64}});
}
async function loaTick(env){
 const cfg=await loaConfig(env),today=new Date().toISOString().slice(0,10);
 const headers={Authorization:"Bearer "+await firebaseToken(env)};
 let page="";
 do{
 const response=await fetch(firestoreRoot+"/"+LOA_COLLECTION+"?pageSize=100"+(page?"&pageToken="+encodeURIComponent(page):""),{headers});
 if(!response.ok)throw Error("LOA list failed");
 const data=await response.json();page=data.nextPageToken||"";
 for(const doc of data.documents||[]){const r=fromFields(doc.fields),key=doc.name.split("/").pop();if(r.status!=="approved")continue;
 try{
 const rolePath="/guilds/"+env.DISCORD_GUILD_ID+"/members/"+key+"/roles/"+cfg.role;
 if(r.end<=today){await loaAPI(env,rolePath,"DELETE");await loaStore(env,key,"PATCH",{...r,status:"ended",roleApplied:"false"},doc.updateTime);if(r.messageId)await loaAPI(env,"/channels/"+cfg.channel+"/messages/"+r.messageId,"DELETE");await loaDM(env,key,"Your Digital Den LOA has ended. Welcome back!")}
 else if(r.start<=today){
 const member=await loaAPI(env,"/guilds/"+env.DISCORD_GUILD_ID+"/members/"+key);
 if(!member.roles.includes(cfg.role))await loaAPI(env,rolePath,"PUT");
 const verified=await loaAPI(env,"/guilds/"+env.DISCORD_GUILD_ID+"/members/"+key);
 if(!verified.roles.includes(cfg.role))throw Error("LOA role missing after assignment");
 if(r.roleApplied!=="true")await loaStore(env,key,"PATCH",{...r,roleApplied:"true"},doc.updateTime);
 }
 }catch(e){console.error("LOA schedule",key,e.message)}
 }
 }while(page);
}

const mgId="1583392372417372201";
const stockAlertChannel="1581943283905732701";
async function validateAlertChannel(env){
 const base="/guilds/"+env.DISCORD_GUILD_ID;
 const [guild,roles,channels,bot]=await Promise.all([base,base+"/roles",base+"/channels","/users/@me"].map(p=>loaAPI(env,p)));
 const channel=channels.find(c=>c.id===stockAlertChannel&&c.type===0);
 if(!channel)throw Error("Stock alert channel missing or inaccessible.");
 const rules=channel.permission_overwrites||[],all=rules.find(p=>p.type===0&&p.id===env.DISCORD_GUILD_ID);
 if(!(BigInt(all?.deny||0)&1024n))throw Error("Stock alert channel must deny everyone view.");
 const allowed=staffPositionIds(roles);allowed.add(mgId);
 for(const p of rules){
  if(!(BigInt(p.allow||0)&1024n))continue;
  if(p.type===0&&(allowed.has(p.id)||roles.some(r=>r.id===p.id&&r.managed&&r.tags?.bot_id===bot.id)))continue;
  if(p.type===1&&[bot.id,guild.owner_id].includes(p.id))continue;
  throw Error("Unverified stock alert viewer.");
 }
}
async function warnings(env,skip){
 const path=firestoreRoot+"/digitalDenDiscordConfig/stockWarnings",doc=await staffPingDocument(env,path),prev=JSON.parse(doc?.fields?.levels?.stringValue||"{}"),{state}=await inventory.get(env);
 const levels=Object.fromEntries(state.items.map(p=>[p.id,p.quantity===null?0:p.quantity===0?2:p.quantity<=p.low?1:0]));
 if(!skip&&Date.now()<Date.parse("2026-12-20T10:12:00Z")){try{await validateAlertChannel(env);console.log("Alert channel privacy verified")}catch(e){console.error("Alert channel review",e.message)}}
 if(doc&&JSON.stringify(prev)===JSON.stringify(levels))return;
 const low=state.items.filter(p=>doc&&p.id!==skip&&levels[p.id]>(prev[p.id]||0));
 if(low.length)await validateAlertChannel(env);
 const claim=await staffPingPatch(env,doc,{levels:JSON.stringify(levels)},path);
 if(!claim||!low.length)return;
 try{await loaAPI(env,"/channels/"+stockAlertChannel+"/messages","POST",{content:"<@&"+mgId+"> Stock alert",embeds:[{title:"Restock needed",color:0xf39c32,description:low.map(p=>(p.quantity?"🟠 ":"🔴 ")+p.name+" — "+p.quantity+" left (minimum "+p.low+")").join("\n")}],allowed_mentions:{parse:[],roles:[mgId]}})}
 catch(e){await staffPingPatch(env,claim,{levels:JSON.stringify(prev)},path);throw e}
}
function warnLater(env,ctx,skip){ctx.waitUntil(warnings(env,skip).catch(e=>console.error("Stock warning",e.message)))}
async function opsView(env,request,url,cors){
 const token=request.headers.get("Authorization")||"";
 if(!token.startsWith("Bearer ")||!await verifyAdminToken(env,token.slice(7)))return json({error:"Owner only"},403,cors);
 if(request.method==="POST"&&url.searchParams.get("action")==="deleteRestock"){
  const {id,revision}=await request.json();
  if(!/^(?:[a-f0-9-]{36}|\d{17,22})$/i.test(id)||typeof id!=="string")return json({error:"Invalid request ID."},400,cors);
  const doc=await restockFirestore(env,id);
  if(!doc)return json({deleted:true},200,cors);
  const record=fromFields(doc.fields);
  if(!revision||doc.updateTime!==revision||!["pending","approved"].includes(record.status))return json({error:"Request changed. Refresh and review it again."},409,cors);
  if(record.messageId){
   if(!/^\d{17,22}$/.test(record.messageId))return json({error:"Invalid Discord message ID."},409,cors);
   const path="/channels/"+RESTOCK_CHANNEL+"/messages/"+record.messageId;
   try{
    const msg=await loaAPI(env,path);
    if(msg.author?.id!==env.DISCORD_CLIENT_ID||!msg.components?.some(row=>row.components?.some(c=>c.custom_id==="restock:restocked:"+id)))return json({error:"Discord post does not match this request."},409,cors);
    await loaAPI(env,path,"DELETE");
   }catch(e){if(e.message!=="Discord HTTP 404")return json({error:"Discord removal failed. The request was kept. Retry after checking bot permissions."},502,cors)}
  }
  const r=await fetch(firestoreRoot+"/"+RESTOCK_COLLECTION+"/"+encodeURIComponent(id)+"?currentDocument.updateTime="+encodeURIComponent(revision),{method:"DELETE",headers:{Authorization:"Bearer "+await firebaseToken(env)}});
  if(!r.ok&&r.status!==404)return json({error:"Discord post cleared, but the record could not be removed. Refresh and retry."},409,cors);
  return json({deleted:true},200,cors);
 }
 const month=url.searchParams.get("month");
 if(!/^20\d\d-(0[1-9]|1[012])$/.test(month))return json({error:"Select a month"},400,cors);
 const path=firestoreRoot+"/digitalDenDiscordConfig/hours-"+month,base="/guilds/"+env.DISCORD_GUILD_ID;
 const doc=await staffPingDocument(env,path),saved=JSON.parse(doc?.fields?.entries?.stringValue||"{}"),version=doc?.updateTime||"";
 const positions=staffPositionIds(await loaAPI(env,base+"/roles")),team=[];
 let after="";
 do{
 const batch=await loaAPI(env,base+"/members?limit=1000"+after);
 for(const m of batch)if(!m.user.bot&&m.roles.some(r=>positions.has(r)))team.push({id:m.user.id,name:m.nick||m.user.global_name||m.user.username,hours:saved[m.user.id]?.hours??null});
 after=batch.length===1000?"&after="+batch.at(-1).user.id:"";
 }while(after);
 if(request.method==="POST"){
 const body=await request.json(),conflict=()=>json({error:"Hours changed elsewhere. Refresh first."},409,cors);
 if(body.version!==version)return conflict();
 for(const {id,hours} of body.changes){
 const member=team.find(m=>m.id===id);
 if(!member||!(hours===null||Number.isFinite(hours)&&hours>=0&&hours<=new Date(Date.UTC(+month.slice(0,4),+month.slice(5),0)).getUTCDate()*24&&Number(hours.toFixed(2))===hours))return json({error:"Check employee and monthly hours."},400,cors);
 if(hours===null)delete saved[id];else saved[id]={name:member.name,hours};
 }
 const result=await staffPingPatch(env,doc,{entries:JSON.stringify(saved)},path);
 return result?json({version:result.updateTime},200,cors):conflict();
 }
 for(const [id,x] of Object.entries(saved))if(!team.some(m=>m.id===id))team.push({...x,id,former:true});
 async function rows(collectionId,fields,filter,value){
 const q={from:[{collectionId}],select:{fields:fields.map(fieldPath=>({fieldPath}))}};
 if(filter)q.where={fieldFilter:{field:{fieldPath:filter},op:"EQUAL",value:{stringValue:value}}};
 const r=await fetch(firestoreRoot+":runQuery",{method:"POST",headers:{Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"},body:JSON.stringify({structuredQuery:q})});
 if(!r.ok)throw Error("Dashboard query failed "+r.status);
 return (await r.json()).filter(d=>d.document).map(d=>({...fromFields(d.document.fields),id:d.document.name.split("/").pop(),revision:d.document.updateTime}));
 }
 const [apps,requests,sales,catalog]=await Promise.all([rows("applications",["status","archived"],"businessId","digital-den"),rows(RESTOCK_COLLECTION,["status","item","createdAt"]),rows(ANNOUNCEMENT_COLLECTION,["title","type","expiresAt"],"status","published"),inventory.get(env)]);
 return json({team,version,items:catalog.state.items,pending:apps.filter(a=>!a.archived&&(!a.status||a.status==="pending")).length,requests:requests.filter(r=>["pending","approved"].includes(r.status)),sales:sales.filter(s=>s.type==="sale"&&Date.parse(s.expiresAt)>Date.now())},200,cors)
}
async function inventoryInteractionReply(i,content,components=[]){
 const response=await fetch("https://discord.com/api/v10/webhooks/"+i.application_id+"/"+i.token+"/messages/@original",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({content,components,allowed_mentions:{parse:[]}})});
 if(!response.ok)console.error("Inventory interaction reply",response.status);
}

const DD_APP_ROOT="https://firestore.googleapis.com/v1/projects/stucklevel75/databases/(default)/documents";
const appReq=d=>({json:async()=>d});
async function applicationByMessage(env,channel,message){
 if(!/^\d{17,22}$/.test(message))throw Error("Invalid application message.");
 const headers={Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"};
 const r=await fetch(DD_APP_ROOT+":runQuery",{method:"POST",headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({structuredQuery:{from:[{collectionId:"applications"}],where:{fieldFilter:{field:{fieldPath:"applicationDiscordMessageId"},op:"EQUAL",value:fv(message)}},limit:3}})});
 if(!r.ok)throw Error("Application lookup failed.");
 const records=(await r.json()).map(x=>x.document).filter(x=>x?.fields?.businessId?.stringValue==="digital-den"&&x.fields?.applicationDiscordChannelId?.stringValue===channel);
 if(records.length!==1)throw Error("Application not found or not yet linked to this message. Use the website for older posts.");
 return {record:records[0],f:records[0].fields,id:records[0].name.split("/").pop(),path:"https://firestore.googleapis.com/v1/"+records[0].name,headers};
}
async function applicationPatch(a,fields){
 const q=new URLSearchParams({"currentDocument.updateTime":a.record.updateTime});
 for(const k of Object.keys(fields))q.append("updateMask.fieldPaths",k);
 const r=await fetch(a.path+"?"+q,{method:"PATCH",headers:a.headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({fields})});
 if(!r.ok)throw Error("Application changed. Refresh and retry.");
 return r.json();
}
function appModal(message,action,title,fields){
 return restockReply({type:9,data:{custom_id:"ddapp:"+action+":"+message,title,components:fields.map(([custom_id,label,style,max_length,placeholder,value])=>({type:1,components:[{type:4,custom_id,label,style,max_length,required:true,...(placeholder?{placeholder}:{}),...(value?{value}:{})}]}))}});
}
async function applicationOwnedMessages(env,a,channel,message){
 const ids=(a.f.applicationDiscordPartIds?.arrayValue?.values||[]).map(v=>v.stringValue);
 const marker=a.f.applicationDiscordMarker?.stringValue||"";
 const bot=await loaAPI(env,"/users/@me");
 const result=[];
 for(const id of [...new Set([message,...ids])]){
  if(!/^\d{17,22}$/.test(id)||result.length>=10)throw Error("Invalid application message reference.");
  const m=await loaAPI(env,"/channels/"+channel+"/messages/"+id);
  const footer=m.embeds?.[0]?.footer?.text||"";
  if(m.author?.id!==bot.id||!footer.startsWith("Remington's Digital Den • Private management review")||(marker&&!footer.endsWith(" • "+marker))||(!marker&&id!==message))throw Error("Application message ownership could not be verified.");
  result.push(m);
 }
 return result;
}
async function applicationMessageRefresh(env,channel,message){
 const a=await applicationByMessage(env,channel,message),messages=await applicationOwnedMessages(env,a,channel,message);
 const verification=a.f.discordId?.stringValue?(a.f.discordUsername?.stringValue||"Unknown username")+" ("+a.f.discordId.stringValue+")":"Not verified";
 for(const m of messages){
  const e=m.embeds[0],first=m.id===message;
  // Keep the existing partition of long answers; update only the mutable fields.
  const embed={title:e.title,description:first?applicationStatus(a.f):e.description,color:applicationStatusStyle(a.f).color,footer:{text:e.footer.text},fields:e.fields.map(f=>({name:f.name,value:f.name==="Discord account verification"?verification:f.value,inline:false}))};
  await loaAPI(env,"/channels/"+channel+"/messages/"+m.id,"PATCH",{embeds:[embed],...(first?{components:applicationControls()}:{components:[]}),allowed_mentions:{parse:[]}});
 }
 return a;
}
async function applicationFollow(env,i,ctx){
 const channel=i.channel_id||i.channel?.id,id=i.data?.custom_id||"",guild=i.guild_id;
 if(guild!==env.DISCORD_GUILD_ID||!i.member?.user?.id||!channel)return restockReply(restockMessage("Management access required."));
 if(i.type===3&&id==="ddapp:test")return restockReply(restockMessage("This is a test application. No real record, roles or messages will be changed."));
 const selection=i.type===3&&id==="ddapp:manage",modal=i.type===5&&/^ddapp:(accept|deny|resend|link|delete|pending|receipt):\d{17,22}$/.test(id);
 if(!selection&&!modal)return restockReply(restockMessage("Unknown application action."));
 const action=selection?i.data.values?.[0]:id.split(":")[1],message=selection?i.message?.id:id.split(":")[2];
 if(!/^\d{17,22}$/.test(message||"")||!["accept","deny","archive","delete"].includes(action))return restockReply(restockMessage("Invalid application action."));
 if(selection){
  if(["accept","deny","resend"].includes(action))return appModal(message,action,action==="accept"?"Accept application":action==="deny"?"Deny application":"Resend decision",[["message","Message to send the applicant",2,1900,action==="accept"?"Congratulations! Welcome to the team.":action==="deny"?"Thank you for applying.": "Enter the decision notification.",action==="accept"?"Congratulations! Your application to Remington's Digital Den has been accepted.\n\nWelcome to the team! Please reach out to management to arrange your training and go over your responsibilities before starting your first shift.\n\nWe look forward to working with you!\n\n— Remington's Digital Den Management":undefined]]);
  if(action==="link")return appModal(message,action,"Link Discord account",[["discord","Discord user ID",1,20,"17–20 digit Discord user ID"],["username","Exact Discord username (confirm)",1,80,"Enter the verified account username"]]);
  if(["delete","pending","receipt"].includes(action))return appModal(message,action,action==="delete"?"Permanently delete application":action==="pending"?"Return application to pending":"Send pending receipt",[["confirm",action==="delete"?"Type DELETE to permanently delete":action==="pending"?"Type PENDING to confirm":"Type SEND to confirm",1,10]]);
 }
 ctx.waitUntil((async()=>{
  let response;
  try{
   const destination=await applicationReviewChannel(env);
   if(destination!==channel)throw Error("This action is only available in the private application-alert channel.");
   const roles=await loaAPI(env,"/guilds/"+guild+"/roles");
   const management=roles.filter(r=>["store owner","store manager"].includes(staffRoleName(r))).map(r=>r.id);
   if(!(i.member.roles||[]).some(x=>management.includes(x)))throw Error("Only the Store Owner or Store Manager can manage applications.");
   const a=await applicationByMessage(env,channel,message),f=a.f,actor="discord:"+i.member.user.id;
   const status=f.status?.stringValue||"pending",archived=f.archived?.booleanValue===true;
   const values=Object.fromEntries((i.data.components||[]).flatMap(row=>row.components||[]).map(x=>[x.custom_id,String(x.value||"").trim()]));
   const checked=r=>{if(!r?.ok)throw Error(r?.error||"Application action failed.");return r};
   if(action!=="refresh"&&[f.applicationDiscordStatus?.stringValue,f.receiptStatus?.stringValue,f.notificationStatus?.stringValue].includes("sending"))throw Error("Another notification is being sent. Refresh and retry.");
   if(archived&&!["restore","refresh","delete"].includes(action))throw Error("Restore the archived application before changing it.");
   if(["accept","deny","resend"].includes(action)){
    const decision=action==="accept"?"accepted":action==="deny"?"denied":status;
    if(!["accepted","denied"].includes(decision))throw Error("Save a decision before resending a notification.");
    const result=checked(await applicationDecision(env,appReq({id:a.id,status:decision,message:values.message,retry:action==="resend"}),actor));
    response=(result.archived?"Application denied and archived.":"Decision saved.")+" Discord DM: "+result.delivery+"; role: "+result.roleStatus+(result.warning?" — "+result.warning:"");
   }else if(action==="archive"||action==="restore"){
    checked(await applicationArchiveAction(env,appReq({action,id:a.id})));
    response=action==="archive"?"Application archived.":"Application restored.";
   }else if(action==="pending"){
    if(values.confirm!=="PENDING")throw Error("Confirmation did not match PENDING.");
    if(status==="pending")throw Error("Application is already pending.");
    await applicationPatch(a,{status:fv("pending"),reviewedAt:{timestampValue:new Date().toISOString()},reviewedBy:fv(actor)});
    response="Returned to pending. Previous DMs and roles were not undone.";
   }else if(action==="receipt"){
    if(values.confirm!=="SEND")throw Error("Confirmation did not match SEND.");
    if(status!=="pending"||!/^\d{15,22}$/.test(f.discordId?.stringValue||""))throw Error("A pending application with a linked Discord account is required.");
    await applicationPatch(a,{receiptStatus:fv("sending")});
    const delivery=await sendApplicationReceipt(env,a.path,f.discordId.stringValue,a.headers);
    response=delivery==="sent"?"Pending message sent.":"Discord could not deliver the pending message.";
   }else if(action==="link"){
    if(!/^\d{17,20}$/.test(values.discord||"")||!values.username)throw Error("Enter a Discord ID and exact username.");
    const preview=checked(await linkApplicantDiscord(env,appReq({action:"preview",id:a.id,discordId:values.discord}),ctx,actor));
    if(preview.profile.username.toLowerCase()!==values.username.toLowerCase())throw Error("Username does not match this Discord ID. No account was linked.");
    checked(await linkApplicantDiscord(env,appReq({action:"confirm",id:a.id,discordId:values.discord,proof:preview.proof}),ctx,actor));
    response="Discord account linked: "+preview.profile.username+".";
   }else if(action==="delete"){
    if(values.confirm!=="DELETE")throw Error("Confirmation did not match DELETE.");
    const owned=await applicationOwnedMessages(env,a,channel,message);
    const writes=[{delete:a.record.name,currentDocument:{updateTime:a.record.updateTime}}];
    if(f.discordVerificationMethod?.stringValue==="manual"&&/^\d{17,20}$/.test(f.discordId?.stringValue||"")){
     const name="projects/stucklevel75/databases/(default)/documents/digitalDenDiscordLinks/"+f.discordId.stringValue;
     const r=await fetch("https://firestore.googleapis.com/v1/"+name,{headers:a.headers,signal:AbortSignal.timeout(10000)});
     if(r.ok){const link=await r.json();if(link.fields?.applicationId?.stringValue===a.id)writes.push({delete:name,currentDocument:{updateTime:link.updateTime}})}else if(r.status!==404)throw Error("Could not check the Discord account reservation.");
    }
    const r=await fetch(DD_APP_ROOT+":commit",{method:"POST",headers:a.headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({writes})});
    if(!r.ok)throw Error("Application changed; deletion was not completed.");
    try{for(const m of owned){if(m.id===message)await loaAPI(env,"/channels/"+channel+"/messages/"+message,"PATCH",{content:"Application permanently deleted from the website.",embeds:[],components:[],allowed_mentions:{parse:[]}});else await loaAPI(env,"/channels/"+channel+"/messages/"+m.id,"DELETE")}}catch{response="Application deleted. One or more Discord messages could not be cleared."}
    response=response||"Application permanently deleted.";
   }else response="Application status refreshed.";
   if(action!=="delete"){
    try{const current=await applicationMessageRefresh(env,channel,message);if(action==="refresh")response=applicationStatus(current.f)+(current.f.roleStatus?.stringValue?" | Role: "+current.f.roleStatus.stringValue:"");}catch{response+=" The saved record was updated, but the Discord display could not be refreshed."}
   }
  }catch(e){response="Could not complete action: "+String(e.message||"Unknown error").slice(0,500)}
  await inventoryInteractionReply(i,response);
 })());
 return restockReply({type:5,data:{flags:64}});
}

async function restockInteraction(request,env,ctx) {
 if(Number(request.headers.get("Content-Length")||0)>65536)return restockReply({error:"Payload too large"},413);
 const raw=await request.text();
 if(!await verifyDiscordInteraction(request,env,raw))return new Response("Invalid request signature",{status:401});
 let i;try{i=JSON.parse(raw)}catch{return new Response("Invalid JSON",{status:400})}
 if(i.type===1)return restockReply({type:1});
 if(i.data?.custom_id?.startsWith("ddapp:"))return applicationFollow(env,i,ctx);
 if(i.data?.custom_id?.startsWith("loa:"))return loaFollow(env,i,ctx);
 if(i.guild_id!==env.DISCORD_GUILD_ID||i.channel_id!==RESTOCK_CHANNEL)return restockReply(restockMessage("This feature is only available in the Restock channel."));
 const id=i.data?.custom_id||"";
 if(i.type===3&&id==="restock:open"){
 ctx.waitUntil((async()=>{
 try{
 if(!await inventory.permitted(env,i))return inventoryInteractionReply(i,"Staff only.");
 const {state}=await inventory.get(env);
 const options=state.items.sort((a,b)=>a.name.localeCompare(b.name)).map(p=>({label:p.name,value:p.id}));
 if(!options.length)return inventoryInteractionReply(i,"No products configured.");
 await inventoryInteractionReply(i,"Which product did you count?",[{type:1,components:[{type:3,custom_id:"restock:choose",placeholder:"Choose a product",options}]}])
 }catch{await inventoryInteractionReply(i,"Unable to load stock. Try again.")}
 })());return restockReply({type:5,data:{flags:64}});
 }
 if(i.type===3&&id==="restock:choose"){
 const key=i.data.values?.[0];
 if(!/^[\w-]{1,70}$/.test(key||""))return restockReply(restockMessage("Choose a product again."));
 const label=i.message?.components?.[0]?.components?.[0]?.options?.find(o=>o.value===key)?.label||"Request restock";
 return restockReply({type:9,data:{custom_id:"restock:submit:"+key,title:label.slice(0,45),components:[{type:1,components:[{type:4,custom_id:"remaining",label:"Current remaining stock",style:1,min_length:1,max_length:7,required:true,placeholder:"Enter 0 if sold out"}]}]}});
 }
 if(i.type===5&&/^restock:submit:[\w-]{1,70}$/.test(id)){
 const productId=id.slice("restock:submit:".length),remaining=i.data.components?.[0]?.components?.[0]?.value?.trim();
 if(!/^\d{1,7}$/.test(remaining||""))return restockReply(restockMessage("Enter a whole count from 0 to 9,999,999."));
 ctx.waitUntil((async()=>{
 let messageText;
 try{
 if(!await inventory.permitted(env,i))throw Error("Only staff can submit restock requests.");
 const requestId=String(i.id),record={requester:restockUser(i),status:"pending",createdAt:new Date().toISOString(),messageId:""};
 const entry=await inventory.report(env,{productId,remaining,record,requestId,actor:record.requester});
 const msg=await discordAnnouncement(env,"restock","","POST",{content:"<@&"+mgId+"> New restock request",embeds:restockEmbed(entry),components:restockButtons(requestId,"pending"),allowed_mentions:{parse:[],roles:[mgId]}});
 warnLater(env,ctx,productId);
    entry.messageId=msg.id;await restockFirestore(env,requestId,"PATCH",entry);
    messageText="Restock request submitted.";
    if(entry.inventoryProductId){try{const result=await inventory.sync(env);if(!result.ok)messageText+=" Stock saved; Discord list update pending."}catch{messageText+=" Stock saved; Discord list update pending."}}
   }catch(e){console.error("Inventory restock submit",e.message);messageText="Could not complete the restock request. Check whether it was saved before retrying."}
   await inventoryInteractionReply(i,messageText);
  })());
  return restockReply({type:5,data:{flags:64}});
 }
 if(i.type===3&&/^restock:restocked:([a-f0-9-]{36}|\d{17,22})$/.test(id)){
  if(!isRestockManager(i,env))return restockReply(restockMessage("Only managers can update restock requests."));
  const key=id.split(":")[2];
  return restockReply({type:9,data:{custom_id:"restock:complete:"+key+":"+i.message.id,title:"Complete Restock",components:[{type:1,components:[{type:4,custom_id:"quantity",label:"New total stock quantity",style:1,min_length:1,max_length:7,required:true}]}]}});
 }
 const complete=/^restock:complete:([a-f0-9-]{36}|\d{17,22}):(\d{17,22})$/.exec(id);
 if(i.type===5&&complete){
  if(!isRestockManager(i,env))return restockReply(restockMessage("Only managers can complete requests."));
  ctx.waitUntil((async()=>{
   let messageText;
   try{
    const [,requestId,messageId]=complete,doc=await restockFirestore(env,requestId),record=fromFields(doc?.fields);
    if(record.status!=="approved"||record.messageId!==messageId)throw Error("Approve the request first, or it has already been handled.");
    const amount=quantity(i.data?.components?.[0]?.components?.[0]?.value);
    const next={...record,status:"restocked",restockedQuantity:String(amount),handledBy:restockUser(i),updatedAt:new Date().toISOString()};
    const updated=await inventory.report(env,{productId:record.inventoryProductId||undefined,item:record.item,remaining:amount,record:next,requestId,requestDoc:doc,completion:true});
    if(!updated)await restockFirestore(env,requestId,"PATCH",next);
    messageText="Restock completed.";if(updated)warnLater(env,ctx);
    try{await discordAnnouncement(env,"restock",messageId,"DELETE")}catch{messageText+=" The completed request message could not be removed."}
    if(updated){try{const result=await inventory.sync(env);if(!result.ok)messageText+=" Stock saved; Discord list update pending."}catch{messageText+=" Stock saved; Discord list update pending."}}
   }catch(e){console.error("Inventory restock complete",e.message);messageText="Could not complete restock. "+e.message}
   await inventoryInteractionReply(i,messageText);
  })());
  return restockReply({type:5,data:{flags:64}});
 }
 const match=/^restock:(approved|denied):([a-f0-9-]{36}|\d{17,22})$/.exec(id);
 if(i.type===3&&match){
  if(!isRestockManager(i,env))return restockReply(restockMessage("Only managers can update restock requests."));
  const [,action,requestId]=match;
  try {
   const doc=await restockFirestore(env,requestId);
   if(!doc)return restockReply(restockMessage("Request not found."));
   const record=fromFields(doc.fields);
   if(record.messageId!==i.message?.id)return restockReply(restockMessage("Request message mismatch."));
   if(record.status==="restocked"||record.status==="denied"||record.status==="approved"&&action!=="restocked")return restockReply(restockMessage("This request has already been handled."));
   if(action==="restocked"&&record.status!=="approved")return restockReply(restockMessage("Approve the request first."));
   const next={...record,status:action,handledBy:restockUser(i),updatedAt:new Date().toISOString()};
   if(action==="restocked"||action==="denied"){
    // Remove completed or denied requests from Discord; retain their status in Firestore.
    await discordAnnouncement(env,"restock",record.messageId,"DELETE");
    await restockFirestore(env,requestId,"PATCH",next);
    return restockReply(restockMessage(action==="denied"?"Request denied and removed from the channel.":"Restock fulfilled. Request removed from the channel."));
   }
   await restockFirestore(env,requestId,"PATCH",next);
   return restockReply({type:7,data:{embeds:restockEmbed(next),components:restockButtons(requestId,action),allowed_mentions:{parse:[]}}});
  }catch(e){console.error("Restock update",e.message);return restockReply(restockMessage("Could not update this request. Try again."))}
 }
 return restockReply(restockMessage("Unknown restock action."));
}
function staffRoleName(role){return role.name.normalize("NFKC").toLowerCase().replace(/^[^a-z]+/,"").trim()}
// Store security is an employee position, not a Discord moderator.
async function setupSecurityRole(env){
 const base="/guilds/"+env.DISCORD_GUILD_ID;
 const [roles,channels]=await Promise.all([loaAPI(env,base+"/roles"),loaAPI(env,base+"/channels")]);
 const sales=roles.filter(r=>staffRoleName(r)==="sales associate");
 const existing=roles.filter(r=>["security officer","security"].includes(staffRoleName(r)));
 if(sales.length!==1||sales[0].managed||existing.length>1)throw Error("Sales Associate or Security Officer role configuration requires review.");
 const source=sales[0],moderation=[1,2,3,4,5,13,28,29,30,40].reduce((m,b)=>m|(1n<<BigInt(b)),0n);
 const safe=p=>(BigInt(p||"0")&moderation)===0n;
 const plan=channels.flatMap(ch=>{const o=(ch.permission_overwrites||[]).find(p=>p.type===0&&p.id===source.id);return o?[{ch,o}]:[]});
 if(!safe(source.permissions)||plan.some(({o})=>!safe(o.allow)))throw Error("Sales Associate has elevated permissions; review before copying.");
 let role=existing[0];
 if(role&&(role.managed||role.permissions!==source.permissions))throw Error("Existing Security role permissions require review.");
 if(role)for(const ch of channels){
  const target=(ch.permission_overwrites||[]).find(p=>p.type===0&&p.id===role.id);
  const o=(ch.permission_overwrites||[]).find(p=>p.type===0&&p.id===source.id);
  if(target&&(!o||target.allow!==o.allow||target.deny!==o.deny))throw Error("Existing Security role has custom channel permissions; review before changing.");
 }
 if(!role)role=await loaAPI(env,base+"/roles","POST",{name:"🛡️ Security Officer",color:0xED4245,permissions:source.permissions,hoist:source.hoist,mentionable:false});
 for(const {ch,o} of plan.sort((a,b)=>(b.ch.type===4)-(a.ch.type===4))){
  if(!(ch.permission_overwrites||[]).some(p=>p.type===0&&p.id===role.id))await loaAPI(env,"/channels/"+ch.id+"/permissions/"+role.id,"PUT",{type:0,allow:o.allow,deny:o.deny});
 }
 if(role.name!=="🛡️ Security Officer"||role.color!==0xED4245)role=await loaAPI(env,base+"/roles/"+role.id,"PATCH",{name:"🛡️ Security Officer",color:0xED4245});
 return {ok:true,roleId:role.id,name:role.name};
}
async function setupLOA(env){
 const api=async(path,method="GET",body)=>{const r=await fetch("https://discord.com/api/v10"+path,{method,signal:AbortSignal.timeout(10000),headers:{Authorization:"Bot "+env.DISCORD_BOT_TOKEN,"Content-Type":"application/json"},...(body?{body:JSON.stringify(body)}:{})});if(!r.ok)throw Error("Discord HTTP "+r.status);return r.json()};
 const base="/guilds/"+env.DISCORD_GUILD_ID;
 const [roles,channels]=await Promise.all([api(base+"/roles"),api(base+"/channels")]);
 const named=n=>roles.filter(r=>staffRoleName(r)===n);
 const employee=named("sales associate"),owner=named("store owner"),manager=named("store manager"),trainee=named("trainee"),existing=named("loa");
 const issues=[];
 if(employee.length!==1)issues.push("Expected exactly one Sales Associate role");
 if(owner.length!==1)issues.push("Expected exactly one Store Owner role");
 if(manager.length!==1)issues.push("Expected exactly one Store Manager role");
 if(trainee.length>1)issues.push("Multiple Trainee roles");
 if(existing.length>1)issues.push("Multiple LOA roles");
 if(issues.length)throw Error(issues.join("; ")+". Available roles: "+roles.filter(r=>r.name!=="@everyone"&&!r.managed).map(r=>r.name+" ("+r.id+")").join(", ").slice(0,1500));
 const restock=channels.find(c=>c.id===RESTOCK_CHANNEL);if(!restock)throw Error("Restock channel not found");
 const matches=channels.filter(c=>["loa-requests","📅・loa-requests"].includes(c.name));
 if(matches.length>1||matches.some(c=>c.type!==0||c.parent_id!==restock.parent_id))throw Error("Existing LOA channel requires review");
 if(employee[0].managed||trainee.some(r=>r.managed))throw Error("Staff role is managed");
 if(!trainee.length){
  const created=await api(base+"/roles","POST",{name:"📚 Trainee",color:16711680,permissions:employee[0].permissions});
  trainee.push(created);
  for(const ch of channels){const source=(ch.permission_overwrites||[]).find(o=>o.type===0&&o.id===employee[0].id);if(source&&ch.type!==4&&ch.name!=="loa-requests"&&ch.name!=="📅・loa-requests"){const response=await fetch("https://discord.com/api/v10/channels/"+ch.id+"/permissions/"+created.id,{method:"PUT",signal:AbortSignal.timeout(10000),headers:{Authorization:"Bot "+env.DISCORD_BOT_TOKEN,"Content-Type":"application/json"},body:JSON.stringify({type:0,allow:source.allow,deny:source.deny})});if(!response.ok)throw Error("Trainee channel permission setup failed HTTP "+response.status)}}
 }
 const overwrites=[{id:env.DISCORD_GUILD_ID,type:0,allow:"0",deny:"1024"},...[...employee,...owner,...manager,...trainee].map(r=>({id:r.id,type:0,allow:"68608",deny:"0"}))];
 let channel=matches[0];
 if(channel){const actual=channel.permission_overwrites||[];if(actual.some(a=>!overwrites.some(o=>a.id===o.id&&a.type===o.type&&a.allow===o.allow&&a.deny===o.deny))||overwrites.some(o=>o.id!==trainee[0].id&&!actual.some(a=>a.id===o.id&&a.type===o.type&&a.allow===o.allow&&a.deny===o.deny)))throw Error("Existing LOA channel permissions require review");if(!actual.some(a=>a.id===trainee[0].id))channel=await api("/channels/"+channel.id,"PATCH",{permission_overwrites:overwrites});}
 else channel=await api(base+"/channels","POST",{name:"📅・loa-requests",type:0,parent_id:restock.parent_id||null,topic:"Staff leave of absence requests",permission_overwrites:overwrites});
 if(channel.name!=="📅・loa-requests")channel=await api("/channels/"+channel.id,"PATCH",{name:"📅・loa-requests"});
 let role=existing[0];if(role&&(role.managed||role.permissions!=="0"))throw Error("Existing LOA role requires review");
 if(!role)role=await api(base+"/roles","POST",{name:"📅 LOA",color:15105570,permissions:"0",mentionable:false,hoist:false});
 if(role.name!=="📅 LOA"||role.color!==15105570)role=await api(base+"/roles/"+role.id,"PATCH",{name:"📅 LOA",color:15105570});
 if(trainee.length===1&&!trainee[0].managed&&trainee[0].name!=="📚 Trainee")await api(base+"/roles/"+trainee[0].id,"PATCH",{name:"📚 Trainee"});
 return {ok:true,channelId:channel.id,roleId:role.id};
}
async function postRestockPanel(env) {
 const result=await discordAnnouncement(env,"restock","","POST",{embeds:[{title:"Staff Restock Requests",description:"Need something restocked? Click the button below and enter the item name.",color:0x9d55db}],components:[{type:1,components:[{type:2,style:1,label:"Request Restock",custom_id:"restock:open",emoji:{name:"📦"}}]}],allowed_mentions:{parse:[]}});
 return {ok:true,messageId:result.id};
}

export default {
 async scheduled(event,env,ctx){warnLater(env,ctx);ctx.waitUntil(syncManagementPing(env).catch(e=>console.error("Management ping sync",e.message)));ctx.waitUntil(loaTick(env));ctx.waitUntil(inventory.syncIfNeeded(env).catch(e=>console.error("Inventory sync retry",e.message)));ctx.waitUntil(syncStaffPing(env).then(()=>saleAnnouncementTick(env)).catch(e=>console.error("Staff sale schedule",e.message)))},
 async fetch(request,env,ctx) {
  const url=new URL(request.url),origin=request.headers.get("Origin");
  const remingtonOrigin="https://remington.stucklevel75.com";
  const adminRoute=url.pathname.startsWith("/admin/");
  const adminOriginAllowed=origin===ORIGIN||(adminRoute&&origin===remingtonOrigin);
  const publicFormRoute=url.pathname==="/submit"||url.pathname==="/contact";
  const publicOriginAllowed=origin===ORIGIN||(publicFormRoute&&origin===remingtonOrigin);
  const cors={"Access-Control-Allow-Origin":(adminRoute||publicFormRoute)&&origin===remingtonOrigin?remingtonOrigin:ORIGIN,"Vary":"Origin","Access-Control-Allow-Methods":"GET, POST, PATCH, DELETE, OPTIONS","Access-Control-Allow-Headers":"Content-Type, Authorization"};
  if((["/submit","/contact","/admin/bot-check","/admin/application-archive","/admin/application-decision","/admin/application-link","/admin/application-receipt","/admin/loa-setup","/admin/security-setup"].includes(url.pathname)||url.pathname.startsWith("/admin/announcements")||url.pathname==="/admin/restock-panel"||url.pathname==="/admin/inventory")&&request.method==="OPTIONS")return new Response(null,{status:204,headers:cors});
  if(url.pathname==="/discord/interactions"&&request.method==="POST")return restockInteraction(request,env,ctx);
  if(url.pathname==="/")return new Response("Digital Den Discord verification service is running.");
  if(!env.DISCORD_CLIENT_ID||!env.DISCORD_CLIENT_SECRET||!env.DISCORD_GUILD_ID||!env.SESSION_SIGNING_SECRET||!env.FIREBASE_SERVICE_ACCOUNT)return json({error:"Service not configured"},503);
  if(url.pathname==="/admin/management"){
   if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
   if(request.method==="OPTIONS")return new Response(null,{status:204,headers:cors});
   if(!["GET","POST"].includes(request.method))return json({error:"Unsupported method"},405,cors);
   try{return await opsView(env,request,url,cors)}catch(e){console.error("Dashboard",e.message);return json({error:"Dashboard unavailable. Refresh to retry."},503,cors)}
  }
  if(url.pathname==="/admin/inventory"&&["GET","POST"].includes(request.method)){
   if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
   const authorization=request.headers.get("Authorization")||"";
   if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
   try{
    if(request.method==="GET")return json((await inventory.get(env)).state,200,cors);
    const body=await request.json();
    if(body.action==="sync"){const state=await inventory.autoConfigure(env);const result=await inventory.sync(env);return json({...result,state},result.ok?200:409,cors)}
    const state=await inventory.save(env,body);warnLater(env,ctx);
    let syncResult;try{syncResult=await inventory.sync(env)}catch(e){syncResult={ok:false,error:e.message}}
    return json({state,sync:syncResult},200,cors);
   }catch(e){return json({error:e.message},400,cors)}
  }
  if(url.pathname==="/admin/application-receipt"&&request.method==="POST"){
   if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
   const authorization=request.headers.get("Authorization")||"";
   if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
   try{
    const d=await request.json();
    if(typeof d?.id!=="string"||!/^[A-Za-z0-9_-]{1,200}$/.test(d.id))return json({error:"Invalid application"},400,cors);
    const path="https://firestore.googleapis.com/v1/projects/stucklevel75/databases/(default)/documents/applications/"+encodeURIComponent(d.id);
    const headers={Authorization:"Bearer "+await firebaseToken(env),"Content-Type":"application/json"};
    const read=await fetch(path,{headers,signal:AbortSignal.timeout(10000)});
    if(!read.ok)return json({error:"Application unavailable"},404,cors);
    const record=await read.json(),f=record.fields||{},id=f.discordId?.stringValue||"";
    if(f.businessId?.stringValue!=="digital-den"||(f.status?.stringValue||"pending")!=="pending"||!/^\d{15,22}$/.test(id))return json({error:"A pending application with linked Discord is required"},409,cors);
    if(f.receiptStatus?.stringValue==="sending")return json({error:"A receipt is already being sent. Refresh shortly."},409,cors);
    const q=new URLSearchParams({"updateMask.fieldPaths":"receiptStatus","currentDocument.updateTime":record.updateTime});
    const lock=await fetch(path+"?"+q,{method:"PATCH",headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({fields:{receiptStatus:fv("sending")}})});
    if(!lock.ok)return json({error:"Application changed. Refresh and try again."},409,cors);
    const delivery=await sendApplicationReceipt(env,path,id,headers);
    return json({ok:delivery==="sent",delivery,error:delivery==="sent"?undefined:"Discord could not deliver the DM. Check the applicant's privacy settings."},delivery==="sent"?200:502,cors);
   }catch(e){console.error("Manual receipt",e.message);return json({error:"Could not send receipt. Check delivery status before retrying."},502,cors)}
  }
  if(url.pathname==="/admin/application-link"&&request.method==="POST"){
   if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
   const authorization=request.headers.get("Authorization")||"";
   if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
   if(Number(request.headers.get("Content-Length")||0)>6000)return json({error:"Request too large"},413,cors);
   try{const result=await linkApplicantDiscord(env,request,ctx);return json(result,result.status||200,cors)}catch(e){console.error("Manual applicant link",e.message);return json({error:"Could not check or link the account. Refresh before retrying."},502,cors)}
  }
  if(url.pathname==="/admin/application-archive"&&request.method==="POST"){
   if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
   const authorization=request.headers.get("Authorization")||"";
   if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
   try{const result=await applicationArchiveAction(env,request);return json(result,result.status||200,cors)}catch(e){return json({error:e.message},409,cors)}
  }
  if(url.pathname==="/admin/application-decision"&&request.method==="POST"){
   if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
   const authorization=request.headers.get("Authorization")||"";
   if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
   try{const result=await applicationDecision(env,request);return json(result,result.status||200,cors)}catch(e){console.error("Application decision",e.message);return json({error:"Decision could not be completed. Refresh and check the saved status before retrying."},502,cors)}
  }
  if(url.pathname==="/admin/security-setup"&&request.method==="POST"){
   if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
   const authorization=request.headers.get("Authorization")||"";
   if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
   try{return json(await setupSecurityRole(env),200,cors)}catch(e){return json({error:e.message},502,cors)}
  }
  if(url.pathname==="/admin/loa-setup"&&request.method==="POST"){
   if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
   const authorization=request.headers.get("Authorization")||"";
   if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
   try{const setup=await setupLOA(env);await loaPanel(env);return json(setup,200,cors)}catch(e){return json({error:e.message},502,cors)}
  }
  if(url.pathname==="/admin/restock-panel"&&request.method==="POST") {
    if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
    const authorization=request.headers.get("Authorization")||"";
    if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
    try{return json(await postRestockPanel(env),200,cors)}catch(e){console.error("Restock panel",e.message);return json({error:"Could not post restock button"},502,cors)}
  }
  if(url.pathname==="/admin/bot-check"&&request.method==="POST") {
    if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
    const authorization=request.headers.get("Authorization")||"";
    if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
    try{return json(await botDiagnostics(env),200,cors)}catch(e){console.error("Bot diagnostics failed",e.message);return json({error:"Could not complete Discord bot checks"},502,cors)}
  }
  if(url.pathname==="/admin/announcements/staff-role"&&["GET","POST"].includes(request.method)){
    if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
    const authorization=request.headers.get("Authorization")||"";
    if(!authorization.startsWith("Bearer ")||!await verifyStaffPermission(env,authorization.slice(7),"announcements"))return json({error:"Administrator access required"},403,cors);
    if(request.method==="POST"&&!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Only the owner can sync the Staff role."},403,cors);
    try{if(request.method==="POST")return json(await syncStaffPing(env,true),200,cors);
      const state=fromFields((await staffPingDocument(env))?.fields);return json({status:state.status||"pending",roleId:state.roleId||"",message:state.message||"Staff role sync has not run yet.",lastSyncedAt:state.lastSyncedAt||"",employeeCount:state.employeeCount||""},200,cors);
    }catch(e){return json({error:e.message},502,cors)}
  }
  if(url.pathname.startsWith("/admin/announcements")&&["GET","POST","PATCH","DELETE"].includes(request.method)) {
    if(!adminOriginAllowed)return json({error:"Invalid origin"},403,cors);
    const authorization=request.headers.get("Authorization")||"";
    if(!authorization.startsWith("Bearer ")||!await verifyAdminToken(env,authorization.slice(7)))return json({error:"Administrator access required"},403,cors);
    try {const result=await handleAnnouncement(env,request);return json(result,result.status||200,cors)}
    catch(e){console.error("Announcement action failed",e.message);return json({error:e.message||"Announcement request failed"},502,cors)}
  }
  if(url.pathname==="/login"&&request.method==="GET") {
    const state=crypto.randomUUID();
    const purpose=url.searchParams.get("purpose")==="contact"?"contact":"apply";
    const destination=url.searchParams.get("site")==="remington"?"remington":"legacy";
    const params=new URLSearchParams({client_id:env.DISCORD_CLIENT_ID,redirect_uri:CALLBACK,response_type:"code",scope:"identify guilds.members.read",state});
    return new Response(null,{status:302,headers:{Location:"https://discord.com/oauth2/authorize?"+params,"Cache-Control":"no-store","Set-Cookie":cookie("dd_oauth_state",state+"."+purpose+"."+destination)}});
  }
  if(url.pathname==="/callback"&&request.method==="GET") {
    const state=url.searchParams.get("state"),saved=cookieValue(request,"dd_oauth_state");
    
    const stateParts=String(saved||"").split(".");
    const purpose=stateParts[1]==="contact"?"contact":"apply";
    const returnOrigin=stateParts[2]==="remington"?remingtonOrigin:ORIGIN;
    const returnPath=purpose==="contact"?"/remingtonsDD/Partnerships/":"/remingtonsDD/Apply/";
    const fail=reason=>redirect(returnOrigin+returnPath+"#discord-error="+reason,cookie("dd_oauth_state","",0));
    if(!state||!saved||!saved.startsWith(state+".")||!url.searchParams.get("code"))return fail("restart");
    try {
    const tokenResponse=await fetch("https://discord.com/api/v10/oauth2/token",{signal:AbortSignal.timeout(12000),method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:env.DISCORD_CLIENT_ID,client_secret:env.DISCORD_CLIENT_SECRET,grant_type:"authorization_code",code:url.searchParams.get("code"),redirect_uri:CALLBACK})});
    if(!tokenResponse.ok)return fail("service");
    const token=await tokenResponse.json();
    const authHeader={Authorization:"Bearer "+token.access_token};
    const [userResp,memberResp]=await Promise.all([
      fetch("https://discord.com/api/v10/users/@me",{headers:authHeader,signal:AbortSignal.timeout(12000)}),
      fetch(`https://discord.com/api/v10/users/@me/guilds/${env.DISCORD_GUILD_ID}/member`,{headers:authHeader,signal:AbortSignal.timeout(12000)})
    ]);
    if(memberResp.status===404)return redirect(returnOrigin+returnPath+"#discord-not-member",cookie("dd_oauth_state","",0));
    if(!userResp.ok||!memberResp.ok)return fail("service");
    const user=await userResp.json();
    try {await assignDiscordRoles(env,user.id,purpose)}catch(e){console.error(e.message);if(purpose==="contact")return fail("roles");}
    const signed=await signPayload(env.SESSION_SIGNING_SECRET,{aud:"dd-apply",discordId:user.id,username:user.username,exp:Date.now()+10*60*1000});
    return redirect(returnOrigin+returnPath+"#dd_token="+encodeURIComponent(signed),cookie("dd_oauth_state","",0));
    }catch(e){console.error("Discord callback failed",e.message);return fail("service");}
  }
  if(url.pathname==="/contact"&&request.method==="POST") {
    if(!publicOriginAllowed)return json({error:"Invalid origin"},403,cors);
    if(Number(request.headers.get("Content-Length")||0)>12000)return json({error:"Inquiry too large"},413,cors);
    try {
      const body=await request.json();
      const payload=await readPayload(env.SESSION_SIGNING_SECRET,body.token);
      if(!payload)return json({error:"Discord verification expired. Verify again."},403,cors);
      if(!validateInquiry(body.inquiry))return json({error:"Complete all required fields."},400,cors);
      const result=await submitInquiry(env,payload,body.inquiry);
      return json(result,result.status||200,cors);
    } catch(e) {console.error("Inquiry failed",e.message);return json({error:"Unable to send inquiry. Please try again."},500,cors);}
  }
  if(url.pathname==="/submit"&&request.method==="POST") {
    if(!publicOriginAllowed)return json({error:"Invalid origin"},403,cors);
    if(Number(request.headers.get("Content-Length")||0)>16000)return json({error:"Application too large"},413,cors);
    try {
      const body=await request.json(),payload=body.token?await readPayload(env.SESSION_SIGNING_SECRET,body.token):null;
      if(!validate(body.application))return json({error:"Complete all required fields. Questions 6–9 need at least 150 characters each. Refresh the Careers page if your form is outdated."},400,cors);
      // Re-check membership at submission time, using the bot token if available.
      // OAuth proof is short-lived and tied to Discord's successful guild membership check.
      const result=await submit(env,payload,body.application,ctx);
      return json(result,result.status||200,cors);
    } catch(e) {console.error("Application submission failed",e.message);return json({error:"Unable to submit application. Please try again."},500,cors);}
  }
  return new Response("Not found",{status:404});
 }
};