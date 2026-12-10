import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenClawRuntimeAdapter } from '../runtime-adapter.mjs';

async function fakeCli(script) {
  const dir = await mkdtemp(join(tmpdir(), 'adapter-test-'));
  const bin = join(dir, 'fake-openclaw.mjs');
  await writeFile(bin, `#!/usr/bin/env node\n${script}\n`);
  await chmod(bin, 0o700);
  return { dir, bin };
}
const opts = (bin, workspace) => ({ provider:{baseUrl:'http://127.0.0.1:9',model:{}}, model:'mock', workspace, openclawBin:bin });

test('isolates HOME and ephemeral config per invocation; preserves session identity', async()=>{
 const dir=await mkdtemp(join(tmpdir(),'adapter-ws-')); const f=await fakeCli(`console.log(JSON.stringify({status:'ok',final:process.env.HOME,usage:{input:3,output:2}}));`);
 try { const a=new OpenClawRuntimeAdapter(opts(f.bin,dir)); const [x,y]=await Promise.all([a.run({text:'a',sessionId:'A'}),a.run({text:'b',sessionId:'B'})]); assert.notEqual(x.output,y.output); assert.notEqual(x.output,process.env.HOME); assert.equal(x.usage.totalTokens,5); assert.equal(y.status,'succeeded'); } finally {await rm(dir,{recursive:true,force:true});await rm(f.dir,{recursive:true,force:true});}
});
test('reports timeout and cancellation',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'adapter-ws-')); const f=await fakeCli(`setTimeout(()=>{},5000);`);
 try { const a=new OpenClawRuntimeAdapter({...opts(f.bin,dir),timeoutMs:100}); const t=await a.run({text:'hang'}); assert.equal(t.status,'timeout'); const c=new AbortController(); const p=a.run({text:'cancel',signal:c.signal}); setTimeout(()=>c.abort(),40); assert.equal((await p).status,'cancelled'); } finally {await rm(dir,{recursive:true,force:true});await rm(f.dir,{recursive:true,force:true});}
});
test('caps retry configuration',async()=>{const dir=await mkdtemp(join(tmpdir(),'adapter-ws-')); try {assert.throws(()=>new OpenClawRuntimeAdapter({...opts('openclaw',dir),maxRetries:3}),RangeError);} finally {await rm(dir,{recursive:true,force:true});}});
test('isolates copied workspaces, disables forbidden tools, and bounds retry attempts', async()=>{
 const dir=await mkdtemp(join(tmpdir(),'adapter-ws-')); await writeFile(join(dir,'canary.txt'),'USER_A');
 const f=await fakeCli(`import {readFileSync,writeFileSync} from 'node:fs'; import {join} from 'node:path'; const args=process.argv; const cfg=JSON.parse(readFileSync(args[args.indexOf('--config')+1],'utf8')); const cwd=args[args.indexOf('--cwd')+1]; const n=join(process.env.HOME,'count'); let count=0;try{count=Number(readFileSync(n,'utf8'))}catch{};writeFileSync(n,String(count+1)); console.log(JSON.stringify({status:'ok',final:JSON.stringify({cwd,canary:readFileSync(join(cwd,'canary.txt'),'utf8'),allow:cfg.tools.allow,deny:cfg.tools.deny,context:cfg.agents.defaults.contextInjection})}));`);
 try { const a=new OpenClawRuntimeAdapter({...opts(f.bin,dir),allowedTools:['read']}); const [x,y]=await Promise.all([a.run({text:'a'}),a.run({text:'b'})]); for(const z of [x,y]){ assert.equal(z.status,'succeeded');assert.ok(z.output);assert.equal(z.output.canary,'USER_A');assert.deepEqual(z.output.allow,['read']);assert.ok(z.output.deny.includes('exec'));assert.equal(z.output.context,'never'); } assert.notEqual(x.output.cwd,y.output.cwd); assert.notEqual(x.output.cwd,dir); }finally{await rm(dir,{recursive:true,force:true});await rm(f.dir,{recursive:true,force:true});}
});
test('retry limit permits at most three attempts',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'adapter-ws-')); const f=await fakeCli(`console.error('status=503 temporary');process.exit(1);`);
 try {const a=new OpenClawRuntimeAdapter({...opts(f.bin,dir),maxRetries:2});const x=await a.run({text:'retry'});assert.equal(x.status,'error');assert.equal(x.attempts,3);}finally{await rm(dir,{recursive:true,force:true});await rm(f.dir,{recursive:true,force:true});}
});
