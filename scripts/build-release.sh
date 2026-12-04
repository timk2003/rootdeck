#!/bin/bash
set -euo pipefail
cd "$(dirname -- "$0")/.."
repo=${ROOTDECK_RELEASE_REPO:-}
[[ -z $repo || $repo =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || exit 64
version=$(node -p 'require("./package.json").version')
[[ ${GITHUB_REF_NAME:-v$version} == "v$version" ]] || { printf 'Tag and package version differ.\n' >&2; exit 64; }
node --input-type=module - "$version" <<'NODE'
import { readdirSync, readFileSync } from "node:fs";
import { VERSION } from "./packages/shared/src/brand.ts";

const expected = process.argv[2];
const workspaces = ["apps", "packages"].flatMap((root) => readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => `${root}/${entry.name}/package.json`));
for (const file of workspaces) {
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  if (pkg.version !== expected) throw new Error(`${file} has version ${pkg.version}. Expected ${expected}.`);
}
if (VERSION !== expected) throw new Error(`The runtime version is ${VERSION}. Expected ${expected}.`);
NODE
mkdir -p release
bundle=$(mktemp)
trap 'rm -f -- "$bundle"' EXIT
COPYFILE_DISABLE=1 tar --exclude=node_modules --exclude=.next --exclude=out --exclude=.DS_Store --exclude='*.tsbuildinfo' \
  -czf "$bundle" LICENSE package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json install.sh installer infrastructure packages apps
sha=$(shasum -a 256 "$bundle" | cut -d ' ' -f1)
out=release/rootdeck-install.sh
{
  cat <<SCRIPT
#!/bin/bash
set -euo pipefail
if (( EUID != 0 )); then
  exec sudo /bin/bash "\$0" "\$@"
fi
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
dir=\$(mktemp -d)
trap 'rm -rf -- "\$dir"' EXIT
sed '1,/^__ROOTDECK_ARCHIVE__\$/d' "\$0" | base64 -d >"\$dir/rootdeck.tar.gz"
printf '%s  %s\\n' '$sha' "\$dir/rootdeck.tar.gz" | sha256sum --strict -c -
tar -xzf "\$dir/rootdeck.tar.gz" --no-same-owner -C "\$dir"
/bin/bash "\$dir/install.sh" "\$@"
case "\${1-}" in --help|-h) exit ;; esac
SCRIPT
  if [[ -n $repo ]]; then
    cat <<SCRIPT
install -m 0644 /dev/stdin /opt/rootdeck/release-repo <<'REPO'
$repo
REPO
runuser -u rootdeck -- /usr/local/bin/rootdeck config set updates.checkUrl "https://api.github.com/repos/$repo/releases"
SCRIPT
  fi
  printf '%s\n' exit __ROOTDECK_ARCHIVE__
  base64 <"$bundle"
} >"$out"
chmod 0755 "$out"
(cd release && shasum -a 256 rootdeck-install.sh > rootdeck-install.sh.sha256)
