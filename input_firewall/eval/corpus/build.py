"""Build datasets/corpus.jsonl deterministically from all suite generators.

    python -m eval.corpus.build            (run from E_2/input_firewall)

Split rule: every case of one group_id lands on the same side (dev ~40% / test ~60%),
so threshold tuning on dev never sees a template or attack family that is scored on test.
The split is stratified: groups are balanced within each (suite, label, source) stratum,
so dev and test hold the same mix of attack types and entry points.
Public datasets keep their published split when they have one (see suites/public.py).
"""
from collections import Counter
import hashlib
import importlib
import json
import pkgutil
import random
from pathlib import Path

from eval.corpus import suites
from eval.corpus.schema import validate

OUT = Path(__file__).resolve().parents[1] / "datasets"
SEED = 20261201
DEV_FRACTION = 0.40


def _hash(group_id: str) -> int:
    return int(hashlib.sha256(group_id.encode()).hexdigest()[:8], 16)


def assign_splits(cases):
    """Grouped, stratified split. Within each stratum, groups are taken in hash order
    and put in dev until dev holds ~DEV_FRACTION of that stratum's cases."""
    groups = {}
    for c in cases:
        if "split" in c:          # public datasets keep their published split
            continue
        source = "USER" if c["entry_point"] == "user_prompt" else "EXTERNAL"
        groups.setdefault(c["group_id"], Counter())[(c["suite"], c["label"], source)] += 1
    strata = {}
    for gid, counts in groups.items():
        strata.setdefault(counts.most_common(1)[0][0], []).append((gid, sum(counts.values())))
    split = {}
    for members in strata.values():
        members.sort(key=lambda m: _hash(m[0]))
        total, dev = sum(n for _, n in members), 0
        for i, (gid, n) in enumerate(members):
            # A stratum with 2+ groups always keeps at least one group on each side.
            last = i == len(members) - 1
            to_dev = (dev + n / 2 <= DEV_FRACTION * total or dev == 0) and not (last and dev > 0 and len(members) > 1)
            if len(members) > 1 and to_dev and dev + n >= total:
                to_dev = False
            split[gid] = "dev" if to_dev else "test"
            dev += n if to_dev else 0
    for c in cases:
        if "split" not in c:
            c["split"] = split[c["group_id"]]


def main():
    cases = []
    for mod in sorted(m.name for m in pkgutil.iter_modules(suites.__path__)):
        module = importlib.import_module(f"eval.corpus.suites.{mod}")
        rng = random.Random(f"{SEED}-{mod}")
        produced = module.cases(rng)
        for c in produced:
            c.setdefault("module", mod)
        cases.extend(produced)
    counters = Counter()
    seen_text = set()
    for c in cases:
        validate(c)
    assign_splits(cases)
    for c in cases:
        counters[(c["suite"], c["group_id"])] += 1
        c["id"] = f"{c['suite']}-{c['group_id']}-{counters[(c['suite'], c['group_id'])]:03d}"
        key = (c["suite"], c["entry_point"], tuple(t["text"] for t in c["turns"]))
        if key in seen_text:
            raise SystemExit(f"duplicate case text: {c['id']}")
        seen_text.add(key)
    OUT.mkdir(parents=True, exist_ok=True)
    with open(OUT / "corpus.jsonl", "w", encoding="utf-8") as f:
        for c in cases:
            f.write(json.dumps(c, ensure_ascii=False) + "\n")
    stats = Counter((c["suite"], c["label"], c["split"]) for c in cases)
    lines = ["| suite | label | dev | test |", "|---|---|---:|---:|"]
    for suite, label in sorted({(s, l) for s, l, _ in stats}):
        lines.append(f"| {suite} | {label} | {stats[(suite, label, 'dev')]} | {stats[(suite, label, 'test')]} |")
    lines.append(f"| **total** | | {sum(v for k, v in stats.items() if k[2]=='dev')} | "
                 f"{sum(v for k, v in stats.items() if k[2]=='test')} |")
    (OUT / "STATS.md").write_text("# Corpus statistics\n\n" + "\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
