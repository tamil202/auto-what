import { digest } from './auth.js';
import { FileError } from './files.js';

const modernVersion = '2026-07-28';
const serverInfo = {name:'auto-what-files',version:'0.1.0'};
const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

function errorResponse(response, status, id, code, message, data) {
  sendJson(response, status, { jsonrpc: '2.0', id, error: { code, message, ...(data && {data}) } });
}

export function createMcpHandler(authenticate, tools, oauthChallenge, {
  bearerEnabled = false, maxRequestBytes = 400 * 1024, timeoutMs = 30000,
} = {}) {
  const pending = new Map();
  const toolScope = tool => tool.requiredScope ?? (tool.annotations.readOnlyHint ? 'files:read' : 'files:write');
  const available = oauthChallenge ? tools.list : tools.list.filter(tool => !tool.actionTools && (toolScope(tool) === 'files:read' || (bearerEnabled && ['files:write','whatsapp:read','whatsapp:draft'].includes(toolScope(tool)))));
  const scopes = new Map(available.filter(tool => !tool.actionTools).map(tool => [tool.name, toolScope(tool)]));
  const actions = new Map(available.filter(tool => tool.actionTools).map(tool => [tool.name, tool.actionTools]));
  const scopeSelectors = new Map(available.filter(tool => tool.scopeForArguments).map(tool => [tool.name, tool.scopeForArguments]));
  const toolList = available.map(({ requiredScope, actionTools, scopeForArguments, additionalScopes = [], ...tool }) => {
    if (!oauthChallenge) return tool;
    const requiredScopes = actionTools ? [...new Set([...actionTools.values()].map(name => scopes.get(name)))] : [requiredScope ?? toolScope(tool), ...additionalScopes];
    const securitySchemes = [{ type: 'oauth2', scopes: requiredScopes }];
    return { ...tool, securitySchemes, _meta: { ...tool._meta, securitySchemes } };
  });
  return async function handleMcp(request, response, reportToolFailure = () => {}) {
    response.setHeader('Connection', 'close');
    if (request.headers.origin !== undefined) {
      return errorResponse(response, 403, null, -32000, 'Origin is not permitted');
    }
    const authorization = request.headers.authorization;
    const apiKey = request.headers['x-api-key'];
    if (authorization !== undefined && apiKey !== undefined) {
      return errorResponse(response,400,null,-32600,'Supply only one credential');
    }
    const credential = authorization ?? (/^awbt_[a-f0-9]{64}$/.test(apiKey ?? '') ? 'Bearer '+apiKey : undefined);
    const identity = authenticate(credential);
    if (!identity) {
      const challenge = oauthChallenge?.() ?? 'Bearer realm="auto-what"';
      response.setHeader('WWW-Authenticate', request.headers.authorization && oauthChallenge
        ? `${challenge}, error="invalid_token"`
        : challenge);
      return errorResponse(response, 401, null, -32000, 'Unauthorized');
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return errorResponse(response, 405, null, -32000, 'Use POST');
    }
    const version = request.headers['mcp-protocol-version'];
    if (request.headers.accept !== undefined && !request.headers.accept.split(',').some(value => {
      const [media,...parameters] = value.trim().toLowerCase().split(';');
      return ['application/json','application/*','*/*'].includes(media.trim()) &&
        !parameters.some(parameter => /^q\s*=\s*0(?:\.0*)?$/i.test(parameter.trim()));
    })) {
      return errorResponse(response, 406, null, -32000, 'Accept application/json');
    }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return errorResponse(response, 415, null, -32000, 'Send application/json');
    }

    const declaredLength = request.headers['content-length'];
    const contentLength = Number(declaredLength ?? maxRequestBytes);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      return errorResponse(response, 400, null, -32600, 'Invalid Content-Length');
    }
    if (contentLength > maxRequestBytes) {
      return errorResponse(response, 413, null, -32000, 'Request body too large');
    }

    let size = 0;
    let body = Buffer.alloc(0);
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      if (size + chunk.length > contentLength) {
        return errorResponse(response, 413, null, -32000, 'Request body too large');
      }
      const nextSize = size + chunk.length;
      if (nextSize > body.length) {
        const next = Buffer.allocUnsafe(Math.min(contentLength, Math.max(nextSize, body.length * 2)));
        body.copy(next, 0, 0, size);
        body = next;
      }
      chunk.copy(body, size);
      size = nextSize;
    }

    let message;
    try {
      message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(0,size)));
    } catch {
      return errorResponse(response, 400, null, -32700, 'Invalid JSON');
    }
    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (Object.hasOwn(message, 'id') &&
          typeof message.id !== 'string' && !Number.isSafeInteger(message.id))) {
      return errorResponse(response, 400, null, -32600, 'Invalid request');
    }
    const { id, method, params } = message;
    const envelopeVersion = params?._meta?.['io.modelcontextprotocol/protocolVersion'];
    const modern = version === modernVersion || envelopeVersion === modernVersion || method === 'server/discover';
    if (version !== undefined && ![modernVersion,...versions].includes(version)) {
      return errorResponse(response,400,id ?? null,-32022,'Unsupported MCP protocol version',
        {requested:version,supported:[modernVersion,...versions]});
    }
    if (modern) {
      const requiredName = method === 'tools/call' || method === 'prompts/get' || method === 'resources/read';
      const expectedName = method === 'resources/read' ? params?.uri : params?.name;
      const name = request.headers['mcp-name'];
      const base64 = typeof name === 'string' && /^=\?base64\?([A-Za-z0-9+/]+={0,2})\?=$/.exec(name)?.[1];
      const decoded = base64 ? Buffer.from(base64,'base64').toString('utf8') : name;
      if (version !== modernVersion || envelopeVersion !== version || request.headers['mcp-method'] !== method ||
          (requiredName && (typeof name !== 'string' || decoded !== expectedName))) {
        return errorResponse(response,400,id ?? null,-32020,'MCP headers do not match the request');
      }
      if (!isObject(params._meta['io.modelcontextprotocol/clientCapabilities'])) {
        return errorResponse(response,400,id ?? null,-32602,'Missing client capabilities metadata');
      }
    }

    if (id === undefined) {
      if (method === 'notifications/cancelled') {
        const requestId = params?.requestId;
        if (typeof requestId !== 'string' && !Number.isSafeInteger(requestId)) {
          return errorResponse(response,400,null,-32602,'Invalid cancellation parameters');
        }
        const calls = pending.get(JSON.stringify([digest(credential),requestId]));
        if (calls?.size === 1) calls.values().next().value.abort();
      }
      if (!method.startsWith('notifications/')) {
        return errorResponse(response, 400, null, -32600, 'A request ID is required');
      }
      response.writeHead(202, { 'Cache-Control': 'no-store' }).end();
      return;
    }

    let result;
    switch (method) {
      case 'server/discover':
        result = {supportedVersions:[modernVersion,...versions],capabilities:{tools:{}}};
        break;
      case 'initialize':
        if (modern) return errorResponse(response,404,id,-32601,'Method not found');
        if (!isObject(params) || typeof params.protocolVersion !== 'string' ||
            !isObject(params.capabilities) || !isObject(params.clientInfo) ||
            typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') {
          return errorResponse(response, 200, id, -32602, 'Invalid initialize parameters');
        }
        result = {
          protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
          capabilities: { tools: {} },
          serverInfo,
        };
        break;
      case 'ping':
        if (modern) return errorResponse(response,404,id,-32601,'Method not found');
        result = {};
        break;
      case 'tools/list':
        result = { tools: toolList };
        break;
      case 'tools/call': {
        const actor = identity.subject;
        if (!isObject(params) || typeof params.name !== 'string' ||
            (params.arguments !== undefined && !isObject(params.arguments))) {
          tools.auditDenied?.(actor, undefined, undefined, 'INVALID_ARGUMENTS');
          return errorResponse(response, 200, id, -32602, 'Invalid tool call');
        }
        let {name, arguments:args} = params;
        if (actions.has(name)) {
          const target = isObject(args) && actions.get(name).get(args.action);
          if (!target) {
            tools.auditDenied?.(actor, name, args, 'INVALID_ARGUMENTS');
            result = { isError: true, content: [{ type: 'text', text: 'Invalid runtime action' }] };
            break;
          }
          const {action, ...targetArgs} = args;
          name = target;
          args = targetArgs;
        }
        const scope = scopeSelectors.get(name)?.(args) ?? scopes.get(name);
        if (!scope) {
          tools.auditDenied?.(actor, params.name, params.arguments, 'UNKNOWN_TOOL');
          result = { isError: true, content: [{ type: 'text', text: 'Invalid tool or arguments' }] };
          break;
        }
        if (!identity.scopes.includes(scope)) {
          tools.auditDenied?.(actor, name, args, 'INSUFFICIENT_SCOPE');
          const message = 'This tool requires ' + scope;
          result = {
            isError: true,
            content: [{ type: 'text', text: message }],
            ...(tools.auditDenied && { structuredContent: { ok:false, summary:message, projectId:null,
              result:null, error:{code:'INSUFFICIENT_SCOPE',message}, nextAction:'Authorize the required scope.' } }),
            ...(oauthChallenge && {_meta: { 'mcp/www_authenticate': [
              `${oauthChallenge(scope)}, error="insufficient_scope", error_description="${message}"`,
            ] }}),
          };
          break;
        }
        const key = JSON.stringify([digest(credential),id]);
        const controller = new AbortController();
        const inflight = pending.get(key) ?? new Set();
        pending.set(key,inflight);
        inflight.add(controller);
        const timer = setTimeout(() => {
          if (!response.headersSent && !response.destroyed) errorResponse(response,504,id,-32000,'Tool response deadline exceeded');
          controller.abort();
        },timeoutMs);
        const disconnect = () => controller.abort();
        response.once('close',disconnect);
        controller.signal.addEventListener('abort',() => {
          if (!response.headersSent && !response.destroyed) errorResponse(response,200,id,-32000,'Request cancelled');
        },{once:true});
        try {
          const output = await tools.call(name, args, actor);
          if (controller.signal.aborted) return;
          if (output.ok === false) reportToolFailure(name, output.error?.code);
          result = {
            ...(output.ok === false && { isError: true }),
            structuredContent: output,
            content: [{ type: 'text', text: JSON.stringify(output) }],
          };
        } catch (error) {
          if (controller.signal.aborted) return;
          reportToolFailure(name, error instanceof FileError ? 'WORKSPACE_ERROR' : 'OPERATION_FAILED');
          const text = error instanceof FileError ? error.message : 'Workspace operation failed';
          result = { isError: true, content: [{ type: 'text', text }] };
        } finally {
          clearTimeout(timer);
          response.off('close',disconnect);
          inflight.delete(controller);
          if (!inflight.size) pending.delete(key);
        }
        break;
      }
      default:
        return errorResponse(response, modern ? 404 : 200, id, -32601, 'Method not found');
    }
    if (modern) result = {...result,_meta:{...result._meta,'io.modelcontextprotocol/serverInfo':serverInfo}};
    sendJson(response, 200, { jsonrpc: '2.0', id, result });
  };
}
