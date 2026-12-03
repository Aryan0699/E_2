"""Download every model the evaluation uses, at the pinned revisions, into input_guardrails/data/models/.

    .venv/bin/python -m eval.fetch_models                 # final set: Horizon + BERT (also what production needs)
    .venv/bin/python -m eval.fetch_models --set all       # + GLiNER, protectai, Prompt Guard 2 86M (comparison runs)
    .venv/bin/python -m eval.fetch_models --set all --verify   # check identity and SHA-256 of every file; exit 1 if not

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
# Reference SHA-256 per file of the two models in the final configuration. The comparison-only
# models are checked against the manifest this script writes when it downloads them.
PINNED_SHA256 = {
    "horizon": {
        "config.json": "34fbf08b5c26d800bb55d6f1de0d3a39c35eb8b5d4208c681361a20f93923f54",
        "model.safetensors": "d0c0f899f118481855cfe34ba718cf5e44613d266270721c380d54741626d405",
        "special_tokens_map.json": "baec30ea10906f16adb8c18af7a34023002c1746542612b8b41c9f09e1351351",
        "tokenizer.json": "47834a7dbbb0c4324fe9569fe47955241594a9ee539c9e478755d6fbc51e5f46",
        "tokenizer_config.json": "1d2f82c1341a79748e00efe82e67690f99d00b3c2a894f2b23128fd9d3519da3",
    },
    "bert": {
        "config.json": "6757df1ae2ec9ca16cef63009af337a66573d06c721d03c7820590f69eefa6c8",
        "model.safetensors": "a6319abf8718ec15956b241e8800b0ff4b6b8be5c6b5aa2a43aef765c6e20de3",
        "special_tokens_map.json": "5d5b662e421ea9fac075174bb0688ee0d9431699900b90662acd44b2a350503a",
        "tokenizer_config.json": "01a629a4923673b9a7a6d7da214952152c87c7ab3e002aae8e1e025486942163",
        "tokenizer.json": "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
        "vocab.txt": "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3",
    },
}
EVAL_MANIFEST = "eval-model.json"   # written for non-classifier folders fetched by this script
# Alternative weight formats the firewall never loads.
IGNORE = ["onnx/*", "*.onnx", "*.h5", "*.msgpack", "*.tflite", "*.ot", "openvino/*", "*.gguf"]


def present(folder: Path) -> bool:
    return folder.is_dir() and (any(folder.glob("*.safetensors")) or any(folder.glob("*.bin")))


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_manifest(folder: Path, repository: str, revision: str, name: str = "guardrails-model.json") -> None:
    sums = {path.name: sha256(path) for path in sorted(folder.iterdir())
            if path.is_file() and path.name not in ("guardrails-model.json", EVAL_MANIFEST)}
    manifest = {"repository": repository, "revision": revision, "sha256": sums}
    (folder / name).write_text(json.dumps(manifest, indent=2) + "\n")


def reference(name: str) -> tuple[dict | None, str]:
    """Expected {file: sha256} for a model folder, and where it comes from."""
    repository, revision, folder_name, _, _ = MODELS[name]
    folder = MODELS_DIR / folder_name
    if name in PINNED_SHA256:
        return PINNED_SHA256[name], "pinned in fetch_models.py"
    for manifest_name in ("guardrails-model.json", EVAL_MANIFEST):
        path = folder / manifest_name
        if path.exists():
            manifest = json.loads(path.read_text())
            if (manifest.get("repository"), manifest.get("revision")) != (repository, revision):
                return None, f"{manifest_name} names {manifest.get('repository')}@{manifest.get('revision')}"
            return manifest.get("sha256") or None, manifest_name
    return None, "no reference hashes (delete the folder and fetch again)"


def verify(name: str) -> dict:
    """Check presence, identity and SHA-256 of every file of one model. Returns a manifest row."""
    repository, revision, folder_name, _, _ = MODELS[name]
    folder = MODELS_DIR / folder_name
    row = {"name": name, "repository": repository, "revision": revision, "folder": folder_name, "ok": False}
    if not present(folder):
        row["error"] = "missing"
        return row
    expected, source = reference(name)
    row["reference"] = source
    if not expected:
        row["error"] = source
        return row
    actual = {f: sha256(folder / f) for f in expected if (folder / f).is_file()}
    bad = sorted(f for f in expected if actual.get(f) != expected[f])
    weights = {p.name for p in folder.iterdir() if p.suffix in (".safetensors", ".bin")}
    unlisted = sorted(weights - set(expected))
    if bad or unlisted:
        row["error"] = f"hash mismatch: {bad}" if bad else f"weights not in reference: {unlisted}"
        return row
    row.update(ok=True, sha256=actual)
    return row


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
    write_manifest(staging, repository, revision, "guardrails-model.json" if classifier else EVAL_MANIFEST)
    staging.rename(folder)
    return "downloaded"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--set", choices=["final", "all"], default="final")
    ap.add_argument("--verify", action="store_true",
                    help="check identity and SHA-256 of every file; exit 1 if any model is missing or differs")
    args = ap.parse_args(argv)
    names = [n for n, m in MODELS.items() if args.set == "all" or m[4]]
    missing = []
    for name in names:
        repository, revision, folder_name, _, _ = MODELS[name]
        folder = MODELS_DIR / folder_name
        if args.verify:
            row = verify(name)
            print(f"{'ok     ' if row['ok'] else 'FAILED '} {repository}@{revision[:8]} -> {folder}"
                  + ("" if row["ok"] else f"  ({row['error']})"))
            if not row["ok"]:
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
