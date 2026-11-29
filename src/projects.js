import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { freemem, loadavg, totalmem, uptime } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileTools, FileError, publicDotfile } from './files.js';
import { runnerClient } from './runner-client.js';
import { developmentTools, validDevelopmentCall } from './dev-tools.js';
import { projectTools, projectToolNames, validProjectArguments } from './project-tools.js';
import { projectStorage } from './project-storage.js';
import { npmMutations, npmNames, npmTools, validNpmCall } from './npm-tools.js';
import { createNpmOperations } from './npm-project.js';
import { inspectProject, preflightNames, projectFiles } from './preflight.js';
import { sensitiveName, secretText } from './sensitive.js';

const projectPattern = /^(default|p-[a-f0-9]{16})$/;
const rank = { viewer: 1, editor: 2, operator: 3, admin: 4 };
const platform = new Set(['create_project', 'get_audit_logs', 'get_system_status']);
const lifecycle = new Set(['archive_project', 'delete_project']);
const operations = new Map(developmentTools.map(tool => [tool.name, tool]));
const mutating = new Set(['create_directory', 'create_file', 'update_file', 'edit_file', 'move_file', 'delete_file']);
const stateOnly = new Set(['get_project_details', 'get_project_activity', 'get_execution_history', 'list_snapshots', 'get_health_status', 'restore_project']);
const err = (code, message) => Object.assign(new Error(message), { publicCode: code });
const workspacePath = value => typeof value === 'string' && /^[A-Za-z0-9._/-]{1,1024}$/.test(value) && !secretText(value) &&
  value.split('/').every(part => !part || part === '.' || part === '..' || publicDotfile(part) || !sensitiveName(part));
const safeText = value => !secretText(value) && !/[\x00-\x1f\x7f]/.test(value);
const privateTerminalPath = /(?:^|[\/._-])(?:env|auth|credential\w*|secret\w*|token\w*|password\w*|session\w*|cookie\w*|backup\w*|dump\w*)(?:[\/._-]|$)|\.(?:db|sqlite3?|log|sql|crt|cer)$/i;
const privateTerminalContent = /\b(?:authorization\s*[:=]|(?:set-)?cookie\s*[:=]|(?:bearer|basic)\s+[A-Za-z0-9_+./=-]{8,}|(?:[a-z0-9_-]{0,80}[_-])?(?:api[_-]?key|access[_-]?key|token|secret|password|passwd|pwd|private[_-]?key|connection[_-]?string|database[_-]?url)["']?\s*[:=]\s*["']?[^\s"'\x60,;}]+|[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@)/i;
const newerTools = new Map([...projectTools,...npmTools].map(tool => [tool.name, tool]));
const production = value => /(?:^|\/)(?:prod(?:uction)?(?:[._/-]|$)|[^/]*\.(?:prod|production)\.|dockerfile(?:\.|$)|docker-compose[^/]*|compose\.ya?ml|terraform(?:[./]|$)|[^/]+\.tf(?:vars)?$)/i.test(value);

function walk(files, includeContent = false) {
  const result = [];
  let total = 0;
  function visit(directory, depth) {
    const entries = files.call('list_files', { directory });
    for (const name of entries.directories ?? []) {
      if (name === 'node_modules') continue;
      const path = join(directory, name);
      add({ path, type: 'directory' });
      if (depth < 7) visit(path, depth + 1);
    }
    for (const name of entries.files) {
      const path = join(directory, name);
      if (!includeContent) { add({ path, type: 'file' }); continue; }
      let file;
      try { file = files.call('read_file', { name:path }); } catch (error) {
        if (error instanceof FileError && error.message === 'Sensitive content is restricted') continue;
        throw error;
      }
      total += Buffer.byteLength(file.content) + Buffer.byteLength(path);
      if (total > 1024 * 1024) throw err('PROJECT_LIMIT', 'Recovery and execution exports are limited to 1 MiB of source.');
      add({ path, type: 'file', content: file.content, revision: file.revision });
    }
  }
  function add(entry) {
    if (result.length >= 256) throw err('PROJECT_LIMIT', 'The project exceeds the 256-entry limit.');
    result.push(entry);
  }
  visit('/', 0);
  return { entries: result, bytes: total };
}

function assertSeparateProjectStorage(projectRoot, workspace, state) {
  const contains = (parent, child) => {
    const path = relative(parent, child);
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  };
  if ([workspace, state].some(path => contains(path, projectRoot) || contains(projectRoot, path))) {
    throw new Error('Project storage must be separate from the default workspace and private state');
  }
}

export function createProjectPlatform({ root, projectRoot, state, defaultRunner, maxFileBytes, issuer, identify, subjects, makeRunner = runnerClient, runnerRoot = '/ipc/projects', npmPolicies = {}, npmRegistryEnabled = false, dependencyCache, provision }) {
  assertSeparateProjectStorage(resolve(projectRoot), resolve(root), resolve(state));
  mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
  if (!lstatSync(projectRoot).isDirectory()) throw new Error('Invalid project root');
  assertSeparateProjectStorage(realpathSync(projectRoot), realpathSync(root), realpathSync(state));
  const exportRoot = join(projectRoot, '.exports');
  mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
  if (!lstatSync(exportRoot).isDirectory()) throw new Error('Invalid export root');
  const store = projectStorage(join(state, '.projects.sqlite'));
  const workspaceFiles = path => fileTools(path, {maxBytes:maxFileBytes});
  const fileDefinitions = workspaceFiles(root).list;
  const rate = new Map();
  const browser = new Map();
  const executionLocks = new Set();

  function role(id, actor) {
    if (actor === 'owner') return 'admin';
    if (actor === 'legacy') return id === 'default' ? 'viewer' : undefined;
    return store.role(id, actor);
  }
  function directory(id) { return id === 'default' ? root : join(projectRoot, id); }
  function runner(id) {
    const socket = id === 'default' ? defaultRunner : join(runnerRoot,id,'runner.sock');
    if (!socket || (id !== 'default' && !existsSync(socket))) return undefined;
    return makeRunner(socket);
  }
  function visibleAudit(id, onlyExecution) { return store.audit(id, onlyExecution); }
  async function applicationCall(id, name, args = {}) {
    const client = runner(id);
    if (!client) throw err('RUNNER_NOT_PROVISIONED', 'Have the host operator provision this project runner.');
    return sanitizeRunner(await client.call(name, args));
  }
  function sanitizeRunner(result) {
    for (const key of ['stdout','stderr']) {
      if (typeof result[key] === 'string' && secretText(result[key])) result[key] = '[sensitive output withheld]';
    }
    return result;
  }
  function exportSource(id, files) {
    const contents = walk(files, true).entries;
    const path = join(exportRoot, id);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory()) throw err('INVALID_EXPORT', 'Execution export is invalid.');
    for (const name of readdirSync(path)) rmSync(join(path, name), { recursive: true, force: true });
    for (const entry of contents) {
      if (publicDotfile(entry.path.split('/').at(-1))) continue;
      const target = join(path, entry.path.slice(1));
      if (entry.type === 'directory') mkdirSync(target, { mode: 0o700 });
      else writeFileSync(target, entry.content, { flag:'wx', mode:0o600 });
    }
  }
  function checkpoint(id, files, label) {
    if (!safeText(label)) throw err('INVALID_ARGUMENTS', 'Choose a non-sensitive snapshot label.');
    return store.snapshot(id, label, walk(files, true).entries);
  }
  function restore(files, payload) {
    const modified = [];
    try {
    for (const entry of payload) {
      if (entry.type === 'directory') {
        try { files.call('cd', { path:entry.path }); } catch { files.call('create_directory', { path:entry.path }); modified.push(entry.path); }
      }
    }
    const before = walk(files, true).entries;
    const current = new Map(before.map(entry => [entry.path, entry]));
    const saved = new Set(payload.map(entry => entry.path));
    for (const entry of before) if (entry.type === 'file' && !saved.has(entry.path)) {
      files.remove(entry.path, entry.revision);
      modified.push(entry.path);
    }
    for (const entry of payload.filter(item => item.type === 'file')) {
      const old = current.get(entry.path);
      if (!old) files.call('create_file', { name:entry.path, content:entry.content });
      else if (old.content !== entry.content) files.call('update_file', { name:entry.path, content:entry.content, revision:old.revision });
      else continue;
      modified.push(entry.path);
    }
    return modified;
    } catch (error) {
      error.modifiedPaths = modified;
      throw error;
    }
  }
  function usage(directory) {
    const fs = statfsSync(directory);
    return { availableBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize };
  }

  const npm = createNpmOperations({
    policies:npmPolicies,registryEnabled:npmRegistryEnabled,store,locks:executionLocks,runner,
    exportSource,checkpoint,sanitize:sanitizeRunner,dependencyCache,provision,
    mayCommit:(id,actor)=>rank[role(id,actor)]>=rank.operator && store.project(id)?.status==='active',
  });
  function required(name, args) {
    if (name === 'workspace_terminal' && ['curl','exec'].includes(args.command)) return 'operator';
    if (npmNames.has(name)) return ['npm_install','npm_uninstall','npm_update','npm_ci','npm_run_script','cancel_npm_job'].includes(name) ? 'operator' : 'viewer';
    if (operations.has(name)) return 'operator';
    if (['delete_project','archive_project','restore_project','update_project'].includes(name)) return 'admin';
    if (mutating.has(name) || ['create_snapshot','restore_snapshot','rollback_changes'].includes(name)) return 'editor';
    if (['get_execution_history','list_running_services','get_project_resources'].includes(name)) return 'operator';
    return 'viewer';
  }
  async function execute(name, id, args, actor, project, approved) {
    if (preflightNames.has(name)) {
      if(name==='get_project_permissions') {
        const policy=npmPolicies[id];
        return {role:role(id,actor),npm:{directories:policy?.directories??null,operations:policy?.operations??[],
          approvedScriptNames:Object.keys(policy?.scripts??{}),registryLookups:npmRegistryEnabled,automaticProvisioning:!!provision}};
      }
      const source=workspaceFiles(directory(id));
      const path=args.directory??'/';
      if(name==='detect_project') return {directory:path,ecosystems:projectFiles(source,path).detected};
      const scoped=npmPolicies[id]?.directories;
      const provisioning=!!provision&&role(id,actor)!=='viewer'&&
        (!scoped||scoped.includes(path))&&npmPolicies[id]?.operations?.some(op=>op==='npm_ci'||op==='npm_install');
      const report=inspectProject(source,path,dependencyCache,!!provisioning);
      if(name==='dependency_cache_status') return {directory:path,cache:report.dependencyCache??null,blockers:report.blockers};
      const client=runner(id);
      if(!client) report.blockers.push({code:'RUNNER_NOT_PROVISIONED',rootCause:'No project runner is attached.',
        remediation:'Provision the project runner from the host.',automatic:false,approvalRequired:false});
      const resources=client&&await client.resources();
      if(client&&!resources?.ok) report.blockers.push({code:'RUNNER_UNAVAILABLE',rootCause:'The runner did not answer.',
        remediation:'Check Docker health and cgroup limits.',automatic:false,approvalRequired:false});
      if(report.browserRequired&&!['chromium','chromium-browser','google-chrome'].some(binary=>resources?.runtime?.executables?.[binary])) {
        report.blockers.push({code:'BROWSER_MISSING',rootCause:'The project declares a browser dependency and no compatible browser binary was detected.',
          remediation:'Provision a reviewed browser-enabled runner and verify its sandbox.',automatic:false,approvalRequired:false});
      }
      const port=resources?.ok ? await client.call('check_port',{port:2211}) : null;
      const disk=usage(directory(id));
      if(port?.ok&&!port.available) report.blockers.push({code:'PORT_IN_USE',rootCause:'Runner port 2211 is already in use.',
        remediation:'Stop the running service before starting another preview.',automatic:false,approvalRequired:false});
      if(disk.availableBytes<32*1024*1024) report.blockers.push({code:'DISK_LOW',rootCause:'Less than 32 MiB free on the project filesystem.',
        remediation:'Free disk space on the host before building.',automatic:false,approvalRequired:false});
      return {...report,ready:report.blockers.length===0,resources:resources?.ok?resources:null,
        port:port?.ok?{port:2211,available:port.available}:null,disk,
        unchecked:['database connectivity','application environment variables','shared library compatibility','runtime semver compatibility']};
    }
    if (npmNames.has(name)) return npm.call(id,name,args,actor,workspaceFiles(directory(id)),approved);
    if (name === 'list_projects') return { projects:store.projects().filter(row => role(row.id, actor)) };
    if (name === 'get_audit_logs') return { events:visibleAudit(args.projectId ?? null, false) };
    if (name === 'get_system_status') return { uptimeSeconds:uptime(), loadAverage:loadavg(), memory:{total:totalmem(),free:freemem()}, disk:usage(projectRoot) };
    if (name === 'create_project') {
      if (!safeText(args.name) || store.projects().length >= 65) throw err('PROJECT_LIMIT', 'Use a safe name and keep fewer than 64 additional projects.');
      const id = 'p-' + randomBytes(8).toString('hex');
      mkdirSync(directory(id), {mode:0o700});
      store.add(id, args.name);
      return { projectId:id, project:store.project(id), nextAction:'Ask the host operator to provision its execution container.' };
    }
    if (name === 'get_project_details') return { project, role:role(id, actor), runnerConfigured:!!runner(id) };
    if (name === 'get_project_activity' || name === 'get_execution_history') return { events:visibleAudit(id, name === 'get_execution_history') };
    if (name === 'list_snapshots') return { snapshots:store.snapshots(id) };
    if (name === 'get_health_status') {
      const client = runner(id);
      const health = client ? await client.call('list_apps') : undefined;
      return { projectStatus:project.status, runner:health?.ok ? 'ready' : client ? 'unavailable' : 'not_provisioned' };
    }
    if (name === 'restore_project') {
      store.update(id, project.name, 'active');
      return { status:'active' };
    }
    const files = workspaceFiles(directory(id));
    if (name === 'workspace_terminal') {
      if (args.command === 'curl' || args.command === 'exec') {
        const client = runner(id);
        if (!client) throw err('RUNNER_NOT_PROVISIONED', 'Have the host operator provision this project runner.');
        if (args.command === 'curl') return client.previewStatus();
        if (executionLocks.has(id)) throw err('PROJECT_BUSY', 'Another execution operation is in progress.');
        executionLocks.add(id);
        try {
          const result = await client.call('run_command', {command:args.program,args:['--version']});
          if (!result.ok) return {ok:false,error:result.error};
          const version = result.stdout?.trim();
          if (!/^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version ?? '') || version.length > 80) {
            throw err('INVALID_VERSION','The runner did not return an expected version string.');
          }
          return {program:args.program,version};
        } finally { executionLocks.delete(id); }
      }
      if (!workspacePath(args.path) || privateTerminalPath.test(args.path) ||
          (args.pattern && !safeText(args.pattern))) {
        throw err('INVALID_ARGUMENTS', 'Choose a visible workspace text file and a non-sensitive search pattern.');
      }
      const {content} = files.call('read_file', {name:args.path});
      if (content.includes('\0') || privateTerminalContent.test(content)) {
        throw err('RESTRICTED_CONTENT', 'Sensitive or binary content is restricted.');
      }
      if (args.command === 'cat') return {content};
      const matches = [];
      for (const [index,line] of content.split('\n').entries()) {
        if (!line.includes(args.pattern)) continue;
        if (matches.length === 50) return {matches,truncated:true};
        matches.push({line:index+1,text:line.slice(0,240)});
      }
      return {matches,truncated:false};
    }
    if (name === 'update_project') {
      if (args.name !== undefined && !safeText(args.name)) throw err('INVALID_ARGUMENTS', 'Choose a non-sensitive project name.');
      if (args.member !== undefined || args.role !== undefined) {
        if (!args.member || !args.role || !subjects.has(args.member)) throw err('INVALID_MEMBER', 'Choose a configured OAuth account and a role.');
        store.member(id, args.member, args.role);
      }
      if (args.name !== undefined) {
        store.update(id, args.name, project.status);
      }
      return { project:store.project(id) };
    }
    if (lifecycle.has(name)) {
      if (id === 'default') throw err('DEFAULT_PROJECT', 'The default migration workspace cannot be archived or deleted.');
      if (executionLocks.has(id)) throw err('PROJECT_BUSY', 'An execution operation is in progress.');
      executionLocks.add(id);
      try {
        const client = runner(id);
        if (client) {
          const current = await client.call('list_apps');
          if (!current.ok || current.apps.some(app => ['starting','running','stopping'].includes(app.status))) {
            throw err('PROJECT_BUSY', 'Stop the project application and confirm runner health first.');
          }
        }
        const snapshotId = name === 'delete_project' ? checkpoint(id, files, 'Before project deletion') : null;
        const status = name === 'delete_project' ? 'deleted' : 'archived';
        store.update(id, project.name, status);
        return { status, snapshotId };
      } finally { executionLocks.delete(id); }
    }
    if (name === 'get_project_tree') return walk(files);
    if (name === 'search_code') {
      const matches = [];
      for (const entry of walk(files, true).entries.filter(item => item.type === 'file')) {
        for (const [index, line] of entry.content.split('\n').entries()) {
          if (line.includes(args.query) && matches.length < 50) matches.push({ path:entry.path, line:index+1, text:line.slice(0, 240) });
        }
      }
      return { matches };
    }
    if (name === 'get_file_diff') {
      const before = files.call('read_file', { name:args.name }).content;
      const row = args.snapshotId && store.load(id, args.snapshotId);
      const after = args.content ?? (row && JSON.parse(row.payload).find(entry => entry.path === '/' + args.name.replace(/^\//,''))?.content);
      if (typeof after !== 'string' || secretText(after)) throw err('INVALID_ARGUMENTS', 'Provide safe proposed content or a snapshot containing this file.');
      const left = before.split('\n'), right = after.split('\n');
      let from = 0;
      while (from < Math.min(left.length, right.length) && left[from] === right[from]) from++;
      let suffix = 0;
      while (suffix < Math.min(left.length, right.length)-from && left.at(-1-suffix) === right.at(-1-suffix)) suffix++;
      const removed = left.slice(from,left.length-suffix), added = right.slice(from,right.length-suffix);
      return { fromLine:from+1, removed:removed.slice(0,50).map(line=>line.slice(0,240)),
        added:added.slice(0,50).map(line=>line.slice(0,240)), truncated:removed.length>50 || added.length>50 };
    }
    if (name === 'create_snapshot') return { snapshotId:checkpoint(id, files, args.label ?? 'Manual checkpoint') };
    if (name === 'restore_snapshot' || name === 'rollback_changes') {
      const row = store.load(id, args.snapshotId);
      if (!row) throw err('SNAPSHOT_NOT_FOUND', 'Select an existing recovery point.');
      const payload = JSON.parse(row.payload);
      const safetySnapshotId = checkpoint(id, files, 'Before restore');
      try {
        return { snapshotId:row.id, safetySnapshotId, modifiedPaths:restore(files,payload) };
      } catch (error) {
        throw Object.assign(err('RESTORE_INCOMPLETE','Restore stopped early. Use the safety snapshot after resolving the workspace error.'), {
          modifiedPaths:error.modifiedPaths, safetySnapshotId,
        });
      }
    }
    if (name === 'delete_file' || name === 'move_file') {
      const snapshotId = checkpoint(id, files, 'Before ' + name);
      if (name === 'delete_file') files.remove(args.name, args.revision);
      else files.move(args.name, args.destination, args.revision);
      return { name:args.name, ...(args.destination && { destination:args.destination }), snapshotId };
    }
    if (name === 'get_project_resources') {
      const usageResult = walk(files, true);
      const client = runner(id);
      const metrics = client ? await client.resources() : undefined;
      return { sourceBytes:usageResult.bytes, filesystem:usage(directory(id)), runner:metrics?.ok ? metrics : null };
    }
    if (name === 'list_running_services') {
      const result = await applicationCall(id, 'list_apps');
      return result.ok ? { apps:result.apps.filter(app => app.status === 'running') } : result;
    }
    if (operations.has(name)) {
      if (!['run_command','start_app','restart_app','stop_app','kill_port'].includes(name)) return applicationCall(id,name,args);
      if (executionLocks.has(id)) throw err('PROJECT_BUSY', 'Another execution operation is in progress.');
      executionLocks.add(id);
      try {
        if (project.status !== 'active') throw err('PROJECT_INACTIVE', 'Restore the project before running commands.');
        const client = runner(id);
        if (!client) throw err('RUNNER_NOT_PROVISIONED', 'Have the host operator provision this project runner.');
        if (name !== 'stop_app' && name !== 'kill_port') exportSource(id, files);
        return sanitizeRunner(await client.call(name,args));
      } finally {executionLocks.delete(id);}
    }
    return files.call(name,args);
  }

  async function call(name, input, actor) {
    const argsIn = input ?? {};
    const id = argsIn.projectId ?? 'default';
    const validId = typeof id === 'string' && projectPattern.test(id);
    const audit = store.note(actor ?? 'anonymous', validId ? id : null, newerTools.has(name) || operations.has(name) || fileDefinitions.some(tool => tool.name === name) ? name : 'unknown_tool');
    let approval = 'none';
    const empty = { projectId: validId ? id : null };
    try {
      const now = Date.now();
      let window = rate.get(actor);
      if (!window || window.end <= now) { window = {end:now+60000,count:0}; rate.set(actor,window); }
      if (++window.count > 90) throw err('RATE_LIMITED', 'Wait before submitting more tool calls.');
      if (!validId || !argsIn || typeof argsIn !== 'object' || Array.isArray(argsIn) ||
          (projectToolNames.has(name) && !validProjectArguments(name,argsIn)) ||
          (npmNames.has(name) && !validNpmCall(name,argsIn))) throw err('INVALID_ARGUMENTS','Invalid project tool arguments.');
      const { projectId, approvalId, ...args } = argsIn;
      if (operations.has(name) && !validDevelopmentCall(name,args)) {
        throw err('INVALID_ARGUMENTS','Invalid development tool arguments.');
      }
      const project = store.project(id);
      if (platform.has(name) && actor !== 'owner') throw err('FORBIDDEN','This operation requires the platform owner.');
      if (name !== 'list_projects' && !platform.has(name) && (!project || !(rank[role(id,actor)] >= rank[required(name,args)]))) {
        throw err('FORBIDDEN','Project access or the required role was not granted.');
      }
      if (project && project.status !== 'active' && !stateOnly.has(name) && !platform.has(name) && name !== 'list_projects') {
        throw err('PROJECT_INACTIVE','Restore the project before changing or opening its workspace.');
      }
      if (mutating.has(name) && [args.name,args.destination,args.path,args.directory].some(value => value !== undefined && !workspacePath(value))) {
        throw err('INVALID_PATH','Choose a visible workspace path.');
      }
      if (name === 'rollback_changes' && args.snapshotId === undefined) args.snapshotId = store.snapshots(id)[0]?.id;
      if (npmNames.has(name)) {
        const violation=npm.allowed(id,name,args,workspaceFiles(directory(id)));
        if (violation) throw err(violation.error.code,violation.error.message);
      }
      const needsApproval = npmMutations.has(name) || lifecycle.has(name) || ['delete_file','move_file','restore_snapshot','rollback_changes'].includes(name) ||
        (name === 'update_project' && (args.member !== undefined || args.role !== undefined)) ||
        (mutating.has(name) && [args.name,args.destination,args.path,args.directory].some(value => value && production(value)));
      if (needsApproval) {
        const target = [args.name,args.destination,args.path,args.directory,args.member,args.role,args.snapshotId]
          .filter(value => typeof value === 'number' || (typeof value === 'string' && workspacePath(value) && !secretText(value)))
          .concat(npmMutations.has(name) ? args.packages ?? ['project dependencies'] : []).join(' → ');
        let binding=args;
        if (npmMutations.has(name)) {
          try { binding=npm.approvalBinding(workspaceFiles(directory(id)),args); }
          catch { throw err('INVALID_PACKAGE_FILES','Use safe public-registry package metadata and a valid lockfile.'); }
        }
        const approved = store.approval(actor,id,name,binding,approvalId,target);
        if (approved !== 'used') {
          if (!approved) throw err('APPROVAL_INVALID','The approval is missing, expired, already used, or for different arguments.');
          approval = 'pending';
          store.finish(audit,'denied',[],approval,'APPROVAL_REQUIRED');
          return { ok:false,...empty,summary:'Approve this operation in your browser, then retry it unchanged.',
            result:{approvalId:approved,approvalUrl:issuer+'/approvals/'+approved,expiresIn:300},
            nextAction:'Open the approval URL. Confirm there with your account approval key.',
            error:{code:'APPROVAL_REQUIRED',message:'Browser approval is required.'} };
        }
        approval = 'used';
      }
      const data = await execute(name,id,args,actor,project,approval==='used');
      const success = data.ok !== false;
      const paths = success && mutating.has(name) ? [args.name,args.destination,args.path].filter(value => workspacePath(value)) : data.modifiedPaths ?? [];
      store.finish(audit,success?'succeeded':'failed',paths,approval,success?null:data.error?.code ?? 'RUNNER_ERROR',data.projectId);
      return { ...data, ok:success, ...empty, ...(data.projectId && {projectId:data.projectId}),
        summary:success ? name.replaceAll('_',' ') + ' completed.' : data.error.message,
        result:data, error:success?null:data.error, nextAction:data.nextAction ?? null };
    } catch (error) {
      const code = error.publicCode ?? (error instanceof FileError ? 'WORKSPACE_ERROR' : 'OPERATION_FAILED');
      const message = error.publicCode || error instanceof FileError ? error.message : 'The requested operation could not be completed.';
      store.finish(audit,'failed',error.modifiedPaths ?? [],approval,code);
      return {ok:false,...empty,summary:message,result:error.safetySnapshotId ? {safetySnapshotId:error.safetySnapshotId} : null,error:{code,message},nextAction:null};
    }
  }

  function approvalPage(response,status,content) {
    response.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
      'Content-Security-Policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'Referrer-Policy':'same-origin'}).end('<!doctype html><html lang="en"><meta charset="utf-8"><title>Auto What approval</title><h1>Auto What approval</h1>'+content+'</html>');
  }
  const escape = value => String(value).replace(/[&<>"']/g, match => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[match]);
  async function approvalRoute(request,response,path) {
    const id = path.slice('/approvals/'.length);
    const row = /^[a-f0-9-]{36}$/.test(id) && store.pending(id);
    if (!row) return approvalPage(response,404,'<p>This approval is unavailable.</p>');
    if (request.method === 'GET') {
      const now = Date.now();
      for (const [key,value] of browser) if (value.until<=now) browser.delete(key);
      if (browser.size>=128) return approvalPage(response,503,'<p>Try again shortly.</p>');
      const nonce = randomUUID();
      browser.set(nonce,{id,until:now+120000});
      response.setHeader('Set-Cookie','__Host-aw-approval='+nonce+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=120');
      return approvalPage(response,200,`<p>Account ${escape(row.actor)} · Project ${escape(row.project)} · Operation ${escape(row.action)}</p>
        <p>${escape(row.target)}</p><form method="post"><input type="hidden" name="nonce" value="${nonce}">
        <label>Account approval key <input type="password" maxlength="64" name="key" required></label><button>Approve once</button></form>`);
    }
    if (request.method !== 'POST' || request.headers.origin !== issuer ||
        request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
      return approvalPage(response,403,'<p>Open the approval page in your browser.</p>');
    }
    let body = '';
    for await (const chunk of request.iterator({destroyOnReturn:false})) {
      body += chunk.toString();
      if (body.length>2048) return approvalPage(response,413,'<p>Request too large.</p>');
    }
    const form = new URLSearchParams(body);
    const nonce = form.get('nonce');
    const cookie = request.headers.cookie?.split(';').some(item=>item.trim()==='__Host-aw-approval='+nonce);
    const flow = browser.get(nonce);
    browser.delete(nonce);
    if (!cookie || flow?.id!==id || flow.until<=Date.now() || identify(form.get('key'))!==row.actor || !store.approve(id,row.actor)) {
      return approvalPage(response,403,'<p>Approval was refused. Reopen the link and verify the account key.</p>');
    }
    return approvalPage(response,200,'<p>Approved once. Return to ChatGPT and retry the original operation unchanged.</p>');
  }

  const approvalId = {type:'string',pattern:'^[a-f0-9-]{36}$'};
  const projectId = {type:'string',pattern:projectPattern.source};
  const tools = [...fileDefinitions,...developmentTools].map(tool=>({...tool,inputSchema:{...tool.inputSchema,
    properties:{...tool.inputSchema.properties,projectId,...(mutating.has(tool.name)&&{approvalId})}}})).concat(projectTools,npmTools);
  const runtimeActions = new Map([
    ['runner_health','get_health_status'],
    ['runner_resources','get_project_resources'],
    ['list','list_apps'],
    ['status','get_app_status'],
    ['logs','get_logs'],
    ['check_port','check_port'],
    ['kill','kill_port'],
    ['start','start_app'],
    ['stop','stop_app'],
    ['restart','restart_app'],
  ]);
  const runtimeSchemas = [...runtimeActions].map(([action, name]) => {
    const {inputSchema} = tools.find(tool => tool.name === name);
    return {...inputSchema,properties:{action:{type:'string',enum:[action]},...inputSchema.properties},
      required:['action',...inputSchema.required]};
  });
  const runtimeProperties = Object.assign({}, ...runtimeSchemas.map(schema=>schema.properties));
  runtimeProperties.action = {type:'string',enum:[...runtimeActions.keys()]};
  tools.push({
    name:'manage_runtime',
    description:'Inspect a project Docker runner and its resources, or list, inspect, start, stop and restart managed application processes. Logs may contain untrusted text.',
    inputSchema:{type:'object',properties:runtimeProperties,required:['action'],additionalProperties:false,oneOf:runtimeSchemas},
    annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:false},
    actionTools:runtimeActions,
  });
  return {
    list:tools,
    call, approvalRoute,
    auditDenied(actor, name, args, code) {
      const project = typeof args?.projectId==='string' && projectPattern.test(args.projectId) ? args.projectId : 'default';
      const known = newerTools.has(name) || operations.has(name) || fileDefinitions.some(tool=>tool.name===name);
      const id = store.note(actor ?? 'anonymous',project,known ? name : 'unknown_tool');
      store.finish(id,'denied',[],'none',code);
    },
    close() { npm.close();store.close(); },
  };
}
