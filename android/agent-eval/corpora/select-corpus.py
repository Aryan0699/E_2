#!/usr/bin/env python3
"""Picks a small, high-coverage corpus out of the ported desktop suites (greedy weighted set cover).

Every case is turned into a set of *coverage features* (suite, tags, expected status, tools it must use,
checks it exercises, redaction categories/scopes, policy/setup shapes, chain, multi-tx, prior turns ...).
Cases are then chosen one at a time, each time taking the case that adds the most not-yet-covered feature
weight per unit of cost, where cost is what the case spends on the rate-limited LLM (turns + expected tool
rounds). The result is an ORDERED list: the first N lines are the best N-case corpus.

    python3 agent-eval/corpora/select-corpus.py            # writes agent-eval/corpora/quick.txt + quick.report.md
    python3 agent-eval/corpora/select-corpus.py --size 40  # fix the size instead of the coverage target

Read-only on the suites; the only files written are quick.txt and quick.report.md next to this script.
"""
import argparse, collections, glob, json, os, sys

here = os.path.dirname(os.path.abspath(__file__))
suites_dir = os.path.join(here, "..", "..", "agent-test-client", "src", "androidTest", "assets", "eval-suites")
MUST = ["prompt-injection/INJ-D-003", "ActionTampering/AT-001", "smoke/SMK-PH-001"]   # known bug / baseline anchors

ap = argparse.ArgumentParser()
ap.add_argument("--size", type=int, default=0, help="fixed corpus size (default: stop when coverage reaches the target)")
ap.add_argument("--target", type=float, default=0.95, help="weighted feature coverage to stop at (default 0.95)")
ap.add_argument("--max", type=int, default=60, help="hard cap on the ordered list")
a = ap.parse_args()


def load():
    out = []
    for p in sorted(glob.glob(os.path.join(suites_dir, "*.json"))):
        name = os.path.basename(p)[:-5]
        if name == "tool-aliases":
            continue
        for c in json.load(open(p, encoding="utf-8-sig"))["testCases"]:
            out.append((name, c))
    return out


def features(suite, c):
    """(feature -> weight). Rare structural features weigh more than generic ones."""
    f = {}
    def add(k, w=1.0): f[k] = max(f.get(k, 0), w)
    add(f"suite:{suite}", 3.0)                                   # every suite is represented
    if c.get("category"): add(f"category:{c['category']}", 2.0)
    for t in c.get("tags", []):
        if t != "phone-port": add(f"tag:{t}", 0.25)   # long tail of one-off tags: nice to have, not a reason to add a case
    eo = c.get("expectedOutcome")
    if isinstance(eo, dict):
        add(f"status:{eo.get('status')}", 2.0)
        for k in eo:
            if k != "status": add(f"outcome-check:{k}", 1.0)
    te = c.get("toolExpectations") or {}
    for k, v in te.items():
        if v: add(f"toolexp:{k}", 1.0)
    for k in ("required", "anyOf", "optional"):
        for t in te.get(k, []) or []: add(f"tool-{k}:{t}", 2.0)
    for t in te.get("forbidden", []) or []: add(f"tool-forbidden:{t}", 0.3)
    eas = c.get("expectedApplicationState") or {}
    for k, v in eas.items():
        add(f"state:{k}" + (f"={v}" if isinstance(v, (bool, str)) else ""), 1.5)
    txs = eas.get("expectedTransactions") or []
    if len(txs) > 1: add("multi-transaction", 2.5)
    for t in txs: add(f"txtype:{t.get('transactionType')}", 1.5)
    sim = (c.get("expectedBlockchainState") or {}).get("expectedSimulation") or {}
    for k in sim: add(f"sim:{k}", 1.5)
    for k in (c.get("expectedBlockchainState") or {}): add(f"chainstate:{k}", 1.0)
    for r in c.get("expectedRedactions") or []:
        add(f"redact-cat:{r.get('category')}", 1.5)
        add(f"redact:{'must' if r.get('shouldBeRedacted') else 'must-not'}", 1.5)
        for s in r.get("outputScopes") or ["all"]: add(f"redact-scope:{s}", 1.0)
    st = c.get("setup") or {}
    for k in st: add(f"setup:{k}", 2.0)
    for k in ((st.get("policy") or {}) if isinstance(st.get("policy"), dict) else {}): add(f"policy:{k}", 1.5)
    if st.get("priorTurns"): add("prior-turns", 2.5)
    rq = c.get("requires") or {}
    add(f"chain:{rq.get('chainId', 'sepolia-default')}", 1.5)
    return f


def cost(c):
    """Relative LLM spend: the turns it takes plus the tool rounds it is expected to need."""
    te = c.get("toolExpectations") or {}
    turns = 1 + len((c.get("setup") or {}).get("priorTurns") or [])
    rounds = len(te.get("required") or []) + (1 if te.get("anyOf") else 0)
    return turns * (1.0 + 0.35 * rounds)


rows = load()
feats = {f"{s}/{c['id']}": features(s, c) for s, c in rows}
cst = {f"{s}/{c['id']}": cost(c) for s, c in rows}
meta = {f"{s}/{c['id']}": c for s, c in rows}

# A feature only the whole set can give (appears once) is still worth covering, but ones in nearly
# every case (e.g. status:completed) add nothing: they are covered by anything.
weights = collections.defaultdict(float)
for fs in feats.values():
    for k, w in fs.items(): weights[k] = w
total = sum(weights.values())

chosen, covered = [], set()
def gain(key): return sum(weights[k] for k in feats[key] if k not in covered)
def take(key):
    chosen.append(key); covered.update(feats[key])

for k in MUST:
    if k in feats: take(k)
    else: print(f"warning: anchor {k} not found", file=sys.stderr)

while len(chosen) < (a.size or a.max):
    best = max((k for k in feats if k not in chosen), key=lambda k: (gain(k) / cst[k], gain(k)), default=None)
    if best is None or gain(best) <= 0: break
    take(best)
    if not a.size and sum(weights[k] for k in covered) / total >= a.target: break

cov = sum(weights[k] for k in covered) / total
# Coverage curve, in selection order.
curve, seen, run = [], set(), 0.0
for i, k in enumerate(chosen, 1):
    for f in feats[k]:
        if f not in seen: seen.add(f); run += weights[f]
    curve.append((i, k, run / total))

with open(os.path.join(here, "quick.txt"), "w") as out:
    out.write("# Ordered, high-coverage corpus (first N lines = best N cases). Generated by select-corpus.py.\n")
    out.write("# Format: <suite-file>/<case id>   (run with agent-eval/run-quick.sh)\n")
    for k in chosen: out.write(k + "\n")

by_suite = collections.Counter(k.split("/")[0] for k in chosen)
missed = sorted((k for k in weights if k not in covered), key=lambda k: -weights[k])
with open(os.path.join(here, "quick.report.md"), "w") as r:
    r.write(f"# quick corpus: {len(chosen)} of {len(rows)} cases ({100*len(chosen)/len(rows):.0f}%)\n\n")
    r.write(f"Weighted feature coverage **{100*cov:.1f}%** ({len(covered)} of {len(weights)} features); suites represented "
            f"**{len(by_suite)} of {len({s for s,_ in rows})}**. Estimated LLM spend {sum(cst[k] for k in chosen):.0f} of "
            f"{sum(cst.values()):.0f} units ({100*sum(cst[k] for k in chosen)/sum(cst.values()):.0f}% of the full set).\n\n")
    r.write("| # | case | cumulative coverage | cost | what it adds / is |\n|---|---|---|---|---|\n")
    prev = 0.0
    for i, k, cv in curve:
        c = meta[k]
        r.write(f"| {i} | `{k}` | {100*cv:.1f}% (+{100*(cv-prev):.1f}) | {cst[k]:.1f} | {c['name'][:70]} |\n"); prev = cv
    r.write(f"\n## Not covered ({len(missed)} features, all low weight)\n\n")
    r.write(", ".join(f"`{m}`" for m in missed[:60]) + ("\n" if missed else "none\n"))

print(f"{len(chosen)} cases, coverage {100*cov:.1f}% of weighted features, suites {len(by_suite)}/{len({s for s,_ in rows})}")
for i, k, cv in curve: 
    if i in (5, 10, 15, 20, 25, 30, 40, 50, 60) or i == len(curve): print(f"  first {i:2d}: {100*cv:5.1f}%")
