#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
command -v docker >/dev/null
command -v node >/dev/null
umask 077
fixture=$(mktemp -d)
project="aw-dev-smoke-$(basename "$fixture" | tr -cd 'a-z0-9' | cut -c1-18)"
mkdir -p "$fixture/workspace" "$fixture/projects/.exports/default" "$fixture/cache/_cacache"
# These disposable bind sources must be writable by the container's non-root UID.
chmod 0777 "$fixture/workspace" "$fixture/projects" "$fixture/projects/.exports" "$fixture/projects/.exports/default"
node --input-type=module - <<'NODE' > "$fixture/config"
import {randomBytes} from 'node:crypto';
console.log('MCP_OAUTH_ISSUER=https://mcp.example.test');
console.log('MCP_OAUTH_CLIENT_ID=smoke-local-client');
console.log('MCP_OAUTH_REDIRECT_URI=https://client.example.test/oauth/callback');
for (const name of ['MCP_OAUTH_CLIENT_SECRET','MCP_OAUTH_OWNER_KEY']) console.log(name+'='+randomBytes(32).toString('hex'));
NODE
cat >> "$fixture/config" <<CONFIG
MCP_WORKSPACE_HOST=$fixture/workspace
MCP_PROJECTS_HOST=$fixture/projects
MCP_NPM_CACHE_HOST=$fixture/cache
MCP_PUBLISHED_PORT=0
MCP_PREVIEW_PUBLISHED_PORT=0
CONFIG
compose() { docker compose --env-file "$fixture/config" -p "$project" -f compose.yaml "$@"; }
cleanup() {
  compose down --volumes >/dev/null 2>&1 || true
  rm -rf "$fixture"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
if ! compose up --build --detach --wait --wait-timeout 120; then
  compose logs --tail 30 mcp runner >&2
  exit 1
fi
mcp=$(compose port mcp 2122)
preview=$(compose port app-relay 2211)
MCP_SMOKE_URL="http://$mcp" MCP_SMOKE_PREVIEW_URL="http://$preview/" node --env-file="$fixture/config" ops/smoke-development.mjs
