#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
command -v git >/dev/null
command -v npm >/dev/null
test "$(git rev-parse --is-inside-work-tree)" = true
test -z "$(git status --porcelain)" || { printf '%s\n' 'Review or save local changes before updating.' >&2; exit 1; }
git pull --ff-only
npm ci --ignore-scripts
printf '%s\n' 'Read CHANGELOG.md, back up private state, and restart Auto-What using your deployment procedure.'
