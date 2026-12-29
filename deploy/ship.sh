#!/usr/bin/env bash
# Puts the committed code on an Ubuntu or Debian server and starts it there.
# Repeat it to update: settings and data on the server stay.
# Usage: deploy/ship.sh user@server app.example.com [ssh options, such as -i key.pem]
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -ge 2 ] || { sed -n '2,4p' "$0" | cut -c3-; exit 1; }
target="$1"; domain="$2"; shift 2
git diff --quiet HEAD || echo "Note: changes that are not committed are left out."
key=""
if [ -t 0 ]; then read -rsp "Claude API key (hidden; press Enter to keep the server's current one): " key; echo; fi
echo "Copying the code..."
git archive --format=tar.gz HEAD | ssh "$@" "$target" 'mkdir -p crewasis && rm -rf crewasis/apps crewasis/services && tar -xzf - -C crewasis'
# The key travels on standard input, so it is in no command line or shell history.
printf '%s\n' "$key" | ssh "$@" "$target" "bash crewasis/deploy/up.sh '$domain'"
echo "Checking https://$domain ..."
for i in $(seq 1 12); do curl -fsS -m 5 -o /dev/null "https://$domain/api/health" 2>/dev/null && break; sleep 5; done
bash deploy/smoke.sh "https://$domain"
