#!/usr/bin/env bash
# Creates .env with fresh random secrets. Usage: deploy/init-env.sh app.example.com
set -euo pipefail
cd "$(dirname "$0")/.."
domain="${1:?usage: deploy/init-env.sh <domain>}"
[ ! -e .env ] || { echo ".env already exists; nothing was changed." >&2; exit 1; }
umask 077
r() { openssl rand -hex "$1"; }
cat > .env <<EOF
DOMAIN=$domain
JWT_SECRET=$(r 32)
ENGINE_TOKEN=$(r 32)
MONGO_PASSWORD=$(r 24)
REDIS_PASSWORD=$(r 24)

# People need this code to create an account. Empty: by invitation only.
SIGNUP_CODE=$(r 6)
DEMO_ENABLED=true
# Analyses per day: for each workspace and person, and for the whole site.
DAILY_RUN_LIMIT=20
SITE_DAILY_RUN_LIMIT=100

# Without a key, collection and simulation work but no new strategies are written.
ANTHROPIC_API_KEY=
ANTHROPIC_MODEL=
EOF
echo "Wrote .env for $domain. Add ANTHROPIC_API_KEY to it, then run: docker compose up -d --build"
