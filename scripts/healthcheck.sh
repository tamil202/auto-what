#!/bin/sh
set -eu
command -v curl >/dev/null
exec curl --fail --silent --show-error --max-time 5 "${1:-http://127.0.0.1:2122}/readyz"
