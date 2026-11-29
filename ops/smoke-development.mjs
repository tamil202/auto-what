import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

const local = process.env.MCP_SMOKE_URL || 'http://127.0.0.1:2122';
const preview = process.env.MCP_SMOKE_PREVIEW_URL || 'http://127.0.0.1:2211/';
const {
  MCP_OAUTH_ISSUER: issuer, MCP_OAUTH_CLIENT_ID: clientId, MCP_OAUTH_CLIENT_SECRET: clientSecret,
  MCP_OAUTH_OWNER_KEY: ownerKey, MCP_OAUTH_REDIRECT_URI: redirectUri,
} = process.env;
if (![issuer, clientId, clientSecret, ownerKey, redirectUri].every(Boolean)) {
  throw new Error('Run this script from the Docker host with node --env-file=.env');
}
const authorization = 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64');
const resource = issuer + '/mcp';
const verifier = randomBytes(32).toString('hex');
const state = randomBytes(16).toString('hex');
const directory = '/mcp-smoke-' + randomBytes(6).toString('hex');
let accessToken;
let refreshToken;
let appId;

async function send(path, options = {}) {
  return fetch(local + path, { signal: AbortSignal.timeout(27_000), redirect: 'manual', ...options });
}

function form(path, fields, headers = {}) {
  return send(path, { method: 'POST', headers, body: new URLSearchParams(fields) });
}

async function rpc(method, params = {}) {
  const response = await send('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + accessToken,
    },
    body: JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
  });
  assert.equal(response.status,200,method);
  const {result} = await response.json();
  assert.ok(result,method);
  return result;
}

async function tool(name, args = {}) {
  const response = await send('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + accessToken,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  assert.equal(response.status, 200, name);
  const { result } = await response.json();
  if (result?.isError || !result?.structuredContent) {
    throw new Error(`${name} failed (${result?.structuredContent?.error?.code ?? 'tool error'})`);
  }
  return result.structuredContent;
}

try {
  const metadata = await send('/.well-known/oauth-protected-resource/mcp');
  assert.equal((await metadata.json()).resource, resource);
  assert.equal((await send('/mcp', { method: 'POST' })).status, 401);
  const query = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: redirectUri, resource, state,
    scope: 'files:read files:write apps:read apps:run',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const challenge = await send('/oauth/authorize?' + query);
  assert.equal(challenge.status, 200);
  const cookie = challenge.headers.get('set-cookie').split(';')[0];
  const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(await challenge.text())?.[1];
  assert.ok(csrf);
  const approval = await form('/oauth/authorize', { csrf, owner_key: ownerKey, decision: 'allow' }, { Cookie: cookie, Origin: issuer });
  assert.equal(approval.status, 303);
  const callback = new URL(approval.headers.get('location'));
  assert.equal(callback.searchParams.get('state'), state);
  assert.equal(callback.searchParams.get('iss'), issuer);
  const code = callback.searchParams.get('code');
  assert.ok(code);
  const exchange = await form('/oauth/token', {
    grant_type: 'authorization_code', code, resource, redirect_uri: redirectUri, code_verifier: verifier,
  }, { Authorization: authorization });
  assert.equal(exchange.status, 200);
  ({ access_token: accessToken, refresh_token: refreshToken } = await exchange.json());

  const initialized = await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'development-smoke',version:'1'}});
  assert.equal(initialized.protocolVersion,'2025-11-25');
  const {tools} = await rpc('tools/list');
  for (const name of ['check_port','run_command','start_app','get_app_status','get_logs','list_apps','restart_app','stop_app','kill_port','manage_runtime','workspace_terminal']) {
    assert.ok(tools.some(tool=>tool.name === name),name);
  }
  assert.equal((await tool('check_port', { port: 2211 })).available, true);
  assert.equal((await tool('manage_runtime',{action:'check_port',port:2211})).available,true);
  await tool('create_directory', { path: directory });
  assert.equal((await tool('cd', { path: '.', directory })).directory, directory);
  const file = { name: 'server.cjs', directory };
  const created = await tool('create_file', {
    ...file,
    content: `
const { existsSync, readdirSync, writeSync } = require('node:fs');
const { createServer } = require('node:http');
if (process.getuid() === 0 || Object.keys(process.env).some(key => key.startsWith('MCP_')) ||
    existsSync('/data/files/auth') || existsSync('/workspace/.oauth.sqlite') ||
    existsSync('/ipc/control/runner.sock') || readdirSync('/sys/class/net').some(name => name !== 'lo')) process.exit(1);
createServer((_req, res) => res.end('AUTO-WHAT_SMOKE')).listen(Number(process.env.PORT), '127.0.0.1', () => writeSync(1, 'preview ready\\n'));
`,
  });
  const read = await tool('read_file', file);
  assert.equal(read.revision, created.revision);
  await tool('create_file',{name:'probe.txt',directory,content:'terminal fixture'});
  assert.equal((await tool('workspace_terminal',{command:'cat',path:directory+'/probe.txt'})).content,'terminal fixture');
  const edited = await tool('edit_file', { ...file, revision: read.revision, oldText: 'AUTO-WHAT_SMOKE', newText: 'AUTO-WHAT_SMOKE_OK' });
  await tool('update_file', { ...file, revision: edited.revision, content: (await tool('read_file', file)).content });
  assert.ok((await tool('list_files', { directory })).files.includes(file.name));
  await tool('run_command', { command: 'node', args: ['--check', file.name], directory });

  const started = await tool('start_app', { script: file.name, directory, port: 2211 });
  appId = started.app.appId;
  assert.equal((await tool('get_app_status', { appId })).app.status, 'running');
  assert.equal((await tool('check_port', { port: 2211 })).available, false);
  assert.ok((await tool('list_apps')).apps.some(app => app.appId === appId));
  const response = await fetch(preview, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'AUTO-WHAT_SMOKE_OK');
  assert.match((await tool('get_logs', { appId })).stdout, /preview ready/);
  assert.notEqual((await tool('restart_app', { appId })).app.pid, started.app.pid);
  const restarted = await fetch(preview, { signal: AbortSignal.timeout(5000) });
  assert.equal(await restarted.text(), 'AUTO-WHAT_SMOKE_OK');
  assert.equal((await tool('stop_app', { appId })).app.status, 'stopped');
  assert.equal((await tool('kill_port',{port:2211})).stopped,false);
  appId = undefined;
  assert.equal((await tool('check_port', { port: 2211 })).available, true);
  let stillResponding = false;
  try { stillResponding = (await fetch(preview, { signal: AbortSignal.timeout(1500) })).ok; } catch {}
  assert.equal(stillResponding, false);
  console.log(`Passed Docker OAuth, file tools, executable isolation, HTTP preview and app lifecycle. Test files are in ${directory}.`);
} finally {
  if (appId) await tool('stop_app', { appId }).catch(() => {});
  if (refreshToken) await form('/oauth/revoke', { token: refreshToken }, { Authorization: authorization }).catch(() => {});
}
