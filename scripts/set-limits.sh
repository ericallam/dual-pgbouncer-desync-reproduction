#!/usr/bin/env bash
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

DEDICATED_MAX_PREPARED="${1:?usage: set-limits.sh <dedicated_max_prepared_statements> [dedicated_pool_size]}"
DEDICATED_POOL="${2:-5}"

sed -i.bak -E "s/^max_prepared_statements = .*/max_prepared_statements = ${DEDICATED_MAX_PREPARED}/" pgbouncer/dedicated.ini
sed -i.bak -E "s/^default_pool_size = .*/default_pool_size = ${DEDICATED_POOL}/" pgbouncer/dedicated.ini
rm -f pgbouncer/dedicated.ini.bak

echo "dedicated bouncer: max_prepared_statements=${DEDICATED_MAX_PREPARED} default_pool_size=${DEDICATED_POOL}"
docker compose restart bouncer_dedicated >/dev/null 2>&1
sleep 3
echo "restarted (server connections recycled, so any poisoned connection is cleared)"
