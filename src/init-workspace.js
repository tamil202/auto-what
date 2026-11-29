import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';

function resolveExistingParents(path) {
  try { return realpathSync(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return resolve(resolveExistingParents(dirname(path)), relative(dirname(path), path));
  }
}

function contains(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

function validateConfigPath(value) {
  if (!value.trim() || /['\\\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Use a path without apostrophes, backslashes, or control characters');
  }
}

function workspacePath(input, state) {
  validateConfigPath(input);
  const path = resolve(input);
  const entry = lstatSync(path, {throwIfNoEntry:false});
  if (entry && !entry.isDirectory()) throw new Error('Workspace path must be a directory and cannot be a symlink');
  const workspace = resolveExistingParents(path);
  validateConfigPath(workspace);
  if (contains(workspace, realpathSync('.')) || contains(workspace, state) || contains(state, workspace)) {
    throw new Error('Keep the workspace separate from the configuration directory and private state');
  }
  return workspace;
}

function createWorkspace(state) {
  const timestamp = new Date().toISOString().replace(/[:-]/g,'').replace('.', '-');
  let index = 0;
  while (true) {
    const name = index === 0 ? 'workspace' : 'workspace-' + timestamp + (index === 1 ? '' : '-' + index);
    const path = resolve(name);
    if (lstatSync(path,{throwIfNoEntry:false})) { index++; continue; }
    const workspace = workspacePath(path,state);
    try {
      mkdirSync(workspace,{mode:0o700});
      return workspace;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      index++;
    }
  }
}

export function initializeWorkspace(requested) {
  process.umask(0o077);
  let contents;
  const current = lstatSync('.env',{throwIfNoEntry:false});
  if (current) {
    if (!current.isFile()) throw new Error('.env must be a regular file');
    contents = readFileSync('.env','utf8');
  }
  const config = contents === undefined ? {} : parseEnv(contents);
  const state = resolveExistingParents(resolve(process.env.MCP_STATE || config.MCP_STATE || '.state'));
  const configured = process.env.MCP_DATA || config.MCP_DATA || process.env.MCP_WORKSPACE_HOST || config.MCP_WORKSPACE_HOST;
  if (contents === undefined) validateConfigPath(state);
  const existing = configured ? workspacePath(configured,state) : undefined;
  const selection = requested === undefined ? existing : workspacePath(requested,state);
  if (existing && selection !== existing) {
    throw new Error('A different workspace is already configured. Review the workspace settings in .env before changing it.');
  }
  const workspace = selection ?? createWorkspace(state);
  mkdirSync(workspace,{recursive:true,mode:0o700});
  mkdirSync(state,{recursive:true,mode:0o700});
  const envName = 'MCP_WORKSPACE_HOST';
  if (!config[envName]) {
    const assignment = envName + "='" + workspace + "'\n";
    if (contents === undefined) {
      writeFileSync('.env',"MCP_AUTH_MODE=bearer\nMCP_STATE='"+state+"'\n"+assignment,{flag:'wx',mode:0o600});
    } else {
      appendFileSync('.env',(contents.endsWith('\n') ? '' : '\n')+assignment);
    }
  }
  return workspace;
}
