#!/bin/sh
# First-run setup for the rag container: build the Solidity corpus and its chunks (no key needed), then serve.
# The Pinecone index is built later, when the user saves a Pinecone key in Settings → API keys.
set -eu
umask 077
SECRETS=/run/e2-secrets
DATA=/app/fsm-scg/rag/data

# The token is created by core; wait for it so both sides use the same one.
i=0
while [ ! -s "$SECRETS/rag-token" ]; do
  i=$((i + 1)); [ "$i" -gt 120 ] && { echo "[rag] no token from core after 120 s" >&2; exit 1; }
  sleep 1
done
RAG_SERVICE_TOKEN="$(cat "$SECRETS/rag-token")"
export RAG_SERVICE_TOKEN

if [ ! -s "$DATA/processed/chunks.jsonl" ]; then
  echo "[rag] first start: fetching the Solidity corpus (OpenZeppelin, docs) ..."
  python -m scripts.fetch_pilot_corpus
  echo "[rag] chunking the corpus ..."
  python -m scripts.ingest --config configs/corpus.yaml
  echo "[rag] corpus ready"
else
  echo "[rag] corpus already built"
fi
exec "$@"
