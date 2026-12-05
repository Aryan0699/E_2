"""Embed chunks with bge-base-en-v1.5 into the Pinecone index (cosine) and build the BM25 index.

    uv run python -m scripts.build_index --config configs/retrieval.yaml [--rebuild]
"""
import argparse
import json

from solidity_rag.retrieval import build_index


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="configs/retrieval.yaml")
    parser.add_argument("--rebuild", action="store_true", help="drop the collection and re-embed everything")
    args = parser.parse_args()
    print(json.dumps(build_index(config_path=args.config, rebuild=args.rebuild), indent=2, default=str))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
