"""Download the public benchmark files at pinned revisions into eval/datasets/public/.

    python -m eval.corpus.fetch_public      (network needed once; ~5 MB)
"""
from pathlib import Path

from huggingface_hub import hf_hub_download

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


def local(repo: str, filename: str) -> Path:
    return DEST / repo.replace("/", "__") / filename


def main():
    for repo, rev, _lic, files in SOURCES:
        for f in files:
            hf_hub_download(repo, f, repo_type="dataset", revision=rev,
                            local_dir=DEST / repo.replace("/", "__"))
            print("ok", repo, f)


if __name__ == "__main__":
    main()
