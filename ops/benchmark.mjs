import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { openBearerStore } from '../src/bearer.js';

if (process.argv.includes('--child')) {
  process.on('message',()=>process.send({memory:process.memoryUsage(),cpu:process.cpuUsage()}));
  await import('../src/server.js');
} else {
  const requestsPerClient = Number(process.env.AW_BENCH_REQUESTS_PER_CLIENT ?? 250);
  const recoveryMs = Number(process.env.AW_BENCH_RECOVERY_MS ?? 2000);
  if (!Number.isSafeInteger(requestsPerClient) || requestsPerClient < 1 || requestsPerClient > 25000 ||
      !Number.isSafeInteger(recoveryMs) || recoveryMs < 0 || recoveryMs > 60000) {
    throw new Error('Invalid benchmark request count or recovery interval');
  }
  process.umask(0o077);
  const root = mkdtempSync(join(tmpdir(),'aw-release-bench-'));
  const state = join(root,'state');
  mkdirSync(state,{mode:0o700});
  const store = openBearerStore(join(state,'.bearer.sqlite'));
  const {token} = store.create(['files:read'],3600);
  store.close();
  const port = process.env.AW_BENCH_PORT || '32124';
  const start = performance.now();
  const child = fork(fileURLToPath(import.meta.url),['--child'],{silent:true,env:{PATH:process.env.PATH,PORT:port,
    NODE_OPTIONS:'--max-old-space-size=48 --max-semi-space-size=2',MCP_AUTH_MODE:'bearer',MCP_STATE:state,MCP_DATA:join(root,'files'),LOG_LEVEL:'silent'}});
  const exited = once(child,'exit');
  child.stderr.pipe(process.stderr);
  async function sample() {
    const result = once(child,'message');
    child.send('sample');
    return (await result)[0];
  }
  try {
    await Promise.race([once(child.stdout,'data'),exited.then(()=>{throw new Error('Could not start benchmark server');})]);
    const startup = performance.now()-start;
    const before = await sample();
    const timings = [];
    let errors = 0;
    const begin = performance.now();
    await Promise.all(Array.from({length:4},async()=>{
      for (let index=0;index<requestsPerClient;index++){
        const started = performance.now();
        const res = await fetch('http://127.0.0.1:'+port+'/mcp',{method:'POST',
          headers:{authorization:'Bearer '+token,'content-type':'application/json'},
          body:JSON.stringify({jsonrpc:'2.0',id:index,method:'tools/list'}),signal:AbortSignal.timeout(10000)});
        if (!res.ok) errors++;
        await res.arrayBuffer();
        timings.push(performance.now()-started);
      }
    }));
    const ms = performance.now()-begin;
    const after = await sample();
    await delay(recoveryMs);
    const idle = await sample();
    timings.sort((a,b)=>a-b);
    console.log(JSON.stringify({architecture:process.arch,requests:timings.length,concurrency:4,errors,startupMs:startup,
      elapsedMs:ms,recoveryMs,p50Ms:timings[Math.ceil(timings.length*0.5)-1],
      p95Ms:timings[Math.ceil(timings.length*0.95)-1],before,after,idle},null,2));
  } finally {
    if (child.connected) child.disconnect();
    if (child.exitCode === null) child.kill();
    await exited;
    rmSync(root,{recursive:true,force:true});
  }
}
