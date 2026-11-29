import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync,mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createProcessManager } from '../src/process-manager.js';
import { parsePackageFiles,validNpmCall } from '../src/npm-tools.js';
import { createNpmOperations,readNpmPolicy } from '../src/npm-project.js';
import { fileTools } from '../src/files.js';
import { provisionArtifacts } from '../src/dependency-cache.js';
import { registryTool } from '../src/npm-registry.js';

const manifest={name:'secure-demo',version:'1.0.0'};
const packageName='auto-what-test-fixture';

test('Npm inputs, registry endpoints, and package source policy are constrained',async()=>{
  assert.equal(validNpmCall('npm_install',{packages:['@safe/pkg@1.2.3']}),true);
  for (const packages of [['--global'],['https://example.test/tar'],['git+https://example.test'],['lodash',';id'],['foo@*']]) {
    assert.equal(validNpmCall('npm_install',{packages}),false);
  }
  assert.equal(validNpmCall('npm_install',{directory:'/../someone'}),false);
  assert.equal(validNpmCall('npm_install',{global:true}),false);
  assert.throws(()=>parsePackageFiles(JSON.stringify({dependencies:{foo:'file:../foo'}})));
  assert.throws(()=>parsePackageFiles(JSON.stringify({dependencies:{foo:'git+ssh://example.test'}})));
  assert.throws(()=>parsePackageFiles(JSON.stringify({name:'sample',workspaces:['packages/*']})));
  assert.throws(()=>readNpmPolicy('{"default":{"operations":["run_command"]}}'));
  assert.throws(()=>readNpmPolicy('{"default":{"directories":["/one/../two"]}}'));
  const policy=readNpmPolicy('{"default":{"directories":["/whatsapp-automation"],"operations":["npm_install","npm_uninstall","npm_update","npm_ci"]}}');
  const operations=createNpmOperations({policies:policy});
  for (const tool of ['npm_install','npm_uninstall','npm_update','npm_ci']) {
    assert.equal(operations.allowed('default',tool,{directory:'/whatsapp-automation'}),undefined);
    assert.equal(operations.allowed('default',tool,{directory:'/whatsapp-automation/other'}).error.code,'NPM_DIRECTORY_NOT_ALLOWED');
    assert.equal(operations.allowed('default',tool,{directory:'/other'}).error.code,'NPM_DIRECTORY_NOT_ALLOWED');
    assert.equal(operations.allowed('default',tool,{}).error.code,'NPM_DIRECTORY_NOT_ALLOWED');
  }

  await registryTool('npm_info',{package:'@test/example'},undefined,async(url,options)=>{
    assert.equal(url,'https://registry.npmjs.org/%40test%2Fexample');
    assert.equal(options.redirect,'error');
    return Response.json({'dist-tags':{latest:'1.1.0'},versions:{'1.1.0':{license:'MIT'}}});
  }).then(data=>assert.equal(data.latest,'1.1.0'));
});

test('Real npm installs, updates, lists, and removes a synthetic cached package in a disposable checkout',async()=>{
  const base=mkdtempSync(join(tmpdir(),'aw-npm-test-'));
  const root=join(base,'source'),cache=join(base,'cache'),launcher=join(base,'launcher');
  mkdirSync(root);mkdirSync(join(cache,'_cacache'),{recursive:true});
  writeFileSync(launcher,'#!/bin/sh\ncd /proc/self/fd/3 && shift && exec "$@"\n',{mode:0o700});
  writeFileSync(join(root,'package.json'),JSON.stringify({...manifest,scripts:{hello:'node -e "require(\'fs\').writeFileSync(1,\'hello\')"'}}));
  const requireNpm=createRequire(join(dirname(realpathSync(join(dirname(process.execPath),'npm'))),'../package.json'));
  const cacache=requireNpm('cacache');
  const tar=requireNpm('tar');
  const checkout=join(base,'artifact');mkdirSync(join(checkout,'package'),{recursive:true});
  const versions={};
  async function seed(tag) {
    const resolved='https://registry.npmjs.org/'+packageName+'/-/'+packageName+'-'+tag+'.tgz';
    const example={name:packageName,version:tag,scripts:{postinstall:'exit 99'}};
    writeFileSync(join(checkout,'package/package.json'),JSON.stringify(example));
    const filename=join(base,tag+'.tgz');
    await tar.c({cwd:checkout,file:filename,gzip:true},['package']);
    const bytes=readFileSync(filename);
    const integrity='sha512-'+createHash('sha512').update(bytes).digest('base64');
    const path=join(cache,'_cacache');
    const put=(url,body,accept)=>cacache.put(path,'make-fetch-happen:request-cache:'+url,body,{
      metadata:{time:Date.now(),url,reqHeaders:{...(accept && {accept})},resHeaders:{'cache-control':'max-age=3600',date:new Date().toUTCString()},options:{compress:true}},
    });
    await provisionArtifacts(path,[{name:packageName,version:tag,integrity,url:resolved}],async()=>new Response(bytes));
    versions[tag]={...example,dist:{tarball:resolved,integrity}};
    const packument=Buffer.from(JSON.stringify({name:packageName,'dist-tags':{latest:tag},versions}));
    const registry='https://registry.npmjs.org/'+packageName;
    await put(registry,packument,'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*');
    await put(registry,packument,'application/json');
  }
  const manager=createProcessManager({root,launcher,uid:process.getuid(),gid:process.getgid(),disposable:true,npmCache:cache,npmDeadline:8000});
  async function job(name,args={}) {
    const started=await manager.call(name,args);
    assert.equal(started.ok,true,JSON.stringify(started));
    for(let count=0;count<120;count++) {
      await wait(75);
      const result=await manager.call('get_npm_job',{jobId:started.jobId});
      if (result.status!=='running') {
        assert.equal(result.status,'completed',JSON.stringify(result));
        return result;
      }
    }
    assert.fail('npm job did not settle');
  }
  function writeback(result) {
    for (const [name,text] of Object.entries(result.artifacts??{})) writeFileSync(join(root,name),text);
  }
  try {
    await seed('1.0.0');
    const installed=await job('npm_install',{packages:[packageName+'@1.0.0']});
    assert.equal(JSON.parse(installed.artifacts['package.json']).dependencies[packageName],'1.0.0');
    assert.equal(existsSync(join(root,'node_modules')),false);
    assert.equal(existsSync(join(root,'package-lock.json')),false);
    writeback(installed);
    const file=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
    file.dependencies[packageName]='^1.0.0';
    writeFileSync(join(root,'package.json'),JSON.stringify(file));
    await seed('1.1.0');
    const updated=await job('npm_update',{packages:[packageName]});
    assert.equal(JSON.parse(updated.artifacts['package-lock.json']).packages['node_modules/'+packageName].version,'1.1.0');
    writeback(updated);
    await job('npm_ci');
    await job('npm_list');
    await job('npm_run_script',{script:'hello'});
    await job('runtime_check');
    const removed=await job('npm_uninstall',{packages:[packageName]});
    assert.equal(JSON.parse(removed.artifacts['package.json']).dependencies?.[packageName],undefined);
    assert.equal(JSON.parse(removed.artifacts['package-lock.json']).packages['node_modules/'+packageName],undefined);
  } finally {await manager.close();rmSync(base,{recursive:true,force:true});}
});

test('Cache validation rejects symlinks and oversized entries before staging', async()=>{
  const {inspectNpmCache}=await import('../src/npm-cache.js');
  const fixture=mkdtempSync(join(tmpdir(),'aw-cache-check-'));
  try {
    writeFileSync(join(fixture,'cached'),'offline');
    assert.deepEqual(inspectNpmCache(fixture),{entries:2,bytes:7});
    symlinkSync('/etc/passwd',join(fixture,'link'));
    assert.throws(()=>inspectNpmCache(fixture),/unsafe entry/);
    rmSync(join(fixture,'link'));
    writeFileSync(join(fixture,'oversize'),Buffer.alloc(12*1024*1024+1));
    assert.throws(()=>inspectNpmCache(fixture),/12 MiB/);
  } finally {rmSync(fixture,{recursive:true,force:true});}
});
