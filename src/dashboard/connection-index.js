import {DomainError} from '../domain/errors.js';
import {KNOWLEDGE_KINDS} from '../domain/constants.js';

// Navigation groups, never semantic relationships or persisted classifications.
import {instance} from '../instance-settings.js';
const domainLabels=instance.domainLabels;
export function connectionRoot(item){
  const scope=JSON.parse(item.scope_json||'{}');
  for(const [field,prefix] of [['project','案件'],['domain','分野'],['topic','分野']]){
    if(typeof scope[field]==='string'&&scope[field].trim())return {key:field+':'+scope[field].trim(),title:prefix+'：'+scope[field].trim()};
  }
  const namespace=item.knowledge_id.split(':')[1];
  return Object.hasOwn(domainLabels,namespace)?{key:'namespace:'+namespace,title:domainLabels[namespace]}:{key:'unclassified',title:'分類未設定'};
}

export async function getConnectionIndex(db,query={}){
  const offset=Number(query.offset??0),limit=Math.min(20,Number(query.limit??20));
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1)throw new DomainError('validation_error','Invalid page',400);
  if(query.kind&&!KNOWLEDGE_KINDS.includes(query.kind))throw new DomainError('validation_error','Unknown Knowledge kind',400);
  if(query.kind&&!query.root)throw new DomainError('validation_error','Choose a root first',400);
  const rows=(await db.prepare('SELECT knowledge_id,title,kind,status,scope_json FROM knowledge ORDER BY title,knowledge_id').all()).results??[];
  const groups=new Map();
  for(const row of rows){const root=connectionRoot(row);if(!groups.has(root.key))groups.set(root.key,{...root,items:[]});groups.get(root.key).items.push(row);}
  const roots=[...groups.values()].map(({items,...root})=>({...root,count:items.length})).sort((a,b)=>a.title.localeCompare(b.title,'ja')||a.key.localeCompare(b.key));
  const selected=query.root?groups.get(query.root):null;
  if(query.root&&!selected)throw new DomainError('connection_root_not_found','Classification changed; reload the roots',404);
  const branches=selected?KNOWLEDGE_KINDS.map(kind=>({kind,count:selected.items.filter(i=>i.kind===kind).length})).filter(b=>b.count):[];
  const matches=query.kind?selected.items.filter(i=>i.kind===query.kind):[];
  return {roots,root:query.root??null,branches,kind:query.kind??null,
    knowledge:matches.slice(offset,offset+limit).map(({scope_json,...item})=>item),
    page:{offset,limit,total:matches.length,has_more:offset+limit<matches.length}};
}
