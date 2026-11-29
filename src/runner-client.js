import { request } from 'node:http';
import { validNpmCall } from './npm-tools.js';
import { developmentTools, validDevelopmentCall } from './dev-tools.js';

function error(code, message) {
  return { ok: false, error: { code, message } };
}

export function runnerClient(socketPath) {
  function send(body, path = body === undefined ? '/resources' : '/tools') {
      const payload = body !== undefined;
      return new Promise(resolve => {
        const req = request({
          socketPath, path, method:payload ? 'POST' : 'GET', agent:false,
          headers:payload ? { 'Content-Type':'application/json','Content-Length':Buffer.byteLength(body) } : {},
        }, response => {
          let size = 0;
          const chunks = [];
          response.on('data', chunk => {
            size += chunk.length;
            if (size > 512 * 1024) {
              resolve(error('RESPONSE_LIMIT', 'The runner response exceeded its size limit'));
              req.destroy();
            } else chunks.push(chunk);
          });
          response.once('error', () => resolve(error('RUNNER_UNAVAILABLE', 'The runner did not return a complete response')));
          response.once('end', () => {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (typeof data?.ok !== 'boolean') throw new Error();
              resolve(data);
            } catch {
              resolve(error('INVALID_RUNNER_RESPONSE', 'The runner returned an invalid response'));
            }
          });
        });
        const timeout = setTimeout(() => {
          resolve(error('RUNNER_TIMEOUT', 'The runner did not respond in time'));
          req.destroy();
        }, payload ? 24000 : 2000);
        timeout.unref();
        req.once('close', () => clearTimeout(timeout));
        req.once('error', () => resolve(error('RUNNER_UNAVAILABLE', 'The isolated execution service is unavailable')));
        req.end(body);
      });
  }

  return {
    list: developmentTools,
    resources: () => send(),
    previewStatus: () => send(undefined, '/preview-status'),
    call(name, args = {}) {
      if (!validDevelopmentCall(name, args) && !validNpmCall(name,args)) return error('INVALID_ARGUMENTS', 'Invalid development tool arguments');
      return send(JSON.stringify({ name, arguments: args }));
    },
  };
}
