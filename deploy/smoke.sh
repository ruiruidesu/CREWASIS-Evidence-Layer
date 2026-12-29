#!/usr/bin/env bash
# Checks a running site from the outside. Usage: deploy/smoke.sh https://app.example.com [--insecure]
set -euo pipefail
site="${1:?usage: deploy/smoke.sh <https://site> [--insecure]}"; site="${site%/}"
jar="$(mktemp)"; trap 'rm -f "$jar"' EXIT
k="${2:+-k}"
check() { if grep -q -- "$2" <<<"$3"; then echo "ok   $1"; else echo "FAIL $1" >&2; exit 1; fi; }
check "health" '"ok":true' "$(curl -fsS -m 15 $k "$site/api/health")"
check "web app" '<div id="root">' "$(curl -fsS -m 15 $k "$site/w/anything")"
check "closed without sign-in" '^401$' "$(curl -s -m 15 $k -o /dev/null -w '%{http_code}' "$site/api/me")"
check "other origins refused" '^403$' "$(curl -s -m 15 $k -o /dev/null -w '%{http_code}' -X POST -H 'Origin: https://evil.example' "$site/api/auth/demo")"
for i in $(seq 1 12); do
  demo="$(curl -s -m 15 $k -b "$jar" -c "$jar" -X POST -H "Origin: $site" "$site/api/auth/demo")"
  grep -q '"demo":true' <<<"$demo" && break; sleep 5
done
check "demo sign-in" '"demo":true' "$demo"
ws="$(curl -fsS -m 15 $k -b "$jar" "$site/api/me" | sed -E 's/.*"workspaces":\[\{"id":"([0-9a-f]{24})".*/\1/')"
check "demo project" 'Ridge Wallet' "$(curl -fsS -m 15 $k -b "$jar" "$site/api/workspaces/$ws/projects")"
