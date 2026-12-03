#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
source "$(dirname -- "$0")/lib/common.sh"
(( EUID == 0 )) || die 'Run with sudo.'
purge_data=0
purge_memory=0
yes=0
for arg in "$@"; do
  case "$arg" in
    --purge-data) purge_data=1 ;;
    --purge-memory) purge_memory=1 ;;
    --yes|-y) yes=1 ;;
    *) die "Unknown option: $arg" ;;
  esac
done
if (( ! yes )); then
  read -r -p 'Uninstall Rootdeck? [y/N] ' answer
  [[ $answer == [yY] ]] || exit 1
fi
exec 9>/run/lock/rootdeck-install.lock
flock -n 9 || die 'Another Rootdeck installation is running.'
as_workstation /usr/local/bin/rootdeck agents setup --remove
shopt -s nullglob
for timer in /etc/systemd/system/rootdeck-backup-*.timer; do
  systemctl disable --now "${timer##*/}"
  rm -f -- "$timer"
done
if command -v tailscale >/dev/null && [[ -f $PREFIX/tailscale-target ]]; then
  target=$(cat "$PREFIX/tailscale-target")
  tailscale serve --https=443 "$target" off || true
fi
systemctl disable --now rootdeck.service
systemctl disable --now rootdeck-memory.service 2>/dev/null || true
rm -f -- /etc/systemd/system/{rootdeck.service,rootdeck-memory.service,rootdeck-backup@.service} /etc/sudoers.d/rootdeck /usr/local/bin/rootdeck
systemctl daemon-reload
if command -v docker >/dev/null && docker container inspect rootdeck-hindsight >/dev/null 2>&1; then
  docker rm rootdeck-hindsight
fi
if (( purge_memory )); then docker volume rm rootdeck-hindsight; fi
if (( purge_data )); then rm -rf -- "$CONFIG" "$STATE"; fi
rm -rf -- "$PREFIX"
printf '%s\n' 'Rootdeck removed. Projects and agent credentials are still in /home/rootdeck.'
