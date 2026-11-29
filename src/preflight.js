import { cacheReport, matchingLock } from './dependency-cache.js';
import { directorySafe, parsePackageFiles } from './npm-tools.js';

const ecosystems=[
  ['npm',['package.json','package-lock.json','npm-shrinkwrap.json']],
  ['yarn',['yarn.lock']],['pnpm',['pnpm-lock.yaml','pnpm-workspace.yaml']],
  ['pip',['requirements.txt','pyproject.toml','Pipfile','Pipfile.lock']],
  ['maven',['pom.xml']],['gradle',['build.gradle','build.gradle.kts','settings.gradle']],
  ['composer',['composer.json','composer.lock']],['go',['go.mod','go.sum']],['cargo',['Cargo.toml','Cargo.lock']],
];
export const preflightNames=new Set(['detect_project','project_preflight','dependency_cache_status','get_project_permissions']);

export function projectFiles(files,directory) {
  if (!directorySafe(directory)) throw new Error('Invalid project directory');
  files.call('cd',{path:directory});
  const listing=files.call('list_files',{directory});
  const names=new Set(listing.files);
  let detected=ecosystems.flatMap(([manager,known])=>{
    const evidence=known.filter(name=>names.has(name));
    return evidence.length?[{manager,evidence,supported:manager==='npm'}]:[];
  });
  if (!names.has('package-lock.json') && (names.has('yarn.lock')||names.has('pnpm-lock.yaml'))) {
    detected=detected.filter(item=>item.manager!=='npm');
  }
  function read(name) { return names.has(name)?files.call('read_file',{name,directory}).content:undefined; }
  return { detected,read };
}

export function inspectProject(files,directory,cache, provisionEnabled) {
  const project=projectFiles(files,directory);
  const blockers=[];
  const notes=[];
  const add=(code,rootCause,remediation,automatic=false)=>blockers.push({
    code,rootCause,remediation,automatic,approvalRequired:automatic,
  });
  let dependencyCache;
  let engines;
  let browserRequired=false;
  if (project.detected.some(item=>item.manager==='npm')) {
    try {
      if (project.read('npm-shrinkwrap.json')!==undefined) throw new Error();
      const {manifest,lock}=parsePackageFiles(project.read('package.json'),project.read('package-lock.json'));
      engines={node:manifest.engines?.node??null,npm:manifest.engines?.npm??null};
      const dependencies=Object.keys({...manifest.dependencies,...manifest.devDependencies,...manifest.optionalDependencies});
      const browserPackages=new Set(['puppeteer','puppeteer-core','playwright','playwright-core','@playwright/test','whatsapp-web.js']);
      browserRequired=dependencies.some(pkg=>browserPackages.has(pkg));
      if(dependencies.length && !lock) {
        add('LOCKFILE_REQUIRED','Direct dependencies are declared, but their transitive graph is unpinned.',
          'Generate and review an npm lockfile using the authorized host cache warmer.');
        notes.push({unresolvedDirectDependencies:dependencies.slice(0,100)});
      }
      if(lock&&!matchingLock(manifest,lock)) add('LOCKFILE_STALE','Declared dependency ranges differ from the lockfile.',
        'Review and regenerate the lockfile before a clean install.');
      if(cache) {
        dependencyCache=cacheReport(cache,lock);
        if(dependencyCache.state==='incomplete') add('CACHE_INCOMPLETE','Locked tarballs are missing or fail integrity checks.',
          provisionEnabled?'Approve an offline npm install or clean install to fill the cache through the provisioner.':
            'Seed the reviewed cache from the host or enable the authorized provisioner.',provisionEnabled);
        if(['unavailable','unsupported','lock_too_large'].includes(dependencyCache.state)) {
          add('CACHE_VALIDATION_FAILED','The cache or locked artifacts are outside supported integrity or size limits.',
            'Review the cache and lockfile before retrying.');
        }
      }
    } catch {
      add('INVALID_PACKAGE_FILES','Package metadata could not be read or validated.',
        'Review package.json and use a supported public-registry lockfile.');
    }
  }
  for(const item of project.detected.filter(item=>!item.supported)) add('MANAGER_NOT_SUPPORTED',
    item.manager+' configuration was detected.', 'Provision a reviewed runtime and adapter for this ecosystem.');
  if(!project.detected.length) notes.push({message:'No supported project manifest was found in this directory.'});
  return {directory,ecosystems:project.detected,engines,browserRequired,dependencyCache,blockers,notes};
}
