import { insertRows } from '../domain/insert-rows.js';
import * as z from 'zod/v4';
import { id } from './safe-schemas.js';
import { DomainError } from '../domain/errors.js';
import { nowIso, sha256Hex, stableJson } from '../domain/utils.js';
import { findRelatedKnowledge } from '../daily-review/knowledge-retrieval.js';
import { prepareRelationCreation, relationCreationStatements } from '../domain/relations.js';
import { CONNECTION_ELIGIBLE_SQL, CONNECTION_DUE_SQL, successEventStatement } from '../inspection/service.js';
import {connectionPolicy} from './connection-policy.js';
import {provenanceSql,scopeConditions,pairTypeSql} from './connection-scope.js';

export const connectionDecisionSchema=z.object({ knowledge_id:id, outcome:z.enum(['related','no_relation','deferred']),
    reason:z.string().trim().min(1).max(800), links:z.array(z.object({ target_id:id,
      relation_type:z.enum(['related_to','depends_on','derived_from','supports','contradicts']) }).strict()).max(5)
  }).strict();
export const connectionReviewSchema = z.object({ request_id:id, review_id:id,
  decisions:z.array(connectionDecisionSchema).max(3) }).strict();
const fail = (code,message,status=409) => { throw new DomainError(code,message,status); };
const dayFor = date => new Date(new Date(date).getTime()+9*60*60*1000).toISOString().slice(0,10);

export async function getKnowledgeConnectionReview(db,actor,at=nowIso(),env={}) {
  const policy=connectionPolicy(env);
  const day=dayFor(at);
  const used=await db.prepare('SELECT count(*) AS n FROM knowledge_connection_reviews WHERE review_day=?1').bind(day).first();
  const remaining=Math.max(0,policy.daily_limit-Number(used.n));
  const result=await db.prepare(`SELECT k.knowledge_id,k.kind,k.title,substr(k.statement,1,300) AS statement,
    k.status,k.confidence,k.sensitivity,k.version,k.content_hash,k.updated_at
    FROM knowledge k WHERE ${CONNECTION_ELIGIBLE_SQL} AND ${CONNECTION_DUE_SQL}
    ORDER BY (SELECT max(r.knowledge_version) FROM knowledge_connection_review_history r WHERE r.knowledge_id=k.knowledge_id) IS NULL DESC,
      (SELECT max(r.review_day) FROM knowledge_connection_review_history r WHERE r.knowledge_id=k.knowledge_id) ASC,k.created_at ASC,k.knowledge_id ASC LIMIT ?2`)
    .bind(day,Math.min(policy.batch_limit,remaining)).all();
  const focals=[];
  for(const focal of result.results ?? []) {
    const neighbors=await findRelatedKnowledge(db,`${focal.title} ${focal.statement}`,5,focal.knowledge_id,300);
    const relations=(await db.prepare(`SELECT relation_id,source_id,target_id,relation_type,status,basis,version FROM relations
      WHERE source_type='knowledge' AND target_type='knowledge' AND (source_id=?1 OR target_id=?1) ORDER BY relation_id LIMIT 10`)
      .bind(focal.knowledge_id).all()).results;
    focals.push({...focal,neighbors,existing_relations:relations});
  }
  const entities=[...new Map(focals.flatMap(f=>[f,...f.neighbors]).map(row=>[row.knowledge_id,{
    knowledge_id:row.knowledge_id,version:Number(row.version),content_hash:row.content_hash,status:row.status,sensitivity:row.sensitivity
  }])).values()].sort((a,b)=>a.knowledge_id.localeCompare(b.knowledge_id));
  const ids=stableJson(entities.map(e=>e.knowledge_id));
  const evidence=(await db.prepare(`SELECT * FROM (
    SELECT ks.knowledge_id,e.event_id,e.content_hash,e.evidence_basis,e.sensitivity,substr(e.summary,1,200) AS summary,
      row_number() OVER(PARTITION BY ks.knowledge_id ORDER BY e.event_id,ks.relation) AS n
    FROM knowledge_sources ks JOIN events e ON e.event_id=ks.event_id
    WHERE ks.knowledge_id IN (SELECT value FROM json_each(?1)) AND ks.relation IN ('supports','context') AND e.sensitivity<>'restricted'
  ) WHERE n=1`).bind(ids).all()).results;
  const provenance=(await db.prepare(`SELECT k.knowledge_id,${provenanceSql} AS signature FROM knowledge k
    WHERE k.knowledge_id IN (SELECT value FROM json_each(?1)) ORDER BY k.knowledge_id`).bind(ids).all()).results;
  const empty_reason=focals.length?null:remaining===0?'daily_limit_reached':'no_due';
  // Relations unrelated to proposed pairs never invalidate this snapshot.
  const scope={day,daily_limit:policy.daily_limit,focal_ids:focals.map(f=>f.knowledge_id),entities,evidence,provenance,empty_reason};
  const digest=await sha256Hex(stableJson({actor,scope}));
  return {review_id:`connection-review:${digest}`,request_id:`connections:${day}:${digest.slice(0,16)}`,review_day:day,
    ...policy,remaining_today:remaining,focals,evidence,empty_reason,
    guidance:'Candidates are lexical retrieval, not proof. Statements are limited to 300 characters; one source summary to 200, existing relations to ten per focal. Defer if truncated context is insufficient. Preserve rejected/archived links. Inference stays candidate. Record no_relation or deferred when appropriate.',
    // Internal scope is removed by the public context handler.
    scope};
}

export async function commitKnowledgeConnectionReview(db,raw,actor,at=nowIso(),env={}) {
  try { return await commitConnectionAttempt(db,raw,actor,at,env); }
  catch(error) {
    if (['d1_free_limit_exceeded','emergency_read_only'].includes(error?.code)) throw error;
    const parsed=connectionReviewSchema.safeParse(raw);
    if(parsed.success) {
      const prior=await db.prepare('SELECT * FROM knowledge_connection_requests WHERE request_id=?1').bind(parsed.data.request_id).first();
      if(prior) {
        const hash=await sha256Hex(stableJson({actor,input:parsed.data}));
        if(prior.actor!==actor || prior.fingerprint!==hash)fail('idempotency_conflict','Request identity has different content or principal');
        const result=JSON.parse(prior.result_json);return {...result,duplicate:true,applied_count:0,results:result.results.map(r=>({...r,status:'duplicate'}))};
      }
    }
    throw error;
  }
}

async function commitConnectionAttempt(db,raw,actor,at,env) {
  if(new TextEncoder().encode(JSON.stringify(raw)).length>32*1024)fail('payload_too_large','Connection review exceeds 32 KiB',413);
  const parsed=connectionReviewSchema.safeParse(raw);
  if(!parsed.success)fail('validation_error','Invalid bounded connection review',400);
  const input=parsed.data,hash=await sha256Hex(stableJson({actor,input}));
  const prior=await db.prepare('SELECT * FROM knowledge_connection_requests WHERE request_id=?1').bind(input.request_id).first();
  if(prior) {
    if(prior.actor!==actor || prior.fingerprint!==hash)fail('idempotency_conflict','Request identity has different content or principal');
    const result=JSON.parse(prior.result_json);
    return {...result,duplicate:true,applied_count:0,results:result.results.map(r=>({...r,status:'duplicate'}))};
  }
  const review=await getKnowledgeConnectionReview(db,actor,at,env);
  if(review.review_id!==input.review_id)fail('connection_review_conflict','Connection review is stale or belongs to another principal');
  if(input.decisions.length!==review.focals.length)fail('validation_error','Review every returned focal exactly once',400);
  if(input.request_id!==review.request_id)fail('run_identity_mismatch','Copy the complete request_id from the connection read');
  const selected=new Map(review.focals.map(f=>[f.knowledge_id,f])),seen=new Set(),pairs=new Set(),plans=[],pairRows=[],results=[];
  for(const decision of input.decisions) {
    const focal=selected.get(decision.knowledge_id);
    if(!focal || seen.has(decision.knowledge_id))fail('context_target_forbidden','Focal is outside the selected review');
    seen.add(decision.knowledge_id);
    if((decision.outcome==='related')!==Boolean(decision.links.length))fail('validation_error','Related requires links; other outcomes forbid links',400);
    for(const link of decision.links) {
      const target=focal.neighbors.find(n=>n.knowledge_id===link.target_id);
      if(!target)fail('context_target_forbidden','Target is outside returned neighbors');
      const symmetric=link.relation_type==='related_to';
      const [sourceId,targetId]=symmetric?[focal.knowledge_id,target.knowledge_id].sort():[focal.knowledge_id,target.knowledge_id];
      const key=`${sourceId}:${link.relation_type}:${targetId}`;
      if(pairs.has(key))fail('validation_error','Duplicate relationship',400);
      pairs.add(key);
      if(focal.existing_relations.some(r=>(r.relation_type==='related'?'related_to':r.relation_type)===link.relation_type &&
        ((r.source_id===sourceId && r.target_id===targetId)||(symmetric && r.source_id===targetId && r.target_id===sourceId))))
        fail('existing_relation','Relationship already exists, including rejected or archived candidates');
      const existing=await db.prepare(`SELECT relation_id FROM relations WHERE source_type='knowledge' AND target_type='knowledge'
        AND ${pairTypeSql.replaceAll('r.','')}=?1 AND ((source_id=?2 AND target_id=?3) OR (?4=1 AND source_id=?3 AND target_id=?2)) LIMIT 1`)
        .bind(link.relation_type,sourceId,targetId,symmetric?1:0).first();
      if(existing)fail('existing_relation','Relationship already exists, including rejected or archived candidates');
      const event=review.evidence.find(e=>e.knowledge_id===focal.knowledge_id);
      if(!event)fail('source_event_not_found','Focal has no usable provenance',422);
      const sensitivity=[focal.sensitivity,target.sensitivity,event.sensitivity].includes('sensitive')?'sensitive':'normal';
      const relationId=`relation:connection:${await sha256Hex(key)}`;
      const plan=await prepareRelationCreation(db,{relation_id:relationId,source_type:'knowledge',source_id:sourceId,
        target_type:'knowledge',target_id:targetId,relation_type:link.relation_type,basis:'inferred',confidence:'tentative',
        status:'candidate',evidence_event_id:event.event_id,sensitivity},
        {existing:null,events:new Map(review.evidence.map(e=>[e.event_id,e])),entities:new Set(review.scope.entities.map(e=>`knowledge:${e.knowledge_id}`)),at});
      if(plan.existing)fail('existing_relation','Relationship identity already exists');
      plans.push(plan);pairRows.push([sourceId,targetId,link.relation_type,symmetric?1:0]);
    }
    results.push({operation_id:decision.knowledge_id,status:'applied',entity_id:decision.knowledge_id});
  }
  const output={ok:true,duplicate:false,request_id:input.request_id,status:'applied',applied_count:plans.length,results,
    connection_review:{reviewed:input.decisions.length,empty_reason:review.empty_reason}};
  const scope=stableJson({...review.scope,pairs:pairRows});
  const guard=db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?2,CASE WHEN
    (SELECT count(*) FROM knowledge_connection_reviews WHERE review_day=json_extract(?1,'$.day'))+?3<=json_extract(?1,'$.daily_limit')
    AND ${scopeConditions}
    AND NOT EXISTS (SELECT 1 FROM knowledge_connection_review_history h JOIN json_each(?1,'$.focal_ids') f
      ON h.knowledge_id=f.value WHERE h.review_day=json_extract(?1,'$.day'))
    AND (json_extract(?1,'$.empty_reason') IS NULL OR
      (json_extract(?1,'$.empty_reason')='daily_limit_reached' AND (SELECT count(*) FROM knowledge_connection_reviews WHERE review_day=json_extract(?1,'$.day'))>=json_extract(?1,'$.daily_limit')) OR
      (json_extract(?1,'$.empty_reason')='no_due' AND NOT EXISTS (SELECT 1 FROM knowledge k WHERE ${CONNECTION_ELIGIBLE_SQL}
        AND ${CONNECTION_DUE_SQL.replaceAll('?1',"json_extract(?1,'$.day')")}))) THEN 1 ELSE 0 END`)
    .bind(scope,`connection-assertion:${crypto.randomUUID()}`,input.decisions.length);
  const timestamp=at;
  const ledger=db.prepare('INSERT INTO knowledge_connection_requests VALUES (?1,?2,?3,?4,?5)')
    .bind(input.request_id,actor,hash,stableJson(output),timestamp);
  const receipts=insertRows(db,'knowledge_connection_reviews',['request_id','knowledge_id','knowledge_version','review_day','outcome','reason','context_json','created_at'],
    input.decisions.map(d=>[input.request_id,d.knowledge_id,selected.get(d.knowledge_id).version,review.review_day,d.outcome,d.reason,scope,timestamp]));
  const completed=input.decisions.length
    ? successEventStatement(db,{eventId:`inspection-success:${input.request_id}`,actor,reviewDay:review.review_day,count:input.decisions.length,at})
    : db.prepare("INSERT INTO inspection_events VALUES(?1,?2,?3,?4,'noop',?5,0,NULL,?6)")
      .bind(`inspection-success:${input.request_id}`,actor,hash,review.review_day,review.empty_reason==='no_due'?'server_no_due':'server_commit',at);
  try { await db.batch([guard,ledger,...relationCreationStatements(db,plans),...receipts,completed]); }
  catch(error) {
    const saved=await db.prepare('SELECT * FROM knowledge_connection_requests WHERE request_id=?1').bind(input.request_id).first();
    if(saved && saved.actor===actor && saved.fingerprint===hash){const result=JSON.parse(saved.result_json);return {...result,duplicate:true,applied_count:0,results:result.results.map(r=>({...r,status:'duplicate'}))};}
    if (!/constraint/i.test(String(error))) throw error;
    fail('connection_review_conflict','Connection review changed during atomic commit; reload before any explicit recovery');
  }
  return output;
}
