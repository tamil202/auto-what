import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inspectNpmCache } from './npm-cache.js';

const limit = 12 * 1024 * 1024;
const validName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const validVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/;
const algorithms = { sha256: 32, sha384: 48, sha512: 64 };

export function artifact(input) {
  if (!input || typeof input !== 'object' || !validName.test(input.name ?? '') ||
      !validVersion.test(input.version ?? '') || typeof input.integrity !== 'string') throw new Error('Invalid locked artifact');
  const [algorithm, base64, extra] = input.integrity.split('-');
  if (!Object.hasOwn(algorithms, algorithm) || extra !== undefined || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64 ?? '')) {
    throw new Error('Expected a SHA-256 or stronger integrity digest');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length !== algorithms[algorithm] || bytes.toString('base64') !== base64) throw new Error('Invalid integrity digest');
  const url = new URL(input.url);
  const leaf = input.name.split('/').at(-1);
  if (url.origin !== 'https://registry.npmjs.org' || url.href !== input.url ||
      url.pathname !== `/${input.name}/-/${leaf}-${input.version}.tgz` || url.search || url.hash ||
      url.username || url.password) throw new Error('Artifact must be a canonical public npm tarball');
  return { name:input.name, version:input.version, integrity:input.integrity, url:url.href, algorithm, hex:bytes.toString('hex') };
}

export function matchingLock(manifest, lock) {
  const metadata=lock?.packages?.[''];
  if (!metadata) return false;
  return ['dependencies','devDependencies','optionalDependencies','peerDependencies'].every(field=>{
    const declared=Object.entries(manifest[field]??{}).sort(([a],[b])=>a.localeCompare(b));
    const recorded=Object.entries(metadata[field]??{}).sort(([a],[b])=>a.localeCompare(b));
    return JSON.stringify(declared)===JSON.stringify(recorded);
  });
}

export function lockArtifacts(lock) {
  return Object.entries(lock.packages).filter(([key])=>key).map(([key,value])=>({
    name:value.name ?? key.split('node_modules/').at(-1), version:value.version, integrity:value.integrity, url:value.resolved,
  }));
}

function targetPath(root, item) {
  return join(root,'content-v2',item.algorithm,item.hex.slice(0,2),item.hex.slice(2,4),item.hex.slice(4));
}

function hasArtifact(root, item) {
  const path=targetPath(root,item);
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if (!stat?.isFile() || stat.nlink!==1 || stat.size>limit) return false;
  return createHash(item.algorithm).update(readFileSync(path)).digest('hex')===item.hex;
}

export function cacheReport(root, lock) {
  let health;
  try { health=inspectNpmCache(root); } catch { return { state:'unavailable', missing:[], unsupported:[] }; }
  if (!lock) return {state:'lock_required',...health,missing:[],unsupported:[]};
  const missing=[],unsupported=[];
  const entries=lockArtifacts(lock);
  if (entries.length>256) return {state:'lock_too_large',...health,missing,unsupported};
  for (const entry of entries) {
    try {
      if (!hasArtifact(root,artifact(entry))) missing.push(entry);
    } catch { unsupported.push({
      name:validName.test(entry.name??'')?entry.name:'unknown',
      version:validVersion.test(entry.version??'')?entry.version:null,
    }); }
  }
  return {state:unsupported.length?'unsupported':missing.length?'incomplete':'ready',...health,missing,unsupported};
}

async function download(item, fetcher, signal, maxBytes) {
  let response;
  for (let attempt=0;attempt<2;attempt++) {
    try {
      response=await fetcher(item.url,{redirect:'error',signal,headers:{accept:'application/octet-stream'}});
      if (response.ok) break;
      await response.body?.cancel();
      if (response.status<500 || attempt===1) throw new Error('Registry rejected the tarball');
    } catch (error) {
      if (attempt===1 || signal.aborted || !(error instanceof TypeError)) throw error;
    }
  }
  if (!response?.ok || !response.body) throw new Error('Registry response unavailable');
  let size=0;
  const chunks=[];
  for await (const chunk of response.body) {
    size+=chunk.length;
    if (size>maxBytes) throw new Error('Cache capacity exceeded');
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks,size);
  if (bytes[0]!==0x1f || bytes[1]!==0x8b ||
      createHash(item.algorithm).update(bytes).digest('hex')!==item.hex) throw new Error('Tarball integrity verification failed');
  return bytes;
}

export async function provisionArtifacts(root, input, fetcher=fetch) {
  if (!Array.isArray(input) || input.length>256) throw new Error('Invalid artifact batch');
  const items=input.map(artifact);
  const initial=inspectNpmCache(root);
  const deadline=AbortSignal.timeout(18000);
  let budget=limit-initial.bytes;
  let fetched=0;
  const pending=[];
  const unique=new Set();
  for (const item of items) {
    if (unique.has(item.integrity) || hasArtifact(root,item)) continue;
    unique.add(item.integrity);
    const bytes=await download(item,fetcher,deadline,budget);
    budget-=bytes.length;
    pending.push({item,bytes});
  }
  // Publish only after every requested download passed its integrity check.
  for (const {item,bytes} of pending) {
    const output=targetPath(root,item);
    mkdirSync(dirname(output),{recursive:true,mode:0o755});
    const temporary=output+'.'+randomUUID()+'.tmp';
    try {
      writeFileSync(temporary,bytes,{flag:'wx',mode:0o644});
      renameSync(temporary,output);
      fetched++;
    } finally { rmSync(temporary,{force:true}); }
  }
  return { ok:true, fetched };
}
