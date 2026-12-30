// Isolated, temporary synthetic-data-only deployment candidate. NEVER import
// into the normal vNext Worker or bind the production DB. Default fails closed.
import {createRemoteJWKSet,importJWK} from 'jose';
import {createPilotGateway,createPilotAccessAuthenticator} from './pilot-gateway.mjs';
import {createPilotWorkMcpHandler} from './pilot-mcp.mjs';
import {ingestEvent} from '../../../src/domain/events.js';
import {createKnowledge} from '../../../src/domain/knowledge.js';
import {getDailyReviewPacket,commitDailyReview} from '../../../src/daily-review/atomic-review.js';
import {actorForIdentity} from '../../../src/auth.js';
const json=(status,data)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
const stable=x=>typeof x==='string'&&/^[A-Za-z0-9._:-]{3,200}$/.test(x);
const rj=new Map();
function resolver(issuer){if(!rj.has(issuer))rj.set(issuer,createRemoteJWKSet(new URL(issuer+'/cdn-cgi/access/certs')));return rj.get(issuer)}
async function config(env){
 if(env.PILOT_SYNTHETIC_ONLY!=='true'||!env.PILOT_DB||!stable(env.PILOT_MARKER)||!env.PILOT_ACCESS_ISSUER?.match(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/))return null;
 const marker=await env.PILOT_DB.prepare("SELECT value FROM system_meta WHERE key='rediscovery_pilot_fixture'").first();
 if(marker?.value!==env.PILOT_MARKER)return null;
 if(env.PILOT_ENABLED!=='true')return null;
 const roles=JSON.parse(env.PILOT_ROLES_JSON),ownerApprovalKey=await importJWK(JSON.parse(env.PILOT_OWNER_PUBLIC_JWK),'ES256'),observerKey=await importJWK(JSON.parse(env.PILOT_OBSERVER_PUBLIC_JWK),'ES256');
 const scheduleId=env.PILOT_SCHEDULE_ID,conversationId=env.PILOT_CONVERSATION_ID;
 if(!stable(scheduleId)||!stable(conversationId))return null;
 return {roles,ownerApprovalKey,observerKey,scheduleId,conversationId,enabled:true,readOnly:env.PILOT_READ_ONLY==='true',authenticate:createPilotAccessAuthenticator({issuer:env.PILOT_ACCESS_ISSUER,roles,keyResolver:resolver(env.PILOT_ACCESS_ISSUER)})};
}
const fixturePrefix='pilot:fixture:20261229:';
async function seed(db,roles){
 const has=await db.prepare("SELECT (SELECT count(*) FROM events) events,(SELECT count(*) FROM knowledge) knowledge,(SELECT count(*) FROM rediscovery_proposal_receipts) receipts").first();
 if(has.events||has.knowledge||has.receipts)return null;
 const owner=`access:${roles.owner.principalId}`;
 const work=roles.work.principalType==='machine'?`access-machine:${roles.work.principalId}`:`access-mcp:${roles.work.principalId}`;
 const add=async(i,kind,basis,statement)=>{
 const event_id=fixturePrefix+i+':event',knowledge_id=fixturePrefix+i+':knowledge';
 await ingestEvent(db,{event_id,source_type:'rediscovery-pilot-fixture',source_key:event_id,summary:statement,evidence_basis:basis,sensitivity:'normal'});
 await createKnowledge(db,{knowledge_id,kind,title:'Synthetic '+i,statement,status:'active',confidence:'confirmed',sensitivity:'normal',source_event_ids:[event_id]},owner);
 const k=await db.prepare('SELECT version,content_hash FROM knowledge WHERE knowledge_id=?').bind(knowledge_id).first(),e=await db.prepare('SELECT content_hash FROM events WHERE event_id=?').bind(event_id).first();
 return {k:{id:knowledge_id,version:k.version,hash:k.content_hash},e:{id:event_id,hash:e.content_hash}};
 };
 const p=await add('policy','policy','user_explicit','Fictional test approval only'),t=await add('target','fact','user_explicit','Fictional library checklist'),f=await add('fact','fact','tool_verified','Fictional new archive index');
 const packet=await getDailyReviewPacket(db,{},work),outcomes=packet.events.map(e=>({event_id:e.event_id,status:'processed',resolution:'no_entity_required'}));
 const saved=await commitDailyReview(db,{request_id:packet.review_identity.commit_request_id,run_id:packet.review_identity.run_id,batch_id:packet.batch_id,batch_version:packet.batch_version,context_snapshot_id:packet.context_snapshot_id,additions:[],outcomes},work);
 if(!['success','noop'].includes(saved.status))return null;
 return {fixtureOnly:true,dailyReceiptId:packet.review_identity.commit_request_id,plan:{scopeId:fixturePrefix+'scope',purposeId:'fictional:library:reuse',target:t.k,policy:p.k,ownerEvent:p.e,evidence:[{...f.k,sourceId:f.e.id,sourceHash:f.e.hash,substantiveKey:'fixture:archive:revision1'}],baseline:'verified_new'}};
}
export default {async fetch(request,env){
 try{
 const o=await config(env);if(!o)return json(503,{status:'disabled'});
 const path=new URL(request.url).pathname;
 if(path==='/mcp/rediscovery-pilot')return createPilotWorkMcpHandler(env.PILOT_DB,o)(request);
 if(path==='/rediscovery-pilot/fixture-seed'&&request.method==='POST'){
   if(o.readOnly)return json(503,{status:'read_only'});
   const identity=await o.authenticate(request);if(identity?.aud!==o.roles.owner.audience||identity.principal_type!=='user'||identity.principal_id!==o.roles.owner.principalId||actorForIdentity(identity)!==`access:${o.roles.owner.principalId}`)return json(403,{status:'denied'});
   const body=await request.text();if(body!=='{"syntheticOnly":true}')return json(400,{status:'invalid'});
   const fixture=await seed(env.PILOT_DB,o.roles);return fixture?json(200,fixture):json(409,{status:'hold'});
 }
 if(path.startsWith('/rediscovery-pilot/'))return createPilotGateway(env.PILOT_DB,o)(request);
 return json(404,{status:'not_found'});
 }catch{return json(503,{status:'hold'})}
}};
