const text = (maxLength = 1024) => ({ type: 'string', minLength: 1, maxLength });
const projectId = { type: 'string', pattern: '^(default|p-[a-f0-9]{16})$' };
const snapshotId = { type: 'integer', minimum: 1 };
const revision = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const approvalId = { type: 'string', pattern: '^[a-f0-9-]{36}$' };
const definitions = [
  ['create_project','Create a named project with its own workspace. A host operator can provision its execution container.',{name:text(80)},['name'],true],
  ['list_projects','List projects you can access, with project IDs and state.',{},[]],
  ['get_project_details','Show project permissions, status and whether runner IPC is configured.',{},[]],
  ['get_project_tree','List visible files and directories in a project.',{},[]],
  ['update_project','Rename a project or set a project member role. Role changes require approval.',
    {name:text(80),member:text(40),role:{type:'string',enum:['viewer','editor','operator','admin','none']}},[],true,true],
  ['delete_project','Mark a project deleted and take a recovery snapshot. Requires browser approval.',{},[],true,true],
  ['archive_project','Archive a project with no active application. Requires browser approval.',{},[],true,true],
  ['restore_project','Restore an archived or deleted project.',{},[],true],
  ['search_code','Find text matches in visible project files.',{query:text(120)},['query']],
  ['move_file','Move a file to an unoccupied path. Requires the current revision and browser approval.',
    {name:text(),destination:text(),revision},['name','destination','revision'],true,true],
  ['delete_file','Delete a file after taking a recovery snapshot. Requires current revision and browser approval.',
    {name:text(),revision},['name','revision'],true,true],
  ['get_file_diff','Compare current file text with a proposed replacement or a saved snapshot.',
    {name:text(),content:{type:'string',maxLength:65536},snapshotId},['name']],
  ['get_audit_logs','Read the platform audit log. Platform owner only.',{},[]],
  ['get_project_activity','Read recent sanitized audit events for this project.',{},[]],
  ['get_execution_history','Read recent command and lifecycle audit events for this project.',{},[]],
  ['create_snapshot','Save a bounded recovery snapshot of visible project source.',{label:text(80)},[],true],
  ['list_snapshots','List the project recovery points.',{},[]],
  ['restore_snapshot','Restore a named project to a snapshot. Requires browser approval.',{snapshotId},['snapshotId'],true,true],
  ['rollback_changes','Restore the most recent or specified recovery point. Requires browser approval.',{snapshotId},[],true,true],
  ['detect_project','Identify dependency ecosystems in a project directory.',{directory:text()},[]],
  ['project_preflight','Report available checks for configuration, dependency cache, execution resources and port 2211.',{directory:text()},[]],
  ['dependency_cache_status','Check npm lockfile artifacts against the approved cache and list all missing entries.',{directory:text()},[]],
  ['get_project_permissions','Show your project role and the configured npm policy.',{},[]],
  ['get_system_status','Show control-plane CPU load, memory, workspace disk and uptime.',{},[]],
  ['get_project_resources','Show project disk usage and runner cgroup metrics when available.',{},[]],
  ['get_health_status','Show project and execution-service health.',{},[]],
  ['list_running_services','List managed applications that are currently running for this project.',{},[]],
];

export const projectTools = definitions.map(([name, description, fields, required, write, approval]) => ({
  name, description, requiredScope: write ? 'projects:write' : 'projects:read',
  inputSchema: {type:'object',properties: {projectId, ...fields, ...(approval && {approvalId})}, required, additionalProperties:false},
  annotations: {readOnlyHint: !write, openWorldHint:false, ...(write && {destructiveHint: !!approval})},
}));
const terminalActions = [
  { command:'cat', fields:{path:text()} },
  { command:'grep', fields:{path:text(),pattern:text(120)} },
  { command:'curl', fields:{} },
  { command:'exec', fields:{program:{type:'string',enum:['node','npm']}} },
];
const terminalCommand = {type:'string',enum:terminalActions.map(action=>action.command)};
const terminalFields = Object.assign({}, ...terminalActions.map(action=>action.fields));
projectTools.push({
  name:'workspace_terminal',
  description:'Read or search a workspace text file, check the project preview HTTP status, or run an approved version command as the unprivileged runner user.',
  requiredScope:'files:read',
  scopeForArguments:args=>args?.command === 'exec' ? 'apps:run' : args?.command === 'curl' ? 'apps:read' : 'files:read',
  additionalScopes:['apps:read','apps:run'],
  inputSchema:{type:'object',properties:{projectId,command:terminalCommand,...terminalFields},
    required:['command'],additionalProperties:false,
    oneOf:terminalActions.map(({command,fields})=>({type:'object',
      properties:{projectId,command:{type:'string',enum:[command]},...fields},
      required:['command',...Object.keys(fields)],additionalProperties:false}))},
  annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
});
export const projectToolNames = new Set(projectTools.map(tool => tool.name));

export function validProjectArguments(name, args) {
  let schema = projectTools.find(tool => tool.name === name).inputSchema;
  if (name === 'workspace_terminal') {
    schema = schema.oneOf.find(option=>option.properties.command.enum.includes(args.command));
    if (!schema) return false;
  }
  const { required, properties } = schema;
  return required.every(key => Object.hasOwn(args, key)) && Object.entries(args).every(([key, value]) => {
    const rule = properties[key];
    if (!Object.hasOwn(properties, key)) return false;
    if (rule.enum) return rule.enum.includes(value);
    if (rule.type === 'integer') return Number.isSafeInteger(value) && value >= rule.minimum;
    return typeof value === 'string' && value.isWellFormed() && value.length >= (rule.minLength ?? 0) &&
      value.length <= (rule.maxLength ?? 1024) && (!rule.pattern || new RegExp(rule.pattern).test(value));
  });
}
