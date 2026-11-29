import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { readConfig } from '../src/config.js';

const cli = fileURLToPath(new URL('../bin/autowhat.js',import.meta.url));
const init = (cwd,...args) => spawnSync(process.execPath,[cli,'init',...args],{cwd,env:{PATH:process.env.PATH},encoding:'utf8'});

test('Setup isolates a new workspace from an existing conventional directory',()=>{
  const root = mkdtempSync(join(tmpdir(),'aw-workspace-init-'));
  try {
    mkdirSync(join(root,'workspace'));
    writeFileSync(join(root,'workspace','existing.txt'),'existing');
    const first = init(root);
    assert.equal(first.status,0,first.stderr);
    const filename = join(root,'.env');
    const contents = readFileSync(filename,'utf8');
    const config = parseEnv(contents);
    assert.match(basename(config.MCP_WORKSPACE_HOST),/^workspace-\d{8}T\d{6}-\d{3}Z$/);
    assert.equal(statSync(config.MCP_WORKSPACE_HOST).mode & 0o777,0o700);
    assert.equal(statSync(filename).mode & 0o777,0o600);
    assert.equal(readConfig(config).root,config.MCP_WORKSPACE_HOST);
    assert.equal(readFileSync(join(root,'workspace','existing.txt'),'utf8'),'existing');
    assert.equal(init(root).status,0);
    assert.equal(readFileSync(filename,'utf8'),contents);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('Setup accepts an explicit workspace and preserves unrelated configuration',()=>{
  const root = mkdtempSync(join(tmpdir(),'aw-workspace-select-'));
  try {
    const filename = join(root,'.env');
    const initial = 'MCP_STATE=./private\nMCP_AUTH_MODE=bearer';
    writeFileSync(filename,initial,{mode:0o600});
    const denied = init(root,'--workspace','./private');
    assert.notEqual(denied.status,0);
    assert.equal(readFileSync(filename,'utf8'),initial);
    const selection = join(root,'chosen files');
    const selected = init(root,'--workspace',selection);
    assert.equal(selected.status,0,selected.stderr);
    const contents = readFileSync(filename,'utf8');
    assert.ok(contents.startsWith(initial+'\n'));
    assert.equal(parseEnv(contents).MCP_WORKSPACE_HOST,selection);
    assert.notEqual(init(root,'--workspace','./different').status,0);
    assert.equal(readFileSync(filename,'utf8'),contents);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
