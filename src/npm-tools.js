import { secretText } from './sensitive.js';

export const npmMutations = new Set(['npm_install','npm_uninstall','npm_update','npm_ci']);
export const npmRegistry = new Set(['npm_info','npm_outdated','npm_audit']);
const names = '[a-z0-9][a-z0-9._-]{0,105}';
const packageName = `(?:@${names}/)?${names}`;
const version = '[0-9]+(?:\\.[0-9]+){2}(?:-[a-zA-Z0-9.-]+)?(?:\\+[a-zA-Z0-9.-]+)?';
export const validPackage = value => new RegExp(`^(?:${packageName})$`).test(value);
const specs = new RegExp(`^(?:${packageName})(?:@${version})?$`);
export const directorySafe = path => typeof path === 'string' && path.startsWith('/') && path.length <= 1024 &&
  path.split('/').slice(1).filter(Boolean).every(piece => /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(piece));

const directory = {type:'string',maxLength:1024,description:'Absolute path inside the project workspace, defaults to /'};
const packages = pattern => ({type:'array',maxItems:10,items:{type:'string',pattern,maxLength:200}});
const jobId = {type:'string',pattern:'^[a-f0-9-]{36}$'};
const definitions = [
  ['npm_install','Install dependencies from the approved offline cache. Specific public packages accept exact versions. Returns a job ID.',{packages:packages(specs.source)},[],'write'],
  ['npm_uninstall','Remove specified dependencies and update manifest and lockfile. Returns a job ID.',{packages:{...packages(`^${packageName}$`),minItems:1}},['packages'],'write'],
  ['npm_update','Update dependencies within declared ranges from the approved offline cache. Returns a job ID.',{packages:packages(`^${packageName}$`)},[],'write'],
  ['npm_list','Install from the lockfile in a temporary checkout and list installed dependencies. Returns a job ID.',{},[],'read'],
  ['npm_outdated','Compare locked direct dependency versions against the public npm latest tags.',{},[],'read'],
  ['npm_audit','Check locked public dependencies against npm registry advisories. Requires registry lookups enabled.',{},[],'read'],
  ['npm_run_script','Run a script explicitly approved for this project in an offline disposable checkout. Returns a job ID.',{script:{type:'string',pattern:'^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$'}},['script'],'script'],
  ['npm_info','Look up public package metadata through the fixed npm registry.',{package:{type:'string',pattern:`^${packageName}$`,maxLength:200}},['package'],'read'],
  ['npm_ci','Install exactly the locked dependencies in a clean disposable checkout. Returns a job ID.',{},[],'write'],
  ['runtime_check','Report Node.js, npm and optional Chromium, git and Python binaries in the project runner.',{},[],'read'],
  ['get_npm_job','Read status, exit code and bounded output for one of your npm jobs.',{jobId},['jobId'],'read'],
  ['cancel_npm_job','Cancel one of your running npm jobs and discard pending source changes.',{jobId},['jobId'],'cancel'],
];

export const npmTools = definitions.map(([name,description,properties,required,scope]) => ({
  name,description,requiredScope:'npm:'+scope,
  inputSchema:{type:'object',properties:{
    projectId:{type:'string',pattern:'^(default|p-[a-f0-9]{16})$'},directory,...properties,
    ...(npmMutations.has(name)&&{approvalId:jobId}),
  },required,additionalProperties:false},
  annotations:{readOnlyHint:['npm_info','npm_outdated','npm_audit','runtime_check','get_npm_job'].includes(name),
    openWorldHint:npmRegistry.has(name),destructiveHint:npmMutations.has(name)||scope==='script'||scope==='cancel'},
}));
export const npmNames = new Set(npmTools.map(tool=>tool.name));

function matches(value,schema) {
  if (schema.type==='array') return Array.isArray(value) && value.length >= (schema.minItems??0) &&
    value.length<=schema.maxItems && value.every(item=>matches(item,schema.items)) && new Set(value).size===value.length;
  return typeof value==='string' && value.isWellFormed() && value.length<=(schema.maxLength??120) &&
    (!schema.pattern || new RegExp(schema.pattern).test(value));
}
export function validNpmCall(name,args) {
  const schema=npmTools.find(tool=>tool.name===name)?.inputSchema;
  return !!schema && !!args && typeof args==='object' && !Array.isArray(args) &&
    schema.required.every(key=>Object.hasOwn(args,key)) && Object.entries(args).every(([key,value])=>
      Object.hasOwn(schema.properties,key) && matches(value,schema.properties[key])) &&
    (args.directory===undefined || directorySafe(args.directory));
}

const exactRange=new RegExp(`^[~^]?${version}$`);
const safeRange = value => typeof value==='string' && value.length <= 100 &&
  (exactRange.test(value) || (/^(?:latest|next|beta|alpha|canary|[0-9xX*~^<>=vV. +|\-]+)$/.test(value) && /[0-9xX*]|^(latest|next|beta|alpha|canary)$/.test(value)));
const dependencyFields=['dependencies','devDependencies','optionalDependencies','peerDependencies'];

export function parsePackageFiles(manifestText,lockText) {
  if (typeof manifestText!=='string' || secretText(manifestText) || (lockText && secretText(lockText))) throw new Error('Sensitive package metadata');
  const manifest=JSON.parse(manifestText);
  if (!manifest || typeof manifest!=='object' || Array.isArray(manifest) ||
      ['workspaces','overrides','bundledDependencies','bundleDependencies'].some(key=>Object.hasOwn(manifest,key))) {
    throw new Error('Workspaces, overrides and bundled dependencies are disallowed');
  }
  function checkDependencies(entry) {
    for (const key of dependencyFields) {
      const values=entry[key];
      if (values===undefined) continue;
      if (!values || typeof values!=='object'||Array.isArray(values) ||
          Object.entries(values).some(([name,range])=>!validPackage(name)||!safeRange(range))) {
        throw new Error('Only public registry dependency names and semver ranges are allowed');
      }
    }
  }
  checkDependencies(manifest);
  if (!lockText) return {manifest};
  const lock=JSON.parse(lockText);
  if (![2,3].includes(lock.lockfileVersion) || !lock.packages || !Object.hasOwn(lock.packages,'')) throw new Error('A modern npm lockfile is required');
  for (const [location,entry] of Object.entries(lock.packages)) {
    if (!entry || typeof entry!=='object'||Array.isArray(entry)) throw new Error('Invalid lockfile entry');
    checkDependencies(entry);
    if (!location) continue;
    let url;
    try { url=new URL(entry.resolved); } catch { throw new Error('Lockfile requires public npm tarballs'); }
    if (!location.startsWith('node_modules/') || location.split('/').some(part=>part==='..'||part==='.')) throw new Error('Invalid dependency path');
    if (entry.link || entry.inBundle || url.origin!=='https://registry.npmjs.org' || url.username || url.password ||
        url.search || url.hash || !url.pathname.endsWith('.tgz') || !/^sha(?:1|256|384|512)-[A-Za-z0-9+/=]+$/.test(entry.integrity??'') ||
        !new RegExp(`^${version}$`).test(entry.version??'')) throw new Error('Lockfile must pin public npm tarballs with integrity');
  }
  // npm v2 has a second legacy dependency graph. Convert only after checking the modern graph.
  lock.lockfileVersion=3;
  delete lock.dependencies;
  return {manifest, lock};
}
