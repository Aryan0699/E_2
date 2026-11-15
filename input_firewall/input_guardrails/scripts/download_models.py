"""One-time pinned download of only the required Horizon PyTorch artifacts."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import tempfile
from input_guardrails.adapters.injection_classifier.horizon_classifier import verify_manifest
from input_guardrails.config.settings import Settings
from input_guardrails.core.exceptions import GuardrailError


def download(destination: Path, revision: str = 'main') -> dict:
    from huggingface_hub import HfApi, snapshot_download
    settings = Settings()
    destination = destination.absolute()
    if destination.exists():
        manifest = verify_manifest(destination, settings.model_repository)
        if revision != 'main' and revision != manifest['revision']:
            raise GuardrailError('MODEL_DESTINATION_REVISION_CONFLICT')
        return manifest
    if destination.resolve() != destination:
        raise GuardrailError('UNSAFE_MODEL_PATH')
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Resolve the mutable branch once; artifacts are fetched by immutable revision.
    info = HfApi(token=False).model_info(settings.model_repository, revision=revision)
    with tempfile.TemporaryDirectory(prefix='.horizon-', dir=destination.parent) as temporary:
        staging = Path(temporary) / 'model'
        snapshot_download(repo_id=settings.model_repository, revision=info.sha,
                          allow_patterns=['config.json', 'model.safetensors', 'tokenizer.json',
                                          'tokenizer_config.json', 'special_tokens_map.json'],
                          local_dir=staging, cache_dir=Path(temporary) / 'cache', token=False,
                          max_workers=2)
        checksums = {}
        for path in staging.iterdir():
            if path.is_file():
                with path.open('rb') as stream:
                    checksums[path.name] = hashlib.file_digest(stream, 'sha256').hexdigest()
        manifest = {'repository': settings.model_repository, 'revision': info.sha, 'sha256': checksums}
        (staging / 'guardrails-model.json').write_text(json.dumps(manifest, indent=2) + '\n')
        verify_manifest(staging, settings.model_repository)
        os.chmod(staging, 0o700)
        # Atomic publish. Never replace a populated installation in use.
        if destination.exists():
            raise GuardrailError('MODEL_DESTINATION_EXISTS')
        staging.rename(destination)
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=Settings.from_env().model_path)
    parser.add_argument('--revision', default='main', help='HF revision; stored as an immutable commit SHA')
    args = parser.parse_args()
    try:
        manifest = download(args.output, args.revision)
        print(json.dumps({'repository': manifest['repository'], 'revision': manifest['revision'], 'result': 'READY'}))
        return 0
    except Exception as exc:
        code = exc.code if isinstance(exc, GuardrailError) else 'MODEL_DOWNLOAD_FAILED'
        print(json.dumps({'result': 'FAILED', 'reason_code': code}))
        return 1

if __name__ == '__main__':
    raise SystemExit(main())
