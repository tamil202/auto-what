import { createServer } from 'node:http';
import { lstatSync, unlinkSync } from 'node:fs';
import { provisionArtifacts } from './dependency-cache.js';

const socket='/ipc/dependencies/provision.sock';
const current=lstatSync(socket,{throwIfNoEntry:false});
if (current?.isSocket()) unlinkSync(socket);
else if (current) throw new Error('Invalid broker socket path');
let active=false;
const server=createServer({requestTimeout:5000,headersTimeout:3000},async(req,res)=>{
  const reply=(status,data)=>res.writeHead(status,{'Content-Type':'application/json',Connection:'close'}).end(JSON.stringify(data));
  if (req.method!=='POST'||req.url!=='/provision') return reply(404,{ok:false,code:'INVALID_ENDPOINT'});
  if (active) return reply(429,{ok:false,code:'PROVISION_BUSY'});
  active=true;
  try {
    let size=0;
    const chunks=[];
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
      size+=chunk.length;
      if (size>128*1024) return reply(413,{ok:false,code:'PROVISION_LIMIT'});
      chunks.push(chunk);
    }
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return reply(200,await provisionArtifacts('/cache/_cacache',input));
  } catch (error) {
    const dns=['EAI_AGAIN','ENOTFOUND'].includes(error.cause?.code);
    const code=dns?'REGISTRY_DNS_FAILED':error.name==='TimeoutError'?'PROVISION_TIMEOUT':
      (error.message??'').includes('capacity')?'CACHE_CAPACITY_EXCEEDED':'ARTIFACT_PROVISION_FAILED';
    if (!res.destroyed) reply(422,{ok:false,code});
  } finally { active=false; }
});
server.maxConnections=8;
process.umask(0o022);
server.listen(socket);
