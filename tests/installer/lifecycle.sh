#!/bin/bash
# This test installs and removes Rootdeck. Use a disposable Ubuntu VM.
set -euo pipefail
cd "$(dirname -- "$0")/../.."
(( EUID == 0 )) || { echo 'Run as root in a disposable Ubuntu VM.' >&2; exit 64; }
[[ ! -e /opt/rootdeck/current && ! -e /var/lib/rootdeck/rootdeck.db && ! -e /etc/rootdeck/config.json ]] || { echo 'This test requires a clean host.' >&2; exit 64; }

work() { /usr/sbin/runuser -u rootdeck -- "$@"; }
api() { work curl -fsS --unix-socket /run/rootdeck/rootdeck.sock "http://localhost/api/v1$1" "${@:2}"; }
json() { api "$1" -H 'content-type: application/json' --data "$2"; }
cli() { work /usr/local/bin/rootdeck "$@"; }
secret=$(head -c 32 /dev/urandom | base64)
printf '%s\n' "$secret" | bash install.sh --skip-tailnet --skip-memory --password-stdin
api /health | jq -e .ok >/dev/null
api /auth/state | jq -e '.setupRequired == false' >/dev/null

json /projects/create '{"name":"lifecycle"}' | jq -e .project.id >/dev/null
work touch /home/rootdeck/workspace/lifecycle/KEEP
session=$(json /sessions '{"agent":"shell","name":"lifecycle shell"}' | jq -er .session.id)

# Reinstall and restart the management daemon with a live tmux process.
bash install.sh --skip-tailnet --skip-memory
systemctl restart rootdeck
for _ in {1..20}; do
  if api /health 2>/dev/null | jq -e .ok >/dev/null; then break; fi
  sleep 1
done
api /sessions | jq -e --arg id "$session" 'any(.sessions[]; .id == $id and .tmuxSession != null)' >/dev/null

work mkdir -p /home/rootdeck/backup-test
payload=$(jq -n --arg password "$secret" '{
  id:"local-test",name:"Local test",kind:"local",repository:"/home/rootdeck/backup-test",
  enabled:true,schedule:"*-*-* 03:30:00",secrets:{RESTIC_PASSWORD:$password}
}')
api /backups/destinations -X PUT -H 'content-type: application/json' --data "$payload" | jq -e '.timer == "updated"' >/dev/null
systemctl is-active --quiet rootdeck-backup-local-test.timer
cli backup init local-test
cli backup run local-test --wait
cli backup check local-test
cli restore local-test latest --target /home/rootdeck/restore-test --yes
work test -f /home/rootdeck/restore-test/home/rootdeck/workspace/lifecycle/KEEP
work test -f /home/rootdeck/restore-test/var/lib/rootdeck/backup-staging/local-test/rootdeck.db

# Force a different source digest without changing the product version.
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
tar --exclude=.git --exclude=node_modules --exclude=.next --exclude=.dev --exclude=out -cf - . | tar -xf - -C "$temp"
printf '\n' >>"$temp/package.json"
old=$(readlink /opt/rootdeck/current)
bash "$temp/install.sh" --skip-tailnet --skip-memory
test "$old" != "$(readlink /opt/rootdeck/current)"
sudo /usr/local/bin/rootdeck update --rollback
test "$old" = "$(readlink /opt/rootdeck/current)"
work test -f /home/rootdeck/workspace/lifecycle/KEEP
api /auth/state | jq -e '.setupRequired == false' >/dev/null
sudo /usr/local/bin/rootdeck uninstall --yes
test ! -e /opt/rootdeck/current
work test -f /home/rootdeck/workspace/lifecycle/KEEP
work test -f /var/lib/rootdeck/rootdeck.db
