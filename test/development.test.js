import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createProcessManager } from '../src/process-manager.js';
import { assertNoLegacyState, privateState } from '../src/private-state.js';
import { readConfig } from '../src/config.js';
import { fileTools } from '../src/files.js';
import { developmentTools } from '../src/dev-tools.js';

test('Development process lifecycle, validated npm/Node commands, sanitized environment and bounded output', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aw-process-'));
  const workspace = join(fixture, 'workspace');
  mkdirSync(workspace);
  const launch = join(fixture, 'launch');
  // A socket-free host test adapter. The deployed launcher is compiled separately.
  writeFileSync(launch, `#!/bin/sh\ncd /proc/self/fd/3 && shift && exec "$@"\n`);
  chmodSync(launch, 0o700);
  const tools = fileTools(workspace);
  tools.call('create_directory', { path: '/demo' });
  tools.call('create_file', { name: '/demo/server.js', content: `
    const { writeSync } = require('node:fs');
    writeSync(1, 'ready:' + process.env.PORT);
    process.on('SIGTERM', () => { writeSync(1, 'stopping'); process.exit(0); });
    setInterval(() => {}, 500);
  ` });
  writeFileSync(join(workspace, 'demo', 'package.json'), JSON.stringify({
    scripts: { test: 'node -v', build: 'node -v' },
  }));
  tools.call('create_file', { name: '/demo/probe.js', content: `
    const { writeSync } = require('node:fs');
    writeSync(1, process.env.MCP_OAUTH_CLIENT_SECRET ?? 'secret absent');
    writeSync(1, 'x'.repeat(14000));
  ` });
  tools.call('create_file', { name: '/demo/hang.js', content: 'setInterval(() => {}, 500);' });
  symlinkSync('/etc', join(workspace, 'linked'));
  const oldSecret = process.env.MCP_OAUTH_CLIENT_SECRET;
  process.env.MCP_OAUTH_CLIENT_SECRET = 'a-test-credential';
  let busy = false;
  const manager = createProcessManager({
    root: workspace, launcher: launch, available: async () => !busy,
    listening: async () => { await new Promise(resolve => setTimeout(resolve, 250)); return true; },
    commandDeadline: 2000,
  });
  try {
    assert.equal(developmentTools.length, 9);
    assert.equal((await manager.call('run_command', { command: 'node', args: ['-e', 'attack'] })).error.code, 'COMMAND_NOT_ALLOWED');
    assert.equal((await manager.call('run_command', { command: 'npm', args: ['install'] })).error.code, 'COMMAND_NOT_ALLOWED');
    assert.equal((await manager.call('run_command', { command: 'node', args: ['--version'], directory: '/linked' })).error.code, 'INVALID_EXECUTION_PATH');
    assert.equal((await manager.call('run_command', { command: 'node', args: ['--version'], directory: '/..' })).error.code, 'INVALID_EXECUTION_PATH');
    for (const args of [['--version'], ['test'], ['run', 'build']]) {
      const result = await manager.call('run_command', { command: 'npm', args, directory: '/demo' });
      assert.equal(result.ok, true, JSON.stringify(result));
    }
    const run = (args) => manager.call('run_command', { command: 'node', args, directory: '/demo' });
    assert.equal((await run(['--check', 'server.js'])).ok, true);
    assert.equal((await run(['hang.js'])).error.code, 'TIMEOUT');
    const output = await run(['probe.js']);
    assert.equal(output.ok, true);
    assert.equal(output.truncated, true, JSON.stringify({ ...output, stdout: output.stdout.length }));
    assert.equal(Buffer.byteLength(output.stdout), 8192);
    assert.equal(output.stdout.includes('a-test-credential'), false);
    tools.call('create_file', { name: '/demo/env.js', content: "require('node:fs').writeSync(1, process.env.MCP_OAUTH_CLIENT_SECRET ?? 'secret absent');" });
    assert.match((await run(['env.js'])).stdout, /secret absent/);

    assert.equal((await manager.call('check_port', { port: 2211 })).available, true);
    busy = true;
    assert.equal((await manager.call('start_app', { directory: '/demo', script: 'server.js' })).error.code, 'PORT_IN_USE');
    busy = false;
    const started = await manager.call('start_app', { directory: '/demo', script: 'server.js' });
    assert.equal(started.ok, true, JSON.stringify(started));
    const appId = started.app.appId;
    const pid = started.app.pid;
    assert.ok(pid > 0);
    assert.equal((await manager.call('get_app_status', { appId })).app.status, 'running');
    assert.match((await manager.call('get_logs', { appId })).stdout, /ready:2211/);
    assert.equal((await run(['--version'])).error.code, 'COMMAND_BUSY');
    const restarted = await manager.call('restart_app', { appId });
    assert.equal(restarted.ok, true);
    assert.notEqual(restarted.app.pid, pid);
    assert.equal((await manager.call('kill_port', { port: 2122 })).error.code, 'INVALID_ARGUMENTS');
    const killed = await manager.call('kill_port', { port: 2211 });
    assert.equal(killed.app.status, 'stopped');
    assert.equal(killed.app.appId, appId);
    assert.equal(killed.stopped, true);
    assert.equal((await manager.call('kill_port', { port: 2211 })).stopped, false);
    busy = true;
    assert.equal((await manager.call('kill_port', { port: 2211 })).error.code, 'PORT_IN_USE');
    busy = false;
    assert.match((await manager.call('get_logs', { appId })).stdout, /stopping/);
    assert.equal((await manager.call('check_port', { port: 2211 })).available, true);
  } finally {
    await manager.close();
    if (oldSecret === undefined) delete process.env.MCP_OAUTH_CLIENT_SECRET;
    else process.env.MCP_OAUTH_CLIENT_SECRET = oldSecret;
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('Authentication migration moves existing files out of the runner workspace and rejects symlinks', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aw-state-'));
  const workspace = join(fixture, 'workspace');
  const state = join(fixture, 'private');
  mkdirSync(workspace);
  try {
    writeFileSync(join(workspace, '.auth-state.json'), 'legacy');
    writeFileSync(join(workspace, '.oauth.sqlite'), 'existing');
    assert.throws(() => privateState(workspace, join(workspace, 'nested')));
    assert.throws(() => assertNoLegacyState(workspace));
    assert.equal(privateState(workspace, state), state);
    assert.equal(readFileSync(join(state, '.auth-state.json'), 'utf8'), 'legacy');
    assert.equal(readFileSync(join(state, '.oauth.sqlite'), 'utf8'), 'existing');
    assert.equal(existsSync(join(workspace, '.oauth.sqlite')), false);
    assertNoLegacyState(workspace);
    const outside = join(state, 'outside.txt');
    writeFileSync(outside, 'private');
    symlinkSync(state, join(workspace, 'escape'));
    const tools = fileTools(workspace);
    assert.throws(() => tools.call('read_file', { name: '/escape/outside.txt' }));
    assert.throws(() => tools.call('create_file', { name: '/escape/file.txt', content: '' }));
    assert.throws(() => tools.call('create_directory', { path: '/escape/subdir' }));
    assert.equal(existsSync(join(state, 'file.txt')), false);
    assert.equal(existsSync(join(state, 'subdir')), false);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test('The runner fails closed when Docker omits cgroup boundaries', async () => {
  const { verifyRunnerLimits } = await import('../src/runner-limits.js');
  const limits = new Map([['memory.max',String(256*1024*1024)],['pids.max','48'],['cpu.max','75000 100000']]);
  const read = key => limits.get(key) ?? '';
  assert.doesNotThrow(() => verifyRunnerLimits(read));
  for (const [key, invalid] of [['memory.max','max'],['pids.max','49'],['cpu.max','max 100000']]) {
    const previous = limits.get(key);
    limits.set(key,invalid);
    assert.throws(() => verifyRunnerLimits(read),/requires effective Docker/);
    limits.set(key,previous);
  }
});

test('Disposable jobs can write build output without modifying source', async () => {
  const fixture = mkdtempSync(join(tmpdir(),'aw-disposable-'));
  const source = join(fixture,'source');
  mkdirSync(source);
  const launch = join(fixture,'launch');
  writeFileSync(launch,'#!/bin/sh\ncd /proc/self/fd/3 && shift && exec "$@"\n',{mode:0o700});
  writeFileSync(join(source,'write.cjs'),"require('node:fs').writeFileSync('build.txt', 'scratch-only');");
  const manager = createProcessManager({
    root:source,launcher:launch,uid:process.getuid(),gid:process.getgid(),disposable:true,
  });
  try {
    const result = await manager.call('run_command',{command:'node',args:['write.cjs']});
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(existsSync(join(source,'build.txt')),false);
  } finally {
    await manager.close();
    rmSync(fixture,{recursive:true,force:true});
  }
});


test('Workspace byte limit is validated and enforced for UTF-8 reads and writes', () => {
  const root = mkdtempSync(join(tmpdir(),'aw-file-limit-'));
  const env = {MCP_ENABLE_BEARER:'1',MCP_STATE:root+'-private'};
  try {
    assert.equal(readConfig(env).maxFileBytes,262144);
    assert.throws(()=>readConfig({...env,MCP_MAX_FILE_BYTES:'262145'}),/MCP_MAX_FILE_BYTES/);
    assert.throws(()=>readConfig({...env,MCP_MAX_FILE_BYTES:'1.5'}),/MCP_MAX_FILE_BYTES/);
    const config = readConfig({...env,MCP_MAX_FILE_BYTES:'1024'});
    const tools = fileTools(root,{maxBytes:config.maxFileBytes});
    const content = 'é'.repeat(512);
    tools.call('create_file',{name:'within.txt',content});
    assert.equal(tools.call('read_file',{name:'within.txt'}).content,content);
    assert.throws(()=>tools.call('create_file',{name:'overflow.txt',content:content+'é'}),/1024 bytes/);
    writeFileSync(join(root,'oversized.txt'),content+'é');
    assert.throws(()=>tools.call('read_file',{name:'oversized.txt'}),/size limit/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
