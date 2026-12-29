#!/usr/bin/env bash
# Writes a compressed copy of the database to ./backups and keeps the newest 14.
# Restore: docker compose exec -T mongo sh -c 'mongorestore --drop --archive --gzip -u crewasis -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin' < backups/FILE
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p backups
file="backups/crewasis-$(date -u +%Y%m%dT%H%M%SZ).archive.gz"
docker compose exec -T mongo sh -c 'mongodump --quiet --db crewasis --archive --gzip -u crewasis -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin' > "$file.part"
[ -s "$file.part" ] || { echo "The backup is empty." >&2; rm -f "$file.part"; exit 1; }
mv "$file.part" "$file"
ls -1t backups/crewasis-*.archive.gz | tail -n +15 | xargs -r rm -f --
echo "$file"
