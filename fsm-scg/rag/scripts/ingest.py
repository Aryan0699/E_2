"""Chunk data/raw/* into data/processed/{documents,chunks}.jsonl.

    uv run python -m scripts.ingest --config configs/corpus.yaml
"""
import argparse
import json

from solidity_rag.ingestion import ingest


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="configs/corpus.yaml")
    args = parser.parse_args()
    print(json.dumps(ingest(args.config), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
