import { createServer } from 'node:http';
import { once } from 'node:events';
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { digest, equal, isSecret } from '../../src/auth.js';
import { createController } from './controller.mjs';

const require = createRequire(import.meta.url);
const key = process.env.WA_OPERATOR_KEY;
const socket = process.env.WA_SOCKET;
const state = process.env.WA_STATE;
const port = Number(process.env.WA_PORT ?? 32111);
if (process.env.WA_EXPERIMENTAL_ACK !== '1') throw new Error('WhatsApp worker is experimental. Set WA_EXPERIMENTAL_ACK=1 for testing.');
if (!isSecret(key) || !socket?.startsWith('/') || !state?.startsWith('/') ||
    !Number.isInteger(port) || port<1024 || port>65535) throw new Error('Configure WA_OPERATOR_KEY, absolute WA_SOCKET and WA_STATE, and a valid WA_PORT');
process.umask(0o077);
mkdirSync(state,{recursive:true,mode:0o700});
const info = lstatSync(state);
if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('WA_STATE must be private and owned by the worker user');
const data = resolve(process.env.MCP_DATA || process.env.MCP_WORKSPACE_HOST || './data');
const lexical = relative(data,resolve(state));
if (lexical !== '..' && !lexical.startsWith('..'+sep)) throw new Error('WA_STATE must be outside MCP_DATA');
try {
  const inside = relative(realpathSync(data),realpathSync(state));
  if (inside !== '..' && !inside.startsWith('..'+sep)) throw new Error('WA_STATE must be outside MCP_DATA');
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const socketDir = lstatSync(dirname(socket));
if (!socketDir.isDirectory() || socketDir.uid !== process.getuid() || (socketDir.mode & 0o022)) throw new Error('WA_SOCKET directory must be worker-owned and protected from writes');
const ui = readFileSync(new URL('./index.html',import.meta.url));
const hash = digest(key);
const controller = createController({
  retainInbox:process.env.WA_RETAIN_INBOX === '1',
  createClient() {
    const {Client,LocalAuth} = require('whatsapp-web.js');
    return new Client({
      authStrategy:new LocalAuth({clientId:'operator',dataPath:state}),
      authTimeoutMs:45000,
      puppeteer:{headless:true,pipe:true,timeout:45000,protocolTimeout:45000,
        ...(process.env.WA_CHROMIUM && {executablePath:process.env.WA_CHROMIUM})},
    });
  },
  encodeQr:raw=>require('qrcode').toDataURL(raw),
});
const send = (res,status,data)=>{
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','connection':'close'});
  res.end(JSON.stringify(data));
};
async function body(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return;
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > 8192) return;
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size))); }
  catch { return undefined; }
}
const options = {maxHeaderSize:4096,headersTimeout:5000,requestTimeout:8000,connectionsCheckingInterval:1000};
const ipc = createServer(options, async(req,res)=>{
  try {
    if (req.method !== 'POST' || req.url !== '/tools') return send(res,404,{error:'Not found'});
    const data = await body(req);
    send(res,200,controller.tool(data?.name,data?.args));
  } catch { if (!res.destroyed) send(res,500,{error:'Worker request failed'}); }
});
ipc.maxConnections = 8;
const operator = createServer(options,async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    const host = req.headers.host;
    if (!['127.0.0.1:'+port,'localhost:'+port].includes(host) ||
        (req.headers.origin && req.headers.origin !== 'http://'+host)) return send(res,403,{error:'Origin or host denied'});
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
      return res.end(ui);
    }
    const provided = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!provided || !equal(digest(provided),hash)) return send(res,401,{error:'Enter the operator key'});
    if (req.method === 'GET' && req.url === '/api/session') return send(res,200,controller.read());
    if (req.method === 'GET' && req.url === '/api/drafts') return send(res,200,{drafts:controller.pending()});
    if (req.method === 'POST' && req.url === '/api/connect') {
      controller.connect();
      return send(res,202,{status:controller.read().status});
    }
    if (req.method === 'POST' && req.url === '/api/logout') return send(res,200,await controller.logout());
    if (req.method === 'POST' && ['/api/send','/api/decision'].includes(req.url)) {
      const data = await body(req);
      if (!data || (req.url === '/api/decision' && typeof data.approved !== 'boolean')) return send(res,400,{error:'Invalid request'});
      const result = req.url === '/api/send' ? await controller.send(data.phone,data.message) :
        await controller.decide(data.id,data.approved);
      console.log(JSON.stringify({event:req.url === '/api/send' ? 'operator_send' : 'draft_decision',
        outcome:result.ok ? 'accepted' : result.error.code}));
      return send(res,result.ok ? 200 : 409,result);
    }
    return send(res,404,{error:'Not found'});
  } catch { if (!res.destroyed) send(res,500,{error:'Worker request failed'}); }
});
operator.maxConnections = 8;
ipc.listen(socket);
await once(ipc,'listening');
chmodSync(socket,0o660);
try {
  operator.listen(port,'127.0.0.1');
  await once(operator,'listening');
} catch (error) {
  ipc.close();
  throw error;
}
console.log('WhatsApp operator UI listening on loopback');
const cleanup = setInterval(controller.prune,60000);
cleanup.unref();
let shuttingDown = false;
async function close() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(cleanup);
  operator.close();
  ipc.close();
  const force = setTimeout(()=>{operator.closeAllConnections();ipc.closeAllConnections();process.exitCode=1;},7000);
  force.unref();
  await controller.close();
  clearTimeout(force);
  try { if (lstatSync(socket).isSocket()) unlinkSync(socket); } catch {}
}
for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>void close());
