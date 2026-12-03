#!/bin/bash
# shellcheck disable=SC2034 # Variables are consumed by the sourcing scripts.
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022
PREFIX=/opt/rootdeck
CONFIG=/etc/rootdeck
STATE=/var/lib/rootdeck
ROOTDECK_HOME=/home/rootdeck
ROOTDECK_USER=rootdeck
INSTALL_SOURCE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)

die() { printf 'Rootdeck: %s\n' "$*" >&2; exit 1; }
as_workstation() {
  runuser -u "$ROOTDECK_USER" -- env -i HOME="$ROOTDECK_HOME" USER="$ROOTDECK_USER" LOGNAME="$ROOTDECK_USER" TERM="${TERM:-xterm}" \
    PATH="$PREFIX/node/bin:$ROOTDECK_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    /bin/bash -c 'cd "$HOME" && exec "$@"' bash "$@"
}
https() { curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 300 --retry 3 "$@"; }
health() {
  local port
  port=$(as_workstation jq -r '.daemon.port // 7600' "$CONFIG/config.json")
  for ((i=0; i<30; i++)); do
    if curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$port/api/v1/health" | jq -e '.ok == true' >/dev/null &&
       curl --noproxy '*' -fsS --max-time 2 -o /dev/null "http://127.0.0.1:$port/"; then
      return 0
    fi
    sleep 1
  done
  journalctl -u rootdeck.service -n 25 --no-pager
  return 1
}
point_release() {
  local link=$1 target=$2
  ln -sfn -- "$target" "$PREFIX/.$link.new"
  mv -Tf -- "$PREFIX/.$link.new" "$PREFIX/$link"
}
