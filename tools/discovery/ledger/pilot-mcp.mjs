// Unregistered Work-only MCP surface for isolated integration, not imported by src/index.js.
import {createMcpHandler,McpServer} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {prepareMcpSchema} from '../../../src/mcp/schema-metadata.js';
import {createPilotGateway} from './pilot-gateway.mjs';
const stable=z.string().min(3).max(200).regex(/^[A-Za-z0-9._:-]+$/);
const candidate=z.object({requestId:stable,scopeId:stable,scopeRevision:z.int().positive(),evidenceId:stable,evidenceVersion:z.int().positive(),dailyRequestId:stable,ordinary:z.array(z.string().min(1).max(2000)).max(1)}).strict();
const statusSchema=z.object({requestId:stable}).strict();
export function createPilotWorkMcpHandler(db,options={}) {
 const gateway=createPilotGateway(db,options);
 return async request=>{
   if(options.enabled!==true||typeof options.authenticate!=='function')return new Response('disabled',{status:503});
   if(new URL(request.url).pathname!=='/mcp/rediscovery-pilot')return new Response('not found',{status:404});
   let identity;try{identity=await options.authenticate(request)}catch{return new Response('denied',{status:401})}
   const w=options.roles?.work;
   if(!w||identity?.principal_id!==w.principalId||identity?.principal_type!==w.principalType||identity?.aud!==w.audience||identity.mcp_profile)return new Response('denied',{status:403});
   const handler=createMcpHandler(()=>{
    const server=new McpServer({name:'rediscovery-pilot',version:'0.1.0'},{instructions:'Isolated proposal-only tools. Use only an exact successful Daily D1 receipt, one reserved block per configured review day, no retransmission, no external action. No owner admission or observer proof tool.'});
    for(const [name,op,schema,readOnly] of [['reserve_rediscovery_proposal','reserve',candidate,false],['claim_rediscovery_proposal','claim',candidate,false],['get_rediscovery_proposal_status','status',statusSchema,true]]){
      server.registerTool(name,{description:readOnly?'Read only the result of an exact own proposal request.':'Write only the separate proposal ledger; never edit memory or send any message. Unknown or refused results are not permission to retry.',inputSchema:prepareMcpSchema(schema,'input'),annotations:{readOnlyHint:readOnly,destructiveHint:!readOnly,idempotentHint:readOnly,openWorldHint:false}},async input=>{
        const r=await gateway(new Request('https://rediscovery-pilot.invalid/rediscovery-pilot/'+op,{method:'POST',headers:{'content-type':'application/json','cf-access-jwt-assertion':request.headers.get('cf-access-jwt-assertion')??''},body:JSON.stringify(input)}));
        const data=await r.json();return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data,...(r.ok?{}:{isError:true})};
      });
    }
    return server;
   },{maxRequestBodySize:64*1024});
   return handler.fetch(request);
 };
}
