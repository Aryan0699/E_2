"""Test double for input_guardrails.scripts.download_models (same CLI and output).

Writes a manifest instead of downloading. FAKE_DOWNLOAD_FAIL=1 simulates failure.
"""
import argparse
import json
import os
import sys
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--revision', default='main')
    args = parser.parse_args()
    print('Fetching 5 files: 100%', file=sys.stderr)
    if os.environ.get('INPUT_GUARDRAILS_FAKE_DOWNLOAD_FAIL') == '1':
        print(json.dumps({'result': 'FAILED', 'reason_code': 'MODEL_DOWNLOAD_FAILED'}))
        return 1
    args.output.mkdir(parents=True)
    manifest = {'repository': 'test/repo', 'revision': args.revision, 'sha256': {}}
    (args.output / 'guardrails-model.json').write_text(json.dumps(manifest))
    print(json.dumps({'repository': 'test/repo', 'revision': args.revision, 'result': 'READY'}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
