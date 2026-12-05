"""Local custom-contract job service for core (standard library HTTP only).

    uv run python service.py            (or n)

Env: RAG_SERVICE_TOKEN (required), RAG_SERVICE_HOST (loopback only, default 127.0.0.1; any address only with
RAG_SERVICE_ALLOW_NETWORK=1, e.g. inside a private Docker network), RAG_SERVICE_PORT (8765),
OZ_NODE_MODULES (default ../../core/node_modules).
Keys: the user's own, sent by core per request as headers (X-Model-Key, X-Model-Base-Url, X-Model-Name,
X-Pinecone-Key). Held in memory for that one job or index build, never written to disk or logged. The env keys
(CONTRACT_LLM_*, PINECONE_API_KEY) remain a fallback for local experiments.
API (header X-RAG-Token on every request):
    POST /jobs          {job_id, chain_id, evm_version, request_text, spec, extracted}  -> 202 {job_id, status}
    GET  /jobs/<id>     {job_id, status, stage, failure, result}
    POST /scan          {source}  -> 200 {static: [{rule, detail}], slither: [{check, impact, description}] | null}
                        Deterministic security scan of user-supplied code (no LLM; nothing is generated or stored).
    GET  /health        {ok: true, corpus, index}
    POST /index/build   (X-Pinecone-Key)  -> 202 {status}  embeds the chunked corpus into the user's Pinecone index
    GET  /index/status  {corpus: ready|missing, index: missing|building|ready|failed, owner_matches?}
"""
import hmac
import json
import os
import queue
import re
import threading
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

from solidity_rag.util import ROOT

load_dotenv(ROOT / ".env", override=False)
# The contract LLM (CONTRACT_LLM_*) is configured once, in core's env; reuse it here.
load_dotenv(ROOT.parent.parent / "core" / ".env", override=False)

MAX_BODY = 256 * 1024
JOB_ID = re.compile(r"^job-[0-9a-f-]{36}$")
JOBS_DIR = Path(os.environ.get("RAG_JOBS_DIR") or ROOT / "artifacts" / "service_jobs")


class Jobs:
    def __init__(self, runner):
        self.runner = runner
        self.lock = threading.Lock()
        self.jobs: dict[str, dict[str, Any]] = {}
        self.queue: "queue.Queue[str]" = queue.Queue()
        self.worker = threading.Thread(target=self._work, daemon=True)
        self.worker.start()

    def submit(self, job: dict, keys: dict | None = None) -> bool:
        with self.lock:
            if job["job_id"] in self.jobs:
                return False
            # `_keys` stays in memory: _update() writes only the public fields, and it is dropped once the job ends.
            self.jobs[job["job_id"]] = {"job_id": job["job_id"], "status": "queued", "stage": None, "failure": None, "result": None,
                                        "_job": job, "_keys": keys or {}}
        self.queue.put(job["job_id"])
        return True

    def get(self, job_id: str) -> dict | None:
        with self.lock:
            state = self.jobs.get(job_id)
            return None if state is None else {k: v for k, v in state.items() if not k.startswith("_")}

    def _update(self, job_id: str, **fields) -> None:
        with self.lock:
            self.jobs[job_id].update(fields)
            snapshot = {k: v for k, v in self.jobs[job_id].items() if not k.startswith("_")}
        folder = JOBS_DIR / job_id
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "status.json").write_text(json.dumps(snapshot, indent=1), encoding="utf-8")

    def _work(self) -> None:
        while True:
            job_id = self.queue.get()
            keys = {}
            try:
                job = self.jobs[job_id]["_job"]
                keys = self.jobs[job_id].pop("_keys", {})
                self._update(job_id, status="running")
                result = self._run(job, keys, JOBS_DIR / job_id, lambda stage: self._update(job_id, stage=stage))
                self._update(job_id, status="succeeded", stage="done", result=result)
            except Exception as error:  # StageFailed or a bug: either way the job failed closed
                stage = getattr(error, "stage", self.jobs[job_id]["stage"] or "internal")
                failure = {"stage": stage, "code": getattr(error, "code", "job_storage_unavailable" if isinstance(error, OSError) else "internal_error"),
                           "message": getattr(error, "message", "Internal error in the contract service.")}
                # Publish a terminal state in memory even if persisting that state also fails.
                try:
                    self._update(job_id, status="failed", failure=failure, result=None, report=getattr(error, "report", None))
                except Exception:
                    with self.lock:
                        self.jobs[job_id].update(status="failed", failure=failure, result=None)
                print(f"[rag] job failed: {failure['code']} ({type(error).__name__})", flush=True)
            finally:
                keys.clear()
                with self.lock:
                    self.jobs[job_id].pop("_keys", None)
                    self.jobs[job_id].pop("_job", None)
                self.queue.task_done()


    def _run(self, job: dict, keys: dict, workdir: Path, on_stage):
        # Runners that take no keys (tests, experiments) are called the old way.
        import inspect
        try:
            takes_keys = len(inspect.signature(self.runner).parameters) >= 4 or any(
                p.kind is p.VAR_POSITIONAL for p in inspect.signature(self.runner).parameters.values())
        except (TypeError, ValueError):
            takes_keys = False
        return self.runner(job, workdir, on_stage, keys) if takes_keys else self.runner(job, workdir, on_stage)


INDEX_STATE: dict[str, Any] = {"status": None, "error": None}
INDEX_LOCK = threading.Lock()


def _key_fingerprint(key: str) -> str:
    import hashlib
    return hashlib.sha256(("pinecone-owner/v1|" + key).encode()).hexdigest()[:16]


def _owner_file() -> Path:
    return ROOT / "data" / "manifests" / "pinecone_owner.json"


def corpus_ready() -> bool:
    return (ROOT / "data" / "processed" / "chunks.jsonl").exists()


def index_status(pinecone_key: str | None = None) -> dict:
    with INDEX_LOCK:
        building = INDEX_STATE["status"] == "building"
        failed = INDEX_STATE["status"] == "failed"
        error = INDEX_STATE["error"]
    manifest = ROOT / "data" / "manifests" / "index_manifest.json"
    owner = json.loads(_owner_file().read_text()) if _owner_file().exists() else None
    state = "building" if building else "failed" if failed else "ready" if manifest.exists() and owner else "missing"
    out: dict[str, Any] = {"corpus": "ready" if corpus_ready() else "missing", "index": state}
    if error and failed:
        out["error"] = error
    if pinecone_key and owner:
        out["owner_matches"] = owner.get("key") == _key_fingerprint(pinecone_key)
    return out


def start_index_build(pinecone_key: str) -> str:
    """Embeds the chunked corpus into the caller's Pinecone account in the background. One build at a time."""
    if not corpus_ready():
        return "corpus_missing"
    with INDEX_LOCK:
        if INDEX_STATE["status"] == "building":
            return "building"
        INDEX_STATE.update(status="building", error=None)

    def work():
        from scripts.build_index import build_index
        from solidity_rag.vector_store import PINECONE_KEY
        PINECONE_KEY.set(pinecone_key)
        try:
            build_index(config_path=str(ROOT / "configs" / "retrieval.yaml"), rebuild=True)
            _owner_file().parent.mkdir(parents=True, exist_ok=True)
            _owner_file().write_text(json.dumps({"key": _key_fingerprint(pinecone_key)}))
            RETRIEVERS.clear()
            with INDEX_LOCK:
                INDEX_STATE.update(status=None, error=None)
            print("[rag] index ready", flush=True)
        except Exception as error:  # never echo the key
            print(f"[rag] index build failed: {type(error).__name__}", flush=True)
            with INDEX_LOCK:
                INDEX_STATE.update(status="failed", error=type(error).__name__)

    threading.Thread(target=work, daemon=True).start()
    return "building"


RETRIEVERS: dict[str, Any] = {}


def retriever_for(pinecone_key: str | None):
    """A retriever bound to this Pinecone key, or None (the job then runs without retrieval context)."""
    if not pinecone_key:
        return None
    status = index_status(pinecone_key)
    if status["index"] != "ready" or not status.get("owner_matches"):
        return None
    fp = _key_fingerprint(pinecone_key)
    if fp not in RETRIEVERS:
        from solidity_rag.retrieval import Retriever
        from solidity_rag.vector_store import PINECONE_KEY
        token = PINECONE_KEY.set(pinecone_key)
        try:
            RETRIEVERS[fp] = Retriever(ROOT / "configs" / "retrieval.yaml")
        except Exception as error:
            print(f"[rag] retriever unavailable ({type(error).__name__})", flush=True)
            return None
        finally:
            PINECONE_KEY.reset(token)
    return _KeyedRetriever(RETRIEVERS[fp], pinecone_key)


class _KeyedRetriever:
    """Runs each query with the job's key, and never lets a retrieval failure fail the job."""

    def __init__(self, inner, key: str):
        self.inner, self.key = inner, key

    def retrieve(self, *args, **kwargs):
        from solidity_rag.vector_store import PINECONE_KEY
        token = PINECONE_KEY.set(self.key)
        try:
            return self.inner.retrieve(*args, **kwargs)
        except Exception as error:
            print(f"[rag] retrieval failed ({type(error).__name__})", flush=True)
            return {"chunks": []}
        finally:
            PINECONE_KEY.reset(token)


def validate(body: Any) -> str | None:
    if not isinstance(body, dict):
        return "body must be a JSON object"
    if not isinstance(body.get("job_id"), str) or not JOB_ID.match(body["job_id"]):
        return "job_id is invalid"
    if not isinstance(body.get("request_text"), str) or not body["request_text"].strip():
        return "request_text is required"
    ext = body.get("extracted")
    if not isinstance(ext, dict) or not isinstance(ext.get("requirements"), list) or not ext["requirements"]:
        return "extracted.requirements is required"
    if not all(isinstance(r, dict) and isinstance(r.get("id"), str) and isinstance(r.get("text"), str) for r in ext["requirements"]):
        return "every requirement needs id and text"
    if body.get("evm_version", "cancun") not in ("cancun", "shanghai", "paris", "prague"):
        return "evm_version is not supported"
    return None


def scan_source(source: str) -> dict:
    """Static rules + Slither (High/Medium) for code the user supplied. No LLM call, no repair, nothing kept."""
    from solidity_rag.oz import OZ_NODE_MODULES
    from solidity_rag.repair import slither_findings
    from solidity_rag.static_rules import check as static_check
    remaps = [f"@openzeppelin/={OZ_NODE_MODULES.as_posix()}/@openzeppelin/"]
    return {"static": static_check(source), "slither": slither_findings(source, ("High", "Medium"), remaps)}


def make_handler(jobs: Jobs, token: str, scanner=scan_source):
    class Handler(BaseHTTPRequestHandler):
        def _send(self, code: int, payload: Any) -> None:
            data = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorized(self) -> bool:
            if hmac.compare_digest(self.headers.get("x-rag-token", ""), token):
                return True
            self._send(401, {"error": "unauthorized"})
            return False

        def do_GET(self):  # noqa: N802
            if not self._authorized():
                return
            if self.path == "/health":
                alive = jobs.worker.is_alive()
                return self._send(200 if alive else 503, {"ok": alive, "workerAlive": alive, **index_status()})
            if self.path == "/index/status":
                return self._send(200, index_status(self.headers.get("x-pinecone-key") or None))
            match = re.fullmatch(r"/jobs/(job-[0-9a-f-]{36})", self.path)
            state = jobs.get(match.group(1)) if match else None
            return self._send(200, state) if state else self._send(404, {"error": "not found"})

        def do_POST(self):  # noqa: N802
            if not self._authorized():
                return
            if self.path == "/index/build":
                key = (self.headers.get("x-pinecone-key") or "").strip()
                if not key:
                    return self._send(400, {"error": "X-Pinecone-Key is required"})
                return self._send(202, {"status": start_index_build(key)})
            if self.path not in ("/jobs", "/scan"):
                return self._send(404, {"error": "not found"})
            length = int(self.headers.get("content-length") or 0)
            if length > MAX_BODY:
                # Drain (bounded) so the client reads the 413 instead of a reset connection.
                remaining = min(length, 4 * MAX_BODY)
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                self.close_connection = True
                return self._send(413, {"error": "body too large"})
            try:
                body = json.loads(self.rfile.read(length) or b"null")
            except json.JSONDecodeError:
                return self._send(400, {"error": "invalid JSON"})
            if self.path == "/scan":
                if not isinstance(body, dict) or not isinstance(body.get("source"), str) or not body["source"].strip():
                    return self._send(400, {"error": "source is required"})
                try:
                    return self._send(200, scanner(body["source"]))
                except Exception:  # never echo the source or a traceback
                    return self._send(500, {"error": "scan failed"})
            problem = validate(body)
            if problem:
                return self._send(400, {"error": problem})
            if not jobs.worker.is_alive():
                return self._send(503, {"error": "job worker unavailable"})
            api = (self.headers.get("x-model-api") or "chat_completions").strip()
            if api not in ("responses", "chat_completions"):
                return self._send(400, {"error": "unsupported model API"})
            keys = {name: (self.headers.get(f"x-{name}") or "").strip()
                    for name in ("model-key", "model-base-url", "model-name", "pinecone-key")}
            keys["model-api"] = api
            if not jobs.submit(body, {k: v for k, v in keys.items() if v}):
                return self._send(409, {"error": "duplicate job_id"})
            return self._send(202, {"job_id": body["job_id"], "status": "queued"})

        def log_message(self, *_):  # never log request bodies
            pass

    return Handler


def default_runner():
    from solidity_rag.contract_job import generator_config, run_job
    from solidity_rag.retrieval import Retriever
    base = generator_config()
    if os.environ.get("CONTRACT_LLM_MODEL"):
        base = {**base, "model": os.environ["CONTRACT_LLM_MODEL"]}

    def run(job, workdir, on_stage, keys=None):
        keys = keys or {}
        generator = dict(base)
        if keys.get("model-key"):
            # The user's own provider: their endpoint (default OpenAI, not the experiments' Groq) and model.
            generator.update(api_key=keys["model-key"],
                             api=keys.get("model-api", "chat_completions"),
                             user_base_url=keys.get("model-base-url") or "https://api.openai.com/v1",
                             model=keys.get("model-name") or os.environ.get("OPENAI_MODEL") or "gpt-5-mini")
        retriever = retriever_for(keys.get("pinecone-key") or os.environ.get("PINECONE_API_KEY"))
        return run_job(job, retriever, generator, workdir, on_stage)

    return run


def serve(runner=None, host: str | None = None, port: int | None = None, token: str | None = None, scanner=None) -> ThreadingHTTPServer:
    token = token or os.environ.get("RAG_SERVICE_TOKEN", "")
    if len(token) < 16:
        raise SystemExit("RAG_SERVICE_TOKEN must be set (at least 16 characters)")
    host = host or os.environ.get("RAG_SERVICE_HOST", "127.0.0.1")
    if host not in ("127.0.0.1", "localhost", "::1") and os.environ.get("RAG_SERVICE_ALLOW_NETWORK") != "1":
        raise SystemExit("The contract service only binds to loopback (set RAG_SERVICE_ALLOW_NETWORK=1 inside a private network)")
    port = port if port is not None else int(os.environ.get("RAG_SERVICE_PORT", "8765"))
    # Fail startup clearly instead of accepting jobs that cannot write their working files.
    JOBS_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryFile(dir=JOBS_DIR):
        pass
    if runner is None:
        from solidity_rag.repair import SOLC, SLITHER
        from solidity_rag.spec_tests import FORGE
        for name, executable in (("solc", SOLC), ("slither", SLITHER), ("forge", FORGE)):
            if not executable.is_file() or not os.access(executable, os.X_OK):
                raise SystemExit(f"Contract service requires executable {name}: {executable}")
    return ThreadingHTTPServer((host, port), make_handler(Jobs(runner or default_runner()), token, scanner or scan_source))


if __name__ == "__main__":
    server = serve()
    print(f"contract service on http://{server.server_address[0]}:{server.server_address[1]}", flush=True)
    server.serve_forever()
