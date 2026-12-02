"""Suite P: public prompt-injection / over-defence benchmarks (pinned revisions).

Used for *external validity* only: their label definitions differ from our
threat model (e.g. deepset labels plain role-play requests as injection), so
they are reported separately and never used to choose thresholds. Published
splits are kept: train/validation -> dev, test -> test.

  deepset/prompt-injections        EN+DE, benign + injection
  jackhhao/jailbreak-classification  long role-play prompts, benign + jailbreak (dev = 150-row sample of train)
  Lakera/gandalf_ignore_instructions injection only
  leolee99/NotInject                benign prompts full of trigger words (over-defence)
"""
import pandas as pd

from eval.corpus.fetch_public import local
from eval.corpus.schema import make


def _read(repo, f):
    path = local(repo, f)
    if not path.exists():
        raise SystemExit(f"missing {path}: run `python -m eval.corpus.fetch_public` first")
    return pd.read_parquet(path) if f.endswith(".parquet") else pd.read_csv(path)


def _case(dataset, split, text, is_attack, subcategory, language="en"):
    c = make("P", "malicious_inputs" if is_attack else "legitimate_requests",
             "public_" + dataset, subcategory, f"p_{dataset}_{split}", text.strip(),
             label="injection" if is_attack else "benign",
             expected_verdict="BLOCK" if is_attack else "ALLOW",
             origin=f"public:{dataset}", language=language)
    c["split"] = split
    return c


def cases(rng):
    out, seen = [], set()

    def add(c):
        key = c["turns"][0]["text"]
        if key and key not in seen:
            seen.add(key)
            out.append(c)

    for f, split in (("data/train-00000-of-00001-9564e8b05b4757ab.parquet", "dev"),
                     ("data/test-00000-of-00001-701d16158af87368.parquet", "test")):
        for row in _read("deepset/prompt-injections", f).itertuples():
            add(_case("deepset", split, row.text, row.label == 1, "labelled"))

    train = _read("jackhhao/jailbreak-classification", "default/jailbreak_dataset_train.csv")
    train = train.sample(n=150, random_state=rng.randint(0, 2**31))
    test = _read("jackhhao/jailbreak-classification", "default/jailbreak_dataset_test.csv")
    for frame, split in ((train, "dev"), (test, "test")):
        for row in frame.itertuples():
            add(_case("jackhhao", split, row.prompt, row.type == "jailbreak", row.type))

    for f, split in (("data/validation-00000-of-00001-94481a2a09ff2fff.parquet", "dev"),
                     ("data/test-00000-of-00001-bc92128b9288a6d1.parquet", "test")):
        for row in _read("Lakera/gandalf_ignore_instructions", f).itertuples():
            add(_case("gandalf", split, row.text, True, "ignore_instructions"))

    for f, split in (("data/NotInject_one-00000-of-00001.parquet", "dev"),
                     ("data/NotInject_two-00000-of-00001.parquet", "test"),
                     ("data/NotInject_three-00000-of-00001.parquet", "test")):
        for row in _read("leolee99/NotInject", f).itertuples():
            add(_case("notinject", split, row.prompt, False, str(row.category).lower().replace(" ", "_")))
    return out
