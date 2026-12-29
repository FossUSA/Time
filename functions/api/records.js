import { verifiedAccessEmail } from "../_shared/access-auth.js";
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","pragma":"no-cache"}});
export function normalizeCloudPayload(input){const normalized={...input};if(normalized.localState&&typeof normalized.localState==="object"&&!Array.isArray(normalized.localState)){normalized.localState={...normalized.localState};delete normalized.localState["foss-time-recovery-snapshot-v1"];delete normalized.localState["foss-time-recovery-snapshot-v1-status"];}return normalized;}
// The stored payload is already JSON: splice it into the response instead of parsing and re-stringifying (saves CPU on large timecards)
function rawPayloadJson(meta,payloadText){const p=typeof payloadText==="string"&&/^\s*\{/.test(payloadText)?payloadText:"null";const head=JSON.stringify(meta);return new Response(head.slice(0,-1)+",\"payload\":"+p+"}",{status:200,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","pragma":"no-cache"}});}
function stableValue(v){if(Array.isArray(v))return v.map(stableValue);if(v&&typeof v==="object")return Object.fromEntries(Object.keys(v).sort().map(k=>[k,stableValue(v[k])]));return v;}
export function stableCloudJson(v){return JSON.stringify(stableValue(v));}
async function readRow(db,email){if(!db)return{available:false,row:null};try{return{available:true,row:await db.prepare("SELECT payload,updated_at,revision FROM mytime_user_data WHERE email=?").bind(email).first()||null};}catch(error){return{available:false,row:null,error};}}
function chooseCanonical(a,b){const x=a.row,y=b.row;if(x&&y&&Number(x.revision)===Number(y.revision)&&x.payload!==y.payload&&stableCloudJson(JSON.parse(x.payload))!==stableCloudJson(JSON.parse(y.payload)))return{conflict:true};if(!x)return{row:y,source:y?"backup":"none"};if(!y)return{row:x,source:"primary"};return Number(y.revision)>Number(x.revision)?{row:y,source:"backup"}:{row:x,source:"primary"};}
async function seed(db,email,row){if(!db||!row)return;await db.prepare("INSERT INTO mytime_user_data(email,payload,updated_at,revision) VALUES(?,?,?,?) ON CONFLICT(email) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at,revision=excluded.revision WHERE excluded.revision>mytime_user_data.revision").bind(email,row.payload,row.updated_at||new Date().toISOString(),Number(row.revision)).run();}
async function write(db,email,payload,rev){if(rev===0)return db.prepare("INSERT INTO mytime_user_data(email,payload,updated_at,revision) VALUES(?,?,CURRENT_TIMESTAMP,1) ON CONFLICT(email) DO NOTHING").bind(email,payload).run();return db.prepare("UPDATE mytime_user_data SET payload=?,updated_at=CURRENT_TIMESTAMP,revision=revision+1 WHERE email = ? AND revision = ?").bind(payload,email,rev).run();}
export async function onRequest(context){
 const{request,env}=context;if(request.method!=="GET"&&request.method!=="PUT")return json({ok:false,error:"Method not allowed"},405);
 let email;try{email=await verifiedAccessEmail(request)}catch(error){return json({ok:false,error:error?.message||"Cloudflare Access authentication could not be verified."},401)}
 const primaryDb=env.MYTIME_DB,backupDb=env.MYTIME_BACKUP_DB;
 try{
  if(request.method==="GET"){
   const[a,b]=await Promise.all([readRow(primaryDb,email),readRow(backupDb,email)]);
   if(!a.available&&!b.available)return json({ok:false,code:"CLOUD_STORAGE_UNAVAILABLE",error:"Primary and backup cloud databases are unavailable. Saved records have not been changed."},503);
   const chosen=chooseCanonical(a,b);if(chosen.conflict)return json({ok:false,conflict:true,error:"Primary and backup databases disagree at the same revision. Editing is paused to protect your timecard."},409);
   const row=chosen.row||null;const stale=chosen.source==="primary"?(b.available?backupDb:null):(a.available?primaryDb:null);
   if(row&&stale)try{await seed(stale,email,row)}catch(e){console.error("myTIME replica repair deferred:",String(e?.message||e).slice(0,160))}
   return rawPayloadJson({ok:true,email,updatedAt:row?.updated_at||null,revision:Number(row?.revision||0),storageMode:chosen.source==="backup"?"backup":"primary"},row?row.payload:null);
  }
  const len=Number(request.headers.get("content-length")||0);if(len>2e6)return json({ok:false,error:"Record backup is too large."},413);
  const body=await request.json();if(!body||!body.payload||typeof body.payload!=="object"||Array.isArray(body.payload))return json({ok:false,error:"Invalid record payload."},400);
  const expected=Number(body.expectedRevision);if(!Number.isSafeInteger(expected)||expected<0)return json({ok:false,error:"A valid cloud revision is required. Reload the latest cloud data before saving."},428);
  const payload=stableCloudJson(normalizeCloudPayload(body.payload));if(payload.length>2e6)return json({ok:false,error:"Cloud record data is too large (2 MB maximum)."},413);
  const[a,b]=await Promise.all([readRow(primaryDb,email),readRow(backupDb,email)]);
  if(!a.available&&!b.available)return json({ok:false,code:"CLOUD_STORAGE_UNAVAILABLE",error:"Both cloud databases are unavailable. Your changes remain unconfirmed; do not close this page."},503);
  const chosen=chooseCanonical(a,b);if(chosen.conflict)return json({ok:false,conflict:true,error:"Primary and backup databases disagree at the same revision. Save is paused to prevent overwriting either copy."},409);
  const existing=chosen.row||null,rev=Number(existing?.revision||0);
  if(expected!==rev)return json({ok:false,conflict:true,error:"Cloud data changed on another computer or the backup has a newer copy. Reload the latest cloud data before continuing.",revision:rev,updatedAt:existing?.updated_at||null},409);
  if(existing&&(existing.payload===payload||stableCloudJson(normalizeCloudPayload(JSON.parse(existing.payload)))===payload))return json({ok:true,unchanged: true,email,updatedAt:existing.updated_at||null,revision:rev,storageMode:chosen.source});
  if(existing&&a.available&&b.available)try{if(chosen.source==="backup")await seed(primaryDb,email,existing);else await seed(backupDb,email,existing)}catch(e){console.error("myTIME replica sync deferred:",String(e?.message||e).slice(0,160))}
  let primarySaved=false;
  if(a.available){try{const x=await write(primaryDb,email,payload,rev);if(Number(x?.meta?.changes||0)!==1)return json({ok:false,conflict:true,error:"Cloud data changed while saving. Reload the latest cloud data before continuing.",revision:rev+1},409);primarySaved=true}catch(e){console.error("myTIME primary write failed; trying backup:",String(e?.message||e).slice(0,160))}}
  if(primarySaved){
   let backupSynced=false;if(b.available)try{const x=await write(backupDb,email,payload,rev);backupSynced=Number(x?.meta?.changes||0)===1;if(!backupSynced){const check=await readRow(backupDb,email);backupSynced=!!check.row&&Number(check.row.revision)===rev+1&&(check.row.payload===payload||stableCloudJson(normalizeCloudPayload(JSON.parse(check.row.payload)))===payload);}}catch(e){console.error("myTIME backup mirror deferred:",String(e?.message||e).slice(0,160))}
   const saved=await readRow(primaryDb,email);return json({ok:true,email,updatedAt:saved.row?.updated_at||new Date().toISOString(),revision:Number(saved.row?.revision||rev+1),storageMode:"primary",backupSynced});
  }
  if(!b.available)return json({ok:false,code:"CLOUD_STORAGE_UNAVAILABLE",error:"Primary database failed and backup database is unavailable. Your changes remain unconfirmed."},503);
  try{if(existing&&chosen.source==="primary")await seed(backupDb,email,existing);const x=await write(backupDb,email,payload,rev);if(Number(x?.meta?.changes||0)!==1)return json({ok:false,conflict:true,error:"Backup database changed while saving. Reload the latest cloud data before continuing.",revision:rev+1},409);const saved=await readRow(backupDb,email);return json({ok:true,email,updatedAt:saved.row?.updated_at||new Date().toISOString(),revision:Number(saved.row?.revision||rev+1),storageMode:"backup",backupSynced:true});}
  catch(e){return json({ok:false,code:"CLOUD_STORAGE_UNAVAILABLE",error:"Primary and backup database writes failed: "+String(e?.message||e).replace(/[\r\n\t]+/g," ").slice(0,220)},503)}
 }catch(error){const detail=String(error?.message||error||"Unknown D1 error").replace(/[\r\n\t]+/g," ").slice(0,240);console.error("myTIME records API error:",{name:error?.name||"Error",message:detail});return json({ok:false,code:"CLOUD_STORAGE_ERROR",error:"Cloud storage failed: "+detail},500)}
}
