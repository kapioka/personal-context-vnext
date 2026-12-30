import fs from 'node:fs';
import path from 'node:path';
const root=path.resolve(process.argv[2]??'.');
const allowedTop=new Set(['README.md','README.en.md','CHANGELOG.md','SECURITY.md','CONTRIBUTING.md','LICENSE','THIRD_PARTY_NOTICES.md','.gitignore','.github','config','docs','migrations','package.json','package-lock.json','public','scripts','src','test','tools','wrangler.jsonc','wrangler.example.jsonc']);
const errors=[];
let count=0;
function scan(d,rel=''){
 for(const e of fs.readdirSync(d,{withFileTypes:true})){
   const r=path.posix.join(rel,e.name), full=path.join(d,e.name);
   if(!rel&&!allowedTop.has(e.name)){errors.push('Unexpected root entry: '+r);continue;}
   if(e.isSymbolicLink()){errors.push('Symlink: '+r);continue;}
   if(/(?:^|\/)(?:\.git|\.wrangler|\.wrangler-dry-run|node_modules|\.resilience-private|backups|exports)(?:\/|$)|(?:\.local\.jsonc?|\.sqlite.*|\.db|\.log|\.zip|\.pem|\.key|\.pfx|\.p12)$|(?:^|\/)(?:\.env|\.dev\.vars)/i.test(r)||['src/instance-settings.js','public/instance-settings.js'].includes(r)){errors.push('Local/generated file: '+r);continue;}
   if(e.isDirectory()){scan(full,r);continue;}
   if(!e.isFile()){errors.push('Non-file: '+r);continue;}
   const b=fs.readFileSync(full), content=b.toString('utf8');count++;
   if(b.includes(0)||content.includes('\ufffd'))errors.push('Binary/non-UTF8 file: '+r);
   // Ignore source patterns that intentionally match strings, scan actual keys.
   if(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-(?:proj-)?[A-Za-z0-9_-]{30,}/.test(content))errors.push('Credential-like literal: '+r);
   for(const email of content.match(/[A-Za-z0-9_.+%\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g)??[]){
      if(!/\.(invalid|test)$/i.test(email))errors.push('Non-fixture email: '+r);
   }
 }
}
scan(root);
if(errors.length){console.error(errors.join('\n'));process.exitCode=1;}
else console.log('Public source audit: '+count+' files, no unexpected paths or credential-like literals. Manual privacy review is still required.');
