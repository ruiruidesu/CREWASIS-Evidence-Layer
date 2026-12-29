#!/usr/bin/env bash
# Runs on the server, started by ship.sh: installs Docker if needed, creates settings once, starts everything.
set -euo pipefail
cd "$(dirname "$0")/.."
IFS= read -r key || true
sudo=""; [ "$(id -u)" = 0 ] || sudo="sudo"
command -v docker >/dev/null || { curl -fsSL https://get.docker.com -o /tmp/get-docker.sh; $sudo sh /tmp/get-docker.sh </dev/null; }
[ -e .env ] || bash deploy/init-env.sh "$1"
if [ -n "$key" ]; then
  umask 077
  { grep -v '^ANTHROPIC_API_KEY=' .env; printf 'ANTHROPIC_API_KEY=%s\n' "$key"; } > .env.new && mv .env.new .env
fi
$sudo docker compose up -d --build --remove-orphans --wait --wait-timeout 300 </dev/null
$sudo docker image prune -f </dev/null >/dev/null
echo "Running. The code people need to register:"
grep '^SIGNUP_CODE=' .env
