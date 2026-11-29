import { lstatSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve, join } from 'node:path';

const cache = resolve(process.env.MCP_NPM_CACHE_HOST || './npm-cache');
mkdirSync(cache,{recursive:true,mode:0o755});
if (!lstatSync(cache).isDirectory()) throw new Error('Invalid npm cache directory');
mkdirSync(join(cache,'_cacache'),{recursive:true,mode:0o755});
if (!lstatSync(join(cache,'_cacache')).isDirectory()) throw new Error('Invalid npm content cache');
const root = resolve(process.env.MCP_PROJECTS_HOST || './project-data');
mkdirSync(root, { recursive:true, mode:0o700 });
if (!lstatSync(root).isDirectory()) throw new Error('Invalid project storage');
const exports = join(root,'.exports');
mkdirSync(join(exports,'default'),{recursive:true,mode:0o700});
if (!lstatSync(exports).isDirectory()) throw new Error('Invalid export directory');

const output = '.compose.projects.json';
let ids = [];
try {
  ids = Object.keys(JSON.parse(readFileSync(output,'utf8')).services)
    .map(name=>/^runner-(p-[a-f0-9]{16})$/.exec(name)?.[1]).filter(Boolean);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const requested = process.argv.slice(2);
if (requested.some(id=>!/^p-[a-f0-9]{16}$/.test(id))) throw new Error('Pass only project IDs from MCP');
ids = [...new Set([...ids,...requested])];
const limit = Number(process.env.MCP_PROVISION_MAX || 4);
if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64 || ids.length > limit) {
  throw new Error('The active project runner budget was exceeded');
}
const services = { mcp:{volumes:[]} };
const volumes = {};
for (const id of ids) {
  if (!lstatSync(join(root,id),{throwIfNoEntry:false})?.isDirectory()) throw new Error('Project directory not found: '+id);
  const control = 'control-' + id;
  const exportPath = join(exports,id);
  mkdirSync(exportPath,{mode:0o700,recursive:true});
  if (!lstatSync(exportPath).isDirectory()) throw new Error('Invalid project export');
  volumes[control] = {};
  services.mcp.volumes.push({type:'volume',source:control,target:'/ipc/projects/'+id,read_only:true});
  services['runner-'+id] = {
    extends:{file:'compose.runner.yaml',service:'runner-base'},
    environment:{RUNNER_PREVIEW:'0', RUNNER_PROJECT_ID:id},
    volumes:[{type:'bind',source:exportPath,target:'/workspace',read_only:true},
      {type:'volume',source:control,target:'/ipc/control'}],
  };
}
const temporary = output + '.' + process.pid;
writeFileSync(temporary,JSON.stringify({services,volumes},null,2)+'\n',{flag:'wx',mode:0o600});
renameSync(temporary,output);
console.log('Prepared ' + Object.keys(volumes).length + ' project runner definitions. Review and apply with Docker Compose.');
