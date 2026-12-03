#!/bin/bash
set -euo pipefail

if (( EUID != 0 )); then
  exec sudo /bin/bash "$(realpath -- "$0")" "$@"
fi
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
source "$(dirname -- "$0")/installer/lib/common.sh"

usage() {
  printf '%s\n' 'Usage: sudo bash install.sh [--skip-tailnet] [--skip-memory] [--password-stdin]' \
    '       sudo rootdeck update [--version vX.Y.Z | --rollback]' '       sudo rootdeck repair'
}
skip_tailnet=0
skip_memory=0
password_stdin=0
repair=0
version=
while (( $# )); do
  case "$1" in
    --skip-tailnet) skip_tailnet=1 ;;
    --skip-memory) skip_memory=1 ;;
    --password-stdin) password_stdin=1 ;;
    --repair) repair=1 ;;
    --update) exec /bin/bash "$INSTALL_SOURCE/installer/update.sh" "${@:2}" ;;
    --rollback) exec /bin/bash "$INSTALL_SOURCE/installer/update.sh" --rollback ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; die "Unknown option: $1" ;;
  esac
  shift
done

source /etc/os-release
[[ $ID == ubuntu && ( $VERSION_ID == 24.04 || $VERSION_ID == 26.04 ) ]] || die 'Ubuntu 24.04 or 26.04 LTS is required.'
[[ $(ps -p 1 -o comm=) == systemd ]] || die 'Boot the server with systemd before installing.'
case "$(dpkg --print-architecture)" in
  amd64) arch=x64 ;;
  arm64) arch=arm64 ;;
  *) die 'Rootdeck supports amd64 and arm64.' ;;
esac
(( $(awk '/MemTotal/ { print $2 }' /proc/meminfo) >= 3500000 )) || die 'Rootdeck requires at least 4 GiB RAM.'
(( $(df -Pk /opt | awk 'END { print $4 }') >= 5000000 )) || die 'At least 5 GB of free disk space is required.'

install -d -m 0755 "$PREFIX" "$PREFIX/releases"
exec 9>/run/lock/rootdeck-install.lock
flock -n 9 || die 'Another Rootdeck installation is running.'
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
apt-get update -q
apt-get install -y --no-install-recommends ca-certificates curl git tmux jq restic build-essential python3 openssh-client sudo util-linux
if (( ! skip_memory )); then apt-get install -y --no-install-recommends docker.io; fi
if (( ! skip_tailnet )) && ! command -v tailscale >/dev/null; then
  https "https://pkgs.tailscale.com/stable/ubuntu/$VERSION_CODENAME.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg
  https "https://pkgs.tailscale.com/stable/ubuntu/$VERSION_CODENAME.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list
  apt-get update -q
  apt-get install -y --no-install-recommends tailscale
fi

if ! id "$ROOTDECK_USER" >/dev/null 2>&1; then
  useradd --system --user-group --create-home --home-dir "$ROOTDECK_HOME" --shell /bin/bash "$ROOTDECK_USER"
fi
[[ $(getent passwd "$ROOTDECK_USER" | cut -d: -f6) == "$ROOTDECK_HOME" ]] || die "Existing rootdeck user has a different home directory."
if ! id rootdeck-build >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin rootdeck-build
fi
chmod 0700 "$ROOTDECK_HOME"
install -d -m 0700 -o "$ROOTDECK_USER" -g "$ROOTDECK_USER" "$CONFIG" "$STATE"
as_workstation mkdir -p "$ROOTDECK_HOME/workspace" "$ROOTDECK_HOME/.local"
build=$(mktemp -d "$PREFIX/.build.XXXXXXXX")
trap 'rm -rf -- "$build"' EXIT
node_version=$(jq -er '[.[] | select(.version | startswith("v24."))][0].version' < <(https https://nodejs.org/dist/index.json))
[[ $node_version =~ ^v24\.[0-9]+\.[0-9]+$ ]] || die 'Unable to determine the Node.js 24 release.'
node_dir="node-$node_version-linux-$arch"
installed_node=$("$PREFIX/$node_dir/bin/node" --version 2>/dev/null || true)
if [[ $installed_node != "$node_version" || ! -s "$PREFIX/$node_dir/lib/node_modules/npm/bin/npm-cli.js" ]]; then
  https "https://nodejs.org/dist/$node_version/$node_dir.tar.xz" -o "$build/$node_dir.tar.xz"
  https "https://nodejs.org/dist/$node_version/SHASUMS256.txt" -o "$build/SHASUMS256.txt"
  (cd "$build" && awk -v file="$node_dir.tar.xz" '$2 == file' SHASUMS256.txt | sha256sum --strict -c -)
  tar -xJf "$build/$node_dir.tar.xz" -C "$build" --no-same-owner
  if [[ -e $PREFIX/$node_dir ]]; then
    mv -- "$PREFIX/$node_dir" "$PREFIX/$node_dir.damaged.$(date +%s)"
  fi
  mv -- "$build/$node_dir" "$PREFIX/$node_dir"
fi
point_release node "$PREFIX/$node_dir"

if (( repair )); then
  [[ -L $PREFIX/current ]] || die 'Install Rootdeck before repairing.'
  release=$(readlink -f "$PREFIX/current")
else
  stage="$build/source"
  install -d "$stage"
  (
    cd "$INSTALL_SOURCE"
    for file in LICENSE package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json install.sh installer infrastructure packages apps; do
      [[ -e $file ]] || die "Missing release file: $file"
    done
    tar --exclude=node_modules --exclude=.next --exclude=out --exclude=.DS_Store --exclude='*.tsbuildinfo' \
      -cf - LICENSE package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json install.sh installer infrastructure packages apps
  ) | tar -xf - -C "$stage" --no-same-owner
  version=$(jq -er .version "$stage/package.json")
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$ ]] || die 'Invalid Rootdeck version.'
  source_hash=$(cd "$stage" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-16)
  release="$PREFIX/releases/$version-$source_hash"
  if [[ ! -d $release ]]; then
    chmod 0711 "$build"
    install -d -m 0700 -o rootdeck-build -g rootdeck-build "$build/home" /var/cache/rootdeck-build
    cp -a "$stage/installer" "$stage/infrastructure" "$stage/install.sh" "$build/"
    chown -R rootdeck-build:rootdeck-build "$stage"
    runuser -u rootdeck-build -- env -i HOME="$build/home" PATH="$build/home/node_modules/.bin:$PREFIX/node/bin:/usr/bin:/bin" \
      npm_config_cache=/var/cache/rootdeck-build/npm npm_config_nodedir="$PREFIX/node" \
      /bin/bash -c 'set -e; cd "$1"; npm install --prefix "$HOME" pnpm@10.20.0; pnpm install --frozen-lockfile --package-import-method copy --store-dir /var/cache/rootdeck-build/pnpm; pnpm typecheck; NEXT_TELEMETRY_DISABLED=1 pnpm build' bash "$stage"
    build_user_uid=$(id -u rootdeck-build)
    pkill -KILL -u "$build_user_uid" 2>/dev/null || true
    chown -hR root:root "$stage"
    [[ -d $stage/apps/dashboard/out && ! -L $stage/apps && ! -L $stage/apps/dashboard && ! -L $stage/apps/dashboard/out ]] || die 'Missing static dashboard.'
    rm -rf -- "$stage/dashboard" "$stage/libexec" "$stage/installer" "$stage/infrastructure" "$stage/install.sh" "$stage/rootdeck-wrapper" "$stage/release.json"
    mv "$stage/apps/dashboard/out" "$stage/dashboard"
    mv "$build/installer" "$build/infrastructure" "$build/install.sh" "$stage/"
    # Restore the trusted entry points after running third-party build scripts.
    install -m 0755 "$INSTALL_SOURCE/installer/templates/rootdeck" "$stage/rootdeck-wrapper"
    install -d "$stage/libexec"
    for helper in rootdeck-helper rootdeck-memory verify-preview.mjs; do
      install -m 0755 "$INSTALL_SOURCE/installer/libexec/$helper" "$stage/libexec/$helper"
    done
    chown -hR root:root "$stage"
    chmod -R go-w "$stage"
    chmod 0755 "$stage"
    jq -n --arg version "$version" --arg now "$(date -u +%FT%TZ)" \
      '{version:$version,channel:"stable",installedAt:$now}' >"$stage/release.json"
    mv "$stage" "$release"
  fi
fi

install -m 0755 "$release/rootdeck-wrapper" /usr/local/bin/rootdeck
install -m 0644 "$release/infrastructure/systemd/"*.service /etc/systemd/system/
install -m 0440 /dev/stdin /etc/sudoers.d/rootdeck <<'POLICY'
Defaults!/opt/rootdeck/current/libexec/rootdeck-helper env_reset,secure_path=/usr/sbin:/usr/bin:/sbin:/bin
rootdeck ALL=(root) NOPASSWD: /opt/rootdeck/current/libexec/rootdeck-helper
POLICY
visudo -cf /etc/sudoers.d/rootdeck >/dev/null

if [[ ! -e $CONFIG/config.json ]]; then
  memory=true
  (( skip_memory == 0 )) || memory=false
  jq -n --argjson memory "$memory" '{
    user:"rootdeck",home:"/home/rootdeck",workspaceRoots:["/home/rootdeck/workspace"],
    memory:{enabled:$memory}
  }' | as_workstation /bin/bash -c 'umask 077; set -o noclobber; cat > /etc/rootdeck/config.json'
fi

# Agent package lifecycle code runs with workstation permissions.
if ! as_workstation /bin/bash -c 'command -v claude && command -v codex' >/dev/null; then
  as_workstation npm install -g --allow-scripts=@anthropic-ai/claude-code --prefix "$ROOTDECK_HOME/.local" @anthropic-ai/claude-code @openai/codex
fi

before=$(readlink -f "$PREFIX/current" 2>/dev/null || true)
if [[ $before != "$release" && -d $before ]]; then point_release previous "$before"; fi
point_release current "$release"
systemctl daemon-reload
systemctl enable rootdeck.service
if ! systemctl restart rootdeck.service || ! health; then
  if [[ -d $before && $before != "$release" ]]; then
    point_release current "$before"
    systemctl restart rootdeck.service
  fi
  die 'Rootdeck failed the HTTP health check. See journalctl -u rootdeck.'
fi

if as_workstation curl -fsS --unix-socket /run/rootdeck/rootdeck.sock http://localhost/api/v1/auth/state | jq -e '.setupRequired == true' >/dev/null; then
  if (( password_stdin )); then
    as_workstation /usr/local/bin/rootdeck auth set-password
  elif ( : </dev/tty ) 2>/dev/null; then
    as_workstation /usr/local/bin/rootdeck auth set-password </dev/tty
  else
    printf '%s\n' 'Set a password with sudo rootdeck auth set-password before opening the dashboard.'
  fi
fi
as_workstation /usr/local/bin/rootdeck agents setup

if (( ! skip_memory )); then
  systemctl enable docker.service rootdeck-memory.service
  systemctl start docker.service
  if as_workstation test -f "$STATE/secrets/memory.env"; then
    systemctl start rootdeck-memory.service
  fi
fi

if (( ! skip_tailnet )); then
  systemctl enable --now tailscaled
  if ! tailscale status --json | jq -e '.BackendState == "Running"' >/dev/null; then
    printf '%s\n' 'Open the Tailscale sign-in URL in your browser when prompted.'
    tailscale up
  fi
  port=$(as_workstation jq -er '.daemon.port // 7600 | numbers | select(. >= 1024 and . <= 65535)' "$CONFIG/config.json")
  tailscale serve --bg "http://127.0.0.1:$port"
  printf '%s\n' "http://127.0.0.1:$port" >"$PREFIX/tailscale-target"
fi

as_workstation /usr/local/bin/rootdeck doctor
printf '\n%s\n' 'Rootdeck — Your server. Your agents. Your workspace.' \
  'Agent sign-in: sudo rootdeck agents login claude-code / sudo rootdeck agents login codex' \
  'Memory: choose a provider in the dashboard and install the agent memory hooks.' \
  'CLI on the host: sudo -iu rootdeck'
