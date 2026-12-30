import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source=await readFile(new URL('../public/knowledge-maintenance.js',import.meta.url),'utf8');
function fixture({failureAt,unknownSave=false,mismatch=false}={}){
 const nodes=new Map(),calls=[];let reviewed=0,sequence=0,active=0,maxActive=0,downloaded=false;
 const element=()=>({value:'',disabled:false,hidden:false,textContent:'',files:[],handlers:{},append(){},replaceChildren(){},addEventListener(type,action){this.handlers[type]=action},click(){downloaded=true}});
 const $=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};
 const plan=()=>({plan_id:'synthetic:plan',mode:'concentrated',status:reviewed===90?'completed':'approved',reviewed,remaining:90-reviewed,remaining_today:90-reviewed,expires_at:'2026-11-01T00:00:00Z'});
 const fetch=async(url,options)=>{active++;maxActive=Math.max(maxActive,active);try{
  await Promise.resolve();const input=options?.body?JSON.parse(options.body):null;calls.push({url,input});let data;
  if(url.endsWith('/preview'))data={mode:'concentrated',focal_count:90,link_count:90,daily_limit:90,plan_hash:'synthetic:hash',expires_at:'2026-11-01T00:00:00Z',items:[]};
  else if(url.endsWith('/approve'))data={plan_id:'synthetic:plan'};
  else if(url.endsWith('/apply')){
   if(calls.filter(c=>c.url.endsWith('/apply')).length===failureAt){if(unknownSave){reviewed+=3;throw new Error('Synthetic response loss')}return {ok:false,json:async()=>({error:{message:'Synthetic rejection'}})}}
   reviewed+=3;data={ok:true,reviewed:3};
  }else if(url.includes('apply_request_id='))data=unknownSave?{...plan(),found:true,result:{reviewed:3}}:{found:false,result:null};
  else data={...plan(),...(url.includes('verify=true')?{verification:{status:mismatch?'mismatch':'matched',matched_receipts:reviewed,applied_focals:reviewed,matched_relations:reviewed,expected_relations:reviewed}}:{})};
  return {ok:true,json:async()=>data};
 }finally{active--}};
 vm.runInNewContext(source,{document:{getElementById:$,createElement:element},fetch,crypto:{randomUUID:()=>`synthetic-${++sequence}`},URLSearchParams,Blob,URL:{createObjectURL:()=> 'blob:synthetic',revokeObjectURL(){}},console});
 const click=id=>$(id).handlers.click();
 async function ready(){ $('proposal-file').files=[{size:100,text:async()=>JSON.stringify({mode:'concentrated',decisions:[]})}];await $('proposal-file').handlers.change();await click('preview');await click('approve');assert.equal($('operation-error').textContent,'')}
 return {$,calls,click,ready,get reviewed(){return reviewed},get maxActive(){return maxActive}};
}
test('one approval applies ninety sequentially in thirty transactions then verifies the plan',async()=>{
 const f=fixture();await f.ready();assert.match(f.$('preview-summary').textContent,/集中整理.*90/);await f.click('apply');
 const writes=f.calls.filter(c=>c.url.endsWith('/apply'));assert.equal(writes.length,30);assert.equal(new Set(writes.map(c=>c.input.request_id)).size,30);assert.equal(f.reviewed,90);assert.equal(f.maxActive,1);
 assert.equal(f.calls.filter(c=>c.url.endsWith('/approve')).length,1);assert.match(f.$('verification-summary').textContent,/matched/);assert.match(f.$('operation-status').textContent,/一致/);
});
for(const unknownSave of [false,true])test(`rejection/response loss stops without a new apply identity; unknown=${unknownSave}`,async()=>{
 const f=fixture({failureAt:2,unknownSave});await f.ready();await f.click('apply');assert.equal(f.calls.filter(c=>c.url.endsWith('/apply')).length,2);
 assert.match(f.$('operation-error').textContent,/停止/);assert.equal(f.$('apply').disabled,true);assert.equal(f.$('check-original').hidden,false);
 await f.click('check-original');assert.equal(f.calls.filter(c=>c.url.endsWith('/apply')).length,2);assert.equal(f.$('apply').disabled,true);
 assert(f.calls.at(-1).url.includes('apply_request_id=maintenance-apply%3Asynthetic-3'));
});
test('post-write mismatch reports failure and does not auto-repair or claim matched completion',async()=>{
 const f=fixture({mismatch:true});await f.ready();await f.click('apply');assert.equal(f.reviewed,90);assert.match(f.$('operation-error').textContent,/一致しません/);
 assert(!f.$('operation-status').textContent.includes('計画との一致'));assert.equal(f.calls.filter(c=>c.url.endsWith('/apply')).length,30);
});
