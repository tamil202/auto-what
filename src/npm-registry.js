import { validPackage } from './npm-tools.js';

const hostname='https://registry.npmjs.org';
async function request(path,body,fetcher,signal) {
  const response=await fetcher(hostname+path,{
    redirect:'error',signal,
    headers:body?{'content-type':'application/json',accept:'application/json'}:{accept:'application/vnd.npm.install-v1+json'},
    ...(body&&{method:'POST',body:JSON.stringify(body)}),
  });
  if (!response.ok || !response.body) throw new Error('Registry request failed');
  const chunks=[];
  let size=0;
  for await (const chunk of response.body) {
    size+=chunk.length;
    if (size>512*1024) throw new Error('Registry response exceeds the limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function lockedDependencies(lock) {
  const result=Object.create(null);
  for (const [path,entry] of Object.entries(lock.packages)) {
    if (!path) continue;
    const name=entry.name ?? path.split('node_modules/').at(-1);
    if (!validPackage(name)) throw new Error('Invalid dependency name');
    const versions=result[name]??=[];
    if (!versions.includes(entry.version)) versions.push(entry.version);
  }
  if (Object.keys(result).length>100) throw new Error('Registry audit is limited to 100 unique packages');
  return result;
}
export async function registryTool(name,args,files,fetcher=fetch) {
  const signal=AbortSignal.timeout(8000);
  if (name==='npm_info') {
    const data=await request('/'+encodeURIComponent(args.package),undefined,fetcher,signal);
    const latest=data['dist-tags']?.latest;
    return {package:args.package,latest:typeof latest==='string'?latest:null,
      license:typeof data.versions?.[latest]?.license==='string'?data.versions[latest].license.slice(0,80):null};
  }
  if (!files?.lock) throw new Error('A lockfile is required for dependency checks');
  if (name==='npm_outdated') {
    const names=Object.keys({ ...files.manifest.dependencies, ...files.manifest.devDependencies, ...files.manifest.optionalDependencies });
    if (names.length>12) throw new Error('Outdated checks are limited to 12 direct dependencies');
    const versions=[];
    for (const name of names) {
      const registry=await request('/'+encodeURIComponent(name),undefined,fetcher,signal);
      const locked=files.lock.packages['node_modules/'+name]?.version??null;
      const latest=registry['dist-tags']?.latest??null;
      versions.push({package:name,locked,latest,differsFromLatest:!!locked&&!!latest&&locked!==latest});
    }
    return {packages:versions};
  }
  const dependencies=lockedDependencies(files.lock);
  const advisories=Object.keys(dependencies).length
    ? await request('/-/npm/v1/security/advisories/bulk',dependencies,fetcher,signal) : {};
  if (!advisories||typeof advisories!=='object'||Array.isArray(advisories)) throw new Error('Invalid registry advisories');
  const findings=[];
  for (const [name,versions] of Object.entries(dependencies)) {
    for (const item of Array.isArray(advisories[name])?advisories[name].slice(0,20):[]) {
      findings.push({package:name,versions,severity:String(item.severity??'unknown').slice(0,20),
        title:String(item.title??'').slice(0,180),affected:String(item.vulnerable_versions??'').slice(0,100)});
    }
  }
  return {findings:findings.slice(0,100),truncated:findings.length>100,source:'npm bulk advisories'};
}
