import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createAuth } from './auth.js';
import { openBearerStore } from './bearer.js';
import { readConfig } from './config.js';
import { fileTools } from './files.js';
import { createMcpHandler, sendJson } from './mcp.js';
import { createOAuth } from './oauth.js';
import { privateState } from './private-state.js';
import { provisionClient } from './dependency-client.js';
import { createProjectPlatform } from './projects.js';
import { whatsappClient, whatsappTools } from './whatsapp-tools.js';
import { runnerClient } from './runner-client.js';

const config = readConfig();
const {host, port, root, runnerSocket} = config;
process.umask(0o077);
mkdirSync(root, {recursive:true, mode:0o700});
const state = privateState(root, config.state);
const auth = config.legacyEnabled && createAuth({
  signingSecret:config.signingSecret, initialRefresh:config.initialRefresh, filename:join(state,'.auth-state.json'),
});
const oauth = config.oauthEnabled ? createOAuth({...config.oauth, whatsappEnabled:!!config.whatsappSocket, filename:join(state,'.oauth.sqlite')}) : undefined;
const bearer = config.bearerEnabled && openBearerStore(join(state,'.bearer.sqlite'));
const files = fileTools(root, {maxBytes:config.maxFileBytes});
const runner = runnerSocket && runnerClient(runnerSocket);
const tools = runner ? {
  list:[...files.list,...runner.list],
  call:(name,args)=>runner.list.some(tool=>tool.name === name) ? runner.call(name,args) : files.call(name,args),
} : files;
const projects = config.projectRoot && createProjectPlatform({
  root, projectRoot:config.projectRoot, state, defaultRunner:runnerSocket, maxFileBytes:config.maxFileBytes,
  issuer:config.oauth.issuer, identify:oauth.identify, dependencyCache:config.dependencyCache,
  provision:config.dependencyAutofetch ? artifacts=>provisionClient('/ipc/dependencies/provision.sock',artifacts) : undefined,
  npmPolicies:config.npmPolicies,npmRegistryEnabled:config.npmRegistryEnabled,
  subjects:new Set(Object.keys(config.oauth.users)),
});
function authenticate(header) {
  if (auth && auth.authorize(header)) return {subject:'legacy', scopes:['files:read']};
  const token = bearer && bearer.identity(header);
  if (token) return {subject:'legacy', scopes:projects ? token.scopes.filter(scope=>scope === 'files:read' || scope.startsWith('whatsapp:')) : token.scopes};
  return oauth && oauth.authenticate(header);
}
const workspaceTools = projects || tools;
const whatsapp = config.whatsappSocket && whatsappClient(config.whatsappSocket);
const whatsappNames = new Set(whatsappTools.map(tool=>tool.name));
const platform = whatsapp ? {...workspaceTools,list:[...workspaceTools.list,...whatsappTools],
  call:(name,args,actor)=>whatsappNames.has(name) ? whatsapp(name,args) : workspaceTools.call(name,args,actor),
} : workspaceTools;
const handleMcp = createMcpHandler(authenticate, platform, oauth ? oauth.challenge : undefined, {
  bearerEnabled:config.bearerEnabled, maxRequestBytes:config.maxBodyBytes, timeoutMs:config.requestTimeout,
});

function log(event, fields = {}, level = 'info') {
  if (config.logLevel === 'silent' || (config.logLevel === 'error' && level !== 'error')) return;
  const line = JSON.stringify({timestamp:new Date().toISOString(), level, event, ...fields});
  if (level === 'error') console.error(line);
  else console.log(line);
}

const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', host.toLowerCase()]);
if (config.oauth.issuer || config.publicOrigin) allowedHosts.add(new URL(config.oauth.issuer || config.publicOrigin).hostname);
const authWindows = new Map();
function authenticationLimited(address) {
  const current = Date.now();
  let window = authWindows.get(address);
  if (!window || window.expires <= current) {
    for (const [key, item] of authWindows) if (item.expires <= current) authWindows.delete(key);
    if (authWindows.size >= 1024) return true;
    window = {expires:current + 60000,count:0};
    authWindows.set(address,window);
  }
  return ++window.count > config.rateLimit;
}
let shuttingDown = false;
const work = new Set();
let activeMcpRequests = 0;

function handleFailure(request, response, message = 'Internal server error') {
  if (request.destroyed || response.headersSent) response.destroy();
  else sendJson(response, 500, { error: message });
}

const server = createServer({
  maxHeaderSize: 8192,
  requestTimeout: 10_000,
  headersTimeout: 5000,
  keepAliveTimeout: 3000,
  connectionsCheckingInterval: 1000,
}, (request, response) => {
  const path = request.url.split('?', 1)[0];
  const requestId = randomUUID();
  const started = performance.now();
  const category = path === '/mcp' ? 'mcp' : path.startsWith('/oauth/') || path === '/auth/refresh' ? 'auth' :
    path.startsWith('/approvals/') ? 'approval' : 'http';
  response.setHeader('X-Request-ID', requestId);
  response.once('close',()=>log(category,{requestId,status:response.statusCode ?? response.status,
    durationMs:Math.round((performance.now()-started)*100)/100}, (response.statusCode ?? response.status) >= 500 ? 'error' : 'info'));
  const hostHeader = request.headers.host;
  if (hostHeader !== undefined) {
    const hostname = /^(\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::[0-9]{1,5})?$/i.exec(hostHeader)?.[1].toLowerCase();
    if (!allowedHosts.has(hostname)) return sendJson(response,403,{error:'Host is not permitted'});
  }
  if (shuttingDown && path !== '/api/v1/health') return sendJson(response,503,{error:'Server shutting down'});
  if ((category === 'auth' || category === 'approval') && authenticationLimited(request.socket?.remoteAddress ?? 'unknown')) {
    response.setHeader('Retry-After','60');
    return sendJson(response,429,{error:'Too many requests'});
  }

  if (projects && path.startsWith('/approvals/')) {
    track(projects.approvalRoute(request,response,path).catch(() => handleFailure(request,response)));
    return;
  }

  if (oauth?.hasRoute(path)) {
    track(oauth.handle(request, response, path).catch(() => handleFailure(request, response, 'server_error')));
    return;
  }

  if (path === '/auth/refresh' && auth) {
    response.setHeader('Connection', 'close');
    if (request.headers.origin !== undefined) {
      sendJson(response, 403, { error: 'Origin is not permitted' });
    } else if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      sendJson(response, 405, { error: 'Use POST' });
    } else if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0) {
      sendJson(response, 400, { error: 'Send an empty body' });
    } else {
      try {
        const tokens = auth.exchange(request.headers.authorization);
        if (tokens) sendJson(response, 200, tokens);
        else {
          response.setHeader('WWW-Authenticate', 'Bearer realm="auto-what-refresh"');
          sendJson(response, 401, { error: 'Invalid or expired refresh token' });
        }
      } catch {
        sendJson(response, 503, { error: 'Token service unavailable' });
      }
    }
    return;
  }

  if (path === '/mcp' && handleMcp) {
    if (activeMcpRequests >= config.maxConcurrent) {
      response.setHeader('Connection', 'close');
      response.setHeader('Retry-After', '1');
      sendJson(response, 503, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Server busy. Retry shortly.' },
      });
      return;
    }
    activeMcpRequests++;
    // Disconnection does not release a slot while a mutation is still running.
    const reportToolFailure = (tool, code) => {
      const reason = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,48}$/.test(code) ? code : 'TOOL_FAILED';
      log('mcp_tool_failure',{requestId,tool,reason},'error');
    };
    track(handleMcp(request, response, reportToolFailure).catch(error => {
      const kind = ['ReferenceError','TypeError','RangeError','SyntaxError'].includes(error?.name) ? error.name : 'Error';
      log('mcp_handler_failure',{requestId,kind},'error');
      if (request.destroyed || response.headersSent) response.destroy();
      else sendJson(response,500,{jsonrpc:'2.0',id:null,error:{code:-32603,message:'Internal MCP error',data:{requestId}}});
    }).finally(() => { activeMcpRequests--; }));
    return;
  }

  if (path !== '/api/v1/health' && path !== '/readyz') {
    sendJson(response, 404, { error: 'Not found' });
    return;
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('Allow', 'GET, HEAD');
    sendJson(response, 405, { error: 'Method not allowed' });
    return;
  }

  sendJson(response, shuttingDown ? 503 : 200, { status: shuttingDown ? 'draining' : 'ok', service: 'auto-what' });
});

function track(operation) {
  work.add(operation);
  const remove = () => work.delete(operation);
  operation.then(remove,remove);
}

server.maxConnections = 64;
server.listen(port, host, () => {
  // Keep the startup record visible even when per-request logs are disabled.
  console.log(JSON.stringify({event:'listening',host,port}));
});

server.once('close', async () => {
  await Promise.allSettled(work);
  projects?.close?.();
  oauth?.close?.();
  bearer?.close?.();
});

for (const signal of ['SIGINT','SIGTERM']) {
  process.once(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    const force = setTimeout(()=>server.closeAllConnections(), config.requestTimeout);
    force.unref();
  });
}
