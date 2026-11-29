import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createProjectPlatform } from '../src/projects.js';

test('Project isolation, roles, browser approvals, sanitized execution, recovery and audit', async () => {
  const base = mkdtempSync(join(tmpdir(),'aw-projects-'));
  const root = join(base,'legacy'), state = join(base,'private'), projectRoot = join(base,'projects');
  const runnerRoot = join(base,'ipc');
  mkdirSync(root);
  mkdirSync(state);
  const issuer = 'https://mcp.example.test';
  const calls = [];
  const npmPolicies={};
  const jobId=randomUUID();
  let npmStatus='completed';
  let originalLock;
  let resultingManifest;
  let resultingLock;
  const platform = createProjectPlatform({ root,state,projectRoot,issuer,runnerRoot,subjects:new Set(['alice']),
    npmPolicies,
    identify:key => key==='owner-key' ? 'owner' : key==='alice-key' ? 'alice' : undefined,
    makeRunner:socket => ({
      async resources() { return {ok:true,memoryBytes:1024}; },
      async previewStatus() { return {ok:true,statusCode:204}; },
      async call(name,args) {
        const id = socket.split('/').at(-2);
        if (name === 'run_command' && args.command === 'npm') {
          assert.deepEqual(args.args,['--version']);
          return {ok:true,stdout:'11.0.0\n',stderr:'private runner diagnostics'};
        }
        calls.push({id,name});
        if (name==='npm_install'||name==='npm_update') return {ok:true,jobId,status:'running'};
        if (name==='cancel_npm_job') { npmStatus='cancelled'; return {ok:true,jobId,status:'cancelling'}; }
        if (name==='get_npm_job') return {ok:true,jobId,status:npmStatus,exitCode:0,
          ...(npmStatus==='completed'&&{artifacts:{'package.json':resultingManifest,'package-lock.json':resultingLock}})};
        if (name === 'run_command') {
          const exported = join(projectRoot,'.exports',id);
          assert.equal(readFileSync(join(exported,'main.js'),'utf8'),'new');
          assert.equal(existsSync(join(exported,'.env')),false);
          assert.equal(existsSync(join(exported,'server.key')),false);
          assert.equal(existsSync(join(exported,'innocent.txt')),false);
          return {ok:true,stdout:'MCP_SIGNING_KEY='+'e'.repeat(64)};
        }
        return {ok:true,apps:[]};
      },
    }),
  });
  const call = (name,args,actor='owner') => platform.call(name,args,actor);
  async function browser(url, method, headers, form) {
    const path = new URL(url).pathname;
    const req = Readable.from(form ? [Buffer.from(new URLSearchParams(form).toString())] : []);
    Object.assign(req,{method,headers});
    let output;
    const response = {
      headers:{}, setHeader(key,value) { this.headers[key.toLowerCase()]=value; },
      writeHead(status) { this.status=status; return this; }, end(body) { output=body; },
    };
    await platform.approvalRoute(req,response,path);
    return {status:response.status,cookie:response.headers['set-cookie']?.split(';')[0],
      nonce:/name="nonce" value="([^"]+)"/.exec(output)?.[1]};
  }
  async function approve(pending,key='owner-key') {
    assert.equal(pending.error.code,'APPROVAL_REQUIRED');
    const url = pending.result.approvalUrl;
    const page = await browser(url,'GET',{});
    assert.equal(page.status,200);
    return browser(url,'POST',{cookie:page.cookie,origin:issuer,'content-type':'application/x-www-form-urlencoded'},
      {nonce:page.nonce,key});
  }
  async function approved(name,args,actor='owner') {
    const pending = await call(name,args,actor);
    assert.equal((await approve(pending,actor+'-key')).status,200);
    return call(name,{...args,approvalId:pending.result.approvalId},actor);
  }
  try {
    assert.equal(platform.list.length,57);
    const first = (await call('create_project',{name:'First'})).projectId;
    const second = (await call('create_project',{name:'Second'})).projectId;
    assert.notEqual(first,second);
    assert.equal((await call('create_project',{name:'Denied'},'alice')).error.code,'FORBIDDEN');
    const path = {projectId:first,name:'main.js'};
    const original = await call('create_file',{...path,content:'original'});
    assert.equal(original.ok,true);
    assert.equal((await call('read_file',{...path,projectId:second})).ok,false);
    assert.equal((await call('read_file',path,'alice')).error.code,'FORBIDDEN');
    assert.equal((await call('read_file',path,'legacy')).error.code,'FORBIDDEN');
    const membership = {projectId:first,member:'alice',role:'viewer'};
    const pending = await call('update_project',membership);
    assert.equal((await approve(pending,'alice-key')).status,403);
    assert.equal((await approve(pending)).status,200);
    assert.equal((await call('update_project',{...membership,role:'admin',approvalId:pending.result.approvalId})).error.code,'APPROVAL_INVALID');
    assert.equal((await call('update_project',{...membership,approvalId:pending.result.approvalId})).ok,true);
    assert.equal((await call('update_project',{...membership,approvalId:pending.result.approvalId})).error.code,'APPROVAL_INVALID');
    assert.equal((await call('list_projects',{},'alice')).projects.length,1);
    assert.equal((await call('read_file',path,'alice')).content,'original');
    assert.equal((await call('create_file',{...path,name:'forbidden.js',content:'x'},'alice')).error.code,'FORBIDDEN');

    const snapshotId = (await call('create_snapshot',{projectId:first})).snapshotId;
    const updated = await call('update_file',{...path,content:'new',revision:original.revision});
    assert.equal(updated.ok,true);
    assert.deepEqual((await call('get_file_diff',{...path,snapshotId})).added,['original']);
    assert.equal((await call('search_code',{projectId:first,query:'new'})).matches[0].path,'/main.js');
    assert.equal((await call('get_project_tree',{projectId:first})).entries[0].path,'/main.js');
    assert.equal((await call('create_file',{projectId:first,name:'Dockerfile',content:'FROM scratch'})).error.code,'APPROVAL_REQUIRED');
    for (const name of ['.env','server.key','tokens.json','../.env']) {
      assert.equal((await call('create_file',{projectId:first,name,content:'blocked'})).ok,false);
    }
    const folder = join(projectRoot,first);
    writeFileSync(join(folder,'.env'),'PRIVATE=avoid-audit');
    writeFileSync(join(folder,'server.key'),'PRIVATE=avoid-audit');
    writeFileSync(join(folder,'innocent.txt'),['-----BEGIN PRIVATE', 'KEY-----\navoid-audit'].join(' '));
    symlinkSync(join(projectRoot,second),join(folder,'escape'));
    assert.equal((await call('read_file',{projectId:first,name:'/escape/main.js'})).ok,false);

    mkdirSync(join(runnerRoot,first),{recursive:true});
    writeFileSync(join(runnerRoot,first,'runner.sock'),'test-only');
    assert.equal((await call('workspace_terminal',{projectId:first,command:'curl'},'alice')).error.code,'FORBIDDEN');
    assert.equal((await call('workspace_terminal',{projectId:first,command:'curl'})).statusCode,204);
    assert.deepEqual((await call('workspace_terminal',{projectId:first,command:'exec',program:'npm'})).result,
      {program:'npm',version:'11.0.0'});
    assert.equal((await call('run_command',{projectId:first,command:'node',args:['--version']},'alice')).error.code,'FORBIDDEN');
    const command = await call('run_command',{projectId:first,command:'node',args:['--version']});
    assert.equal(command.stdout,'[sensitive output withheld]');
    assert.deepEqual(calls,[{id:first,name:'run_command'}]);
    assert.equal((await call('get_project_resources',{projectId:first})).runner.memoryBytes,1024);
    assert.equal((await call('list_running_services',{projectId:first})).ok,true);
    assert.equal((await call('get_execution_history',{projectId:first})).events.some(event=>event.action==='run_command'),true);
    assert.equal((await approved('move_file',{...path,destination:'other.js',revision:updated.revision})).ok,true);
    assert.equal((await approved('delete_file',{...path,name:'other.js',revision:updated.revision})).ok,true);
    assert.equal((await call('read_file',path)).ok,false);
    assert.equal((await approved('restore_snapshot',{projectId:first,snapshotId})).ok,true);
    assert.equal((await call('read_file',path)).content,'original');
    assert.equal((await approved('archive_project',{projectId:first})).status,'archived');
    assert.equal((await call('read_file',path)).error.code,'PROJECT_INACTIVE');
    assert.equal((await call('restore_project',{projectId:first})).ok,true);
    assert.equal((await approved('delete_project',{projectId:first})).status,'deleted');
    assert.equal((await call('restore_project',{projectId:first})).ok,true);
    const activity = await call('get_project_activity',{projectId:first});
    assert.ok(activity.events.some(event=>event.approval==='used' && event.action==='move_file'));
    assert.equal(JSON.stringify(activity).includes('avoid-audit'),false);
    assert.equal((await call('get_audit_logs',{},'alice')).error.code,'FORBIDDEN');
    assert.equal((await call('create_file',{projectId:first,name:'.gitignore',content:'node_modules/'})).ok,true);
    assert.equal((await call('create_file',{projectId:first,name:'.env.example',content:'EXAMPLE='})).ok,true);
    assert.equal((await call('read_file',{projectId:first,name:'.env'})).ok,false);
    const packageSource=JSON.stringify({name:'demo',version:'1.0.0'});
    originalLock=JSON.stringify({lockfileVersion:3,packages:{'':{name:'demo',version:'1.0.0'}}});
    resultingManifest=JSON.stringify({name:'demo',version:'1.0.1'});
    resultingLock=JSON.stringify({lockfileVersion:3,packages:{'':{name:'demo',version:'1.0.1'}}});
    await call('create_file',{projectId:first,name:'package.json',content:packageSource});
    await call('create_file',{projectId:first,name:'package-lock.json',content:originalLock});
    assert.equal((await call('npm_install',{projectId:first})).error.code,'NPM_NOT_ALLOWED');
    npmPolicies[first]={operations:['npm_install','npm_update'],scripts:{}};
    assert.equal((await call('npm_install',{projectId:first},'alice')).error.code,'FORBIDDEN');
    assert.equal((await call('npm_run_script',{projectId:first,script:'build'})).error.code,'SCRIPT_NOT_APPROVED');
    const npmStarted=await approved('npm_install',{projectId:first});
    assert.equal(npmStarted.status,'running');
    assert.equal((await call('get_npm_job',{projectId:second,jobId})).error.code,'JOB_NOT_FOUND');
    let result;
    for(let i=0;i<20;i++){
      await delay(100);
      result=await call('get_npm_job',{projectId:first,jobId});
      if (result.status==='completed') break;
    }
    assert.equal(result.status,'completed',JSON.stringify(result));
    assert.equal((await call('read_file',{projectId:first,name:'package.json'})).content,resultingManifest);
    assert.ok(result.modifiedPaths.includes('/package-lock.json'));
    assert.equal((await call('npm_info',{projectId:first,package:'demo'})).error.code,'REGISTRY_DISABLED');
    npmStatus='running';
    assert.equal((await approved('npm_update',{projectId:first})).status,'running');
    assert.equal((await call('cancel_npm_job',{projectId:first,jobId})).status,'cancelling');
    await delay(900);
    assert.equal((await call('get_npm_job',{projectId:first,jobId})).status,'cancelled');
    writeFileSync(join(root,'legacy.txt'),'old source');
    assert.equal((await call('read_file',{name:'legacy.txt'},'legacy')).content,'old source');
  } finally {
    platform.close();
    rmSync(base,{recursive:true,force:true});
  }
});

test('Browser approvals expire and bind a single execution to the approved target', async () => {
  const { projectStorage } = await import('../src/project-storage.js');
  let current=1000;
  const store = projectStorage(':memory:',()=>current);
  try {
    const pending=store.approval('owner','default','delete_file',{name:'x.txt'},undefined,'x.txt');
    assert.equal(store.approve(pending,'owner'),true);
    current+=300001;
    assert.equal(store.approval('owner','default','delete_file',{name:'x.txt'},pending,'x.txt'),undefined);
    assert.equal(store.pending(pending),undefined);
  } finally { store.close(); }
});

test('Project storage cannot overlap workspace or private state', () => {
  const base = mkdtempSync(join(tmpdir(),'aw-project-boundary-'));
  const root = join(base,'workspace');
  const state = join(base,'state');
  try {
    mkdirSync(root);
    mkdirSync(state);
    for (const projectRoot of [root,join(root,'named'),state,base]) {
      assert.throws(()=>createProjectPlatform({root,state,projectRoot}), /Project storage must be separate/);
    }
    assert.equal(existsSync(join(root,'named')),false);
    const alias = join(base,'workspace-alias');
    symlinkSync(root,alias);
    assert.throws(()=>createProjectPlatform({root,state,projectRoot:join(alias,'named')}), /Project storage must be separate/);
  } finally { rmSync(base,{recursive:true,force:true}); }
});
