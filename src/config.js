import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { digest, isSecret } from './auth.js';
import { defaultFileBytes } from './files.js';
import { readNpmPolicy } from './npm-project.js';

function secret(env, name) {
  const filename = env[name + '_FILE'];
  if (!filename) return env[name] || undefined;
  if (env[name]) throw new Error('Configure only one source for ' + name);
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 128 || (stat.mode & 0o077) !== 0) throw new Error('Invalid private secret file for ' + name);
    const buffer = Buffer.alloc(129);
    const length = readSync(fd, buffer);
    if (length > 128) throw new Error('Invalid private secret file for ' + name);
    return buffer.toString('utf8', 0, length).trimEnd();
  } finally { closeSync(fd); }
}

function integer(env, name, fallback, min, max) {
  const value = env[name] === undefined ? fallback : /^\d+$/.test(env[name]) ? Number(env[name]) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid ' + name);
  return value;
}

function flag(env, name) {
  if (env[name] && !['0','1'].includes(env[name])) throw new Error('Invalid ' + name);
  return env[name] === '1';
}

function json(env, name, fallback) {
  if (!env[name]) return fallback;
  if (env[name].length > 16384) throw new Error('Invalid ' + name);
  try { return JSON.parse(env[name]); } catch { throw new Error('Invalid ' + name); }
}

export function readConfig(env = process.env) {
  const signingSecret = secret(env, 'MCP_SIGNING_KEY');
  const initialRefresh = secret(env, 'MCP_INITIAL_REFRESH_TOKEN');
  const oauth = {
    issuer: env.MCP_OAUTH_ISSUER || undefined,
    clientId: env.MCP_OAUTH_CLIENT_ID || undefined,
    clientSecret: secret(env, 'MCP_OAUTH_CLIENT_SECRET'),
    ownerKey: secret(env, 'MCP_OAUTH_OWNER_KEY'),
    redirectUri: env.MCP_OAUTH_REDIRECT_URI || undefined,
    inspectorRedirectUri: env.MCP_OAUTH_INSPECTOR_REDIRECT_URI || undefined,
  };
  const authMode = env.MCP_AUTH_MODE || 'auto';
  if (!['auto','bearer','oauth','both'].includes(authMode)) throw new Error('Invalid MCP_AUTH_MODE');
  const explicitBearer = flag(env, 'MCP_ENABLE_BEARER');
  const oauthEnabled = authMode === 'auto' ? Object.values(oauth).some(Boolean) : authMode !== 'bearer';
  const legacyEnabled = authMode === 'auto' && (signingSecret !== undefined || initialRefresh !== undefined);
  const bearerEnabled = authMode === 'auto' ? explicitBearer : authMode !== 'oauth';
  if (oauthEnabled && (!oauth.issuer || !oauth.clientId || !oauth.clientSecret || !oauth.ownerKey || !oauth.redirectUri)) {
    throw new Error('Configure the OAuth issuer, client credentials, owner key and redirect URI');
  }
  const whatsappSocket = env.MCP_WHATSAPP_SOCKET || undefined;
  if (whatsappSocket && (!whatsappSocket.startsWith('/') || whatsappSocket.length > 100 ||
      (!bearerEnabled && !oauthEnabled))) throw new Error('Invalid MCP_WHATSAPP_SOCKET');
  const state = env.MCP_STATE || undefined;
  const runnerSocket = env.MCP_RUNNER_SOCKET || undefined;
  if (runnerSocket && runnerSocket === whatsappSocket) throw new Error('Runner and WhatsApp sockets must be separate');
  const projectRoot = env.MCP_PROJECTS_ROOT || undefined;
  const users = json(env, 'MCP_PROJECT_USERS', {});
  const clients = json(env, 'MCP_OAUTH_CLIENTS', []);
  if (!oauthEnabled && !legacyEnabled && !bearerEnabled) throw new Error('Configure OAuth or explicitly enable an authenticated token mode');
  if (legacyEnabled && (!isSecret(signingSecret) || !isSecret(initialRefresh) || signingSecret === initialRefresh)) {
    throw new Error('Legacy authentication requires distinct hexadecimal keys');
  }
  if ((bearerEnabled || projectRoot || runnerSocket || env.NODE_ENV === 'production') && !state) throw new Error('Configure a private MCP_STATE directory');
  if ((projectRoot || runnerSocket) && !oauthEnabled) throw new Error('Project and runner features require OAuth');
  if (!users || typeof users !== 'object' || Array.isArray(users) || Object.keys(users).length > 32 ||
      Object.entries(users).some(([name, hash]) => !/^[a-z][a-z0-9-]{1,39}$/.test(name) ||
        ['owner','legacy','anonymous'].includes(name) || !isSecret(hash))) throw new Error('Invalid MCP_PROJECT_USERS');
  const hashes = Object.values(users);
  if (new Set(hashes).size !== hashes.length || hashes.includes(digest(oauth.ownerKey ?? ''))) {
    throw new Error('Each OAuth account requires an independent approval key');
  }
  if (!Array.isArray(clients) || clients.length > 16 || (clients.length && !oauthEnabled)) throw new Error('Invalid MCP_OAUTH_CLIENTS');
  const publicOrigin = env.MCP_PUBLIC_ORIGIN || undefined;
  if (publicOrigin) {
    const parsed = URL.parse(publicOrigin);
    if (parsed?.protocol !== 'https:' || parsed.origin !== publicOrigin ||
        (oauth.issuer && oauth.issuer !== publicOrigin)) throw new Error('Invalid MCP_PUBLIC_ORIGIN');
  }
  const logLevel = env.LOG_LEVEL || 'info';
  if (!['silent','error','info'].includes(logLevel)) throw new Error('Invalid LOG_LEVEL');
  return {
    host:env.HOST || '127.0.0.1', port:integer(env,'PORT',2122,1,65535),
    publicOrigin, root:env.MCP_DATA || env.MCP_WORKSPACE_HOST || './data', state, oauthEnabled, legacyEnabled, bearerEnabled,
    oauth:{...oauth, users, clients}, whatsappSocket, signingSecret, initialRefresh, runnerSocket, projectRoot,
    dependencyCache:env.MCP_DEPENDENCY_CACHE || undefined,
    dependencyAutofetch:flag(env,'MCP_DEPENDENCY_AUTOFETCH'),
    npmRegistryEnabled:flag(env,'MCP_NPM_REGISTRY_LOOKUPS'),
    npmPolicies:readNpmPolicy(env.MCP_NPM_POLICIES),
    maxFileBytes:integer(env,'MCP_MAX_FILE_BYTES',defaultFileBytes,1024,defaultFileBytes),
    maxBodyBytes:integer(env,'MCP_MAX_REQUEST_BYTES',409600,65536,1048576),
    maxConcurrent:integer(env,'MCP_MAX_CONCURRENT',8,1,32),
    requestTimeout:integer(env,'MCP_REQUEST_TIMEOUT_MS',30000,1000,120000),
    rateLimit:integer(env,'MCP_RATE_LIMIT',120,10,10000),
    logLevel,
  };
}
