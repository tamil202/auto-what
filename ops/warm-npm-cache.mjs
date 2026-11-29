import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, closeSync, copyFileSync, cpSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { readNpmPolicy } from '../src/npm-project.js';
import { directorySafe, parsePackageFiles } from '../src/npm-tools.js';
import { inspectNpmCache } from '../src/npm-cache.js';
import { fdPath, openWorkspaceDirectory } from '../src/workspace.js';

const [directory, option, ...extra] = process.argv.slice(2);
const verifyOnly = option === '--verify-only';
const policy = readNpmPolicy(process.env.MCP_NPM_POLICIES).default;
if (extra.length || (option !== undefined && !verifyOnly) || !directorySafe(directory) ||
    !policy?.operations?.includes('npm_install') || !policy.directories?.includes(directory)) {
  throw new Error('Pass an exact default-project directory explicitly authorized for npm_install');
}
const source = openWorkspaceDirectory(process.env.MCP_WORKSPACE_HOST || './workspace', directory);
const cache = resolve(process.env.MCP_NPM_CACHE_HOST || './npm-cache');
const destination = join(cache,'_cacache');
const staging = mkdtempSync(join(tmpdir(),'aw-cache-warm-'));
const lockPath = join(cache,'.warm-lock');
let locked = false;

function readProjectFile(name, optional = false) {
  let fd;
  try {
    fd = openSync(join(fdPath(source),name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink!==1 || stat.size>65536) throw new Error('Unsafe project package file');
    return readFileSync(fd,'utf8');
  } catch (error) {
    if (optional && error.code==='ENOENT') return undefined;
    throw error;
  } finally { if(fd!==undefined) closeSync(fd); }
}

const npm = join(dirname(process.execPath),'npm');
function install(cwd, stagedCache, online) {
  const options=['--ignore-scripts','--no-audit','--no-fund','--no-update-notifier','--logs-max=0',
    '--registry=https://registry.npmjs.org','--userconfig=/dev/null','--globalconfig=/etc/auto-what/npmrc',
    '--global=false','--workspaces=false','--allow-git=none','--allow-file=none','--allow-directory=none','--allow-remote=none',
    '--fetch-retries=0','--fetch-timeout=12000','--cache='+stagedCache];
  if (!online) options.push('--offline');
  return new Promise((resolve,reject)=>{
    const child=spawn(npm,[...options,'install'],{
      cwd,shell:false,stdio:'inherit',timeout:180000,killSignal:'SIGKILL',
      env:{PATH:dirname(process.execPath)+':/usr/bin:/bin',HOME:staging,CI:'true',LANG:'C.UTF-8',PUPPETEER_SKIP_DOWNLOAD:'true'},
    });
    child.once('error',reject);
    child.once('close',code=>code===0?resolve():reject(new Error(online?'Registry cache seed failed':'Offline install verification failed')));
  });
}

function publish(from,to) {
  for (const entry of readdirSync(from,{withFileTypes:true})) {
    const source = join(from,entry.name);
    const target = join(to,entry.name);
    if (entry.isDirectory()) {
      mkdirSync(target,{recursive:true,mode:0o755});
      if (!lstatSync(target).isDirectory()) throw new Error('Invalid cache destination directory');
      publish(source,target);
    } else {
      const temp = target+'.'+randomUUID()+'.tmp';
      try {
        copyFileSync(source,temp,constants.COPYFILE_EXCL);
        renameSync(temp,target);
      } finally { rmSync(temp,{force:true}); }
    }
  }
}

try {
  if (readProjectFile('npm-shrinkwrap.json',true)!==undefined) throw new Error('Shrinkwrap is unsupported');
  const manifest = readProjectFile('package.json');
  const {lock} = parsePackageFiles(manifest, readProjectFile('package-lock.json',true));
  const input = { 'package.json':manifest, ...(lock && {'package-lock.json':JSON.stringify(lock,null,2)+'\n'}) };
  mkdirSync(destination,{recursive:true,mode:0o755});
  inspectNpmCache(destination);
  mkdirSync(lockPath,{mode:0o700});
  locked = true;
  const stagedCache = join(staging,'cache');
  mkdirSync(stagedCache);
  cpSync(destination,join(stagedCache,'_cacache'),{recursive:true});
  const phases = verifyOnly ? [['offline',false]] : [['online',true],['offline',false]];
  for (const [name,online] of phases) {
    const cwd=join(staging,name);
    mkdirSync(cwd);
    for (const [file,text] of Object.entries(input)) writeFileSync(join(cwd,file),text,{mode:0o600});
    await install(cwd,stagedCache,online);
    const verified = parsePackageFiles(readFileSync(join(cwd,'package.json'),'utf8'),readFileSync(join(cwd,'package-lock.json'),'utf8'));
    for (const file of ['package.json','package-lock.json']) {
      if (Buffer.byteLength(readFileSync(join(cwd,file)))>65536) throw new Error('Generated package file exceeds the MCP writeback limit');
    }
    if (!online) {
      const packages = verified.lock.packages;
      const versions = ['whatsapp-web.js','qrcode','puppeteer'].flatMap(name=>{
        const version = packages['node_modules/'+name]?.version;
        return version ? [name+'@'+version] : [];
      });
      const report=inspectNpmCache(join(stagedCache,'_cacache'));
      if (!verifyOnly) publish(join(stagedCache,'_cacache'),destination);
      console.log(`Offline install verified${verifyOnly?'':' and cache published'}. ${Object.keys(packages).length-1} locked entries, ${report.bytes} cache bytes.`);
      if(versions.length) console.log(versions.join(', '));
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  closeSync(source);
  if (locked) rmSync(lockPath,{recursive:true,force:true});
  rmSync(staging,{recursive:true,force:true});
}
