#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
umask 077
fixture=$(mktemp -d)
export npm_config_cache="$fixture/cache"
trap 'rm -rf "$fixture"' EXIT
npm pack --json --ignore-scripts --pack-destination "$fixture" > "$fixture/manifest.json"
name=$(node --input-type=module - "$fixture/manifest.json" <<'NODE'
import {readFileSync} from 'node:fs';
const [pack] = JSON.parse(readFileSync(process.argv[2],'utf8'));
const allow = /^(?:bin\/autowhat\.js|src\/[a-z-]+\.js|ops\/token\.mjs|docs\/[A-Z_]+\.md|integrations\/whatsapp\/(?:index\.html|[a-z-]+\.mjs|package(?:-lock)?\.json)|[A-Z_.]+\.md|package\.json)$/;
for (const {path} of pack.files) if (!allow.test(path)) throw Error('Unexpected npm archive member: '+path);
process.stdout.write(pack.filename);
NODE
)
npm install --prefix "$fixture/install" --offline --no-audit --no-fund --ignore-scripts "$fixture/$name"
npm install --global --prefix "$fixture/global" --offline --no-audit --no-fund --ignore-scripts "$fixture/$name"
npm exec --offline --prefix "$fixture/install" -- autowhat version
test "$("$fixture/global/bin/autowhat" version)" = 0.1.0
mkdir "$fixture/work"
cd "$fixture/work"
cli="$fixture/install/node_modules/.bin/autowhat"
"$cli" init
"$cli" init
"$cli" doctor
test "$("$cli" version)" = 0.1.0
token=$("$cli" token create files:read 120 | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).token')
result=$(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_files","arguments":{}}}' |
  AUTOWHAT_STDIO_TOKEN="$token" "$cli" stdio)
printf '%s' "$result" | node -e 'const r=JSON.parse(require("node:fs").readFileSync(0));if(!Array.isArray(r.result?.structuredContent?.files))process.exit(1);'
printf '%s\n' 'Verified package allowlist, isolated installation, CLI commands and authenticated stdio.'
