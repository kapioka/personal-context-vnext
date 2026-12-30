import {mkdtempSync,cpSync,symlinkSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';
const dir=mkdtempSync(join(tmpdir(),'vnext-public-tests-'));
const args=process.argv.slice(2);
const env={...process.env,XDG_CONFIG_HOME:join(dir,'config-home'),WRANGLER_SEND_METRICS:'false'};
// Never use any remote credential inherited from the shell.
for(const k of Object.keys(env))if(/^(CLOUDFLARE_|CF_|ENGINEERING_GITHUB_TOKEN|GITHUB_TOKEN|GH_TOKEN)/.test(k))delete env[k];
mkdirSync(join(env.XDG_CONFIG_HOME,'.wrangler'),{recursive:true});
let status=1;try{
 for(const f of ['src','migrations','public','test','tools','scripts','config','docs','package.json'])cpSync(f,join(dir,f),{recursive:true,filter:src=>!/(?:^|[\\/])(?:\.wrangler|\.resilience-private|__pycache__)(?:[\\/]|$)/.test(src)});
 symlinkSync(resolve('node_modules'),join(dir,'node_modules'),'junction');
 cpSync(join(dir,'config/wrangler.test.json'),join(dir,'wrangler.jsonc'));
 const configured=spawnSync(process.execPath,['scripts/configure.mjs','config/instance.test.json'],{cwd:dir,env,stdio:'inherit'});if(configured.status!==0)throw new Error('Fixture setup failed');
 const result=spawnSync(process.execPath,['--test','--test-concurrency=4',...(args.length?args:['test/*.test.js'])],{cwd:dir,env,stdio:'inherit'});status=result.status??1;
}finally{rmSync(dir,{recursive:true,force:true});}
process.exit(status);
