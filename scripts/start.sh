#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
command -v npm >/dev/null
test -f .env || { printf '%s\n' 'Create .env from .env.example first.' >&2; exit 1; }
exec npm start
