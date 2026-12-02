"""Download every model the evaluation uses, at the pinned revisions, into input_guardrails/data/models/.

    .venv/bin/python -m eval.fetch_models                 # final set: Horizon + BERT (also what production needs)
    .venv/bin/python -m eval.fetch_models --set all       # + GLiNER, protectai, Prompt Guard 2 86M (comparison runs)
    .venv/bin/python -m eval.fetch_models --set all --verify   # only check that they are present; exit 1 if not

Existing folders are kept as they are (never overwritten). Classifier folders get the
guardrails-model.json manifest (repository, revision, SHA-256 per file) that the production
worker verifies. Prompt Guard 2 is a gated model: accept its licence on Hugging Face and log in
(`huggingface-cli login` or HF_TOKEN) before fetching it.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path

MODELS_DIR = Path(__file__).resolve().parents[1] / "input_guardrails" / "data" / "models"

# name: (repository, revision, folder, is_classifier, in_final_set)
MODELS = {
    "horizon": ("Horizon-Labs/prompt-injection-guard-base", "fc071c5754f8cf2edce9dc1d7fd3513ef9287007",
                "horizon", True, True),
    "bert": ("gravitee-io/bert-small-pii-detection", "f8c27a85c51c0168f07b9dcf00265bf0a4097939",
             "gravitee-bert-small-pii", False, True),
    "gliner": ("gravitee-io/gliner-pii-detection", "e6282f2fa32fa6098f64043c6afe0b53e9ae8db7",
               "gravitee-gliner-pii", False, False),
    "protectai": ("protectai/deberta-v3-base-prompt-injection-v2", "90c9989b1a342275dd0d1a95aad283c04e075671",
                  "protectai-deberta-v3-base-pi-v2", True, False),
    "prompt_guard_86m": ("meta-llama/Llama-Prompt-Guard-2-86M", "a8ded8e697ce7c355e395a0df51f94adb4a2fd27",
                         "llama-prompt-guard-2-86m", True, False),
}
# Alternative weight formats the firewall never loads.
IGNORE = ["onnx/*", "*.onnx", "*.h5", "*.msgpack", "*.tflite", "*.ot", "openvino/*", "*.gguf"]


def present(folder: Path) -> bool:
    return folder.is_dir() and (any(folder.glob("*.safetensors")) or any(folder.glob("*.bin")))


def write_manifest(folder: Path, repository: str, revision: str) -> None:
    sums = {}
    for path in sorted(folder.iterdir()):
        if path.is_file() and path.name != "guardrails-model.json":
            with path.open("rb") as stream:
                sums[path.name] = hashlib.file_digest(stream, "sha256").hexdigest()
    manifest = {"repository": repository, "revision": revision, "sha256": sums}
    (folder / "guardrails-model.json").write_text(json.dumps(manifest, indent=2) + "\n")


def fetch(name: str) -> str:
    from huggingface_hub import snapshot_download
    repository, revision, folder_name, classifier, _ = MODELS[name]
    folder = MODELS_DIR / folder_name
    if present(folder):
        return "present"
    staging = folder.with_name(folder.name + ".partial")
    snapshot_download(repo_id=repository, revision=revision, local_dir=staging, ignore_patterns=IGNORE)
    for leftover in (staging / ".cache", staging / ".gitattributes"):
        if leftover.is_dir():
            import shutil
            shutil.rmtree(leftover)
        elif leftover.exists():
            leftover.unlink()
    if classifier:
        write_manifest(staging, repository, revision)
    staging.rename(folder)
    return "downloaded"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--set", choices=["final", "all"], default="final")
    ap.add_argument("--verify", action="store_true", help="only check presence; exit 1 if any is missing")
    args = ap.parse_args(argv)
    names = [n for n, m in MODELS.items() if args.set == "all" or m[4]]
    missing = []
    for name in names:
        repository, revision, folder_name, _, _ = MODELS[name]
        folder = MODELS_DIR / folder_name
        if args.verify:
            ok = present(folder)
            print(f"{'ok     ' if ok else 'MISSING'} {repository}@{revision[:8]} -> {folder}")
            if not ok:
                missing.append(name)
            continue
        try:
            print(f"{fetch(name):10s} {repository}@{revision[:8]} -> {folder}")
        except Exception as exc:          # gated repo without access, network, ...
            print(f"FAILED     {repository}@{revision[:8]}: {type(exc).__name__}: {str(exc)[:200]}")
            missing.append(name)
    if missing:
        print(f"\nmissing: {', '.join(missing)}"
              + ("  (Prompt Guard 2 is gated: accept the licence on Hugging Face and log in)"
                 if "prompt_guard_86m" in missing else ""))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
