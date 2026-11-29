import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { npmTools } from '../src/npm-tools.js';
import { projectTools } from '../src/project-tools.js';
import { developmentTools } from '../src/dev-tools.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

const issuer = 'https://mcp.example.test';
const resource = issuer + '/mcp';
const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';
const clientId = 'test-client';
const clientSecret = 'a'.repeat(64);
const ownerKey = 'b'.repeat(64);
const legacyRefresh = 'c'.repeat(64);
const verifier = 'd'.repeat(64);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const basic = 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64');
const bearer = token => 'Bearer ' + token;

test('OAuth authorization, MCP access, token lifecycle, and legacy authentication', async () => {
  const root = mkdtempSync(join(tmpdir(), 'auto-what-oauth-'));
  const originalListen = Server.prototype.listen;
  const originalNow = Date.now;
  let server;
  let current = originalNow();
  Server.prototype.listen = function () { server = this; return this; };
  Date.now = () => current;
  Object.assign(process.env, {
    MCP_DATA: root, MCP_SIGNING_KEY: 'e'.repeat(64), MCP_INITIAL_REFRESH_TOKEN: legacyRefresh,
    MCP_OAUTH_ISSUER: issuer, MCP_OAUTH_CLIENT_ID: clientId, MCP_OAUTH_CLIENT_SECRET: clientSecret,
    MCP_OAUTH_OWNER_KEY: ownerKey, MCP_OAUTH_REDIRECT_URI: callback,
    MCP_PROJECTS_ROOT:root+'-projects',
    MCP_PROJECT_USERS:JSON.stringify({alice:createHash('sha256').update('f'.repeat(64)).digest('hex')}),
    MCP_STATE: root + '-state', MCP_RUNNER_SOCKET: join(root, 'missing-runner.sock'),
  });
  writeFileSync(join(root, 'example.txt'), 'hello');
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ service_password:'example-private-value' }));

  function request(url, { method = 'GET', headers = {}, form, json, splitBody = false } = {}) {
    const payload = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : '';
    const bytes = Buffer.from(payload);
    const chunks = splitBody ? Array.from(bytes, byte=>Buffer.from([byte])) : [bytes];
    const req = Readable.from(bytes.length ? chunks : []);
    Object.assign(req, { url, method, headers: {
      ...(form && { 'content-type': 'application/x-www-form-urlencoded' }),
      ...(json && { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }),
      ...headers,
    } });
    return new Promise(resolve => {
      const res = new EventEmitter();
      const responseHeaders = {};
      res.setHeader = (key, value) => { responseHeaders[key.toLowerCase()] = value; };
      res.writeHead = (status, fields = {}) => {
        Object.entries(fields).forEach(([key, value]) => res.setHeader(key, value));
        res.status = status;
        res.headersSent = true;
        return res;
      };
      res.end = body => {
        res.emit('close');
        resolve({
          status: res.status, headers: responseHeaders, body,
          json: responseHeaders['content-type']?.startsWith('application/json') && JSON.parse(body),
        });
      };
      server.emit('request', req, res);
    });
  }

  const authorizationQuery = {
    client_id: clientId, response_type: 'code', redirect_uri: callback, scope: 'files:read',
    resource, state: 'client-state', code_challenge: challenge, code_challenge_method: 'S256',
  };
  const begin = (overrides = {}) => request('/oauth/authorize?' + new URLSearchParams({ ...authorizationQuery, ...overrides }));
  async function approve(decision = 'allow', overrides, approver = ownerKey) {
    const consent = await begin(overrides);
    assert.equal(consent.status, 200);
    assert.match(consent.headers['content-security-policy'], /form-action 'self' https:\/\/chatgpt\.com/);
    assert.match(consent.headers['set-cookie'], /Secure; HttpOnly; SameSite=Lax/);
    const cookie = consent.headers['set-cookie'].split(';')[0];
    const csrf = /name="csrf" value="([^"]+)"/.exec(consent.body)[1];
    const form = { decision, owner_key: approver, csrf };
    const rejected = await request('/oauth/authorize', { method: 'POST', form, headers: { cookie, origin: 'https://elsewhere.test' } });
    assert.equal(rejected.status, 403);
    const completed = await request('/oauth/authorize', { method: 'POST', form, headers: { cookie, origin: issuer } });
    assert.equal(completed.status, 303);
    const target = new URL(completed.headers.location);
    assert.equal(target.origin + target.pathname, callback);
    assert.equal(target.searchParams.get('iss'), issuer);
    assert.equal(target.searchParams.get('state'), 'client-state');
    return target.searchParams;
  }
  const post = (url, form, authorization = basic) => request(url, {
    method: 'POST', form, headers: { authorization },
  });
  const exchange = (code, overrides = {}) => post('/oauth/token', {
    grant_type: 'authorization_code', code, redirect_uri: callback, resource, code_verifier: verifier, ...overrides,
  });
  const refresh = (token, overrides = {}) => post('/oauth/token', {
    grant_type: 'refresh_token', refresh_token: token, resource, ...overrides,
  });
  const rpc = (token, method = 'tools/list', params) => request('/mcp', {
    method: 'POST', headers: token ? { authorization: bearer(token) } : {},
    json: { jsonrpc: '2.0', id: 1, method, params },
  });

  try {
    await import('../src/server.js');
    assert.equal((await request('/api/v1/health')).status, 200);
    const unauthenticated = await rpc();
    assert.equal(unauthenticated.status, 401);
    assert.match(unauthenticated.headers['www-authenticate'], /oauth-protected-resource\/mcp/);
    assert.equal((await request('/.well-known/oauth-protected-resource/mcp')).json.resource, resource);
    const metadata = (await request('/.well-known/oauth-authorization-server')).json;
    assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
    assert.equal(metadata.authorization_response_iss_parameter_supported, true);
    assert.equal((await begin({ redirect_uri: 'https://elsewhere.test' })).status, 400);
    assert.equal(new URL((await begin({ code_challenge_method: 'plain' })).headers.location).searchParams.get('error'), 'invalid_request');
    assert.equal((await approve('deny')).get('error'), 'access_denied');
    const code = (await approve()).get('code');
    assert.equal((await exchange(code, { code_verifier: 'x'.repeat(64) })).json.error, 'invalid_grant');
    assert.equal((await exchange(code, { resource: 'https://elsewhere.test/mcp' })).json.error, 'invalid_target');
    assert.equal((await post('/oauth/token', { grant_type: 'authorization_code' }, 'Basic d3Jvbmc6d3Jvbmc=')).status, 401);
    const first = (await exchange(code)).json;
    assert.equal(first.expires_in, 300);
    assert.equal((await exchange(code)).json.error, 'invalid_grant');
    assert.equal((await rpc(first.refresh_token)).status, 401);
    assert.equal((await rpc(first.access_token, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    })).status, 200);
    const split = await request('/mcp', {method:'POST',splitBody:true,headers:{authorization:bearer(first.access_token)},
      json:{jsonrpc:'2.0',id:'split',method:'tools/call',params:{name:'read_file',arguments:{name:'example.txt'}}}});
    assert.equal(split.json.result.structuredContent.content,'hello');
    const overLimit = await request('/mcp', {method:'POST',
      headers:{authorization:bearer(first.access_token),'content-length':'409601'},
      json:{jsonrpc:'2.0',id:2,method:'ping'}});
    assert.equal(overLimit.status,413);
    const discovered = (await rpc(first.access_token)).json.result.tools;
    assert.deepEqual(discovered.map(tool => tool.name),
      ['list_files', 'read_file', 'cd', 'create_directory', 'create_file', 'update_file', 'edit_file',
        ...developmentTools.map(tool => tool.name), ...projectTools.map(tool=>tool.name), ...npmTools.map(tool=>tool.name),
        'manage_runtime']);
    assert.deepEqual(discovered.find(tool => tool.name === 'manage_runtime').securitySchemes[0].scopes,
      ['projects:read', 'apps:read', 'apps:run']);
    assert.deepEqual(discovered.find(tool => tool.name === 'npm_install').securitySchemes[0].scopes, ['npm:write']);
    assert.deepEqual(discovered.find(tool => tool.name === 'npm_list').securitySchemes[0].scopes, ['npm:read']);
    assert.deepEqual(discovered.find(tool => tool.name === 'run_command').securitySchemes[0].scopes, ['apps:run']);
    assert.deepEqual(discovered.find(tool => tool.name === 'list_apps').securitySchemes[0].scopes, ['apps:read']);
    assert.deepEqual(discovered.find(tool => tool.name === 'edit_file').securitySchemes[0].scopes, ['files:write']);
    const call = async (token, name, args) => (await rpc(token, 'tools/call', { name, arguments: args })).json.result;
    for (const tool of discovered) {
      const request = await rpc('invalid', 'tools/call', {name:tool.name,arguments:{}});
      assert.equal(request.status,401,tool.name);
      const required = tool.securitySchemes[0].scopes;
      if (required.length === 1 && required[0] !== 'files:read') {
        const result = await call(first.access_token,tool.name,{});
        assert.equal(result.structuredContent.error.code,'INSUFFICIENT_SCOPE',tool.name);
      }
    }
    const delegated = (await exchange((await approve('allow',{scope:'files:read projects:read'},'f'.repeat(64))).get('code'))).json;
    assert.deepEqual((await call(delegated.access_token,'list_projects',{})).structuredContent.projects,[]);
    assert.equal((await call(delegated.access_token,'read_file',{name:'example.txt'})).structuredContent.error.code,'FORBIDDEN');
    assert.equal((await call(first.access_token,'npm_install',{})).structuredContent.error.code,'INSUFFICIENT_SCOPE');
    assert.equal((await call(first.access_token, 'run_command', { command: 'node', args: ['--version'] })).isError, true);
    const devCode = (await approve('allow', { scope: 'apps:read apps:run' })).get('code');
    const dev = (await exchange(devCode)).json;
    assert.equal((await call(dev.access_token, 'list_files', {})).isError, true);
    assert.equal((await call(dev.access_token, 'run_command', { command: 'sh', args: [] })).structuredContent.error.code,
      'INVALID_ARGUMENTS');
    assert.equal((await call(dev.access_token, 'list_apps', {})).structuredContent.error.code, 'RUNNER_UNAVAILABLE');
    const terminal = (token, args) => call(token, 'workspace_terminal', args);
    assert.equal((await terminal(first.access_token, {command:'cat',path:'/example.txt'})).structuredContent.content,'hello');
    assert.deepEqual((await terminal(first.access_token, {command:'grep',path:'/example.txt',pattern:'ell'})).structuredContent.matches,
      [{line:1,text:'hello'}]);
    assert.equal((await terminal(first.access_token, {command:'grep',path:'/settings.json',pattern:'password'})).structuredContent.error.code,
      'RESTRICTED_CONTENT');
    assert.equal((await terminal(first.access_token, {command:'cat',path:'/.env.example'})).structuredContent.error.code,'INVALID_ARGUMENTS');
    assert.equal((await terminal(first.access_token, {command:'curl'})).structuredContent.error.code,'INSUFFICIENT_SCOPE');
    assert.equal((await terminal(dev.access_token, {command:'curl'})).structuredContent.error.code,'RUNNER_UNAVAILABLE');
    assert.equal((await terminal(dev.access_token, {command:'curl',url:'https://example.test'})).structuredContent.error.code,'INVALID_ARGUMENTS');
    assert.equal((await terminal(first.access_token, {command:'exec',program:'node'})).structuredContent.error.code,'INSUFFICIENT_SCOPE');
    assert.equal((await terminal(dev.access_token, {command:'exec',program:'node'})).structuredContent.error.code,'RUNNER_UNAVAILABLE');
    assert.equal((await terminal(dev.access_token, {command:'exec',program:'sh'})).structuredContent.error.code,'INVALID_ARGUMENTS');
    assert.equal((await terminal(dev.access_token, {command:'exec',program:'node',args:['-e','anything']})).structuredContent.error.code,'INVALID_ARGUMENTS');
    const runtime = (token, action, args) => call(token, 'manage_runtime', { action, ...args });
    const inspector = (await exchange((await approve('allow', { scope:'projects:read apps:read' })).get('code'))).json;
    assert.equal((await runtime(inspector.access_token, 'runner_health')).structuredContent.runner, 'unavailable');
    assert.equal((await runtime(inspector.access_token, 'list')).structuredContent.error.code, 'RUNNER_UNAVAILABLE');
    assert.equal((await runtime(inspector.access_token, 'kill', { port:2211 })).structuredContent.error.code,
      'INSUFFICIENT_SCOPE');
    assert.equal((await runtime(dev.access_token, 'kill', { port:2211 })).structuredContent.error.code,
      'RUNNER_UNAVAILABLE');
    assert.equal((await runtime(inspector.access_token, 'start', { script:'server.js' })).structuredContent.error.code,
      'INSUFFICIENT_SCOPE');
    assert.equal((await runtime(dev.access_token, 'start', { script:'server.js' })).structuredContent.error.code,
      'RUNNER_UNAVAILABLE');
    assert.equal((await runtime(dev.access_token, 'stop')).structuredContent.error.code, 'INVALID_ARGUMENTS');
    assert.equal((await runtime(dev.access_token, 'delete_project')).isError, true);
    const denied = await call(first.access_token, 'create_file', { name: 'new.txt', content: 'hello' });
    assert.equal(denied.isError, true);
    assert.match(denied._meta['mcp/www_authenticate'][0], /files:write.*insufficient_scope/);
    assert.equal((await refresh(first.refresh_token, { scope: 'files:read files:write' })).json.error, 'invalid_scope');

    const writeCode = (await approve('allow', { scope: 'files:write files:read' })).get('code');
    const writer = (await exchange(writeCode)).json;
    assert.equal(writer.scope, 'files:read files:write');
    const write = (name, args) => call(writer.access_token, name, args);
    assert.equal((await write('create_directory', { path: '/notes' })).structuredContent.directory, '/notes');
    for (const [path, directory, expected] of [
      ['/', '/notes', '/'], ['.', '/notes', '/notes'], ['..', '/notes', '/'], ['..', '/', '/'], ['notes', '/', '/notes'],
    ]) assert.equal((await write('cd', { path, directory })).structuredContent.directory, expected);
    assert.deepEqual((await write('list_files', {})).structuredContent.directories, ['notes']);
    const args = { name: 'draft.txt', directory: '/notes' };
    const created = await write('create_file', { ...args, content: 'before' });
    assert.equal((await write('create_file', { ...args, content: 'duplicate' })).isError, true);
    const edited = await write('edit_file', { ...args, oldText: 'before', newText: 'after', revision: created.structuredContent.revision });
    assert.equal((await write('update_file', { ...args, content: 'stale', revision: created.structuredContent.revision })).isError, true);
    assert.equal((await write('update_file', { ...args, content: 'final', revision: edited.structuredContent.revision })).isError, undefined);
    assert.equal((await write('read_file', { name: '/notes/draft.txt' })).structuredContent.content, 'final');
    assert.equal((await write('create_file', { name: '../.env', content: 'blocked' })).isError, true);
    const narrowed = (await refresh(writer.refresh_token, { scope: 'files:read' })).json;
    assert.equal(narrowed.scope, 'files:read');
    assert.equal((await call(narrowed.access_token, 'create_file', { name: 'blocked.txt', content: 'x' })).isError, true);
    assert.equal((await rpc(first.access_token, 'tools/call', {
      name: 'read_file', arguments: { name: 'example.txt' },
    })).json.result.structuredContent.content, 'hello');
    assert.equal((await rpc(first.access_token, 'tools/call', {
      name: 'read_file', arguments: { name: '.oauth.sqlite' },
    })).json.result.isError, true);

    current += 300_000;
    assert.equal((await rpc(first.access_token)).status, 401);
    const second = (await refresh(first.refresh_token)).json;
    assert.notEqual(second.refresh_token, first.refresh_token);
    assert.equal((await rpc(second.access_token)).status, 200);
    assert.equal((await refresh(first.refresh_token)).json.error, 'invalid_grant');
    assert.equal((await rpc(second.access_token)).status, 401);

    const thirdCode = (await approve()).get('code');
    const third = (await request('/oauth/token', { method: 'POST', form: {
      grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret,
      code: thirdCode, redirect_uri: callback, code_verifier: verifier, resource,
    } })).json;
    assert.equal((await post('/oauth/revoke', { token: third.refresh_token })).status, 200);
    assert.equal((await rpc(third.access_token)).status, 401);
    assert.equal((await refresh(third.refresh_token)).json.error, 'invalid_grant');

    const legacy = await request('/auth/refresh', { method: 'POST', headers: { authorization: bearer(legacyRefresh) } });
    assert.equal(legacy.status, 200);
    assert.equal((await rpc(legacy.json.access_token)).status, 200);
    assert.equal((await call(legacy.json.access_token, 'list_apps', {})).isError, true);
    assert.equal((await call(legacy.json.access_token, 'run_command', { command: 'node', args: ['--version'] })).isError, true);
    assert.equal((await call(legacy.json.access_token, 'create_file', { name: 'legacy.txt', content: 'blocked' })).isError, true);

    const expiringCode = (await approve()).get('code');
    current += 120_000;
    assert.equal((await exchange(expiringCode)).json.error, 'invalid_grant');
    const longLived = (await exchange((await approve()).get('code'))).json;
    current += longLived.refresh_expires_in * 1000;
    assert.equal((await refresh(longLived.refresh_token)).json.error, 'invalid_grant');


  } finally {
    server?.emit('close');
    Server.prototype.listen = originalListen;
    Date.now = originalNow;
    rmSync(root + '-projects', {recursive:true,force:true});
    rmSync(root + '-state', { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('OAuth grants persist across store reopen and credential rotation invalidates them', async () => {
  const { openOAuthStore } = await import('../src/oauth-store.js');
  const root = mkdtempSync(join(tmpdir(), 'auto-what-grants-'));
  const filename = join(root, 'grants.sqlite');
  let store;
  try {
    store = openOAuthStore(filename, 'generation-one');
    const first = store.create(1000);
    store.close();
    store = openOAuthStore(filename, 'generation-one');
    assert.equal(Boolean(store.authenticate(first.access_token, 1001)), true);
    const next = store.refresh(first.refresh_token, 1301);
    assert.ok(next.access_token);
    store.close();
    store = openOAuthStore(filename, 'generation-two');
    assert.equal(Boolean(store.authenticate(next.access_token, 1302)), false);
    assert.equal(store.refresh(next.refresh_token, 1302), undefined);
  } finally {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
