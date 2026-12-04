#!/bin/sh
# First-run setup for the core container, then exec the server. Idempotent: every step skips what already exists.
set -eu
umask 077
SECRETS=/run/e2-secrets

# Random secret file, created once (noclobber: two containers starting together never overwrite each other).
make_secret() { # <file> <bytes>
  [ -s "$1" ] && return 0
  ( set -C; node -e "process.stdout.write(require('crypto').randomBytes($2).toString('hex'))" > "$1" ) 2>/dev/null || true
}

mkdir -p "$SECRETS/db" /data/firewall/logs /data/attachments
chmod 700 "$SECRETS" "$SECRETS/db"
make_secret "$SECRETS/master.key" 32   # seals the Autopay executor key and the users' API keys
make_secret "$SECRETS/rag-token" 24    # shared with the rag container (internal network only)
RAG_SERVICE_TOKEN="$(cat "$SECRETS/rag-token")"
export RAG_SERVICE_TOKEN

echo "[core] secrets ready; database keys are created on first open in $SECRETS/db"
echo "[core] firewall models baked in: $(ls /models | tr '\n' ' ')"
exec "$@"
