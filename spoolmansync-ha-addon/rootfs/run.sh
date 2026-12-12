#!/usr/bin/env bash
# SpoolmanSync Add-on Startup Script

set -e

echo "=== SpoolmanSync Add-on Starting ==="

# Read add-on options
CONFIG_PATH=/data/options.json
DIRECT_PORT=3000
if [ -f "$CONFIG_PATH" ]; then
    SPOOLMAN_URL=$(jq -r '.spoolman_url // ""' "$CONFIG_PATH")
    if [ -n "$SPOOLMAN_URL" ] && [ "$SPOOLMAN_URL" != "null" ]; then
        export SPOOLMAN_URL
        echo "Spoolman URL configured: $SPOOLMAN_URL"
    fi

    CONFIGURED_PORT=$(jq -r '.port // 3000' "$CONFIG_PATH")
    if printf '%s' "$CONFIGURED_PORT" | grep -Eq '^[1-9][0-9]{0,4}$' && [ "$CONFIGURED_PORT" -le 65535 ]; then
        DIRECT_PORT="$CONFIGURED_PORT"
    elif [ -n "$CONFIGURED_PORT" ] && [ "$CONFIGURED_PORT" != "null" ]; then
        echo "Warning: invalid configured port '${CONFIGURED_PORT}'; using ${DIRECT_PORT}"
    fi
fi

export DIRECT_ACCESS_PORT="$DIRECT_PORT"
echo "Direct access port: $DIRECT_PORT"

# Read the ingress port assigned by Supervisor (dynamic, avoids conflicts with other add-ons)
INGRESS_PORT=$(curl -s -X GET "http://supervisor/addons/self/info" \
  -H "Authorization: Bearer ${SUPERVISOR_TOKEN}" | jq -r '.data.ingress_port // empty' 2>/dev/null || true)
if ! printf '%s' "$INGRESS_PORT" | grep -Eq '^[1-9][0-9]{0,4}$' || [ "$INGRESS_PORT" -gt 65535 ]; then
    echo "Warning: could not read the ingress port from the Supervisor (got '${INGRESS_PORT}'); using 8099"
    INGRESS_PORT=8099
fi
echo "Ingress port: $INGRESS_PORT"

# The sidebar depends on the ingress port, so a direct port that collides with it gives way.
if [ "$DIRECT_PORT" -eq "$INGRESS_PORT" ]; then
    if [ "$DIRECT_PORT" -lt 65535 ]; then
        NEXT_DIRECT_PORT=$((DIRECT_PORT + 1))
    else
        NEXT_DIRECT_PORT=$((DIRECT_PORT - 1))
    fi
    echo "Warning: port ${DIRECT_PORT} is the ingress port; using ${NEXT_DIRECT_PORT} for direct access"
    DIRECT_PORT="$NEXT_DIRECT_PORT"
    export DIRECT_ACCESS_PORT="$DIRECT_PORT"
fi

# Derive internal Next.js port from direct port (+1) to avoid conflicts on host_network.
# Step past the ingress port, wrapping downwards safely if incrementing would exceed 65535.
INTERNAL_PORT=$((DIRECT_PORT + 1))
if [ "$INTERNAL_PORT" -eq "$INGRESS_PORT" ]; then
    INTERNAL_PORT=$((INTERNAL_PORT + 1))
fi
if [ "$INTERNAL_PORT" -gt 65535 ]; then
    INTERNAL_PORT=$((DIRECT_PORT - 1))
    if [ "$INTERNAL_PORT" -eq "$INGRESS_PORT" ]; then
        INTERNAL_PORT=$((INTERNAL_PORT - 1))
    fi
fi
export PORT="$INTERNAL_PORT"
echo "Internal Next.js port: $INTERNAL_PORT"

# Render nginx config fresh from the template on every boot so restarts or port
# changes never reuse or mutate a stale config file.
mkdir -p /etc/nginx/http.d
sed "s/__DIRECT_PORT__/${DIRECT_PORT}/g; s/__INGRESS_PORT__/${INGRESS_PORT}/g; s/__INTERNAL_PORT__/${INTERNAL_PORT}/g" \
  /etc/nginx/default.conf.template > /etc/nginx/http.d/default.conf

# Supervisor token is automatically available
if [ -n "$SUPERVISOR_TOKEN" ]; then
    echo "Supervisor token available for HA API access"
else
    echo "Warning: SUPERVISOR_TOKEN not set"
fi

# Run Prisma migrations
echo "Running database migrations..."
cd /app

# A migration that stopped part way (a full disk, say) is recorded as failed,
# and Prisma then refuses every later migration until it is resolved. Ours are
# re-runnable, so mark it rolled back and try once more.
retry_failed_migration() {
    FAILED=$(node -e "
const db = require('better-sqlite3')(process.env.DATABASE_URL.replace(/^file:/, ''));
const row = db.prepare('SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL').get();
console.log(row ? row.migration_name : '');" 2>/dev/null || true)
    [ -n "$FAILED" ] || return 1
    echo "Retrying interrupted migration $FAILED..."
    node node_modules/prisma/build/index.js migrate resolve --rolled-back "$FAILED" 2>&1 && node node_modules/prisma/build/index.js migrate deploy 2>&1
}

if node node_modules/prisma/build/index.js migrate deploy 2>&1 || retry_failed_migration; then
    echo "Migrations complete."
else
    echo "Migration error (non-fatal, continuing; usage tracking will not work until it succeeds)"
fi

# Validate and start nginx in daemon mode so config or socket bind failures
# fail synchronously under set -e before Next.js takes over PID 1.
# nginx serves the configured direct access port and the Supervisor-assigned ingress port;
# both proxy to the internal Next.js server.
echo "Starting nginx on ports ${DIRECT_PORT} (direct) and ${INGRESS_PORT} (ingress)..."
nginx -t
nginx

# Start the Next.js server on internal port
# Bound to 127.0.0.1 - only accessible via nginx, not directly from outside
echo "Starting Next.js server on port ${PORT}..."
exec node server.js
