import { cacheReport, matchingLock } from './dependency-cache.js';
import { digest } from './auth.js';
import { directorySafe, npmMutations, npmRegistry, parsePackageFiles } from './npm-tools.js';
import { registryTool } from './npm-registry.js';

const failure=(code,message)=>({ok:false,error:{code,message}});
const canonicalDirectory = path => '/' + path.split('/').filter(Boolean).join('/');
const terminal=new Set(['completed','failed','cancelled','timed_out','conflict']);

export function readNpmPolicy(raw) {
  const data=JSON.parse(raw||'{}');
  if (!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).length>65) throw new Error('Invalid MCP_NPM_POLICIES');
  for (const [id, policy] of Object.entries(data)) {
    if (!/^(default|p-[a-f0-9]{16})$/.test(id)||!policy||typeof policy!=='object'||Array.isArray(policy)||
        Object.keys(policy).some(key=>!['operations','scripts','directories'].includes(key))||
        (policy.directories!==undefined && (!Array.isArray(policy.directories)||policy.directories.length>64||
          policy.directories.some(path=>!directorySafe(path)||canonicalDirectory(path)!==path)))||
        (policy.operations!==undefined && (!Array.isArray(policy.operations)||policy.operations.some(name=>!npmMutations.has(name))))||
        (policy.scripts!==undefined && (!policy.scripts||typeof policy.scripts!=='object'||Array.isArray(policy.scripts)||
          Object.entries(policy.scripts).some(([name,hash])=>!/^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$/.test(name)||! /^[a-f0-9]{64}$/.test(hash))))) {
      throw new Error('Invalid MCP_NPM_POLICIES');
    }
  }
  return data;
}

export function createNpmOperations({
  policies,registryEnabled,store,locks,runner,exportSource,checkpoint,sanitize, dependencyCache, provision, mayCommit = () => true, pollMs=750, lookup=registryTool,
}) {
  const jobs=new Map();
  let closed=false;
  const timers=new Set();
  const nameChangesSource = name => name !== 'npm_ci';
  const names=['package.json','package-lock.json'];
  const location=(directory,name)=>directory.replace(/\/$/,'')+'/'+name;
  function load(files,directory,name,optional=false) {
    const path=location(directory,name);
    try { return files.call('read_file',{name:path}); } catch (error) {
      if (optional && error.message==='File not found') return undefined;
      throw error;
    }
  }

  function packageSet(files,directory,allowMissingLock) {
    if (load(files,directory,'npm-shrinkwrap.json',true)) throw new Error('npm shrinkwrap is unsupported');
    const manifest=load(files,directory,names[0]);
    const lock=load(files,directory,names[1],allowMissingLock);
    return { current:[manifest,lock], ...parsePackageFiles(manifest.content,lock?.content) };
  }

  function saveChanges(job,artifacts) {
    if (!artifacts || names.some(name=>typeof artifacts[name]!=='string')) throw new Error('Incomplete npm result');
    parsePackageFiles(artifacts[names[0]],artifacts[names[1]]);
    const next=names.map(name=>artifacts[name]);
    const checked=packageSet(job.files,job.directory,true).current;
    if (checked.some((file,index)=>file?.revision!==job.original[index]?.revision)) {
      return failure('SOURCE_CHANGED','Package files changed while npm was running. Start again.');
    }
    const willChange=next.map((text,index)=>text!==checked[index]?.content);
    if (!willChange.some(Boolean)) return {modifiedPaths:[]};
    const snapshotId=checkpoint(job.projectId,job.files,'Before '+job.name);
    const changed=[];
    try {
      for (const [index,text] of next.entries()) {
        if (!willChange[index]) continue;
        const name=location(job.directory,names[index]);
        const result=checked[index]
          ? job.files.call('update_file',{name,content:text,revision:checked[index].revision})
          : job.files.call('create_file',{name,content:text});
        changed.push({index,name,revision:result.revision});
      }
    } catch {
      let recovered=true;
      for (const item of changed.reverse()) {
        try {
          const original=checked[item.index];
          if (original) job.files.call('update_file',{name:item.name,content:original.content,revision:item.revision});
          else job.files.remove(item.name,item.revision);
        } catch { recovered=false; }
      }
      return { ...failure('WRITEBACK_FAILED','Could not persist npm changes. Use the recovery snapshot if needed.'),
        snapshotId,modifiedPaths:recovered?[]:changed.map(item=>item.name) };
    }
    return {snapshotId,modifiedPaths:changed.map(item=>item.name)};
  }

  function finish(job,result) {
    const {artifacts,...publicResult}=sanitize(result);
    job.result={...job.result,...publicResult,startedAt:job.startedAt,finishedAt:Date.now()};
    if (result.status==='completed'&&!job.cancelled&&npmMutations.has(job.name)&&nameChangesSource(job.name)) {
      try {
        const saved=mayCommit(job.projectId,job.actor) ? saveChanges(job,artifacts)
          : failure('PERMISSION_CHANGED','The project role no longer permits npm writeback.');
        job.result={...job.result,...saved};
        if (saved.ok===false) job.result.status='conflict';
      } catch {
        job.result={...job.result,...failure('WRITEBACK_FAILED','npm output failed validation and was discarded.'),status:'failed'};
      }
    }
    if (job.cancelled && result.status==='completed') {
      job.result={...job.result,...failure('CANCELLED','The result was discarded.'),status:'cancelled'};
    }
    const status=job.result.status;
    const ok=status==='completed'&&job.result.ok!==false;
    job.result.ok=ok;
    if (!ok&&!job.result.error) job.result.error={code:status.toUpperCase(),message:'The npm job did not complete. Review its bounded output.'};
    store.finish(job.auditId,ok?'succeeded':'failed',job.result.modifiedPaths??[],job.approved?'used':'none',ok?null:job.result.error.code);
    locks.delete(job.projectId);
  }

  function poll(job) {
    const timer=setTimeout(async()=>{
      timers.delete(timer);
      if (closed) return;
      let result;
      try { result=await job.runner.call('get_npm_job',{jobId:job.id}); }
      catch { result=failure('RUNNER_UNAVAILABLE','The runner stopped responding.'); }
      if (closed) return;
      if (!result.ok) {
        job.failures=(job.failures??0)+1;
        if (job.failures<4) return poll(job);
        return finish(job,{...result,status:'failed'});
      }
      job.failures=0;
      if (terminal.has(result.status)) return finish(job,result);
      const {artifacts,...visible}=sanitize(result);
      job.result=visible;
      return poll(job);
    },pollMs);
    timers.add(timer);
    timer.unref();
  }

  return {
    approvalBinding(files,args) {
      const source=packageSet(files,args.directory??'/',true);
      return { ...args, packageRevisions:source.current.map(file=>file?.revision??null) };
    },
    allowed(project,name,args,files) {
      const policy=policies[project];
      if (name!=='get_npm_job' && name!=='cancel_npm_job' && policy?.directories &&
          !policy.directories.includes(canonicalDirectory(args.directory??'/'))) {
        return failure('NPM_DIRECTORY_NOT_ALLOWED','This directory is not enabled by the project npm policy.');
      }
      if (npmMutations.has(name)&&!policy?.operations?.includes(name)) {
        return failure('NPM_NOT_ALLOWED','This npm operation is disabled by the project policy.');
      }
      if (name==='npm_run_script') {
        const actual=packageSet(files,args.directory??'/',true).manifest.scripts?.[args.script];
        const expected=policy?.scripts && Object.hasOwn(policy.scripts,args.script) ? policy.scripts[args.script] : undefined;
        if (typeof actual!=='string'||digest(actual)!==expected) {
          return failure('SCRIPT_NOT_APPROVED','The script and its exact contents must be allowlisted for this project.');
        }
      }
    },
    async call(project,name,args,actor,files,approved) {
      if (name==='get_npm_job'||name==='cancel_npm_job') {
        const job=jobs.get(args.jobId);
        if (!job||job.projectId!==project||job.actor!==actor) return failure('JOB_NOT_FOUND','No npm job matches that project and account.');
        if (name==='cancel_npm_job'&&!terminal.has(job.result.status)) {
          job.cancelled=true;
          job.result={...job.result,status:'cancelling'};
          await job.runner.call(name,{jobId:job.id});
        }
        return job.result;
      }
      const directory=args.directory??'/';
      // Validate and bind the directory before sending it to the runner or examining package files.
      files.call('cd',{path:directory});
      let input;
      if (!['runtime_check','npm_info'].includes(name)) {
        try { input=packageSet(files,directory,true); } catch {
          return failure('INVALID_PACKAGE_FILES','Use safe public-registry package metadata and a valid lockfile.');
        }
      }
      if (npmRegistry.has(name)) {
        if (!registryEnabled) return failure('REGISTRY_DISABLED','This deployment has public npm registry lookups disabled.');
        try { return await lookup(name,args,input); }
        catch { return failure('REGISTRY_ERROR','Registry lookup failed, exceeded its limits, or requires a lockfile.'); }
      }
      if (locks.has(project)) return failure('PROJECT_BUSY','The project already has an execution operation.');
      const client=runner(project);
      if (!client) return failure('RUNNER_NOT_PROVISIONED','Provision this project runner before running npm.');
      locks.add(project);
      try {
        if (dependencyCache && input?.lock && (name==='npm_ci' || (name==='npm_install' && !args.packages?.length))) {
          let check=cacheReport(dependencyCache,input.lock);
          if (check.state==='incomplete' && approved && provision) {
            if (!matchingLock(input.manifest,input.lock)) {
              locks.delete(project);
              return failure('LOCKFILE_STALE','Declared dependency ranges differ from the lockfile. Review and regenerate it before provisioning.');
            }
            const outcome=await provision(check.missing);
            if (!outcome.ok) {
              locks.delete(project);
              return {...failure(outcome.code??'PROVISION_FAILED','Approved npm downloads failed. Check registry reachability, integrity, and cache capacity.'),
                missing:check.missing, retryStatus:'failed'};
            }
            const current=packageSet(files,directory,true).current;
            if (current.some((file,index)=>file?.revision!==input.current[index]?.revision)) {
              locks.delete(project);
              return failure('SOURCE_CHANGED','Package files changed during provisioning. Obtain fresh approval.');
            }
            check=cacheReport(dependencyCache,input.lock);
          }
          if (check.state==='incomplete') {
            locks.delete(project);
            return {...failure('DEPENDENCIES_MISSING','Locked packages are missing from the offline cache.'),
              missing:check.missing, retryStatus:'not_started',
              nextAction:'Run dependency_cache_status, then seed the cache or enable the operator-controlled provisioner.'};
          }
        }
        exportSource(project,files);
        const started=await client.call(name,args);
        if (!started.ok) {locks.delete(project);return started;}
        const auditId=store.note(actor,project,name+'_job');
        const job={id:started.jobId,actor,projectId:project,name,runner:client,files,
          directory,original:input?.current,approved,auditId,startedAt:Date.now(),result:started};
        jobs.set(job.id,job);
        if (jobs.size>128) {
          const expired=[...jobs].find(([,item])=>terminal.has(item.result.status));
          if (expired) jobs.delete(expired[0]);
        }
        poll(job);
        return started;
      } catch (error) {
        locks.delete(project);
        throw error;
      }
    },
    close() {closed=true;for(const timer of timers) clearTimeout(timer);timers.clear();},
  };
}
