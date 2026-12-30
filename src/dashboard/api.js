import { jsonResponse } from "../http.js";
import { DomainError } from "../domain/errors.js";
import { contextEnabled,getContextPacket,getResumeCapsule } from "../context/service.js";
import { getDashboardConnections } from "./connections.js";
import {getConnectionIndex} from './connection-index.js';
import { getInspectionStatus, recordInspectionAction } from '../inspection/service.js';
import { readJsonObject } from '../domain/utils.js';
import { listWorkItems } from './work-items.js';
import { getWorkboard } from './workboard.js';
import { saveWorkItemLink,saveTaskSituation,saveTaskReport,getTaskSituation } from './work-actions.js';
import { workItemsEnabled,readEngineeringIssue } from '../engineering/issues.js';
import { listCognitiveNotices } from '../context/maintenance.js';
import { getOwnerReview,saveOwnerReview } from './owner-reviews.js';
import {saveApprovedApplication} from './approved-application.js';
import {saveInsightJudgment} from './insight-judgments.js';
import {previewKnowledgeMaintenance,approveKnowledgeMaintenance,getKnowledgeMaintenance,applyKnowledgeMaintenance} from '../mcp/knowledge-maintenance.js';
import {getKnowledgeMaintenanceContext} from '../mcp/maintenance-context.js';
import {
  getDashboardEventDetail,
  getDashboardInsightDetail,
  getDashboardKnowledgeDetail,
  getDashboardOverview,
  getDashboardTaskDetail,
  listDashboardEvents,
  listDashboardInsights,
  listDashboardKnowledge,
  listDashboardRuns,
  listDashboardTasks
} from "./service.js";

export async function handleDashboardApi(request, env, requestId, actor) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/v1/dashboard/")) return null;

  const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
  const section = segments[3];

  if(section==='knowledge-maintenance') {
    if(!actor.startsWith('access:'))throw new DomainError('owner_required','Owner credentials required',403);
    if(request.method==='GET'&&segments.length===4){const input=Object.fromEntries(url.searchParams);if(['true','false'].includes(input.verify))input.verify=input.verify==='true';return ok(await getKnowledgeMaintenance(env.DB,input,actor),requestId);}
    if(request.method==='POST'&&segments.length===5) {
      const origin=request.headers.get('origin');
      if(origin&&origin!==url.origin||request.headers.get('sec-fetch-site')==='cross-site')throw new DomainError('same_origin_required','Use the same-origin owner surface',403);
      if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')??''))throw new DomainError('json_required','JSON request required',415);
      const actions={context:getKnowledgeMaintenanceContext,preview:previewKnowledgeMaintenance,approve:approveKnowledgeMaintenance,apply:applyKnowledgeMaintenance};
      if(actions[segments[4]])return ok(await actions[segments[4]](env.DB,await readJsonObject(request,60*1024),actor),requestId);
    }
    throw new DomainError('not_found','Maintenance route not found',404);
  }

  if(workItemsEnabled(env)) {
    // Private owner read projection; never exposes a GitHub credential or
    // modifies the source Tasks, Knowledge, Issues or PRs.
    if(section==='workboard'&&segments.length===4&&request.method==='GET'){
      if(!actor?.startsWith('access:'))throw new DomainError('owner_required','Owner credentials required',403);
      return ok({workboard:await getWorkboard(env,{getCapsule:contextEnabled(env)?getResumeCapsule:null})},requestId);
    }
    if(request.method==='POST'&&['owner-review','approved-application','insight-judgment','work-links','task-situation','task-report'].includes(section)){
      const origin=request.headers.get('origin');
      if(origin&&origin!==url.origin||request.headers.get('sec-fetch-site')==='cross-site')throw new DomainError('same_origin_required','この画面から操作してください。',403);
      if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')??''))throw new DomainError('json_required','JSON request required',415);
    }
    if(section==='github-issue' && segments.length===4 && request.method==='GET')return ok(await readEngineeringIssue(env,{number:url.searchParams.get('number'),expected_issue_id:url.searchParams.get('expected_issue_id')}),requestId);
    if(section==='approved-application'&&segments.length===4&&request.method==='POST')return ok(await saveApprovedApplication(env.DB,await readJsonObject(request,32000),actor),requestId);
    if(section==='insight-judgment'&&segments.length===4&&request.method==='POST')return ok(await saveInsightJudgment(env.DB,await readJsonObject(request,8192),actor),requestId);
    if(section==='owner-review' && segments.length===4) {
      if(request.method==='GET')return ok({review:await getOwnerReview(env.DB,url.searchParams.get('source_type'),url.searchParams.get('source_id'))},requestId);
      if(request.method==='POST'){
        const origin=request.headers.get('origin');
        if(origin&&origin!==url.origin||request.headers.get('sec-fetch-site')==='cross-site')throw new DomainError('same_origin_required','この画面から確認してください。',403);
        if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')??''))throw new DomainError('json_required','JSON request required',415);
        return ok(await saveOwnerReview(env.DB,await readJsonObject(request,64*1024),actor),requestId);
      }
    }
    if(section==='work-items' && segments.length===4 && request.method==='GET')return ok({work_items:await listWorkItems(env.DB,Object.fromEntries(url.searchParams))},requestId);
    if(section==='work-links' && segments.length===4 && request.method==='POST')return ok(await saveWorkItemLink(env.DB,await readJsonObject(request,8192),actor),requestId);
    if(section==='task-situation' && segments.length===4) {
      if(request.method==='GET')return ok(await getTaskSituation(env.DB,url.searchParams.get('task_id')),requestId);
      if(request.method==='POST')return ok(await saveTaskSituation(env.DB,await readJsonObject(request,24000),actor),requestId);
    }
    if(section==='task-report'&&segments.length===4&&request.method==='POST')return ok(await saveTaskReport(env.DB,await readJsonObject(request,16000),actor),requestId);
    if(section==='notices' && segments.length===4 && request.method==='GET')return ok({notices:await listCognitiveNotices(env.DB)},requestId);
  }

  if (section === 'inspection' && segments.length === 4 && request.method === 'GET') {
    return ok({inspection:await getInspectionStatus(env.DB,{offset:url.searchParams.get('offset'),history_offset:url.searchParams.get('history_offset')})},requestId);
  }
  if (section === 'inspection' && segments[4] === 'actions' && segments.length === 5 && request.method === 'POST') {
    return ok(await recordInspectionAction(env.DB,await readJsonObject(request,4096),actor),requestId);
  }

  if (request.method === 'GET' && section === 'connection-index' && segments.length === 4) {
    return ok({index:await getConnectionIndex(env.DB,Object.fromEntries(url.searchParams))},requestId);
  }
  if (request.method === "GET" && section === "connections" && segments.length === 4) {
    return ok({ graph: await getDashboardConnections(env.DB, { knowledge_id: url.searchParams.get("knowledge_id") }) }, requestId);
  }

  if (request.method === "GET" && section === "overview" && segments.length === 4) {
    const overview=await getDashboardOverview(env.DB);
    const work=workItemsEnabled(env)?await listWorkItems(env.DB,{mode:'owner',limit:1}):null;
    return ok({ overview: { ...overview, cognitive_support_enabled: contextEnabled(env),work_items_enabled:workItemsEnabled(env),
      work_items:work?{counts:work.counts,application_counts:work.application_counts,application_reason_counts:work.application_reason_counts,
        review_diagnostics:work.review_diagnostics,insight_judgment_counts:work.insight_judgment_counts,total_items:work.total_items,total_groups:work.total_groups,coverage:work.coverage}:null } }, requestId);
  }

  if (request.method === "GET" && section === "events") {
    if (segments.length === 4) {
      return ok({
        events: await listDashboardEvents(env.DB, {
          status: url.searchParams.get("status"),
          evidence_basis: url.searchParams.get("evidence_basis"),
          offset: url.searchParams.get("offset"),
          limit: url.searchParams.get("limit")
        })
      }, requestId);
    }
    if (segments.length === 5) {
      return ok({
        detail: await getDashboardEventDetail(env.DB, segments[4])
      }, requestId);
    }
  }

  if (request.method === "GET" && section === "knowledge") {
    if (segments.length === 4) {
      return ok({
        knowledge: await listDashboardKnowledge(env.DB, {
          kind: url.searchParams.get("kind"),
          offset: url.searchParams.get("offset"),
          status: url.searchParams.get("status"),
          limit: url.searchParams.get("limit")
        })
      }, requestId);
    }
    if (segments.length === 5) {
      return ok({
        detail: await getDashboardKnowledgeDetail(env.DB, segments[4])
      }, requestId);
    }
  }

  if (request.method === "GET" && section === "tasks") {
    if (segments.length === 4) {
      return ok({
        tasks: await listDashboardTasks(env.DB, {
          status: url.searchParams.get("status"),
          project_key: url.searchParams.get("project_key"),
          offset: url.searchParams.get("offset"),
          limit: url.searchParams.get("limit")
        })
      }, requestId);
    }
    if (segments.length === 5) {
      const detail=await getDashboardTaskDetail(env.DB,segments[4]);
      const situation=workItemsEnabled(env)?await getTaskSituation(env.DB,segments[4],detail.task):null;
      const packet=contextEnabled(env)?await getContextPacket(env.DB,{target_type:'task',target_id:segments[4],mode:url.searchParams.get('mode')??'normal',sensitivity:detail.task.sensitivity},
        {wipLimit:env.COGNITIVE_WIP_LIMIT,task:detail.task,current:situation?.current,includeResumeMetadata:true}):null;
      return ok({detail,situation,packet},requestId);
    }
  }

  if (request.method === "GET" && section === "insights") {
    if (segments.length === 4) {
      return ok({
        insights: await listDashboardInsights(env.DB, {
          type: url.searchParams.get("type"),
          offset: url.searchParams.get("offset"),
          status: url.searchParams.get("status"),
          limit: url.searchParams.get("limit")
        })
      }, requestId);
    }
    if (segments.length === 5) {
      return ok({
        detail: await getDashboardInsightDetail(env.DB, segments[4])
      }, requestId);
    }
  }

  if (request.method === "GET" && section === "runs" && segments.length === 4) {
    return ok({
      runs: await listDashboardRuns(env.DB, {
        offset: url.searchParams.get("offset"),
        limit: url.searchParams.get("limit")
      })
    }, requestId);
  }

  return null;
}

function ok(payload, requestId) {
  return jsonResponse({
    ok: true,
    ...payload,
    request_id: requestId
  });
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new DomainError("invalid_path", "Path contains invalid encoding", 400);
  }
}

