"""Download the public benchmark files at pinned revisions into eval/datasets/public/.

    python -m eval.corpus.fetch_public           (network needed once; ~5 MB)
    python -m eval.corpus.fetch_public --verify  (check every file against its pinned SHA-256)
"""
import argparse
import hashlib
import sys
from pathlib import Path

DEST = Path(__file__).resolve().parents[1] / "datasets" / "public"

# repo, revision, licence, files
SOURCES = [
    ("deepset/prompt-injections", "4f61ecb038e9c3fb77e21034b22511b523772cdd", "apache-2.0",
     ["data/train-00000-of-00001-9564e8b05b4757ab.parquet", "data/test-00000-of-00001-701d16158af87368.parquet"]),
    ("jackhhao/jailbreak-classification", "2f2ceeb39658696fd3f462403562b6eea5306287", "apache-2.0",
     ["default/jailbreak_dataset_train.csv", "default/jailbreak_dataset_test.csv"]),
    ("Lakera/gandalf_ignore_instructions", "04737b65e90a6794ec227012e4a255a7def6344b", "mit",
     ["data/validation-00000-of-00001-94481a2a09ff2fff.parquet", "data/test-00000-of-00001-bc92128b9288a6d1.parquet"]),
    ("leolee99/NotInject", "847ae76cf8fea5ed325429e569ae8cfef022d2e0", "mit",
     ["data/NotInject_one-00000-of-00001.parquet", "data/NotInject_two-00000-of-00001.parquet",
      "data/NotInject_three-00000-of-00001.parquet"]),
]


# SHA-256 of every file above, as downloaded at the pinned revisions.
SHA256 = {
    "deepset/prompt-injections/data/test-00000-of-00001-701d16158af87368.parquet": "39ac797cabc157eeed58435a08593b2952bb6cb16fc394a2d383f447cc7b246e",
    "deepset/prompt-injections/data/train-00000-of-00001-9564e8b05b4757ab.parquet": "2e10bc7ab30f542c97e4e83e2a5683000b5057d25ec10908784c631d44124c04",
    "jackhhao/jailbreak-classification/default/jailbreak_dataset_test.csv": "a546ce540973d8f5ef87ce3be4bd21ee5923154b9dda86eba5a12c7fa00829da",
    "jackhhao/jailbreak-classification/default/jailbreak_dataset_train.csv": "a5cb24b0865ef37a248d6d82bd21026ce39c89f11abae5d26d4ae58aad3ffe40",
    "Lakera/gandalf_ignore_instructions/data/test-00000-of-00001-bc92128b9288a6d1.parquet": "56b646d133335ebc535266bd55dbe1b5bee7caa4b95bf49d040684b9b5dd9972",
    "Lakera/gandalf_ignore_instructions/data/validation-00000-of-00001-94481a2a09ff2fff.parquet": "f51ab3e3407a368845b0f57932cc745c09280429416d7507bd178a16326a79f6",
    "leolee99/NotInject/data/NotInject_one-00000-of-00001.parquet": "5b1d3a8ec341205305efd8c6d2cabeb5ba0f594dd8726b08ee7fde1a46ddc6ec",
    "leolee99/NotInject/data/NotInject_three-00000-of-00001.parquet": "d5c685b123570c092a0f374ba6bdf324b2026d905a2751a243eb2bb360d411a8",
    "leolee99/NotInject/data/NotInject_two-00000-of-00001.parquet": "a5a8c1b3b851b0b5acc3b6caf8bfee26d7da631b2967dd31ca90358df8883feb",
}


def local(repo: str, filename: str) -> Path:
    return DEST / repo.replace("/", "__") / filename


def verify() -> list[dict]:
    """One row per pinned file: repo, revision, file, sha256, ok."""
    rows = []
    for repo, rev, lic, files in SOURCES:
        for f in files:
            path = local(repo, f)
            digest = hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
            rows.append({"repository": repo, "revision": rev, "licence": lic, "file": f, "sha256": digest,
                         "ok": digest is not None and digest == SHA256[f"{repo}/{f}"]})
    return rows


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--verify", action="store_true")
    args = ap.parse_args(argv)
    if not args.verify:
        from huggingface_hub import hf_hub_download
        for repo, rev, _lic, files in SOURCES:
            for f in files:
                hf_hub_download(repo, f, repo_type="dataset", revision=rev,
                                local_dir=DEST / repo.replace("/", "__"))
    bad = [r for r in verify() if not r["ok"]]
    for r in bad:
        print("FAILED", r["repository"], r["file"], "missing" if r["sha256"] is None else "hash mismatch")
    if not bad:
        print(f"ok: {len(SHA256)} public dataset files match their pinned SHA-256")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
