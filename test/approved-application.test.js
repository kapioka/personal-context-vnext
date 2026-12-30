import test,{before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import worker from '../src/index.js';
import {ingestEvent,getEvent} from '../src/domain/events.js';
import {createKnowledge,getKnowledge,updateKnowledge} from '../src/domain/knowledge.js';
import {getOwnerReview,saveOwnerReview} from '../src/dashboard/owner-reviews.js';
import {saveApprovedApplication} from '../src/dashboard/approved-application.js';
import {listWorkItems} from '../src/dashboard/work-items.js';
import {createTask} from '../src/domain/tasks.js';
import {createRelation} from '../src/domain/relations.js';
import {saveWorkItemLink} from '../src/dashboard/work-actions.js';
import {getSafeReviewBatch} from '../src/mcp/safe-review.js';
const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env;const owner='access:owner',id='knowledge:application',source='event:application';
before(async()=>{await harness.listen();const w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB;});
after(async()=>harness.close());
beforeEach(async()=>{for(const t of ['relations','work_item_links','tasks','owner_review_actions','work_item_requests','knowledge_sources','knowledge_revisions','knowledge','daily_review_receipts','daily_review_receipt_requests','events','mcp_scope_assertions'])await db.prepare('DELETE FROM '+t).run();});
async function seed(){
 await ingestEvent(db,{event_id:source,source_type:'test',source_key:'application',summary:'本人は注文済み。保証開始日は未確認。',payload:{project:'case'},evidence_basis:'user_explicit',status:'needs_review',sensitivity:'normal'});
 await createKnowledge(db,{knowledge_id:id,kind:'state',title:'Current',statement:'点検済み。未購入。保証日は未確認。',status:'active',confidence:'confirmed',sensitivity:'normal',source_event_ids:[source]});
 const review=await getOwnerReview(db,'event',source);
 return {request_id:'owner:application',source_type:'event',source_id:source,expected_revision:review.revision,expected_status:review.item.status,expected_review_version:review.review_version,action:'approve',reason:'本人が確認済み'};
}
async function input(){const approved=await saveOwnerReview(db,await seed(),owner);const review=await getOwnerReview(db,'event',approved.evidence_event_id);return {request_id:'application:1',approval_event_id:approved.evidence_event_id,expected_approval_revision:review.revision,expected_status:review.item.status,expected_review_version:review.review_version,expected_daily_request:review.daily_request,knowledge_id:id,expected_version:1,content_field:'summary',replace_text:'未購入。'};}

test('read-only diagnostics distinguish retained exact Knowledge from missing application scope without completing or applying it',async()=>{
 const request=await input(),proof=await getEvent(db,request.approval_event_id);
 let summary=await getSafeReviewBatch(db);
 assert.deepEqual(summary.application_reason_counts,{target_scope_required:1});
 await createKnowledge(db,{knowledge_id:'knowledge:exact-proof',kind:'state',title:'Saved approval',statement:proof.summary,
  status:'candidate',confidence:'tentative',sensitivity:'normal',source_event_ids:[proof.event_id]});
 const snapshot=async()=>Promise.all(['events','knowledge','knowledge_sources','knowledge_revisions','owner_review_actions','work_item_requests','daily_review_receipts','mcp_scope_assertions'].map(async t=>(await db.prepare('SELECT * FROM '+t+' ORDER BY 1').all()).results));
 const before=await snapshot();
 summary=await getSafeReviewBatch(db);const list=await listWorkItems(db,{mode:'all'});
 assert.equal(summary.application_counts.unapplied,1);
 assert.deepEqual(summary.application_reason_counts,{exact_statement_saved:1});
 assert.deepEqual(summary.application_reason_counts,list.application_reason_counts);
 const item=list.items.flatMap(g=>g.members).find(m=>m.source_id===proof.event_id);
 assert.equal(item.application_reason,'exact_statement_saved');assert.equal(item.judgment_complete,true);
 assert.equal((await listWorkItems(db,{mode:'application'})).total_items,0);
 assert.equal((await getKnowledge(db,'knowledge:exact-proof')).status,'candidate');
 assert.equal((await getKnowledge(db,id)).version,1);
 assert.deepEqual(await snapshot(),before);
 const diagnostics=JSON.stringify({reasons:summary.application_reason_counts,review:summary.review_diagnostics});
 assert.ok(!diagnostics.includes(proof.event_id));assert.ok(!diagnostics.includes(proof.summary));
 // Content equality never substitutes for the original exact-scope write gate.
 await assert.rejects(saveApprovedApplication(db,{...request,expected_version:99},owner),e=>e.code==='application_conflict');
});

test('approved text with retained owner context and historical text leave optional action inventory without fabricating a receipt',async()=>{
 const request=await input(),proof=await getEvent(db,request.approval_event_id);
 await createKnowledge(db,{knowledge_id:'knowledge:contextual-proof',kind:'fact',title:'Owner context',statement:proof.summary+'\nAdditional owner qualification.',
  status:'active',confidence:'confirmed',sensitivity:'normal',source_event_ids:[proof.event_id]});
 let summary=await getSafeReviewBatch(db);
 assert.deepEqual(summary.application_reason_counts,{approved_statement_saved:1});
 assert.equal(summary.application_counts.unapplied,1);
 assert.equal((await listWorkItems(db,{mode:'application'})).total_items,0);
 await createKnowledge(db,{knowledge_id:'knowledge:historical-proof',kind:'fact',title:'Retained history',statement:proof.summary,
  status:'active',confidence:'confirmed',sensitivity:'normal',source_event_ids:[proof.event_id]});
 for(const knowledge_id of ['knowledge:contextual-proof','knowledge:historical-proof'])await updateKnowledge(db,knowledge_id,{expected_version:1,status:'archived',reason:'Retained after later correction'},owner);
 summary=await getSafeReviewBatch(db);assert.deepEqual(summary.application_reason_counts,{historical_record:1});
 assert.equal(summary.application_counts.unapplied,1);assert.equal((await listWorkItems(db,{mode:'application'})).total_items,0);
 assert.equal((await db.prepare("SELECT count(*) n FROM work_item_requests WHERE json_extract(result_json,'$.operation')='approved_application'").first()).n,0);
});

test('stored tool evidence stays deferred without another owner judgment; uncertainty, tentative storage and contradictions remain visible',async()=>{
 for(const [name,unresolved,status] of [['saved',false,'active'],['uncertain',true,'active'],['tentative',false,'candidate']]){
  await ingestEvent(db,{event_id:'event:tool-'+name,source_type:'test',source_key:name,summary:'Verified '+name,evidence_basis:'tool_verified',sensitivity:'normal',status:'needs_review',payload:{details:{...(unresolved?{unresolved:['Result not established']}: {})}}});
  await createKnowledge(db,{knowledge_id:'knowledge:tool-'+name,kind:'fact',title:name,statement:'Verified '+name,status,confidence:status==='active'?'confirmed':'tentative',sensitivity:'normal',source_event_ids:['event:tool-'+name]});
 }
 let summary=await getSafeReviewBatch(db),list=await listWorkItems(db,{mode:'all'});
 assert.equal(summary.needs_review_total,3);assert.equal(summary.stored_deferred_total,1);assert.equal(summary.judgment_waiting_total,2);
 assert.equal(list.judgment_waiting_count,2);
 let items=list.items.flatMap(g=>g.members);
 assert.equal(items.find(i=>i.source_id==='event:tool-saved').needs_judgment,false);
 assert.equal(items.find(i=>i.source_id==='event:tool-saved').status,'needs_review');
 assert.equal(items.find(i=>i.source_id==='knowledge:tool-tentative').needs_judgment,false);
 assert.equal(items.find(i=>i.source_id==='knowledge:tool-tentative').status,'candidate');
 await createRelation(db,{relation_id:'relation:tool-conflict',source_type:'knowledge',source_id:'knowledge:tool-saved',target_type:'knowledge',target_id:'knowledge:tool-uncertain',relation_type:'contradicts',basis:'inferred',status:'candidate',evidence_event_id:'event:tool-saved'});
 summary=await getSafeReviewBatch(db);assert.equal(summary.stored_deferred_total,0);assert.equal(summary.judgment_waiting_total,3);
 assert.equal((await getEvent(db,'event:tool-saved')).status,'needs_review');
});

test('diagnostics require retained text, supporting provenance and sensitivity; receipt and later version remain authoritative',async()=>{
 const request=await input(),proof=await getEvent(db,request.approval_event_id);
 for(const [suffix,statement,sensitivity,sourceId] of [
  ['unlinked',proof.summary,'normal',source],['partial',proof.summary.slice(0,5),'normal',proof.event_id],
  ['sensitive',proof.summary,'sensitive',proof.event_id]]){
  const knowledge_id='knowledge:diagnostic-'+suffix;
  await createKnowledge(db,{knowledge_id,kind:'state',title:suffix,statement,status:'active',confidence:'confirmed',sensitivity,source_event_ids:[sourceId]});
 }
 assert.deepEqual((await getSafeReviewBatch(db)).application_reason_counts,{target_scope_required:1});
 await saveApprovedApplication(db,request,owner);
 assert.deepEqual((await getSafeReviewBatch(db)).application_reason_counts,{application_receipt:1});
 await updateKnowledge(db,id,{expected_version:2,statement:'Later owner correction',reason:'Retain later scope'},owner);
 assert.deepEqual((await getSafeReviewBatch(db)).application_reason_counts,{target_changed:1});
});

test('waiting diagnostics separate evidence and saved storage without adopting inference or treating a forged proof as judgment',async()=>{
 const events=[['explicit','user_explicit'],['inference','assistant_inference'],['forged','user_confirmed']];
 for(const [key,basis] of events)await ingestEvent(db,{event_id:'event:diagnostic-'+key,source_type:key==='forged'?'owner-review':'test',source_key:key,
  summary:'Unresolved '+key,evidence_basis:basis,status:'needs_review',sensitivity:'normal'});
 await createKnowledge(db,{knowledge_id:'knowledge:tentative-saved',kind:'fact',title:'Tentative',statement:'Unresolved inference',
  status:'candidate',confidence:'tentative',sensitivity:'normal',source_event_ids:['event:diagnostic-inference']});
 const summary=await getSafeReviewBatch(db),list=await listWorkItems(db);
 assert.equal(summary.judgment_waiting_total,3);assert.equal(summary.approved_event_total,0);
 assert.deepEqual(summary.review_diagnostics,{waiting_by_evidence:{user_explicit:1,assistant_inference:1,user_confirmed:1},waiting_recorded_exactly:1});
 assert.deepEqual(list.review_diagnostics,summary.review_diagnostics);
 assert.equal((await getKnowledge(db,'knowledge:tentative-saved')).status,'candidate');
 assert.equal((await getEvent(db,'event:diagnostic-inference')).status,'needs_review');
});

test('Daily summary agrees with Dashboard: retained deferrals are not another judgment, applications and later changes stay distinct',async()=>{
 const request=await input(),at=new Date().toISOString();
 await db.batch([
  db.prepare('INSERT INTO daily_review_receipt_requests VALUES(?1,?2,?3,?4,?5,?6)').bind('daily:summary','run:summary','access-mcp:daily','hash','{}',at),
  db.prepare('INSERT INTO daily_review_receipts VALUES(?1,?2,?3,?4,?5,?6,?7,?8)').bind('daily:summary','run:summary','batch:summary',request.approval_event_id,request.expected_approval_revision,'needs_review','deferred',at)
 ]);
 await ingestEvent(db,{event_id:'event:unjudged',source_type:'test',source_key:'unjudged',summary:'Separate human choice',evidence_basis:'user_explicit',status:'needs_review',sensitivity:'normal'});
 let summary=await getSafeReviewBatch(db),list=await listWorkItems(db);
 assert.equal(summary.needs_review_total,2);assert.equal(summary.needs_review_judged_total,1);
 assert.equal(summary.judgment_waiting_total,1);assert.equal(summary.judgment_waiting_total,list.judgment_waiting_count);
 assert.equal(summary.application_counts.unapplied,list.application_counts.unapplied);assert.equal(summary.approved_event_total,1);
 const read=await getOwnerReview(db,'event',request.approval_event_id);request.expected_status=read.item.status;request.expected_daily_request=read.daily_request;
 await saveApprovedApplication(db,request,owner);
 summary=await getSafeReviewBatch(db);assert.equal(summary.judgment_waiting_total,1);assert.equal(summary.application_counts.applied,1);assert.equal(summary.application_counts.unapplied,0);
 await updateKnowledge(db,id,{expected_version:2,statement:'Later owner correction',reason:'Later scope'},owner);
 summary=await getSafeReviewBatch(db);assert.equal(summary.judgment_waiting_total,1);assert.equal(summary.application_counts.changed_after_application,1);
 assert.equal((await db.prepare("SELECT status FROM daily_review_receipts WHERE request_id='daily:summary'").first()).status,'needs_review');
});
test('existing approval applies exact content and scope once; original capture/history and unrelated fields survive',async()=>{
 const request=await input();const original=await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(request.approval_event_id).first();
 const before=await getKnowledge(db,id);const unread=await getOwnerReview(db,'event',request.approval_event_id);assert.equal(unread.application.status,'unapplied');
 await assert.rejects(saveOwnerReview(db,{request_id:'owner:repeat-proof',source_type:'event',source_id:request.approval_event_id,expected_revision:unread.revision,expected_status:unread.item.status,expected_review_version:unread.review_version,action:'approve',reason:'Repeated'},owner),e=>e.code==='already_confirmed');
 const result=await saveApprovedApplication(db,request,owner);assert.equal(result.readback.version,2);assert.equal(result.readback.statement,'点検済み。本人は注文済み。保証開始日は未確認。\n保証日は未確認。');
 assert.equal(result.readback.title,before.title);assert.equal(result.readback.kind,before.kind);assert.equal(result.readback.confidence,before.confidence);
 assert.deepEqual(await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(request.approval_event_id).first(),original);
 assert.equal((await getOwnerReview(db,'event',request.approval_event_id)).application.status,'applied');assert.equal((await getEvent(db,request.approval_event_id)).status,'processed');
 assert.equal((await saveApprovedApplication(db,request,owner)).duplicate,true);assert.equal((await getKnowledge(db,id)).version,2);
 await assert.rejects(saveApprovedApplication(db,{...request,request_id:'application:other'},owner),e=>e.code==='application_already_applied');
 await assert.rejects(saveApprovedApplication(db,{...request,replace_text:'点検済み。'},owner),e=>e.code==='idempotency_conflict');
 assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length,0);
});
test('original approval can bind and apply atomically without any pending confirmation cycle',async()=>{
 const request=await seed();const result=await saveOwnerReview(db,{...request,application:{knowledge_id:id,expected_version:1,content_field:'summary',replace_text:'未購入。'}},owner);
 assert.equal(result.application.target_version,2);assert.equal((await getEvent(db,result.evidence_event_id)).status,'processed');assert.equal((await getOwnerReview(db,'event',result.evidence_event_id)).application.status,'applied');
 assert.equal((await db.prepare("SELECT count(*) n FROM events_with_review_status WHERE status='pending'").first()).n,0);
});
test('approval completes judgment before Daily and remains optional after processing; application never reopens judgment',async()=>{
 const request=await input();
 let list=await listWorkItems(db);assert.equal(list.items.flatMap(g=>g.members).some(m=>m.source_id===request.approval_event_id),false);
 assert.equal(list.judgment_waiting_count,0);assert.equal(list.application_counts.unapplied,1);
 let history=await listWorkItems(db,{mode:'history'});let proof=history.items.flatMap(g=>g.members).find(m=>m.source_id===request.approval_event_id);
 assert.equal(proof.status,'pending');assert.equal(proof.judgment_complete,true);assert.equal(proof.needs_judgment,false);assert.equal(proof.unresolved,false);
 assert.equal((await listWorkItems(db,{mode:'application'})).items.flatMap(g=>g.members).find(m=>m.source_id===request.approval_event_id).application_status,'unapplied');
 const at=new Date().toISOString();await db.batch([
 db.prepare('INSERT INTO daily_review_receipt_requests VALUES(?1,?2,?3,?4,?5,?6)').bind('daily:application','run:application','access-mcp:daily','hash','{}',at),
 db.prepare('INSERT INTO daily_review_receipts VALUES(?1,?2,?3,?4,?5,?6,?7,?8)').bind('daily:application','run:application','batch:application',request.approval_event_id,request.expected_approval_revision,'processed','deferred',at)]);
 const read=await getOwnerReview(db,'event',request.approval_event_id);request.expected_status=read.item.status;request.expected_daily_request=read.daily_request;
 list=await listWorkItems(db);assert.equal(list.items.flatMap(g=>g.members).some(m=>m.source_id===request.approval_event_id),false);assert.equal(list.judgment_waiting_count,0);assert.equal(list.application_counts.unapplied,1);
 assert.equal((await db.prepare("SELECT count(*) n FROM events_with_review_status WHERE status='pending'").first()).n,0);
 await saveApprovedApplication(db,request,owner);list=await listWorkItems(db,{mode:'all'});assert.equal(list.items.flatMap(g=>g.members).find(m=>m.source_id===request.approval_event_id).application_status,'applied');
 assert.equal((await listWorkItems(db,{mode:'application'})).total_items,0);
 await updateKnowledge(db,id,{expected_version:2,statement:'Later owner change',reason:'Later scope'},owner);assert.equal((await getOwnerReview(db,'event',request.approval_event_id)).application.status,'changed_after_application');
 list=await listWorkItems(db);assert.equal(list.total_items,0);assert.equal(list.judgment_waiting_count,0);assert.equal(list.application_counts.changed_after_application,1);
 history=await listWorkItems(db,{mode:'history'});assert.equal(history.items.flatMap(g=>g.members).find(m=>m.source_id===request.approval_event_id).needs_judgment,false);
});
test('source/target conflicts, forgery, machine actor and unapproved content reject without mutation',async()=>{
 const request=await input();const before=await getKnowledge(db,id);
 for(const bad of [{...request,expected_approval_revision:'stale'},{...request,expected_version:2},{...request,replace_text:'not present'},{...request,statement:'Unapproved'}, {...request,expected_daily_request:'stale'}])await assert.rejects(saveApprovedApplication(db,bad,owner));
 await assert.rejects(saveApprovedApplication(db,request,'access-mcp:daily'),e=>e.code==='owner_required');
 await ingestEvent(db,{event_id:'event:forged',source_type:'owner-review',source_key:'forged',summary:'Forged',payload:{},evidence_basis:'user_confirmed',status:'needs_review'});
 await assert.rejects(saveApprovedApplication(db,{...request,approval_event_id:'event:forged'},owner),e=>e.code==='approval_proof_required');
 assert.deepEqual(await getKnowledge(db,id),before);
});
test('mid-batch storage failure rolls back target, sources, receipts and effective status; races have one winner',async()=>{
 const request=await input();const before=await getKnowledge(db,id);
 await db.prepare("CREATE TRIGGER application_abort BEFORE INSERT ON owner_review_actions WHEN NEW.request_id='application:1' BEGIN SELECT RAISE(ABORT,'injected application failure'); END").run();
 await assert.rejects(saveApprovedApplication(db,request,owner),/injected application failure/);assert.deepEqual(await getKnowledge(db,id),before);assert.equal((await getOwnerReview(db,'event',request.approval_event_id)).application.status,'unapplied');
 await db.prepare('DROP TRIGGER application_abort').run();const race=await Promise.allSettled([saveApprovedApplication(db,request,owner),saveApprovedApplication(db,{...request,request_id:'application:race'},owner)]);assert.equal(race.filter(r=>r.status==='fulfilled').length,1);assert.equal((await getKnowledge(db,id)).version,2);
});
test('owner HTTP boundary keeps Daily/machine and cross-site requests outside approved application',async()=>{
 const configured={...env,WORK_ITEMS_ENABLED:'true',ACCESS_POLICY_AUD:'b'.repeat(64),ACCESS_MCP_POLICY_AUD:'a'.repeat(64)};
 for(const [identity,aud] of [[{service_token_id:'machine'},'b'.repeat(64)],[{email:'daily@example.invalid'},'a'.repeat(64)]]){const response=await worker.fetch(new Request('https://test.invalid/api/v1/dashboard/approved-application',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),configured,{access:{aud,getIdentity:async()=>identity}});assert.equal(response.status,403);}
 const ctx={access:{aud:'b'.repeat(64),getIdentity:async()=>({email:'owner@example.invalid'})}};
 for(const [headers,status] of [[{'content-type':'text/plain'},415],[{'content-type':'application/json',origin:'https://outside.invalid'},403]]){const response=await worker.fetch(new Request('https://test.invalid/api/v1/dashboard/approved-application',{method:'POST',headers,body:'{}'}),configured,ctx);assert.equal(response.status,status);}
});
test('later material owner correction invalidates the old proof; existing approved text adds provenance without duplication',async()=>{
 const request=await input();const original=await getOwnerReview(db,'event',source),at=new Date().toISOString();
 await db.batch([db.prepare('INSERT INTO daily_review_receipt_requests VALUES(?1,?2,?3,?4,?5,?6)').bind('daily:changed','run:changed','access-mcp:daily','hash','{}',at),db.prepare('INSERT INTO daily_review_receipts VALUES(?1,?2,?3,?4,?5,?6,?7,?8)').bind('daily:changed','run:changed','batch:changed',source,original.revision,'needs_review','deferred',at)]);
 const read=await getOwnerReview(db,'event',source);const corrected=await saveOwnerReview(db,{request_id:'owner:changed',source_type:'event',source_id:source,expected_revision:read.revision,expected_status:read.item.status,expected_review_version:read.review_version,action:'correct',reason:'New scope',patch:{summary:'New confirmed scope'}},owner);
 await assert.rejects(saveApprovedApplication(db,request,owner),e=>e.code==='application_conflict');assert.equal((await getOwnerReview(db,'event',request.approval_event_id)).application.status,'conflict');
 const work=await listWorkItems(db);assert.equal(work.judgment_waiting_count,0);assert.equal(work.items.flatMap(g=>g.members).some(m=>m.source_id===request.approval_event_id),false);
 const optional=await listWorkItems(db,{mode:'application'});assert.deepEqual(optional.items.flatMap(g=>g.members).map(m=>m.source_id),[corrected.evidence_event_id]);
 await updateKnowledge(db,id,{expected_version:1,statement:'New confirmed scope',reason:'Already present'},owner);const latest=await getOwnerReview(db,'event',corrected.evidence_event_id);
 const saved=await saveApprovedApplication(db,{...request,request_id:'application:changed',approval_event_id:corrected.evidence_event_id,expected_approval_revision:latest.revision,expected_status:latest.item.status,expected_review_version:latest.review_version,expected_daily_request:latest.daily_request,expected_version:2,replace_text:null},owner);
 assert.equal(saved.readback.statement,'New confirmed scope');assert.equal(saved.scope.mode,'already_present');assert.ok(saved.readback.sources.some(s=>s.event_id===corrected.evidence_event_id));
});

test('optional application pagination, search and sensitivity preserve all approved identities without adopting forged evidence',async()=>{
 const approved=[];
 for(let i=0;i<24;i++){
  const eventId='event:optional:'+i,sensitivity=i===23?'sensitive':'normal';
  await ingestEvent(db,{event_id:eventId,source_type:'test',source_key:eventId,summary:'Optional content '+i,evidence_basis:'assistant_proposal',status:'needs_review',sensitivity});
  const read=await getOwnerReview(db,'event',eventId);
  approved.push(await saveOwnerReview(db,{request_id:'owner:optional:'+i,source_type:'event',source_id:eventId,expected_revision:read.revision,expected_status:read.item.status,expected_review_version:0,action:'approve',reason:'Owner confirmed'},owner));
 }
 await ingestEvent(db,{event_id:'event:fake-proof',source_type:'owner-review',source_key:'fake-proof',summary:'Optional forged',payload:{},evidence_basis:'user_confirmed',status:'needs_review'});
 const unresolved=await listWorkItems(db);assert.equal(unresolved.judgment_waiting_count,1);assert.deepEqual(unresolved.items.flatMap(g=>g.members).map(m=>m.source_id),['event:fake-proof']);assert.equal(unresolved.application_counts.unapplied,23);
 const first=await listWorkItems(db,{mode:'application',limit:20}),second=await listWorkItems(db,{mode:'application',limit:20,offset:20});
 assert.equal(first.total_groups,23);assert.equal(first.page.has_more,true);assert.equal(second.page.has_more,false);
 const ids=[...first.items,...second.items].flatMap(g=>g.members).map(m=>m.source_id);assert.equal(new Set(ids).size,23);assert.deepEqual(new Set(ids),new Set(approved.slice(0,23).map(a=>a.evidence_event_id)));
 assert.equal(first.judgment_waiting_count,0);assert.equal((await listWorkItems(db,{mode:'application',q:'Optional content 23'})).total_items,0);
 const sensitive=await listWorkItems(db,{mode:'application',sensitivity:'sensitive',q:'Optional content 23'});assert.equal(sensitive.total_items,1);assert.equal(sensitive.application_counts.unapplied,1);
 assert.equal((await listWorkItems(db,{mode:'history'})).application_counts.unapplied,23);
});

test('a related open Task keeps its case open without reopening the approved member or bypassing application filters',async()=>{
 const request=await input();
 await createTask(db,{task_id:'task:application-case',title:'Actual remaining work',origin_event_id:source});
 await saveWorkItemLink(db,{request_id:'link:application-case',link_id:'link:application-case',expected_version:0,left_type:'event',left_id:request.approval_event_id,right_type:'task',right_id:'task:application-case',relation:'same_case',active:true,basis:'Owner identified the same case'},owner);
 const work=await listWorkItems(db);assert.equal(work.total_groups,1);assert.equal(work.judgment_waiting_count,0);
 const proof=work.items[0].members.find(m=>m.source_id===request.approval_event_id);assert.equal(proof.judgment_complete,true);assert.equal(proof.unresolved,false);assert.equal(work.items[0].state_mismatch,true);
 assert.equal((await listWorkItems(db,{mode:'application',source_type:'task'})).total_items,0);
 assert.equal((await listWorkItems(db,{mode:'application',q:'Actual remaining work'})).total_items,0);
 const app=await listWorkItems(db,{mode:'application',source_type:'event'});assert.equal(app.total_groups,1);assert.equal(app.application_counts.unapplied,1);
});

test('owner Overview counts optional applications separately and the application route reads the same inventory',async()=>{
 await input();const configured={...env,WORK_ITEMS_ENABLED:'true',ACCESS_POLICY_AUD:'b'.repeat(64),ACCESS_MCP_POLICY_AUD:'a'.repeat(64)};
 const ctx={access:{aud:'b'.repeat(64),getIdentity:async()=>({email:'owner@example.invalid'})}};
 const response=await worker.fetch(new Request('https://test.invalid/api/v1/dashboard/overview'),configured,ctx);assert.equal(response.status,200);
 const overview=(await response.json()).overview;assert.equal(overview.work_items.total_items,0);assert.equal(overview.work_items.application_counts.unapplied,1);
 assert.deepEqual(overview.work_items.application_reason_counts,{target_scope_required:1});
 assert.deepEqual(overview.work_items.review_diagnostics,overview.event_review.review_diagnostics);
 const route=await worker.fetch(new Request('https://test.invalid/api/v1/dashboard/work-items?mode=application'),configured,ctx);assert.equal(route.status,200);
 const work=(await route.json()).work_items;assert.equal(work.total_items,1);assert.equal(work.judgment_waiting_count,0);
 assert.deepEqual(work.application_reason_counts,overview.work_items.application_reason_counts);
});
