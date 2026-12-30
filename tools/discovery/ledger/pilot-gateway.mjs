import {reviewDay} from '../../../src/domain/time.js';
// Isolated, unregistered integration candidate. No Worker route, MCP tool or
// production D1 migration is enabled here. Dependency injection is server-side.
import {jwtVerify,SignJWT} from 'jose';
import {actorForIdentity} from '../../../src/auth.js';
import {guardedDatabase} from '../../../src/runtime/cost-guard.js';
import {sha256Hex,stableJson} from '../../../src/domain/utils.js';
import {createLedger} from './service.mjs';
import {renderWorkDiscoveryBlock} from './work-report-verifier.mjs';
const id=x=>typeof x==='string'&&/^[A-Za-z0-9._:-]{3,200}$/.test(x);
const ver=x=>Number.isSafeInteger(x)&&x>0;
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const day=reviewDay;
const keys=(o,names)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).sort().join(',')===names.split(',').sort().join(',');
const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
const result=(status)=>({status});
async function signed(token,key,issuer,audience,now){
 if(!key||typeof token!=='string'||token.length>16000)return null;
 try{const {payload}=await jwtVerify(token,key,{algorithms:['ES256'],issuer,audience,currentDate:now,maxTokenAge:'5m',requiredClaims:['iat','exp','sub','jti']});return payload;}catch{return null;}
}
// Only a verified independent observer can call its local signer. It must fetch
// and verify the exact Work report via its configured read adapters before signing.
export async function signVerifiedWorkReceipt({verifyReceipt,privateKey,observerActor,clock=()=>new Date()},requestId,receiptId,binding){
 if(typeof verifyReceipt!=='function'||!privateKey||!id(requestId)||!id(receiptId)||!observerActor)return null;
 const record=await verifyReceipt(requestId,receiptId,binding);
 if(!record||record.runVerified!==true||record.sender!=='scheduled_work'||record.requestId!==requestId||record.messageId!==receiptId)return null;
 const now=Math.floor(clock().getTime()/1000);
 return new SignJWT({record}).setProtectedHeader({alg:'ES256'}).setIssuer('rediscovery-observer').setAudience('rediscovery-reconcile').setSubject(observerActor).setJti(`receipt:${receiptId}`).setIssuedAt(now).setExpirationTime(now+300).sign(privateKey);
}
const roleMatch=(identity,r)=>Boolean(identity&&r&&identity.principal_type===r.principalType&&identity.principal_id===r.principalId&&identity.aud===r.audience&&['access_jwt','ctx_access','access_service_token'].includes(identity.auth_type)&&!identity.mcp_profile);
const planValid=p=>keys(p,'scopeId,purposeId,target,policy,ownerEvent,evidence,baseline')&&id(p.scopeId)&&id(p.purposeId)&&p.baseline==='verified_new'&&keys(p.target,'id,version,hash')&&keys(p.policy,'id,version,hash')&&[p.target,p.policy].every(x=>id(x.id)&&ver(x.version)&&digest(x.hash))&&keys(p.ownerEvent,'id,hash')&&id(p.ownerEvent.id)&&digest(p.ownerEvent.hash)&&Array.isArray(p.evidence)&&p.evidence.length>=1&&p.evidence.length<=3&&p.evidence.every(e=>keys(e,'id,version,hash,sourceId,sourceHash,substantiveKey')&&id(e.id)&&ver(e.version)&&digest(e.hash)&&id(e.sourceId)&&digest(e.sourceHash)&&id(e.substantiveKey))&&new Set(p.evidence.map(e=>e.id)).size===p.evidence.length;
const proposalInput=x=>keys(x,'requestId,scopeId,scopeRevision,evidenceId,evidenceVersion,dailyRequestId,ordinary')&&id(x.requestId)&&id(x.scopeId)&&ver(x.scopeRevision)&&id(x.evidenceId)&&ver(x.evidenceVersion)&&id(x.dailyRequestId)&&Array.isArray(x.ordinary)&&x.ordinary.length<=1;
const query=(db,s,...v)=>db.prepare(s).bind(...v).first();
// Both stored successful receipts are required, not a client run ID; completion
// of a D1 batch is not proof a scheduled Work report has been produced.
async function dailyReceipt(db,requestId,actor,now){
 const r=await query(db,`SELECT a.request_id,a.run_id,a.created_at,a.result_json FROM daily_review_receipt_requests a
 JOIN mcp_review_requests b ON b.request_id=a.request_id AND b.run_id=a.run_id AND b.actor=a.actor AND b.result_json=a.result_json
 WHERE a.request_id=?1 AND a.actor=?2 AND json_extract(b.payload_json,'$.protocol')='atomic-daily-review-1'
 AND json_extract(a.result_json,'$.status') IN ('success','noop')`,requestId,actor);
 return r&&Number.isFinite(Date.parse(r.created_at))&&Date.parse(r.created_at)<=now.getTime()&&day(new Date(r.created_at))===day(now)?r:null;
}
export function createPilotGateway(baseDb,{enabled=false,readOnly=false,authenticate,roles,ownerApprovalKey,observerKey,scheduleId,conversationId,clock=()=>new Date()}={}){
 // Dedicated principals and audiences must be distinct. Never let existing
 // generic MCP/Muse identity authorize this gateway through a role string.
 const specs=[roles?.owner,roles?.work,roles?.observer];
 const configOk=specs.every(r=>r&&id(r.principalId)&&id(r.audience)&&['user','machine'].includes(r.principalType))&&new Set(specs.map(r=>r.audience)).size===3&&roles.observer.principalId!==roles.work.principalId&&roles.observer.principalId!==roles.owner.principalId&&roles?.owner?.principalType==='user'&& (roles.owner.principalId!==roles.work.principalId||roles.work.principalType==='user')&&id(scheduleId)&&id(conversationId);
 return async req=>{
   if(!enabled||!configOk||typeof authenticate!=='function')return json(503,result('disabled'));
   const op=new URL(req.url).pathname.match(/^\/rediscovery-pilot\/(admit|stop|reserve|claim|confirm|unknown|status)$/)?.[1];
   if(req.method!=='POST'||!op)return json(404,result('not_found'));
   if(readOnly&&op!=='status')return json(503,result('read_only'));
   let identity;try{identity=await authenticate(req)}catch{return json(401,result('denied'))}
   const role=['owner','work','observer'].find(r=>roleMatch(identity,roles[r]));
   const permitted={owner:['admit','stop','status'],work:['reserve','claim','status'],observer:['confirm','unknown','status']};
   if(!role||!permitted[role].includes(op))return json(403,result('denied'));
   const actor=actorForIdentity(identity),owner=`access:${roles.owner.principalId}`;
   // Owner actor uses verified owner subject; do not let an actor string or raw
   // model-supplied identity change the owner namespace. Fixture role uses sub.
   if(role==='owner'&&actor!==owner)return json(403,result('denied'));
   const type=req.headers.get('content-type')??'';if(!type.includes('application/json'))return json(400,result('invalid'));
   let input;try{const raw=await req.text();if(raw.length>20000)return json(413,result('invalid'));input=JSON.parse(raw)}catch{return json(400,result('invalid'))}
   const db=guardedDatabase(baseDb,{readOnly});const now=clock();
   const ledger=(extra={})=>createLedger(db,{enabled,ownerActor:owner,clock,roomId:conversationId,transportKind:'scheduled_work',scheduleId,
     authorizePrincipal:(i,action)=>i===identity&&permitted[role].includes(action==='markUnknown'?'unknown':action),...extra});
   try{
     if(op==='admit'){
       if(!keys(input,'approval'))return json(400,result('invalid'));
       const approval=await signed(input.approval,ownerApprovalKey,'rediscovery-owner-approval','rediscovery-scope-admission',now);
       if(!approval||approval.sub!==owner||!id(approval.jti)||!planValid(approval.plan))return json(403,result('denied'));
       const p=approval.plan,planDigest=await sha256Hex(stableJson(p));
       // Signed approval binds current normal records and independently verified
       // canonical evidence identity. Scalar subqueries yield NULL (NOT NULL)
       // on stale/missing input, causing the complete D1 batch to roll back.
       const admission=db.prepare(`INSERT INTO rediscovery_scope_admissions SELECT
        (SELECT ?1 FROM knowledge t JOIN knowledge p ON p.knowledge_id=?7 JOIN events o ON o.event_id=?10
          WHERE t.knowledge_id=?4 AND t.version=?5 AND t.content_hash=?6 AND t.status='active' AND t.sensitivity='normal'
          AND p.version=?8 AND p.content_hash=?9 AND p.status='active' AND p.sensitivity='normal' AND p.kind IN('policy','decision','preference')
          AND o.content_hash=?11 AND o.evidence_basis IN('user_explicit','user_confirmed') AND o.sensitivity='normal' AND o.status<>'archived'
          AND EXISTS(SELECT 1 FROM knowledge_sources WHERE knowledge_id=p.knowledge_id AND event_id=o.event_id AND relation='supports')),
        ?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,1,'open','verified_new'`).bind(p.scopeId,owner,p.purposeId,p.target.id,p.target.version,p.target.hash,p.policy.id,p.policy.version,p.policy.hash,p.ownerEvent.id,p.ownerEvent.hash);
       const evid=p.evidence.map(e=>db.prepare(`INSERT INTO rediscovery_evidence_keys SELECT
        (SELECT ?1 FROM knowledge k JOIN events f ON f.event_id=?5 WHERE k.knowledge_id=?2 AND k.version=?3 AND k.content_hash=?4
         AND k.status='active' AND k.sensitivity='normal' AND f.content_hash=?6 AND f.sensitivity='normal' AND f.status<>'archived'
         AND f.evidence_basis IN('user_explicit','user_confirmed','user_authored','tool_verified','external_source')
         AND EXISTS(SELECT 1 FROM knowledge_sources WHERE knowledge_id=k.knowledge_id AND event_id=f.event_id AND relation='supports')),
        ?2,?3,?4,?5,?6,?7`).bind(p.scopeId,e.id,e.version,e.hash,e.sourceId,e.sourceHash,e.substantiveKey));
       await db.batch([admission,...evid,db.prepare('INSERT INTO rediscovery_admission_receipts VALUES(?,?,?,?,?)').bind(approval.jti,p.scopeId,actor,planDigest,now.toISOString())]);return json(200,result('admitted'));
     }
     if(op==='stop'){
       if(!keys(input,'scopeId,revision')||!id(input.scopeId)||!ver(input.revision))return json(400,result('invalid'));
       const r=await query(db,`UPDATE rediscovery_scope_admissions SET state='closed',revision=revision+1 WHERE scope_id=?1 AND owner_actor=?2 AND revision=?3 AND state='open' RETURNING scope_id`,input.scopeId,owner,input.revision);return json(200,result(r?'closed':'hold'));
     }
     if(op==='reserve'||op==='claim'){
       if(!proposalInput(input))return json(400,result('invalid'));
       if(!await dailyReceipt(db,input.dailyRequestId,actor,now))return json(200,result('hold'));
       const c={requestId:input.requestId,scopeId:input.scopeId,scopeRevision:input.scopeRevision,evidenceId:input.evidenceId,evidenceVersion:input.evidenceVersion};
       // Only scope/evidence references; render from trusted existing normal records.
       const p=await query(db,`SELECT t.title AS target,k.title AS evidence,k.statement,e.source_event_id FROM rediscovery_scope_admissions s
       JOIN rediscovery_admission_receipts ar ON ar.scope_id=s.scope_id AND ar.actor=s.owner_actor
       JOIN rediscovery_evidence_keys e ON e.scope_id=s.scope_id JOIN knowledge k ON k.knowledge_id=e.knowledge_id
       JOIN knowledge t ON t.knowledge_id=s.target_knowledge_id WHERE s.owner_actor=?1 AND s.scope_id=?2 AND s.revision=?3 AND s.state='open'
       AND e.knowledge_id=?4 AND e.knowledge_version=?5 AND k.version=e.knowledge_version AND k.content_hash=e.knowledge_hash AND k.sensitivity='normal' AND t.sensitivity='normal'`,owner,c.scopeId,c.scopeRevision,c.evidenceId,c.evidenceVersion);
       if(!p)return json(200,result('hold'));
       const block=renderWorkDiscoveryBlock({requestId:c.requestId,ordinary:input.ordinary,proposal:`活用の候補：${p.target}\n根拠：${p.evidence}／${p.statement}\n出典：${p.source_event_id}（版${c.evidenceVersion}）\n仮説として検討し、実行はしない。`});
       if(!block)return json(200,result('hold'));
       const proposalDigest=await sha256Hex(block);
       const l=ledger({dailyRequestId:input.dailyRequestId,assess:async()=>({proposalDigest,ordinaryCount:input.ordinary.length,readsUsed:2,substantiveChange:true,benefit:true,independentPurpose:true,fit:true})});
       if(op==='reserve')return json(200,await l.reserve(identity,c));
       const old=await query(db,'SELECT proposal_digest,daily_request_id,reserved_by FROM rediscovery_proposal_receipts WHERE request_id=?1 AND owner_actor=?2',c.requestId,owner);
       if(!old||old.proposal_digest!==proposalDigest||old.daily_request_id!==input.dailyRequestId||old.reserved_by!==actor)return json(200,result('hold'));
       const claimed=await l.claim(identity,c.requestId);return json(200,claimed.status==='claimed'?{...claimed,block}:claimed);
     }
     if(op==='confirm'){
       if(!keys(input,'proof'))return json(400,result('invalid'));
       const proof=await signed(input.proof,observerKey,'rediscovery-observer','rediscovery-reconcile',now);
       if(!proof||proof.sub!==actor||!id(proof.record?.requestId)||!id(proof.record?.messageId)||proof.jti!==`receipt:${proof.record.messageId}`)return json(403,result('denied'));
       const l=ledger({verifyReceipt:async()=>proof.record});return json(200,await l.confirm(identity,proof.record.requestId,proof.record.messageId));
     }
     if(!keys(input,'requestId')||!id(input.requestId))return json(400,result('invalid'));
     const l=ledger();return json(200,op==='unknown'?await l.markUnknown(identity,input.requestId):await l.status(identity,input.requestId));
   }catch(e){return json(e?.code==='d1_free_limit_exceeded'?503:409,result(e?.code==='d1_free_limit_exceeded'?'free_limit_stop':'hold'))}
 };
}

// Dedicated production-shaped Access JWT adapter. Its resolver must be the
// trusted Cloudflare team JWKS (or an ephemeral fixture key in local tests).
// It never trusts headers with actor names, audience or caller-supplied role.
export function createPilotAccessAuthenticator({issuer,roles,keyResolver,clock=()=>new Date()}={}){
 const audiences=Object.values(roles??{}).map(r=>r?.audience);
 return async req=>{
  if(typeof issuer!=='string'||!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)||audiences.length!==3||new Set(audiences).size!==3||!keyResolver)throw Error('access configuration');
  const token=req.headers.get('cf-access-jwt-assertion');if(!token)throw Error('access required');
  const {payload}=await jwtVerify(token,keyResolver,{issuer,audience:audiences,currentDate:clock(),algorithms:['RS256','ES256'],requiredClaims:['exp','sub']});
  const aud=Array.isArray(payload.aud)?payload.aud:[payload.aud];if(aud.length!==1||!audiences.includes(aud[0]))throw Error('audience');
  if(payload.type!=='app'||typeof payload.sub!=='string')throw Error('application token required');
  // Cloudflare service-token application JWT uses empty sub and common_name
  // containing the Client ID. Do not mistake a user/mTLS common_name for a service token.
  const machine=payload.sub===''?(payload.service_token_id??payload.common_name):null;
  if(payload.sub===''&&!id(machine)||payload.sub!==''&&(!id(payload.sub)||payload.service_token_id))throw Error('principal');
  const assigned=Object.entries(roles).find(([,r])=>r.audience===aud[0]);if(!assigned)throw Error('role');
  return {auth_type:machine?'access_service_token':'access_jwt',principal_type:machine?'machine':'user',principal_id:machine??payload.sub,subject:payload.sub,aud:aud[0],...(assigned[0]!=='owner'?{route_scope:'mcp'}:{})};
 };
}
