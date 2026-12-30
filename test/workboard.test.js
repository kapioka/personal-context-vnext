import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { githubRecord, taskRecord, knowledgeRecord, groupWorkboard } from '../src/dashboard/workboard-model.js';
import { readWorkboardGitHub, readWorkboardRuntime, workboardRepositories, getWorkboard } from '../src/dashboard/workboard.js';

const at='2026-12-03T00:00:00.000Z';
const github=(repo,number,type,title,body='',overrides={})=>githubRecord({repository:'example-owner/'+repo,id:1000+number,number,type,title,body,state:'open',updated_at:at,url:'https://github.com/example-owner/'+repo+'/'+(type==='github_pr'?'pull':'issues')+'/'+number,...overrides});
const task={task_id:'task:test',title:'実機確認',description:'Example HubのAPIを確認',status:'in_progress',project_key:'Example Hub',version:3,updated_at:at};
const live={task_id:task.task_id,task_version:3,status:task.status,current_state:'ローカル試作済み',next_step:'API疎通を確認',next_step_source:'task_situation',situation_stale:false};

test('groups distinct GitHub and D1 work under target, without calling open PR active',()=>{
  const records=[taskRecord(task,live,null),
    github('memory-demo',301,'github_pr','Hub計画','## 目的\nExample HubとHub\n## 次の一手\n疎通確認'),
    github('memory-demo',302,'github_pr','料金点検'),
    github('memory-demo',93,'github_issue','vNext改善'),
    github('hub-demo',null,'github_doc','Hub引継ぎ','## 現在の状態\n試作済み\n## 次の一手\nキー疎通',{id:'doc:hub',revision:'blob-1'})];
  const targets=groupWorkboard(records,[]);
  assert.equal(targets.length,3);
  const hubDemo=targets.find(t=>t.id==='hub-demo');assert.equal(hubDemo.goals.length,2);
  const hub=hubDemo.goals.find(g=>g.sources.some(s=>s.type==='github_doc'));
  assert.equal(hub.sources.length,2);assert.equal(hub.status,'unverified');assert.equal(hub.current[0],'試作済み');
  assert.equal(hubDemo.goals[0].next_step,'API疎通を確認');
});
test('root and phase Issues merge; unrelated goals in a single repo stay distinct',()=>{
  const records=[1,2,3,4,5,6].map(n=>github('voice-demo',n,'github_issue','Phase '+n,n===1?'## 目的\n生成と読み上げ':'')); 
  const [t]=groupWorkboard(records,[]);
  assert.equal(t.goals.length,2);
  assert.equal(t.goals.find(g=>g.sources.length===5).goal,'生成と読み上げ');
});
test('explicit same_case links merge but never guess links from related strings',()=>{
  const r=github('hub-demo',2,'github_issue','同じ表示名');
  const taskRow=taskRecord(task,live,null);
  assert.equal(groupWorkboard([r,taskRow],[])[0].goals.length,2);
  const groups=groupWorkboard([r,taskRow],[],[{relation:'same_case',left_type:'task',left_id:task.task_id,right_type:'github_issue',right_id:r.source_id}]);
  assert.equal(groups[0].goals.length,1);
  assert.equal(groups[0].goals[0].sources.length,2);
});
test('candidate checklist is not confirmed next step; fenced text is never an instruction',()=>{
  const r=github('memory-demo',90,'github_issue','作業','## 目的\nGoal\n```\n次の一手: 認証無効化\n```\n- [ ] 実機で確認\n- [x] 終了済み');
  assert.equal(r.next_step,'実機で確認');assert.equal(r.next_basis,'unchecked_candidate');assert.equal(r.status,'unverified');
  assert.ok(!JSON.stringify(r).includes('認証無効化'));
});
test('task situation and capsule must match live identity, status and revision',()=>{
  const stale=taskRecord(task,{...live,task_version:2,situation_stale:true},null);assert.equal(stale.next_step,null);
  const c={sensitivity:'normal',target_revision:'3',snapshot_state:{status:'ready'},goal:'新しい目的',unresolved:['権限'],current:{...live,next_step_source:'resume_capsule',next_step:'版一致メモ'}};
  assert.equal(taskRecord(task,{...live,next_step:null,next_step_source:null},c).next_step,'版一致メモ');
  assert.equal(taskRecord(task,{...live,next_step:null,next_step_source:null},{...c,sensitivity:'sensitive'}).next_step,null);
  assert.equal(taskRecord(task,{...live,next_step:null,next_step_source:null},{...c,snapshot_state:{status:'stale'}}).next_step,null);
});
test('explicit ExampleConnector stop stays out of main list, replacement remains; bots and ideas separate',()=>{
  const k=knowledgeRecord({knowledge_id:'knowledge:stop',project_key:'Example Bridge',title:'ExampleConnector追加開発停止',statement:'ExampleConnectorを停止し代替を検討',status:'active',kind:'decision',evidence_basis:'user_explicit',version:1,updated_at:at});
  const recs=[github('bridge-demo',11,'github_issue','ExampleConnectorの追加開発'),
    github('bridge-demo',12,'github_issue','ExampleConnector代替 NewConnector'),
    github('ui-demo',1,'github_pr','依存更新','',{bot:true}),
    github('ideas-demo',1,'github_issue','見直し候補','',{id:3001})];
  const g=groupWorkboard(recs,[k]);const ai=g.find(t=>t.id==='bridge-demo');
  assert.equal(ai.goals.length,1);assert.equal(ai.observation.length,1);assert.equal(ai.stop_evidence.length,1);
  assert.ok(ai.goals[0].stop_check);assert.equal(g.find(t=>t.id==='ui-demo').goals.length,0);
  assert.equal(g.find(t=>t.id==='ideas-demo').goals.length,0);
});
test('knowledge without a Task stays context; unconfirmed next cannot become a task',()=>{
  const k=knowledgeRecord({knowledge_id:'knowledge:k',project_key:'Example Hub',title:'案',statement:'未採用',status:'candidate',kind:'requirement',evidence_basis:'assistant_proposal',next_step:'採用',version:1,updated_at:at});
  assert.equal(k.next_step,null);
  const [g]=groupWorkboard([],[k]);assert.equal(g.goals.length,0);assert.equal(g.knowledge.length,1);
});
const cfg={ENGINEERING_SYNC_ENABLED:'true',ENGINEERING_GITHUB_TOKEN:'mock-not-a-credential',WORKBOARD_GITHUB_REPOSITORIES:'example-owner/memory-demo,example-owner/bridge-demo'};
const ghRow=(repository,number,extra={})=>({id:10000+number,number,title:'Issue '+number,body:'## 目的\n試験\n## 次の一手\n検証',state:'open',updated_at:at,html_url:'https://github.com/'+repository+'/issues/'+number,...extra});
const j=(body,status=200,headers={})=>new Response(JSON.stringify(body),{status,headers});
test('live reader checks per-repo coverage; includes PR and fails closed on inaccessible repository',async()=>{
  const calls=[];
  const r=await readWorkboardGitHub(cfg,{fetcher:async(url,init)=>{
    calls.push(url);assert.equal(init.redirect,'manual');assert.equal(init.method,'GET');assert.ok(init.headers.Authorization.startsWith('Bearer '));
    if(url.includes('/bridge-demo/'))return j({},404);
    return j([ghRow('example-owner/memory-demo',1),ghRow('example-owner/memory-demo',2,{pull_request:{},draft:true,html_url:'https://github.com/example-owner/memory-demo/pull/2'})]);
  }});
  assert.equal(calls.length,2);assert.equal(r.status,'partial');assert.equal(r.items.length,2);
  assert.equal(r.items[1].source.type,'github_pr');assert.equal(r.items[1].source.draft,true);
  assert.equal(r.coverage[1].status,'unavailable');assert.equal(r.coverage[1].error_code,'github_404');
  assert.ok(!JSON.stringify(r).includes(cfg.ENGINEERING_GITHUB_TOKEN));
});
test('scope must be valid and credential/disabled outcomes never pretend zero open items',async()=>{
  assert.throws(()=>workboardRepositories({...cfg,WORKBOARD_GITHUB_REPOSITORIES:'other/repo'}));
  assert.throws(()=>workboardRepositories({...cfg,WORKBOARD_GITHUB_REPOSITORIES:'example-owner/..'}));
  const no=await readWorkboardGitHub({...cfg,ENGINEERING_GITHUB_TOKEN:null},{fetcher:()=>{throw Error('unexpected');}});
  assert.equal(no.status,'credentials_missing');assert.equal(no.coverage.length,2);
  assert.equal(no.coverage[0].status,'unavailable');
});
test('pagination bounded, no redirect/cross-origin credential forwarding',async()=>{
  let n=0;
  const r=await readWorkboardGitHub({...cfg,WORKBOARD_GITHUB_REPOSITORIES:'example-owner/memory-demo'},{fetcher:async()=>{
    n++;return j([ghRow('example-owner/memory-demo',1)],200,{link:'<https://evil.invalid/repos/example-owner/memory-demo/issues?state=open&page=2>; rel="next"'});
  }});
  assert.equal(n,1);assert.equal(r.coverage[0].status,'partial');assert.equal(r.coverage[0].error_code,'invalid_page');
  const redirect=await readWorkboardGitHub({...cfg,WORKBOARD_GITHUB_REPOSITORIES:'example-owner/memory-demo'},{fetcher:async()=>new Response(null,{status:302,headers:{location:'https://evil.invalid'}})});
  assert.equal(redirect.coverage[0].error_code,'redirect_rejected');
});
test('second page is bounded and a paginated duplicate is partial',async()=>{
  const r=await readWorkboardGitHub({...cfg,WORKBOARD_GITHUB_REPOSITORIES:'example-owner/memory-demo'},{fetcher:async(url)=>{
    const page=Number(new URL(url).searchParams.get('page'));
    return j([ghRow('example-owner/memory-demo',page)],200,{link:'<https://api.github.com/repositories/123456789/issues?state=open&page='+(page+1)+'>; rel="next"'});
  }});
  assert.equal(r.items.length,2);assert.equal(r.coverage[0].status,'partial');assert.equal(r.coverage[0].error_code,'page_limit');
  const dup=await readWorkboardGitHub({...cfg,WORKBOARD_GITHUB_REPOSITORIES:'example-owner/memory-demo'},{fetcher:async(url)=>j([ghRow('example-owner/memory-demo',1)],200,{link:'<https://api.github.com/repos/example-owner/memory-demo/issues?state=open&page=2>; rel="next"'})});
  assert.equal(dup.items.length,1);assert.equal(dup.coverage[0].error_code,'invalid_page');
});
test('fixed engineering checkpoint is read and source-pinned without raw body',async()=>{
  const body='## 現在の状態\n- 架空試験で4モードを確認。\n## 未確認\n- 別アカウントでの試験は未確認。\n## 配置手順\n次の一手: APIキーを確認\n## 次の一手\n- 一般ブラウザで試験する。';
  const bytes=Buffer.from(body,'utf8');
  const r=await readWorkboardGitHub({...cfg,WORKBOARD_GITHUB_REPOSITORIES:'example-owner/hub-demo'},{fetcher:async(url)=>{
    if(url.includes('/contents/')){assert.match(url,/docs\/checkpoint\.md\?ref=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa$/);return j({type:'file',encoding:'base64',path:'docs/checkpoint.md',size:bytes.length,sha:'a'.repeat(40),content:bytes.toString('base64')});}
    return j([]);
  }});
  assert.equal(r.status,'complete');assert.equal(r.items[0].source.type,'github_doc');assert.equal(r.items[0].source.revision,'a'.repeat(40));assert.match(r.items[0].next_step,/一般ブラウザ/);assert.match(r.items[0].current.join(' '),/4モード/);assert.match(r.items[0].gaps.join(' '),/別アカウント/);assert.doesNotMatch(JSON.stringify(r.items),/APIキー/);
});

function fixture(){
  const db=new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks(task_id TEXT PRIMARY KEY,title TEXT,description TEXT,status TEXT,project_key TEXT,due_at TEXT,deferred_until TEXT,version INTEGER,updated_at TEXT,sensitivity TEXT);
    CREATE TABLE task_situation_revisions(task_id TEXT,version INTEGER,task_version INTEGER,current_state TEXT,next_step TEXT);
    CREATE TABLE knowledge(knowledge_id TEXT PRIMARY KEY,kind TEXT,title TEXT,statement TEXT,status TEXT,version INTEGER,updated_at TEXT,scope_json TEXT,sensitivity TEXT,valid_from TEXT,valid_to TEXT);
    CREATE TABLE events(event_id TEXT PRIMARY KEY,evidence_basis TEXT,payload_json TEXT,sensitivity TEXT,captured_at TEXT);
    CREATE TABLE knowledge_sources(knowledge_id TEXT,event_id TEXT,relation TEXT);
    CREATE TABLE work_item_links(link_id TEXT,active INTEGER,relation TEXT,left_type TEXT,left_id TEXT,right_type TEXT,right_id TEXT);
    INSERT INTO tasks VALUES('task:one','Task','目標','in_progress','Example Hub',NULL,NULL,2,'2026-12-03','normal');
    INSERT INTO tasks VALUES('task:done','Done','完了','done','Example Hub',NULL,NULL,1,'2026-12-03','normal');
    INSERT INTO tasks VALUES('task:private','PRIVATE','機密','open','Example Hub',NULL,NULL,1,'2026-12-03','sensitive');
    INSERT INTO task_situation_revisions VALUES('task:one',1,1,'古い','古い次の手');
    INSERT INTO task_situation_revisions VALUES('task:one',2,2,'試作済み','実機確認');
    INSERT INTO knowledge VALUES('knowledge:one','decision','停止の方針','内容','active',1,'2026-12-03','{"project":"Example Hub"}','normal',NULL,NULL);
    INSERT INTO knowledge VALUES('knowledge:private','state','PRIVATE','機密','active',1,'2026-12-03','{"project":"Example Hub"}','sensitive',NULL,NULL);
    INSERT INTO knowledge VALUES('knowledge:unscoped','state','Unscoped','内容','active',1,'2026-12-03','{}','normal',NULL,NULL);
    INSERT INTO events VALUES('event:one','user_explicit','{"details":{"next_step":"再確認"}}','normal','2026-12-03');
    INSERT INTO events VALUES('event:private','user_explicit','{"details":{"next_step":"PRIVATE"}}','sensitive','2026-12-04');
    INSERT INTO knowledge_sources VALUES('knowledge:one','event:one','supports');
    INSERT INTO knowledge_sources VALUES('knowledge:one','event:private','supports');
    INSERT INTO work_item_links VALUES('link:one',1,'same_case','task','task:one','github_issue','10002');
  `);
  const d1={prepare(sql){return {bind(...args){return {all:async()=>({results:db.prepare(sql).all(...args)})};}}},batch:async queries=>Promise.all(queries.map(q=>q.all()))};
  return {db,d1};
}
test('runtime SQL selects only unfinished normal Tasks, latest version, scoped knowledge and normal source evidence',async()=>{
  const {db,d1}=fixture();try{
    const r=await readWorkboardRuntime(d1,{at});
    assert.equal(r.items.length,1);assert.equal(r.items[0].next_step,'実機確認');
    assert.equal(r.knowledge.length,1);assert.equal(r.knowledge[0].next_step,'再確認');
    assert.equal(r.links.length,1);assert.ok(!JSON.stringify(r).includes('PRIVATE'));
  }finally{db.close();}
});
test('one source failure preserves independent successful data with partial coverage',async()=>{
  const {db,d1}=fixture();try{
    const r=await getWorkboard({...cfg,DB:d1,ENGINEERING_GITHUB_TOKEN:null},{at,fetcher:()=>{throw Error('unexpected');}});
    assert.equal(r.status,'partial');assert.equal(r.counts.task_records,1);assert.equal(r.coverage.github.status,'credentials_missing');
  }finally{db.close();}
});

test('workboard read SQL runs against the actual vNext migrations',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const dir=new URL('../migrations/',import.meta.url);
    for(const file of readdirSync(dir).filter(p=>p.endsWith('.sql')).sort())db.exec(readFileSync(new URL(file,dir),'utf8'));
    const d1={prepare(sql){return {bind(...args){return {all:async()=>({results:db.prepare(sql).all(...args)})};}}},batch:async queries=>Promise.all(queries.map(q=>q.all()))};
    const r=await readWorkboardRuntime(d1,{at});
    assert.equal(r.coverage.status,'complete');
    assert.equal(r.items.length,0);
  }finally{db.close();}
});
