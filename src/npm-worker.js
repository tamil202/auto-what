import { spawn } from 'node:child_process';
import { accessSync, constants, cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inspectNpmCache } from './npm-cache.js';
import { npmMutations, parsePackageFiles, validNpmCall } from './npm-tools.js';

const npm=join(dirname(process.execPath),'npm');
const flags=['--offline','--ignore-scripts','--no-audit','--no-fund','--no-update-notifier',
  '--logs-max=0','--registry=https://registry.npmjs.org','--global=false','--workspaces=false',
  '--userconfig=/dev/null','--globalconfig=/etc/auto-what/npmrc','--no-progress',
  '--allow-git=none','--allow-file=none','--allow-directory=none','--allow-remote=none'];
function prepareCache() {
  const source=process.env.AUTO_WHAT_NPM_CACHE && join(process.env.AUTO_WHAT_NPM_CACHE,'_cacache');
  const cache=mkdtempSync('.aw-npm-cache-');
  if (source && existsSync(source)) {
    inspectNpmCache(source);
    cpSync(source,join(cache,'_cacache'),{recursive:true});
  }
  flags.push('--cache='+join(process.cwd(),cache));
}

function child(executable,args,stdio='inherit') {
  return new Promise((resolve,reject)=>{
    const proc=spawn(executable,args,{shell:false,stdio});
    proc.once('error',reject);
    proc.once('close',(code,signal)=>resolve(code ?? (signal?1:126)));
  });
}
const run=(...args)=>child(npm,[...flags,...args]);
function packageFiles() {
  if (existsSync('npm-shrinkwrap.json')) throw new Error('npm shrinkwrap is unsupported');
  return parsePackageFiles(readFileSync('package.json','utf8'),
    existsSync('package-lock.json') ? readFileSync('package-lock.json','utf8') : undefined);
}

async function main() {
  const [operation,payload,...forward]=process.argv.slice(2);
  if (operation==='hydrate') {
    if (existsSync('package-lock.json')) {
      prepareCache();
      const {lock}=packageFiles();
      writeFileSync('package-lock.json',JSON.stringify(lock,null,2)+'\n');
      const code=await run('ci');
      if (code!==0) return code;
    }
    if (![process.execPath,npm].includes(payload)) return 2;
    return child(payload,forward);
  }
  const args=JSON.parse(payload);
  if (!validNpmCall(operation,args)) return 2;
  if (operation==='runtime_check') {
    const binaries={};
    for (const [name,paths] of Object.entries({
      chromium:['/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome'],
      git:['/usr/bin/git'],python3:['/usr/bin/python3'],
    })) binaries[name]=paths.some(path=>{try{ accessSync(path,constants.X_OK);return true; } catch {return false;}});
    writeFileSync(1,JSON.stringify({ node:process.version, ...binaries })+'\n');
    return run('--version');
  }
  prepareCache();
  const {manifest,lock}=packageFiles();
  if (lock) writeFileSync('package-lock.json',JSON.stringify(lock,null,2)+'\n');
  if (operation==='npm_ci'||operation==='npm_list'||operation==='npm_run_script') {
    if (operation==='npm_run_script' && !Object.hasOwn(manifest.scripts??{},args.script)) {
      writeFileSync(2,'Requested script is not present in package.json.\n');
      return 2;
    }
    if (!lock && operation!=='npm_run_script') {
      writeFileSync(2,'A committed package-lock.json is required.\n');
      return 2;
    }
    if (lock) {
      const code=await run('ci');
      if (code!==0 || operation==='npm_ci') return code;
    }
    return operation==='npm_list' ? run('ls','--depth=0','--json') : run('run',args.script);
  }
  const packages=args.packages??[];
  const command={npm_install:'install',npm_uninstall:'uninstall',npm_update:'update'}[operation];
  if (!command) return 2;
  const code=await run(command,...(operation==='npm_install'?['--save-exact']:[]),...packages);
  if (code===0 && npmMutations.has(operation)) packageFiles();
  return code;
}

try { process.exitCode=await main(); }
catch { writeFileSync(2,'The project package files or npm runtime failed validation.\n'); process.exitCode=2; }
