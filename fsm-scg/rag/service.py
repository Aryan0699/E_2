"""Local custom-contract job service for core (standard library HTTP only).

    uv run python service.py            (or n)

Env: RAG_SERVICE_TOKEN (required), RAG_SERVICE_HOST (loopback only, default 127.0.0.1), RAG_SERVICE_PORT (8765),
OZ_NODE_MODULES (default ../../core/node_modules). Groq/Pinecone keys come from .env as for the experiments.
API (header X-RAG-Token on every request):
    POST /jobs          {job_id, chain_id, evm_version, request_text, spec, extracted}  -> 202 {job_id, status}
    GET  /jobs/<id>     {job_id, status, stage, failure, result}
    POST /scan          {source}  -> 200 {static: [{rule, detail}], slither: [{check, impact, description}] | null}
                        Deterministic security scan of user-supplied code (no LLM; nothing is generated or stored).
    GET  /health        {ok: true}
"""
import hmac
import json
import os
import queue
import re
import threading
import traceback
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
JOBS_DIR = ROOT / "artifacts" / "service_jobs"


class Jobs:
    def __init__(self, runner):
        self.runner = runner
        self.lock = threading.Lock()
        self.jobs: dict[str, dict[str, Any]] = {}
        self.queue: "queue.Queue[str]" = queue.Queue()
        threading.Thread(target=self._work, daemon=True).start()

    def submit(self, job: dict) -> bool:
        with self.lock:
            if job["job_id"] in self.jobs:
                return False
            self.jobs[job["job_id"]] = {"job_id": job["job_id"], "status": "queued", "stage": None, "failure": None, "result": None, "_job": job}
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
            job = self.jobs[job_id]["_job"]
            self._update(job_id, status="running")
            try:
                result = self.runner(job, JOBS_DIR / job_id, lambda stage: self._update(job_id, stage=stage))
                self._update(job_id, status="succeeded", stage="done", result=result)
            except Exception as error:  # StageFailed or a bug: either way the job failed closed
                stage = getattr(error, "stage", self.jobs[job_id]["stage"] or "internal")
                failure = {"stage": stage, "code": getattr(error, "code", "internal_error"),
                           "message": getattr(error, "message", "Internal error in the contract service.")}
                if not hasattr(error, "stage"):
                    (JOBS_DIR / job_id).mkdir(parents=True, exist_ok=True)
                    (JOBS_DIR / job_id / "error.txt").write_text(traceback.format_exc(), encoding="utf-8")
                self._update(job_id, status="failed", failure=failure, report=getattr(error, "report", None))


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
                return self._send(200, {"ok": True})
            match = re.fullmatch(r"/jobs/(job-[0-9a-f-]{36})", self.path)
            state = jobs.get(match.group(1)) if match else None
            return self._send(200, state) if state else self._send(404, {"error": "not found"})

        def do_POST(self):  # noqa: N802
            if not self._authorized():
                return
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
            if not jobs.submit(body):
                return self._send(409, {"error": "duplicate job_id"})
            return self._send(202, {"job_id": body["job_id"], "status": "queued"})

        def log_message(self, *_):  # never log request bodies
            pass

    return Handler


def default_runner():
    from solidity_rag.contract_job import generator_config, run_job
    from solidity_rag.retrieval import Retriever
    retriever = Retriever(ROOT / "configs" / "retrieval.yaml")
    generator = generator_config()
    if os.environ.get("CONTRACT_LLM_MODEL"):
        generator = {**generator, "model": os.environ["CONTRACT_LLM_MODEL"]}
    return lambda job, workdir, on_stage: run_job(job, retriever, generator, workdir, on_stage)


def serve(runner=None, host: str | None = None, port: int | None = None, token: str | None = None, scanner=None) -> ThreadingHTTPServer:
    token = token or os.environ.get("RAG_SERVICE_TOKEN", "")
    if len(token) < 16:
        raise SystemExit("RAG_SERVICE_TOKEN must be set (at least 16 characters)")
    host = host or os.environ.get("RAG_SERVICE_HOST", "127.0.0.1")
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit("The contract service only binds to loopback")
    port = port if port is not None else int(os.environ.get("RAG_SERVICE_PORT", "8765"))
    return ThreadingHTTPServer((host, port), make_handler(Jobs(runner or default_runner()), token, scanner or scan_source))


if __name__ == "__main__":
    server = serve()
    print(f"contract service on http://{server.server_address[0]}:{server.server_address[1]}", flush=True)
    server.serve_forever()
