import { EventEmitter, once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { openBearerStore } from './bearer.js';
import { readConfig } from './config.js';
import { fileTools } from './files.js';
import { createMcpHandler } from './mcp.js';
import { privateState } from './private-state.js';

const config = readConfig();
const credential = 'Bearer ' + (process.env.AUTOWHAT_STDIO_TOKEN ?? '');
if (!config.bearerEnabled || config.projectRoot) throw new Error('Local stdio needs Bearer authentication and a standalone workspace');
process.umask(0o077);
mkdirSync(config.root,{recursive:true,mode:0o700});
const store = openBearerStore(join(privateState(config.root,config.state),'.bearer.sqlite'));
const handler = createMcpHandler(header=>{
  const token = store.identity(header);
  if (token) return {subject:'legacy',scopes:token.scopes};
},fileTools(config.root,{maxBytes:config.maxFileBytes}),undefined,{
  bearerEnabled:true,maxRequestBytes:config.maxBodyBytes,timeoutMs:config.requestTimeout,
});

async function dispatch(line) {
  const request = Readable.from([line]);
  request.method = 'POST';
  request.headers = {authorization:credential,'content-type':'application/json',accept:'application/json','content-length':String(line.length)};
  const response = Object.assign(new EventEmitter(),{
    setHeader() {},
    writeHead(status) {this.statusCode = status; this.headersSent = true; return this;},
    end(output) {this.output = output; this.emit('close');},
  });
  await handler(request,response);
  if (response.output && !process.stdout.write(response.output+'\n')) await once(process.stdout,'drain');
}

try {
  if (!store.identity(credential)) throw new Error('Set AUTOWHAT_STDIO_TOKEN to an active token');
  let parts = [], size = 0, oversized = false;
  for await (const chunk of process.stdin) {
    let start = 0;
    while (start < chunk.length) {
      const boundary = chunk.indexOf(10,start);
      const linePart = chunk.subarray(start,boundary === -1 ? chunk.length : boundary);
      size += linePart.length;
      if (size > config.maxBodyBytes) {oversized = true; parts = [];}
      if (!oversized && linePart.length) parts.push(linePart);
      if (boundary === -1) break;
      if (oversized) {
        const response = JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32600,message:'Message too large'}});
        if (!process.stdout.write(response+'\n')) await once(process.stdout,'drain');
      } else if (size) await dispatch(Buffer.concat(parts,size));
      parts = [];
      size = 0;
      oversized = false;
      start = boundary + 1;
    }
  }
} finally {store.close();}
