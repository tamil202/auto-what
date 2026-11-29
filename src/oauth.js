import { createHash, randomBytes } from 'node:crypto';
import { digest, equal, isSecret } from './auth.js';
import { sendJson } from './mcp.js';
import { openOAuthStore } from './oauth-store.js';

const readScope = 'files:read';
const writeScope = 'files:write';
const baseScopes = [readScope, writeScope, 'apps:read', 'apps:run', 'projects:read', 'projects:write', 'npm:read', 'npm:write', 'npm:script', 'npm:cancel'];

function parseScope(raw, supportedScopes) {
  const values = new Set(raw.split(' '));
  if ([...values].some(value => !supportedScopes.includes(value))) return undefined;
  return supportedScopes.filter(value => values.has(value)).join(' ');
}
const maxBody = 8192;
const cookieName = '__Host-auto-what-flow';
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const accessPattern = /^mcp2a_[a-f0-9]{64}$/;
const refreshPattern = /^mcp2r_[a-f0-9]{64}$/;

const escapeHtml = text => text.replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const pkce = value => createHash('sha256').update(value, 'ascii').digest('base64url');
const random = () => randomBytes(32).toString('hex');

async function readForm(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return;
  if (Number(request.headers['content-length']) > maxBody) return;
  const body = Buffer.alloc(maxBody);
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (size + chunk.length > maxBody) return;
    chunk.copy(body, size);
    size += chunk.length;
  }
  return uniqueParams(new URLSearchParams(body.toString('utf8', 0, size)));
}

function uniqueParams(params) {
  const result = Object.create(null);
  for (const [name, value] of params) {
    if (Object.hasOwn(result, name)) return undefined;
    result[name] = value;
  }
  return result;
}

function html(response, status, contents, formTargets = "'self'") {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; form-action ${formTargets}; frame-ancestors 'none'; base-uri 'none'`,
    'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  }).end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Auto What authorization</title>
    <h1>Auto What authorization</h1>${contents}</html>`);
}

function browserCookie(response, value, maxAge) {
  response.setHeader('Set-Cookie', `${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
}

function parseRedirect(raw) {
  const url = new URL(raw);
  if (url.hash || url.username || url.password ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('OAuth redirect must be HTTPS or HTTP loopback');
  }
  return raw;
}

export function createOAuth({
  issuer, clientId, clientSecret, ownerKey, redirectUri, inspectorRedirectUri,
  filename, users = {}, clients = [], whatsappEnabled = false, now = () => Math.floor(Date.now() / 1000),
}) {
  const supportedScopes = whatsappEnabled ? [...baseScopes,'whatsapp:read','whatsapp:draft'] : baseScopes;
  const publicUrl = new URL(issuer);
  if (publicUrl.protocol !== 'https:' || issuer !== publicUrl.origin ||
      !/^[A-Za-z0-9._~-]{8,128}$/.test(clientId ?? '') ||
      !isSecret(clientSecret) || !isSecret(ownerKey) || clientSecret === ownerKey) {
    throw new Error('Invalid OAuth issuer or client credentials');
  }
  const redirects = new Set([parseRedirect(redirectUri)]);
  if (inspectorRedirectUri) {
    const inspector = new URL(inspectorRedirectUri);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(inspector.hostname)) {
      throw new Error('The optional Inspector callback must be loopback');
    }
    redirects.add(parseRedirect(inspectorRedirectUri));
  }
  const registrations = new Map([[clientId, {id:clientId, fingerprint:'', secretHash:digest(clientSecret), redirects}]]);
  for (const client of clients) {
    const publicClient = client?.tokenEndpointAuthMethod === 'none';
    if (!client || !/^[A-Za-z0-9._~-]{8,128}$/.test(client.id ?? '') || registrations.has(client.id) ||
        (publicClient ? client.secret !== undefined : !isSecret(client.secret) || client.secret === ownerKey ||
          [...registrations.values()].some(item=>item.secretHash === digest(client.secret))) ||
        (client.tokenEndpointAuthMethod !== undefined && !publicClient) ||
        !Array.isArray(client.redirects) || !client.redirects.length || client.redirects.length > 8) {
      throw new Error('Invalid additional OAuth client registration');
    }
    const allowed = new Set(client.redirects.map(parseRedirect));
    registrations.set(client.id, {id:client.id, redirects:allowed, secretHash:publicClient ? null : digest(client.secret),
      fingerprint:digest(JSON.stringify([client.id,client.secret,[...allowed].sort()]))});
  }
  const publicClients = [...registrations.values()].some(client=>client.secretHash === null);
  const fingerprints = new Set([...registrations.values()].map(client=>client.fingerprint));
  const resource = `${issuer}/mcp`;
  const metadataPath = '/.well-known/oauth-protected-resource/mcp';
  const authorizationPath = '/oauth/authorize';
  const tokenPath = '/oauth/token';
  const revocationPath = '/oauth/revoke';
  const grants = openOAuthStore(filename, digest(JSON.stringify([
    issuer, clientId, clientSecret, ownerKey, [...redirects],
  ])));
  const owners = new Map([['owner', digest(ownerKey)], ...Object.entries(users)]);
  const grantSubject = subject => subject === 'owner' ? subject : subject + ':' + owners.get(subject);
  function activeSubject(saved) {
    if (typeof saved !== 'string') return;
    const subject = saved.split(':',1)[0];
    return owners.has(subject) && grantSubject(subject) === saved ? subject : undefined;
  }
  function identify(key) {
    const hashed = digest(key ?? '');
    for (const [subject, expected] of owners) if (equal(hashed, expected)) return subject;
  }
  const browserFlows = new Map();
  const codes = new Map();
  let failureCount = 0;
  let failureWindow = 0;

  const metadata = {
    issuer,
    authorization_endpoint: issuer + authorizationPath,
    token_endpoint: issuer + tokenPath,
    revocation_endpoint: issuer + revocationPath,
    authorization_response_iss_parameter_supported: true,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic','client_secret_post',...(publicClients ? ['none'] : [])],
    revocation_endpoint_auth_methods_supported: ['client_secret_basic','client_secret_post',...(publicClients ? ['none'] : [])],
    scopes_supported: supportedScopes,
  };
  const resourceMetadata = {
    resource, authorization_servers: [issuer], scopes_supported: supportedScopes,
    bearer_methods_supported: ['header'],
  };

  function redirect(response, flow, params) {
    const target = new URL(flow.redirect);
    target.searchParams.set('iss', issuer);
    if (flow.state !== undefined) target.searchParams.set('state', flow.state);
    for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
    response.writeHead(303, { Location: target.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end();
  }

  function clientAuthenticated(header, form) {
    let id = form.client_id;
    let secret = form.client_secret;
    if (header !== undefined) {
      const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header);
      if (!match || secret !== undefined) return;
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      if (separator < 0) return;
      const parse = text => new URLSearchParams('v=' + text).get('v');
      const basicId = parse(decoded.slice(0, separator));
      if (id !== undefined && id !== basicId) return;
      id = basicId;
      secret = parse(decoded.slice(separator + 1));
    }
    const registration = registrations.get(id);
    if (registration?.secretHash === null) return header === undefined && secret === undefined ? registration : undefined;
    if (registration && equal(digest(secret ?? ''), registration.secretHash)) return registration;
  }

  function prune(map, current) {
    for (const [id, item] of map) if (item.expires <= current) map.delete(id);
  }

  function beginAuthorization(response, url) {
    const form = uniqueParams(url.searchParams);
    const registration = registrations.get(form?.client_id);
    if (!registration?.redirects.has(form.redirect_uri)) {
      return html(response, 400, '<p>Invalid OAuth client or callback.</p>');
    }
    const flow = { redirect: form.redirect_uri, state: form.state, client:registration.fingerprint };
    if (form.response_type !== 'code') return redirect(response, flow, { error: 'unsupported_response_type' });
    if (form.resource !== resource) return redirect(response, flow, { error: 'invalid_target' });
    const scope = parseScope(form.scope ?? readScope,supportedScopes);
    if (!scope) return redirect(response, flow, { error: 'invalid_scope' });
    if (form.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(form.code_challenge ?? '') ||
        form.state?.length > 1024 || (form.response_mode && form.response_mode !== 'query')) {
      return redirect(response, flow, { error: 'invalid_request' });
    }

    const current = now();
    prune(browserFlows, current);
    if (browserFlows.size >= 256) return html(response, 503, '<p>Authorization is busy. Try again shortly.</p>');
    const id = random();
    const csrf = random();
    browserFlows.set(digest(id), { ...flow, csrf, scope, challenge: form.code_challenge, expires: current + 300 });
    browserCookie(response, id, 300);
    const granted = scope.split(' ');
    const permissions = [
      ...(granted.includes('whatsapp:read') ? ['read the optional WhatsApp inbox'] : []),
      ...(granted.includes('whatsapp:draft') ? ['queue WhatsApp drafts for review'] : []),
      ...(granted.includes(readScope) ? ['list and read files'] : []),
      ...(granted.includes(writeScope) ? ['create directories and create, edit, and update files'] : []),
      ...(granted.includes('apps:read') ? ['inspect applications, ports, and logs'] : []),
      ...(granted.includes('projects:read') ? ['inspect authorized projects and activity'] : []),
      ...(granted.includes('npm:read') ? ['inspect runtime and dependency information'] : []),
      ...(granted.includes('npm:write') ? ['manage project dependencies with browser approval'] : []),
      ...(granted.includes('npm:script') ? ['run explicitly approved npm scripts'] : []),
      ...(granted.includes('npm:cancel') ? ['cancel your npm jobs'] : []),
      ...(granted.includes('projects:write') ? ['manage authorized projects and recovery points'] : []),
      ...(granted.includes('apps:run') ? ['execute workspace code and manage application processes'] : []),
    ];
    return html(response, 200, `<p>Allow ${escapeHtml(registration.id)} to ${permissions.join(' and ')} in the workspace.</p>
      <form method="post" action="${authorizationPath}">
        <input type="hidden" name="csrf" value="${csrf}">
        <label>Account approval key <input type="password" name="owner_key" autocomplete="off" maxlength="64"></label>
        <button name="decision" value="allow">Allow</button>
        <button name="decision" value="deny">Deny</button>
      </form>`, "'self' " + new URL(flow.redirect).origin);
  }

  async function completeAuthorization(request, response) {
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== issuer) return html(response, 403, '<p>Invalid origin.</p>');
    const form = await readForm(request);
    const cookie = request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(cookieName + '='));
    const id = cookie?.slice(cookieName.length + 1);
    const key = isSecret(id) ? digest(id) : '';
    const flow = browserFlows.get(key);
    const current = now();
    if (!flow || flow.expires <= current || !form || form.csrf !== flow.csrf || !['allow', 'deny'].includes(form.decision)) {
      return html(response, 400, '<p>Authorization session expired or invalid. Start again from your MCP client.</p>');
    }
    browserFlows.delete(key);
    browserCookie(response, '', 0);
    if (form.decision === 'deny') return redirect(response, flow, { error: 'access_denied' });
    if (current >= failureWindow) {
      failureCount = 0;
      failureWindow = current + 60;
    }
    const subject = identify(form.owner_key);
    if (!subject) {
      if (++failureCount > 10) return html(response, 429, '<p>Too many failed attempts. Try again shortly.</p>');
      return redirect(response, flow, { error: 'access_denied' });
    }

    if (subject !== 'owner' && flow.scope.split(' ').some(scope=>scope.startsWith('whatsapp:'))) {
      return redirect(response,flow,{error:'access_denied'});
    }
    prune(codes, current);
    if (codes.size >= 64) return redirect(response, flow, { error: 'temporarily_unavailable' });
    const code = random();
    codes.set(digest(code), { redirect: flow.redirect, challenge: flow.challenge, scope: flow.scope, subject, client:flow.client, expires: current + 120 });
    return redirect(response, flow, { code });
  }

  async function tokenRequest(request, response, revoke) {
    const form = await readForm(request);
    if (!form) return sendJson(response, 400, { error: 'invalid_request' });
    const client = clientAuthenticated(request.headers.authorization, form);
    if (!client) {
      if (request.headers.authorization !== undefined) response.setHeader('WWW-Authenticate', 'Basic realm="auto-what-oauth"');
      return sendJson(response, 401, { error: 'invalid_client' });
    }

    if (revoke) {
      if (!form.token) return sendJson(response, 400, { error: 'invalid_request' });
      if (accessPattern.test(form.token) || refreshPattern.test(form.token)) grants.revoke(form.token, client.fingerprint);
      return sendJson(response, 200, {});
    }
    // A refresh request without an explicit resource can only renew this server's
    // existing grant. An explicit resource must always match.
    if ((form.grant_type === 'authorization_code' || form.resource !== undefined) && form.resource !== resource) {
      return sendJson(response, 400, { error: 'invalid_target' });
    }
    const requestedScope = form.scope === undefined ? undefined : parseScope(form.scope,supportedScopes);
    if (form.scope !== undefined && !requestedScope) return sendJson(response, 400, { error: 'invalid_scope' });
    const current = now();
    let tokens;
    if (form.grant_type === 'authorization_code') {
      const codeHash = isSecret(form.code) ? digest(form.code) : '';
      const grant = codes.get(codeHash);
      if (grant && grant.client === client.fingerprint && grant.expires > current && grant.redirect === form.redirect_uri &&
          verifierPattern.test(form.code_verifier ?? '') &&
          equal(pkce(form.code_verifier), grant.challenge)) {
        if (requestedScope !== undefined && requestedScope !== grant.scope) {
          return sendJson(response, 400, { error: 'invalid_scope' });
        }
        tokens = grants.create(current, grant.scope, grantSubject(grant.subject), grant.client);
        if (!tokens) return sendJson(response, 503, { error: 'temporarily_unavailable' });
        codes.delete(codeHash);
      }
    } else if (form.grant_type === 'refresh_token') {
      if (refreshPattern.test(form.refresh_token ?? '')) tokens = grants.refresh(form.refresh_token, current, requestedScope, activeSubject, client.fingerprint);
    } else {
      return sendJson(response, 400, { error: 'unsupported_grant_type' });
    }
    if (!tokens || tokens.error) return sendJson(response, 400, { error: tokens?.error ?? 'invalid_grant' });
    response.setHeader('Pragma', 'no-cache');
    return sendJson(response, 200, tokens);
  }

  const routes = new Map([
    [metadataPath, ['GET']],
    ['/.well-known/oauth-protected-resource', ['GET']],
    ['/.well-known/oauth-authorization-server', ['GET']],
    [authorizationPath, ['GET', 'POST']],
    [tokenPath, ['POST']],
    [revocationPath, ['POST']],
  ]);

  return {
    hasRoute: path => routes.has(path),
    challenge: (scope = readScope) => `Bearer resource_metadata="${issuer + metadataPath}", scope="${scope}"`,
    identify,
    authenticate(header) {
      const token = /^Bearer (mcp2a_[a-f0-9]{64})$/i.exec(header ?? '')?.[1];
      const grant = token && grants.authenticate(token, now());
      const subject = grant && activeSubject(grant.subject);
      if (subject && fingerprints.has(grant.client)) return {subject, scopes:grant.scopes};
    },
    async handle(request, response, path) {
      response.setHeader('Connection', 'close');
      const allowed = routes.get(path);
      if (!allowed.includes(request.method)) {
        response.setHeader('Allow', allowed.join(', '));
        return sendJson(response, 405, { error: 'invalid_request' });
      }
      if (path === '/.well-known/oauth-authorization-server') return sendJson(response, 200, metadata);
      if (path.startsWith('/.well-known/')) return sendJson(response, 200, resourceMetadata);
      if (path === authorizationPath) {
        if (request.method === 'GET') return beginAuthorization(response, new URL(issuer + request.url));
        return completeAuthorization(request, response);
      }
      return tokenRequest(request, response, path === revocationPath);
    },
    close: grants.close,
  };
}
