import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync,mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { artifact,cacheReport,provisionArtifacts } from '../src/dependency-cache.js';
import { fileTools } from '../src/files.js';
import { inspectProject } from '../src/preflight.js';

const tarball=gzipSync('synthetic download');
function entry(name, bytes=tarball) {
  return {name,version:'1.2.3',url:`https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-1.2.3.tgz`,
    integrity:'sha512-'+createHash('sha512').update(bytes).digest('base64')};
}
function lock(entries) {
  return {lockfileVersion:3,packages:{'':{},
    ...Object.fromEntries(entries.map(value=>['node_modules/'+value.name,{...value,resolved:value.url}]))}};
}

test('The provisioner rejects redirects, arbitrary URLs and corrupt batches, then fills a verified cache',async()=>{
  const root=mkdtempSync(join(tmpdir(),'aw-deps-'));
  const direct=entry('direct');
  const transitive=entry('@example/indirect',gzipSync('transitive'));
  try {
    for (const url of ['http://registry.npmjs.org/direct/-/direct-1.2.3.tgz',
      'https://127.0.0.1/direct/-/direct-1.2.3.tgz','https://registry.npmjs.org.evil/direct/-/direct-1.2.3.tgz',
      'https://registry.npmjs.org/direct/-/direct-1.2.3.tgz?token=x',
      'https://registry.npmjs.org/other/-/other-1.2.3.tgz']) {
      assert.throws(()=>artifact({...direct,url}));
    }
    assert.deepEqual(cacheReport(root,lock([direct,transitive])).missing.map(item=>item.name),['direct','@example/indirect']);
    const calls=[];
    await assert.rejects(()=>provisionArtifacts(root,[direct,transitive],async(url,options)=>{
      assert.equal(options.redirect,'error');
      calls.push(url);
      return new Response(tarball);
    }),/integrity/);
    assert.equal(cacheReport(root,lock([direct,transitive])).missing.length,2);
    let attempts=0;
    assert.equal((await provisionArtifacts(root,[direct,transitive],async url=>{
      if (++attempts===1) throw new TypeError('temporary network error');
      return new Response(url===direct.url?tarball:gzipSync('transitive'));
    })).fetched,2);
    assert.equal(attempts,3);
    assert.equal(cacheReport(root,lock([direct,transitive])).state,'ready');
    assert.equal((await provisionArtifacts(root,[direct],()=>assert.fail('unexpected fetch'))).fetched,0);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('Preflight detects Node, browser, Python and Java projects and groups their blockers',()=>{
  const root=mkdtempSync(join(tmpdir(),'aw-preflight-'));
  try {
    const cache=join(root,'cache');
    mkdirSync(cache);
    for (const name of ['node','python','java','browser']) mkdirSync(join(root,name));
    writeFileSync(join(root,'node','package.json'),'{"name":"fresh-node","version":"1.0.0"}');
    writeFileSync(join(root,'python','pyproject.toml'),'[project]\nname="test"');
    writeFileSync(join(root,'java','pom.xml'),'<project/>');
    writeFileSync(join(root,'browser','package.json'),'{"dependencies":{"puppeteer":"^24.0.0"}}');
    const tools=fileTools(root);
    assert.equal(inspectProject(tools,'/node',cache,false).blockers.length,0);
    assert.equal(inspectProject(tools,'/python',cache,false).ecosystems[0].manager,'pip');
    assert.equal(inspectProject(tools,'/java',cache,false).blockers[0].code,'MANAGER_NOT_SUPPORTED');
    const browser=inspectProject(tools,'/browser',cache,false);
    assert.equal(browser.browserRequired,true);
    assert.equal(browser.blockers[0].code,'LOCKFILE_REQUIRED');
    assert.deepEqual(browser.notes[0].unresolvedDirectDependencies,['puppeteer']);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('An npm cache miss is consolidated and an approved fill resumes the same offline job',async()=>{
  const {createNpmOperations}=await import('../src/npm-project.js');
  const root=mkdtempSync(join(tmpdir(),'aw-approved-deps-'));
  const source=join(root,'source'), cache=join(root,'cache');
  mkdirSync(source);
  mkdirSync(cache);
  const pkg=entry('direct');
  const indirect=entry('indirect',gzipSync('other content'));
  const projectLock=lock([pkg,indirect]);
  projectLock.packages['']={dependencies:{direct:'1.2.3'}};
  writeFileSync(join(source,'package.json'),JSON.stringify({dependencies:{direct:'1.2.3'}}));
  writeFileSync(join(source,'package-lock.json'),JSON.stringify(projectLock));
  let requests=0;
  let launches=0;
  const service=createNpmOperations({
    policies:{},dependencyCache:cache,registryEnabled:false,
    store:{note:()=>1},locks:new Set(),exportSource:()=>{},sanitize:value=>value,
    runner:()=>({call:async(name)=>{
      assert.equal(name,'npm_install');
      launches++;
      return {ok:true,jobId:'synthetic',status:'running'};
    }}),
    provision:async items=>{
      requests++;
      return provisionArtifacts(cache,items,async url=>new Response(url===pkg.url?tarball:gzipSync('other content')));
    },
  });
  try {
    const tools=fileTools(source);
    const miss=await service.call('default','npm_install',{},'owner',tools,false);
    assert.equal(miss.error.code,'DEPENDENCIES_MISSING');
    assert.deepEqual(miss.missing.map(item=>item.name),['direct','indirect']);
    assert.equal(requests,0);
    assert.equal(launches,0);
    const started=await service.call('default','npm_install',{},'owner',tools,true);
    assert.equal(started.status,'running');
    assert.equal(requests,1);
    assert.equal(launches,1);
  } finally {service.close();rmSync(root,{recursive:true,force:true});}
});
