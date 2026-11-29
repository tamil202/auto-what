import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBearerStore } from '../src/bearer.js';

process.umask(0o077);
const fixture = mkdtempSync(join(tmpdir(),'aw-wa-smoke-'));
const children = [];
async function start(script, env) {
  const child = spawn(process.execPath,[script],{env:{PATH:process.env.PATH,...env},stdio:['ignore','pipe','inherit']});
  const done = once(child,'exit');
  children.push({child,done});
  await Promise.race([once(child.stdout,'data'),done.then(()=>{throw new Error('Test service failed to start');})]);
}
const origin = 'http://127.0.0.1:32125';
const operator = 'http://127.0.0.1:32126';
const key = randomBytes(32).toString('hex');
const state = join(fixture,'state');
const root = join(fixture,'workspace');
const socket = join(fixture,'worker.sock');
mkdirSync(state,{mode:0o700});
const store = openBearerStore(join(state,'.bearer.sqlite'));
const {token} = store.create(['whatsapp:read','whatsapp:draft'],120);
const readOnly = store.create(['files:read'],120).token;
store.close();

async function request(url,headers,data) {
  const res = await fetch(url,{headers:{...headers,...(data && {'content-type':'application/json'})},
    method:data ? 'POST' : 'GET',body:data ? JSON.stringify(data) : undefined,signal:AbortSignal.timeout(5000)});
  return {status:res.status,body:await res.json()};
}
const call = (name,args,credential=token)=>request(origin+'/mcp',{authorization:'Bearer '+credential},
  {jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
try {
  await start('integrations/whatsapp/server.mjs',{WA_EXPERIMENTAL_ACK:'1',WA_OPERATOR_KEY:key,WA_PORT:'32126',
    WA_SOCKET:socket,WA_STATE:join(fixture,'browser'),MCP_DATA:root});
  await start('src/server.js',{MCP_AUTH_MODE:'bearer',MCP_STATE:state,MCP_DATA:root,PORT:'32125',MCP_WHATSAPP_SOCKET:socket});
  assert.equal((await request(operator+'/api/session',{})).status,401);
  assert.equal((await call('whatsapp_status',{})).body.result.structuredContent.status,'idle');
  assert.equal((await call('whatsapp_inbox',{})).body.result.structuredContent.enabled,false);
  assert.equal((await call('whatsapp_status',{},readOnly)).body.result.isError,true);
  const draft = {phone:'15551234567',message:'Mock draft',requestId:'smoke-draft-00001'};
  const result = (await call('whatsapp_draft',draft)).body.result.structuredContent;
  assert.deepEqual((await call('whatsapp_draft',draft)).body.result.structuredContent,result);
  const auth = {authorization:'Bearer '+key};
  assert.equal((await request(operator+'/api/drafts',auth)).body.drafts.length,1);
  assert.equal((await request(operator+'/api/decision',auth,{id:result.draftId,approved:false})).body.status,'rejected');
  assert.deepEqual((await request(operator+'/api/drafts',auth)).body.drafts,[]);
  console.log('Verified authenticated HTTP MCP to WhatsApp IPC, scopes and local operator draft rejection. Chromium and external messaging were not invoked.');
} finally {
  for (const {child} of children) if (child.exitCode === null) child.kill();
  await Promise.allSettled(children.map(({done})=>done));
  rmSync(fixture,{recursive:true,force:true});
}
