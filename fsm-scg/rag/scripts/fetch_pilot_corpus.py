"""Download the pilot corpus named in configs/corpus.yaml into data/raw/<source_id>/.

    uv run python -m scripts.fetch_pilot_corpus [--only SOURCE_ID ...] [--force]

Sources are pinned to a tag or branch on GitHub (fetched as one tarball each) or, for the
Solidity docs, to the versioned HTML pages. Every saved file is recorded with its exact
per-file URL and SHA-256 in data/manifests/pilot_sources.json, which ingestion uses as the
chunk's provenance URL and the index uses as its source allowlist.
"""
import argparse
import hashlib
import io
import json
import re
import sys
import tarfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from solidity_rag.util import ROOT

RAW = ROOT / "data" / "raw"
MANIFEST = ROOT / "data" / "manifests" / "pilot_sources.json"
USER_AGENT = "solidity-rag-corpus-fetcher/1.0"

# EIPs/ERCs most relevant to contract generation (token standards, permits, proxies, signatures).
ERC_NUMBERS = [20, 165, 173, 712, 721, 777, 1155, 1167, 1271, 1363, 1822, 1967, 2098, 2612, 2981,
               3156, 4337, 4626, 4906, 5267, 5643, 5805, 6372, 6909, 7201]
EIP_NUMBERS = [155, 1014, 1153, 1559, 2718, 2930, 3529, 3855, 4844, 6780]

# GitHub tarball sources: (source_id, owner/repo, ref, member filter, saved-name transform)
TARBALLS = {
    "openzeppelin_source_v5_0_0": ("OpenZeppelin/openzeppelin-contracts", "v5.0.0",
                                   r"^contracts/(?!mocks/).*\.sol$", None),
    "openzeppelin": ("OpenZeppelin/openzeppelin-contracts", "v5.0.0",
                     r"^docs/modules/ROOT/pages/.*\.adoc$", ".txt"),
    "foundry": ("foundry-rs/book", "master", r"^src/(?!misc/).*\.md$", None),
    "owasp_scs": ("OWASP/www-project-smart-contract-top-10", "main", r"\.md$", None),
    "reference_contracts": ("transmissions11/solmate", "main", r"^src/(?!test/).*\.sol$", None),
}


def _get(url: str, retries: int = 3, timeout: int = 30) -> bytes:
    for attempt in range(retries):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 404, 410) or attempt == retries - 1:
                raise
        except Exception:
            if attempt == retries - 1:
                raise
        time.sleep(1 + attempt)
    raise RuntimeError("unreachable")


def _pmap(func, items, workers: int = 12):
    with ThreadPoolExecutor(workers) as pool:
        return list(pool.map(func, items))


def _save(source_id: str, relative: str, data: bytes, url: str, records: list[dict]) -> None:
    target = RAW / source_id / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    records.append({"source_id": source_id, "path": f"data/raw/{source_id}/{relative}", "url": url,
                    "sha256": hashlib.sha256(data).hexdigest()})


def fetch_tarball(source_id: str, records: list[dict]) -> int:
    repo, ref, pattern, suffix = TARBALLS[source_id]
    blob = _get(f"https://codeload.github.com/{repo}/tar.gz/{ref}")
    matcher, count = re.compile(pattern), 0
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as archive:
        for member in archive.getmembers():
            if not member.isfile():
                continue
            inner = member.name.split("/", 1)[1] if "/" in member.name else member.name
            if not matcher.search(inner):
                continue
            data = archive.extractfile(member).read()
            if not data.strip():
                continue
            relative = inner if suffix is None else str(Path(inner).with_suffix(suffix))
            _save(source_id, relative, data, f"https://github.com/{repo}/blob/{ref}/{inner}", records)
            count += 1
    return count


def fetch_solidity_docs(records: list[dict]) -> int:
    """Versioned HTML pages; page names come from the docs/ directory at the same tag."""
    base = "https://docs.soliditylang.org/en/v0.8.28/"
    blob = _get("https://codeload.github.com/ethereum/solidity/tar.gz/v0.8.28")
    pages = set()
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as archive:
        for member in archive.getmembers():
            inner = member.name.split("/", 1)[1] if "/" in member.name else ""
            match = re.match(r"^docs/((?:[\w-]+/)?[\w-]+)\.rst$", inner)
            if member.isfile() and match and not match.group(1).startswith(("_", "credits")):
                pages.add(match.group(1))
    def one(page):
        url = f"{base}{page}.html"
        try:
            return page, url, _get(url)
        except Exception as exc:
            print(f"  skip {url}: {exc}", file=sys.stderr)
            return None
    count = 0
    for result in _pmap(one, sorted(pages)):
        if result:
            _save("solidity_0_8_28", f"{result[0]}.html", result[2], result[1], records)
            count += 1
    return count


def fetch_eips(records: list[dict]) -> int:
    jobs = [(repo, f"{prefix}-{n}.md") for repo, prefix, numbers in
            (("ethereum/ERCs", "ERCS/erc", ERC_NUMBERS), ("ethereum/EIPs", "EIPS/eip", EIP_NUMBERS))
            for n in numbers]

    def one(job):
        repo, path = job
        try:
            return job, _get(f"https://raw.githubusercontent.com/{repo}/master/{path}")
        except Exception as exc:
            print(f"  skip {repo}/{path}: {exc}", file=sys.stderr)
            return None
    count = 0
    for result in _pmap(one, jobs):
        if result:
            (repo, path), data = result
            _save("eips", Path(path).name, data, f"https://github.com/{repo}/blob/master/{path}", records)
            count += 1
    return count


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", nargs="*", help="source ids to fetch (default: all)")
    parser.add_argument("--force", action="store_true", help="re-download sources already present")
    args = parser.parse_args()
    fetchers = {"solidity_0_8_28": fetch_solidity_docs, "eips": fetch_eips,
                **{sid: (lambda recs, sid=sid: fetch_tarball(sid, recs)) for sid in TARBALLS}}
    wanted = args.only or list(fetchers)

    existing = json.loads(MANIFEST.read_text(encoding="utf-8")).get("records", []) if MANIFEST.exists() else []
    records = [r for r in existing if r.get("source_id") not in wanted or
               (not args.force and (RAW / r["source_id"]).exists())]
    for source_id in wanted:
        if source_id not in fetchers:
            print(f"unknown source {source_id}", file=sys.stderr)
            return 2
        if (RAW / source_id).exists() and not args.force and any(r["source_id"] == source_id for r in records):
            print(f"{source_id}: present, skipping (use --force to refetch)")
            continue
        new: list[dict] = []
        try:
            count = fetchers[source_id](new)
        except Exception as exc:
            print(f"{source_id}: FAILED: {exc}", file=sys.stderr)
            continue
        records = [r for r in records if r["source_id"] != source_id] + new
        print(f"{source_id}: {count} file(s)")
    MANIFEST.parent.mkdir(parents=True, exist_ok=True)
    MANIFEST.write_text(json.dumps({"records": records}, indent=2), encoding="utf-8")
    print(f"wrote {MANIFEST.relative_to(ROOT)} ({len(records)} records)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
