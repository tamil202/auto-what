#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

compose() {
  if [[ -f .compose.projects.json ]]; then
    docker compose -f compose.yaml -f .compose.projects.json "$@"
  else
    docker compose "$@"
  fi
}

rotate_logs() {
  local container info created image_id image_ref health created_epoch tagged_id
  container=$(compose ps --quiet mcp) || return 1
  [[ -n "$container" ]] || return 0
  info=$(docker inspect --format '{{.Created}} {{.Image}} {{.Config.Image}} {{.State.Health.Status}}' "$container") || return 1
  read -r created image_id image_ref health <<< "$info"
  [[ "$health" == healthy ]] || return 0
  created_epoch=$(date --date="$created" +%s) || return 1
  (( $(date +%s) - created_epoch >= 172800 )) || return 0

  tagged_id=$(docker image inspect --format '{{.Id}}' "$image_ref") || return 1
  if [[ "$image_id" != "$tagged_id" ]]; then
    printf '%s\n' 'Skipping log cleanup because a different local image is awaiting deployment.'
    return 0
  fi

  printf '%s\n' 'Replacing the MCP container to clear its Docker logs.'
  compose up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 90 mcp
}

prune_cache() {
  local builders
  builders=$(docker buildx ls --format '{{.Name}} {{.Driver}}') || return 1
  if ! awk '$1 == "auto-what-builder" && $2 == "docker-container" {found=1} END {exit !found}' <<< "$builders"; then
    printf '%s\n' 'Skipping cache cleanup until the dedicated auto-what-builder exists.'
    return 0
  fi
  docker buildx prune --builder auto-what-builder --filter until=48h --force
}

status=0
rotate_logs || status=1
prune_cache || status=1
exit "$status"
