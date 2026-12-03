#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
source "$(dirname -- "$0")/lib/common.sh"
(( EUID == 0 )) || die 'Run with sudo.'
if [[ ${1-} == --rollback ]]; then
  exec 9>/run/lock/rootdeck-install.lock
  flock -n 9 || die 'Another Rootdeck installation is running.'
  from=$(readlink -f "$PREFIX/current")
  to=$(readlink -f "$PREFIX/previous")
  [[ $to == "$PREFIX"/releases/* && -d $to && $from != "$to" ]] || die 'No previous release is installed.'
  point_release current "$to"
  if systemctl restart rootdeck.service && health; then
    point_release previous "$from"
  else
    point_release current "$from"
    systemctl restart rootdeck.service
    die 'Rollback health check failed. The original release has been restored.'
  fi
  exit
fi
repo=$(cat "$PREFIX/release-repo" 2>/dev/null) || die 'Install from a GitHub release or run install.sh from your new checkout.'
[[ $repo =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die 'Invalid release repository.'
if (( $# == 0 )); then
  url="https://github.com/$repo/releases/latest/download/rootdeck-install.sh"
elif [[ $# == 2 && $1 == --version && $2 =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$ ]]; then
  url="https://github.com/$repo/releases/download/$2/rootdeck-install.sh"
else
  die 'Use --version vX.Y.Z or --rollback.'
fi
bootstrap=$(mktemp)
trap 'rm -f -- "$bootstrap"' EXIT
https "$url" -o "$bootstrap"
args=()
if ! systemctl is-enabled --quiet rootdeck-memory.service; then args+=(--skip-memory); fi
if ! command -v tailscale >/dev/null; then args+=(--skip-tailnet); fi
/bin/bash "$bootstrap" "${args[@]}"
