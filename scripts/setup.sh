#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
command -v node >/dev/null
node -e 'if(process.versions.node.split(".")[0]!=="24"){console.error("Node.js 24 is required");process.exitCode=1}'
command -v npm >/dev/null
umask 077
node bin/autowhat.js init "$@"
mkdir -p secrets
npm ci --ignore-scripts
printf '%s\n' 'See INSTALLATION.md for startup and Docker configuration.'
