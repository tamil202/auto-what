import { chmodSync, chownSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createConnection, createServer as createTcpServer } from 'node:net';
import { once } from 'node:events';
import { createProcessManager, failure } from './process-manager.js';
import { assertNoLegacyState } from './private-state.js';
import { runnerMetrics, runtimeInventory, verifyRunnerLimits } from './runner-limits.js';

const root = '/workspace';
const controlSocket = '/ipc/control/runner.sock';
const relaySocket = '/ipc/relay/app.sock';
verifyRunnerLimits();
assertNoLegacyState(root);
const npmDeadline=Number(process.env.MCP_NPM_TIMEOUT_MS || 90000);
if (!Number.isSafeInteger(npmDeadline)||npmDeadline<1000||npmDeadline>300000) throw new Error('Invalid npm timeout');
const manager = createProcessManager({
  root,launcher:'/usr/local/bin/workspace-launch',uid:1000,gid:1000,
  disposable:process.env.RUNNER_DISPOSABLE==='1',projectId:process.env.RUNNER_PROJECT_ID??'default',
  npmDeadline,npmCache:process.env.RUNNER_NPM_CACHE,npmHydrate:process.env.MCP_NPM_HYDRATE==='1',
});

function prepareSocket(path, directory, group) {
  chownSync(directory, 0, group);
  chmodSync(directory, 0o710);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing?.isSocket()) unlinkSync(path);
  else if (existing) throw new Error('Unexpected IPC file');
}

async function listen(server, path, directory, group) {
  prepareSocket(path, directory, group);
  server.listen(path);
  await once(server, 'listening');
  chownSync(path, 0, group);
  chmodSync(path, 0o660);
}

function reply(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
  response.end(JSON.stringify(body));
}

function previewStatus() {
  return new Promise(resolve => {
    const request = httpRequest({
      hostname:'127.0.0.1',port:2211,path:'/',method:'HEAD',agent:false,
      maxHeaderSize:4096,signal:AbortSignal.timeout(1500),
    }, response => {
      resolve({ok:true,statusCode:response.statusCode});
      response.destroy();
    });
    request.once('error', () => resolve(failure('PREVIEW_UNAVAILABLE', 'The project preview did not return HTTP status.')));
    request.end();
  });
}

const control = createServer({
  maxHeaderSize: 4096, headersTimeout: 3000, requestTimeout: 5000, connectionsCheckingInterval: 1000,
}, async (request, response) => {
  if (request.method === 'GET' && request.url === '/resources') return reply(response, 200, {...runnerMetrics(),runtime:runtimeInventory()});
  if (request.method === 'GET' && request.url === '/health') return reply(response, 200, { ok: true });
  if (request.method === 'GET' && request.url === '/preview-status') return reply(response, 200, await previewStatus());
  if (request.method !== 'POST' || request.url !== '/tools') return reply(response, 404, failure('NOT_FOUND', 'Unknown runner route'));
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 8192) return reply(response, 413, failure('BODY_TOO_LARGE', 'Runner request is too large'));
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body.name !== 'string' || !Object.hasOwn(body, 'arguments')) {
      return reply(response, 400, failure('INVALID_ARGUMENTS', 'Invalid runner request'));
    }
    return reply(response, 200, await manager.call(body.name, body.arguments));
  } catch {
    return reply(response, 400, failure('RUNNER_ERROR', 'The runner could not complete the request'));
  }
});
control.maxConnections = 16;

const relay = createTcpServer(client => {
  const application = createConnection({ host: '127.0.0.1', port: 2211 });
  client.setTimeout(30_000, () => client.destroy());
  application.setTimeout(30_000, () => application.destroy());
  client.on('error', () => application.destroy());
  application.on('error', () => client.destroy());
  client.on('close', () => application.destroy());
  application.on('close', () => client.destroy());
  client.pipe(application).pipe(client);
});
relay.maxConnections = 24;

if (process.env.RUNNER_PREVIEW !== '0') await listen(relay, relaySocket, '/ipc/relay', 2213);
await listen(control, controlSocket, '/ipc/control', 2212);

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    control.close();
    relay.close();
    await manager.close();
    process.exit(0);
  });
}
