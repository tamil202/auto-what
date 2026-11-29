import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, chownSync, closeSync, constants, cpSync, fstatSync, mkdtempSync, openSync, readFileSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { npmMutations, validNpmCall } from './npm-tools.js';
import { validDevelopmentCall } from './dev-tools.js';
import { fdPath, openWorkspaceDirectory } from './workspace.js';

const appPort = 2211;
const historySize = 12;
const logLimit = 8192;
const commandTimeout = 20_000;
const appTimeout = 30 * 60_000;
const gracePeriod = 900;
const scriptPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,114}\.(js|mjs|cjs)$/;

export const failure = (code, message) => ({ ok: false, error: { code, message } });
const success = data => ({ ok: true, ...data });

function tail(state, chunk) {
  const old = state.buffer;
  state.truncated ||= old.length + chunk.length > logLimit;
  state.buffer = chunk.length >= logLimit ? Buffer.from(chunk.subarray(-logLimit)) :
    Buffer.concat([old.subarray(Math.max(0, old.length + chunk.length - logLimit)), chunk]);
}

export function portAvailable(port) {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', error => error.code === 'EADDRINUSE' ? resolve(false) : reject(error));
    socket.listen({ host: '0.0.0.0', port, exclusive: true }, () => socket.close(() => resolve(true)));
  });
}

function appListening(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = result => { socket.destroy(); resolve(result); };
    socket.setTimeout(300, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function signalGroup(pid, signal) {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

export function createProcessManager({
  root, launcher, uid, gid, available = portAvailable, listening = appListening,
  commandDeadline = commandTimeout, disposable = false, projectId = 'default',
  npmDeadline = 90000, npmCache, npmHydrate = false,
}) {
  const node = process.execPath;
  const npm = join(dirname(node), 'npm');
  const worker = fileURLToPath(new URL('./npm-worker.js',import.meta.url));
  const apps = new Map();
  const npmJobs = new Map();
  const processes = new Set();
  let changing = false;
  let commandRunning = false;
  let closing = false;

  function spawnJob(kind, executable, args, directory, script, timeout, onExit, options = {}) {
    if (closing) throw new Error('Runner is shutting down');
    let directoryFd;
    let scratch;
    let child;
    let checkout;
    try {
      if (disposable && !options.versionOnly) {
        scratch = mkdtempSync('/tmp/mcp-job-');
        chmodSync(scratch, 0o711);
        checkout = join(scratch, 'workspace');
        cpSync(root, checkout, { recursive:true });
        function transfer(path) {
          chmodSync(path, 0o700);
          for (const entry of readdirSync(path, {withFileTypes:true})) {
            const child = join(path,entry.name);
            if (entry.isDirectory()) transfer(child);
            else if (entry.isFile()) { chmodSync(child,0o600); chownSync(child,uid,gid); }
            else throw new Error('Unsafe execution export');
          }
          chownSync(path,uid,gid);
        }
        transfer(checkout);
      }
      directoryFd = openWorkspaceDirectory(options.versionOnly ? '/' : checkout ?? root, directory);
      if (script) {
        if (!scriptPattern.test(script)) throw new Error('Invalid script');
        const fd = openSync(join(fdPath(directoryFd), script), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid script');
        } finally { closeSync(fd); }
      }
      const invocation = options.hydrate ? [node,worker,'hydrate',executable,...args] : [executable,...args];
      child = spawn(launcher, [kind, ...invocation], {
        uid, gid, shell: false, detached: true,
        stdio: ['ignore', 'pipe', 'pipe', directoryFd],
        env: {
          AUTO_WHAT_PROJECT_ID: projectId,
          ...(npmCache && { AUTO_WHAT_NPM_CACHE:npmCache }),
          PATH: `${dirname(node)}:/usr/bin:/bin`,
          HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8', CI: 'true',
          npm_config_cache: '/tmp/npm-cache', npm_config_offline: 'true',
          npm_config_userconfig: '/dev/null', npm_config_globalconfig: '/etc/auto-what/npmrc',
          NODE_OPTIONS: '--max-old-space-size=96',
          ...(kind === 'app' && { PORT: String(appPort), HOST: '127.0.0.1' }),
        },
      });
    } catch (error) {
      if (scratch) rmSync(scratch,{recursive:true,force:true});
      throw error;
    } finally {
      if (directoryFd !== undefined) closeSync(directoryFd);
    }

    const stdout = { buffer: Buffer.alloc(0), truncated: false };
    const stderr = { buffer: Buffer.alloc(0), truncated: false };
    child.stdout.on('data', chunk => tail(stdout, chunk));
    child.stderr.on('data', chunk => tail(stderr, chunk));
    let exitError;
    child.once('error', error => { exitError = error.code ?? 'SPAWN_FAILED'; });
    let stopping;
    let timedOut = false;
    let exited = false;
    const job = {
      pid: child.pid ?? null,
      logs: () => ({
        stdout: stdout.buffer.toString('utf8'), stderr: stderr.buffer.toString('utf8'),
        truncated: stdout.truncated || stderr.truncated,
      }),
      stop() {
        if (stopping || exited) return stopping ?? Promise.resolve();
        signalGroup(job.pid, 'SIGTERM');
        stopping = Promise.race([job.done, delay(gracePeriod)]).then(async () => {
          if (!exited) signalGroup(job.pid, 'SIGKILL');
          await job.done;
        });
        return stopping;
      },
    };
    processes.add(job);
    const timer = setTimeout(() => {
      timedOut = true;
      job.stop().catch(() => {});
    }, timeout);
    timer.unref();

    child.once('exit', () => {
      exited = true;
      // The launcher prevents descendants from leaving the group. Kill stragglers
      // before waiting for inherited stdout/stderr descriptors to close.
      signalGroup(job.pid, 'SIGKILL');
    });
    job.done = new Promise(resolve => child.once('close', (exitCode, signal) => {
      exited = true;
      clearTimeout(timer);
      processes.delete(job);
      const artifacts = {};
      let artifactError = false;
      if (options.collect && checkout && exitCode===0 && !timedOut) {
        let dir;
        try {
          dir=openWorkspaceDirectory(checkout,directory);
          for (const name of ['package.json','package-lock.json']) {
            const fd=openSync(join(fdPath(dir),name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
            try {
              const stat=fstatSync(fd);
              if (!stat.isFile()||stat.nlink!==1||stat.size>65536) throw new Error();
              artifacts[name]=readFileSync(fd,'utf8');
            } finally { closeSync(fd); }
          }
        } catch { artifactError=true; } finally { if (dir!==undefined) closeSync(dir); }
      }
      if (scratch) {
        const cleanup = spawn('/bin/rm', ['-rf', '--', join(scratch, 'workspace')], {
          uid, gid, shell:false, stdio:'ignore', env:{ PATH:'/usr/bin:/bin' },
        });
        const removeRoot = () => {
          try { rmdirSync(join(scratch,'workspace')); } catch {}
          try { rmdirSync(scratch); } catch {}
        };
        cleanup.once('error', removeRoot);
        cleanup.once('close', removeRoot);
      }
      const result = { exitCode, signal, timedOut, ...(exitError && { spawnError: exitError }), ...(artifactError && { artifactError:true }), ...job.logs(),
        ...(options.collect && !artifactError && exitCode===0 && { artifacts }) };
      onExit?.(result);
      resolve(result);
    }));
    return job;
  }

  function commandSpec(command, args) {
    if (args.length === 1 && args[0] === '--version') return { args };
    if (command === 'node') {
      const script = args.length === 1 ? args[0] : args.length === 2 && args[0] === '--check' ? args[1] : '';
      if (scriptPattern.test(script)) {
        return { args: args.length === 1 ? ['./' + script] : ['--check', './' + script], script };
      }
    } else if ((args.length === 1 && args[0] === 'test') ||
        (args.length === 2 && args[0] === 'run' && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$/.test(args[1]))) {
      return { args: ['--offline', '--no-update-notifier', ...args] };
    }
    return undefined;
  }

  async function run(input) {
    const command = commandSpec(input.command, input.args);
    if (!command) return failure('COMMAND_NOT_ALLOWED', 'The command or arguments are not allowlisted');
    if (commandRunning || changing || [...apps.values()].some(app => app.status === 'running')) {
      return failure('COMMAND_BUSY', 'Stop the managed application before running a separate command');
    }
    commandRunning = true;
    try {
      const executable = input.command === 'node' ? node : npm;
      const versionOnly = input.args.length === 1 && input.args[0] === '--version' &&
        (input.directory === undefined || input.directory === '/');
      const job = spawnJob('command', executable, command.args, input.directory ?? '/', command.script, commandDeadline, undefined, {
        versionOnly,hydrate:npmHydrate && input.command==='npm' && input.args[0]!=='--version',
      });
      const result = await job.done;
      if (result.timedOut) return { ...failure('TIMEOUT', 'Command exceeded 20 seconds'), ...result };
      if (result.spawnError || result.exitCode !== 0) return { ...failure('COMMAND_FAILED', 'Command did not complete successfully'), ...result };
      return success(result);
    } catch {
      return failure('INVALID_EXECUTION_PATH', 'Could not open the selected workspace directory or script');
    } finally { commandRunning = false; }
  }

  function status(app) {
    const running = ['starting', 'running', 'stopping'].includes(app.status);
    return {
      appId: app.id, status: app.status, directory: app.directory, script: app.script, port: appPort,
      pid: running ? app.job?.pid ?? null : null,
      uptimeSeconds: running ? Math.max(0, Math.floor((Date.now() - app.startedAt) / 1000)) : 0,
      exitCode: app.result?.exitCode ?? null, signal: app.result?.signal ?? null,
    };
  }

  async function launch(app) {
    if ([...apps.values()].some(item => ['starting', 'running', 'stopping'].includes(item.status)) ||
        !(await available(appPort))) return failure('PORT_IN_USE', 'Port 2211 is already in use');

    app.status = 'starting';
    app.result = undefined;
    app.startedAt = Date.now();
    try {
      app.job = spawnJob('app', node, ['./' + app.script], app.directory, app.script, appTimeout, result => {
        app.result = result;
        app.status = app.status === 'stopping' ? 'stopped' : result.timedOut ? 'expired' : 'exited';
      }, {hydrate:npmHydrate});
    } catch {
      app.status = 'failed';
      return { ...failure('INVALID_EXECUTION_PATH', 'Could not open the selected workspace directory or script'), app: status(app) };
    }

    const until = Date.now() + (npmHydrate ? 19000 : 4000);
    while (app.status === 'starting' && Date.now() < until) {
      if (await listening(appPort) && app.status === 'starting') {
        app.status = 'running';
        return success({ app: status(app) });
      }
      await delay(100);
    }
    if (app.status === 'starting') {
      await app.job.stop();
      app.status = 'failed';
    }
    return { ...failure('APP_NOT_READY', 'Application did not stay listening on port 2211'), app: status(app), ...app.job.logs() };
  }

  async function stop(app) {
    if (app.status === 'running' || app.status === 'starting') {
      app.status = 'stopping';
      await app.job.stop();
    }
    return success({ app: status(app) });
  }

  async function change(operation) {
    if (changing || commandRunning) return failure('APP_BUSY', 'Another execution operation is in progress');
    changing = true;
    try { return await operation(); } finally { changing = false; }
  }

  function npmCall(name,input) {
    if (name==='get_npm_job'||name==='cancel_npm_job') {
      const item=npmJobs.get(input.jobId);
      if (!item) return failure('JOB_NOT_FOUND','No npm job matches that ID');
      if (name==='cancel_npm_job' && item.status==='running') {
        item.status='cancelling';
        item.process.stop().catch(()=>{});
      }
      return success({ jobId:input.jobId,status:item.status,...item.process?.logs(),...item.result });
    }
    if (!disposable || !validNpmCall(name,input) || name==='npm_info'||name==='npm_outdated'||name==='npm_audit') {
      return failure('INVALID_ARGUMENTS','Invalid npm runner operation');
    }
    if (commandRunning || changing || [...apps.values()].some(app=>app.status==='running')) {
      return failure('COMMAND_BUSY','Stop the managed app or wait for the current job');
    }
    commandRunning=true;
    const jobId=randomUUID();
    const item={status:'running'};
    try {
      item.process=spawnJob('npm',node,[worker,name,JSON.stringify(input)],input.directory??'/',undefined,npmDeadline,result=>{
        commandRunning=false;
        item.status=item.status==='cancelling'?'cancelled':result.timedOut?'timed_out':
          result.exitCode===0&&!result.artifactError?'completed':'failed';
        item.result=result;
      },{collect:npmMutations.has(name)&&name!=='npm_ci'});
      npmJobs.set(jobId,item);
      if (npmJobs.size>historySize) npmJobs.delete(npmJobs.keys().next().value);
      return success({jobId,status:'running'});
    } catch {
      commandRunning=false;
      return failure('INVALID_EXECUTION_PATH','Could not start the npm job in that directory');
    }
  }

  return {
    async call(name, input = {}) {
      if (validNpmCall(name,input)) return closing ? failure('RUNNER_STOPPING','Runner is shutting down') : npmCall(name,input);
      if (!validDevelopmentCall(name, input)) return failure('INVALID_ARGUMENTS', 'Invalid development tool arguments');
      if (closing) return failure('RUNNER_STOPPING', 'Runner is shutting down');
      if (name === 'run_command') return run(input);
      if (name === 'list_apps') return success({ apps: [...apps.values()].map(status) });
      if (name === 'check_port') return success({ port: input.port, available: await available(input.port) });
      if (name === 'kill_port') return change(async () => {
        const app = [...apps.values()].find(item => item.status === 'running' || item.status === 'starting');
        if (app) return { ...await stop(app), port:input.port, stopped:true };
        if (await available(input.port)) return success({ port:input.port, stopped:false, available:true });
        return failure('PORT_IN_USE', 'The port is occupied without a managed app record');
      });
      if (name === 'start_app') return change(async () => {
        const app = { id: randomUUID(), script: input.script, directory: input.directory ?? '/', status: 'new' };
        const result = await launch(app);
        if (app.status !== 'new') {
          apps.set(app.id, app);
          if (apps.size > historySize) apps.delete(apps.keys().next().value);
        }
        return result;
      });

      const app = apps.get(input.appId);
      if (!app) return failure('APP_NOT_FOUND', 'No app matches that ID in this runner');
      if (name === 'get_app_status') return success({ app: status(app) });
      if (name === 'get_logs') return success({ appId: app.id, ...app.job?.logs() });
      if (name === 'stop_app') return change(() => stop(app));
      return change(async () => { await stop(app); return launch(app); });
    },
    async close() {
      closing = true;
      await Promise.allSettled([...processes].map(job => job.stop()));
    },
  };
}
