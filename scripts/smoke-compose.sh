#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
command -v docker >/dev/null
command -v node >/dev/null
umask 077
fixture=$(mktemp -d)
project="aw-smoke-$(basename "$fixture" | tr -cd 'a-z0-9' | cut -c1-18)"
mkdir "$fixture/secrets"
cat > "$fixture/config" <<CONFIG
MCP_AUTH_MODE=bearer
LOG_LEVEL=silent
MCP_SECRETS_HOST=$fixture/secrets
PUBLISHED_PORT=0
CONFIG
compose() { docker compose --env-file "$fixture/config" -p "$project" -f compose.production.yaml "$@"; }
cleanup() {
  compose down --volumes >/dev/null 2>&1 || true
  rm -f "$fixture/config"
  rmdir "$fixture/secrets" "$fixture"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
if ! compose up --build --detach --wait --wait-timeout 120; then
  compose logs --tail 30 mcp >&2
  exit 1
fi
address=$(compose port mcp 2122)
token=$(compose exec -T mcp node ops/token.mjs create files:read 120 | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).token')
write_token=$(compose exec -T mcp node ops/token.mjs create files:read,files:write 120 | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).token')
AW_SMOKE_TOKEN=$token AW_SMOKE_WRITE_TOKEN=$write_token AW_SMOKE_ADDRESS=$address node --input-type=module - <<'NODE'
import assert from 'node:assert/strict';
const base = 'http://' + process.env.AW_SMOKE_ADDRESS;
async function call(method, params, credential = process.env.AW_SMOKE_TOKEN) {
  return fetch(base + '/mcp', {
    method:'POST',headers:{authorization:'Bearer '+credential,'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
  });
}
assert.equal((await fetch(base + '/readyz')).status,200);
assert.equal((await call('ping',{},'invalid')).status,401);
const initialize = await call('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'smoke',version:'1'},capabilities:{}});
assert.equal((await initialize.json()).result.protocolVersion,'2025-11-25');
const list = await call('tools/list',{});
const names = (await list.json()).result.tools.map(tool=>tool.name);
assert.deepEqual([...names].sort(),['cd','create_directory','create_file','edit_file','list_files','read_file','update_file']);
for (const name of names) assert.equal((await call('tools/call',{name,arguments:{}},'invalid')).status,401,name);
async function tool(name, args, credential) {
  const response = await call('tools/call',{name,arguments:args},credential);
  assert.equal(response.status,200,name);
  const {result} = await response.json();
  assert.equal(result.isError,undefined,name);
  return result.structuredContent;
}
const writer = process.env.AW_SMOKE_WRITE_TOKEN;
await tool('create_directory',{path:'/fixture'},writer);
assert.equal((await tool('cd',{path:'/fixture'})).directory,'/fixture');
const target = {name:'/fixture/probe.txt'};
const created = await tool('create_file',{...target,content:'first'},writer);
assert.equal((await tool('read_file',target)).content,'first');
const updated = await tool('update_file',{...target,revision:created.revision,content:'second'},writer);
await tool('edit_file',{...target,revision:updated.revision,oldText:'second',newText:'third'},writer);
assert.equal((await tool('read_file',target)).content,'third');
const files = await call('tools/call',{name:'list_files',arguments:{}});
assert.deepEqual((await files.json()).result.structuredContent.files,[]);
const apiKey = await fetch(base+'/mcp',{method:'POST',headers:{
  'x-api-key':process.env.AW_SMOKE_TOKEN,'content-type':'application/json',
  'mcp-protocol-version':'2026-07-28','mcp-method':'server/discover',
},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'server/discover',params:{_meta:{
  'io.modelcontextprotocol/protocolVersion':'2026-07-28',
  'io.modelcontextprotocol/clientCapabilities':{},
}}})});
assert.equal((await apiKey.json()).result.supportedVersions[0],'2026-07-28');
const denied = await call('tools/call',{name:'create_file',arguments:{name:'denied.txt',content:'no'}});
assert.equal((await denied.json()).result.isError,true);
console.log('Isolated Compose MCP smoke passed');
NODE
