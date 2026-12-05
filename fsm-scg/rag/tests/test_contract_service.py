"""Contract service: HTTP gate, static rules, mapping gate, generated spec tests (real forge), mutation."""
import json
import threading
import time
import urllib.error
import urllib.request
import uuid

import pytest

from service import serve
from solidity_rag import static_rules
from solidity_rag.contract_job import check_mapping
from solidity_rag.oz import bad_imports, compile_oz
from solidity_rag.spec_tests import FORGE, Suite, mutants, run_forge

TOKEN = "t" * 32

ESCROW = """// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract SimpleEscrow is Ownable, ReentrancyGuard {
    address public payer;
    uint256 public amount;
    bool public released;
    address payable public constant PAYEE = payable(address(0xBEEF));

    constructor(address initialOwner) Ownable(initialOwner) {}

    function fund() external payable {
        require(amount == 0, "funded");
        require(msg.value > 0, "no value");
        payer = msg.sender;
        amount = msg.value;
    }

    function release() external onlyOwner nonReentrant {
        require(amount > 0 && !released, "nothing");
        released = true;
        (bool ok,) = PAYEE.call{value: amount}("");
        require(ok, "send");
    }

    function refund() external nonReentrant {
        require(msg.sender == payer, "not payer");
        require(amount > 0 && !released, "nothing");
        uint256 value = amount;
        amount = 0;
        (bool ok,) = payable(payer).call{value: value}("");
        require(ok, "send");
    }
}
"""

EXTRACTED = {
    "requirements": [
        {"id": "R1", "text": "payer funds the escrow", "quote": "payer funds"},
        {"id": "R2", "text": "owner releases to the payee after funding", "quote": "owner releases"},
        {"id": "R3", "text": "payer can refund before release", "quote": "payer can refund"},
    ],
    "actors": [
        {"role": "payer", "can": ["fund", "refund"], "only": ["refund"], "cannot": ["release"], "quote": "payer funds"},
        {"role": "owner", "can": ["release"], "only": ["release"], "cannot": [], "quote": "owner releases"},
    ],
    "value_flows": [
        {"action": "fund", "asset": "ETH", "direction": "in", "from": "payer", "to": "contract", "quote": "payer funds"},
        {"action": "release", "asset": "ETH", "direction": "out", "from": "contract", "to": "payee", "quote": "owner releases"},
    ],
    "order_rules": [{"action": "release", "only_after": "fund", "quote": "owner releases"}],
    "invariants": [],
}
FIXTURES = [
    {"action": "fund", "function": "fund", "as": "payer", "args": [], "value_wei": "1000000000000000000", "setup": []},
    {"action": "release", "function": "release", "as": "owner", "args": [], "value_wei": "0", "setup": ["fund"]},
    {"action": "refund", "function": "refund", "as": "payer", "args": [], "value_wei": "0", "setup": ["fund"]},
]
OUTPUT = {"requirements_mapping": [{"requirement_id": "R1", "functions": ["fund"]}, {"requirement_id": "R2", "functions": ["release"]},
                                   {"requirement_id": "R3", "functions": ["refund"]}], "test_fixtures": FIXTURES}


# --- HTTP gate -----------------------------------------------------------------------------------------------

@pytest.fixture()
def server():
    done = threading.Event()
    srv = serve(runner=lambda job, workdir, on_stage: (on_stage("fake"), done.set(), {"ok": True})[2], port=0, token=TOKEN)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}", done
    srv.shutdown()


def call(url, method="GET", body=None, token=TOKEN, raw=None):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(url, data=data, method=method, headers={"x-rag-token": token, "content-type": "application/json"})
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())


def job_body():
    return {"job_id": f"job-{uuid.uuid4()}", "chain_id": 11155111, "evm_version": "cancun", "request_text": "escrow", "spec": {}, "extracted": EXTRACTED}


def test_service_passes_selected_model_api_to_worker(monkeypatch, tmp_path):
    import service
    monkeypatch.setattr(service, "JOBS_DIR", tmp_path)
    received = []
    done = threading.Event()
    def runner(job, workdir, stage, keys):
        received.append(dict(keys))
        done.set()
        return {"ok": True}
    srv = serve(runner=runner, port=0, token=TOKEN)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{srv.server_address[1]}/jobs"
        headers = {"x-rag-token": TOKEN, "content-type": "application/json", "x-model-api": "responses"}
        req = urllib.request.Request(url, data=json.dumps(job_body()).encode(), headers=headers)
        with urllib.request.urlopen(req) as response:
            assert response.status == 202
        assert done.wait(5) and received[0]["model-api"] == "responses"
        headers["x-model-api"] = "unknown"
        req = urllib.request.Request(url, data=json.dumps(job_body()).encode(), headers=headers)
        with pytest.raises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(req)
        assert error.value.code == 400
    finally:
        srv.shutdown()
        srv.server_close()


@pytest.mark.parametrize("failure", ["storage", "runner"])
def test_worker_survives_failed_jobs_and_returns_a_terminal_state(monkeypatch, tmp_path, failure):
    import service
    calls = []
    blocked_path = tmp_path / "not-a-directory"
    blocked_path.write_text("file")
    monkeypatch.setattr(service, "JOBS_DIR", blocked_path if failure == "storage" else tmp_path / "jobs")

    def runner(job, workdir, on_stage):
        calls.append(job["job_id"])
        if failure == "runner" and len(calls) == 1:
            raise RuntimeError("runner failed")
        return {"ok": True}

    jobs = service.Jobs(runner)

    def finish(body):
        assert jobs.submit(body, {"model-key": "test-secret"})
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            result = jobs.get(body["job_id"])
            if result["status"] in ("failed", "succeeded"):
                return result
            time.sleep(.01)
        pytest.fail("job remained queued/running after failure")

    first = finish(job_body())
    assert first["status"] == "failed" and first["result"] is None
    assert first["failure"]["code"] == ("job_storage_unavailable" if failure == "storage" else "internal_error")
    assert "test-secret" not in json.dumps(first)
    assert jobs.worker.is_alive()
    monkeypatch.setattr(service, "JOBS_DIR", tmp_path / "working-jobs")
    assert finish(job_body())["status"] == "succeeded"


def test_service_fails_startup_when_job_storage_is_not_a_directory(monkeypatch, tmp_path):
    import service
    path = tmp_path / "file"
    path.write_text("not a directory")
    monkeypatch.setattr(service, "JOBS_DIR", path)
    with pytest.raises(OSError):
        serve(runner=lambda *args: {}, port=0, token=TOKEN)


def test_health_and_submission_detect_a_dead_worker(monkeypatch, tmp_path):
    import service
    from types import SimpleNamespace
    jobs = service.Jobs(lambda *args: {})
    jobs.worker = SimpleNamespace(is_alive=lambda: False)
    srv = service.ThreadingHTTPServer(('127.0.0.1', 0), service.make_handler(jobs, TOKEN))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{srv.server_address[1]}"
        status, health = call(url + '/health')
        assert status == 503 and health['workerAlive'] is False
        assert call(url + '/jobs', 'POST', job_body())[0] == 503
    finally:
        srv.shutdown()
        srv.server_close()


def test_service_requires_the_token(server):
    url, _ = server
    assert call(f"{url}/health", token="wrong")[0] == 401
    assert call(f"{url}/health")[0] == 200


def test_service_runs_a_job_and_refuses_duplicates_and_bad_input(server):
    url, done = server
    body = job_body()
    assert call(f"{url}/jobs", "POST", body) == (202, {"job_id": body["job_id"], "status": "queued"})
    assert call(f"{url}/jobs", "POST", body)[0] == 409
    assert done.wait(5)
    for _ in range(50):
        status, state = call(f"{url}/jobs/{body['job_id']}")
        if state["status"] == "succeeded":
            break
        time.sleep(0.05)
    assert state["status"] == "succeeded" and state["result"] == {"ok": True}
    assert call(f"{url}/jobs", "POST", {**job_body(), "extracted": {"requirements": []}})[0] == 400
    assert call(f"{url}/jobs", "POST", raw=b"x" * (300 * 1024))[0] == 413


def test_service_refuses_non_loopback_and_weak_tokens():
    with pytest.raises(SystemExit):
        serve(runner=lambda *a: None, host="0.0.0.0", port=0, token=TOKEN)
    with pytest.raises(SystemExit):
        serve(runner=lambda *a: None, port=0, token="short")


# --- static rules ------------------------------------------------------------------------------------------

def test_static_rules_accept_the_safe_escrow():
    assert static_rules.check(ESCROW) == []


@pytest.mark.parametrize("snippet, rule", [
    ("function k() external onlyOwner { selfdestruct(payable(owner())); }", "selfdestruct"),
    ("function d(address t) external { t.delegatecall(\"\"); }", "delegatecall"),
    ("function o() external view returns (bool) { return tx.origin == owner(); }", "tx_origin"),
    ("function a() external pure returns (uint x) { assembly { x := 1 } }", "assembly"),
])
def test_static_rules_reject_dangerous_patterns(snippet, rule):
    source = ESCROW.replace("constructor(address initialOwner)", snippet + "\n    constructor(address initialOwner)")
    assert rule in [f["rule"] for f in static_rules.check(source)]


def test_static_rules_reject_constructor_msg_sender_missing_guard_and_locked_ether():
    assert "constructor_msg_sender" in [f["rule"] for f in static_rules.check(ESCROW.replace("Ownable(initialOwner) {}", "Ownable(msg.sender) {}"))]
    assert "reentrancy_guard" in [f["rule"] for f in static_rules.check(ESCROW.replace("external onlyOwner nonReentrant", "external onlyOwner"))]
    locked = "pragma solidity ^0.8.24;\ncontract L { constructor(address o) {} function pay() external payable {} }"
    assert "locked_ether" in [f["rule"] for f in static_rules.check(locked)]


def test_only_openzeppelin_imports():
    assert bad_imports(ESCROW) == []
    assert bad_imports('import "./Other.sol";') and bad_imports('import {X} from "@openzeppelin/contracts/../../x.sol";')
    assert bad_imports('import {X} from "solmate/tokens/ERC20.sol";')


# --- mapping gate (R6) ---------------------------------------------------------------------------------------

def test_mapping_gate_accepts_a_consistent_contract():
    ok, errors, contracts = compile_oz(ESCROW)
    assert ok, errors
    job = {"extracted": EXTRACTED}
    assert check_mapping(job, OUTPUT, contracts["SimpleEscrow"]["abi"]) == []


def test_mapping_gate_catches_invented_ids_missing_functions_and_non_payable_deposits():
    nonpayable = ESCROW.replace("function fund() external payable", "function fund() external").replace(
        'require(msg.value > 0, "no value");', "").replace("amount = msg.value;", "amount = 1;")
    ok, _, contracts = compile_oz(nonpayable)
    abi = contracts["SimpleEscrow"]["abi"]
    output = {**OUTPUT, "requirements_mapping": OUTPUT["requirements_mapping"] + [{"requirement_id": "R9", "functions": ["withdrawAll"]}]}
    problems = " | ".join(check_mapping({"extracted": EXTRACTED}, output, abi))
    assert "must be exactly" in problems and "withdrawAll" in problems and "not payable" in problems


# --- generated tests + mutation (real forge) -----------------------------------------------------------------

needs_forge = pytest.mark.skipif(not FORGE.exists(), reason="forge not installed")


@needs_forge
def test_template_tests_pass_on_a_correct_contract(tmp_path):
    ok, _, contracts = compile_oz(ESCROW)
    suite = Suite("SimpleEscrow", contracts["SimpleEscrow"]["abi"], EXTRACTED, FIXTURES)
    suite.build_templates()
    names = [t[0] for t in suite.tests]
    for expected in ("test_perm_fund_payer_succeeds", "test_perm_release_owner_succeeds", "test_perm_release_payer_reverts",
                     "test_perm_release_stranger_reverts", "test_forbidden_release_payer", "test_order_release_before_fund_reverts",
                     "test_flow_fund_in", "test_flow_release_out", "test_ownership"):
        assert expected in names, expected
    run = run_forge(tmp_path / "f", ESCROW, suite.render(), "cancun")
    assert run["compiled"], run["error"]
    assert [n for n, passed in run["results"].items() if not passed] == []


@needs_forge
def test_template_tests_catch_a_missing_access_check(tmp_path):
    broken = ESCROW.replace("function release() external onlyOwner nonReentrant", "function release() external nonReentrant")
    ok, _, contracts = compile_oz(broken)
    suite = Suite("SimpleEscrow", contracts["SimpleEscrow"]["abi"], EXTRACTED, FIXTURES)
    suite.build_templates()
    run = run_forge(tmp_path / "f", broken, suite.render(), "cancun")
    failed = [n for n, passed in run["results"].items() if not passed]
    assert "test_perm_release_stranger_reverts" in failed and "test_forbidden_release_payer" in failed


@needs_forge
def test_mutation_shows_which_checks_the_tests_really_cover(tmp_path):
    """Access/order checks are killed by the template tests; unchecked rules (double funding, zero value) survive and
    are reported as untested -- that report is the point."""
    ok, _, contracts = compile_oz(ESCROW)
    suite = Suite("SimpleEscrow", contracts["SimpleEscrow"]["abi"], EXTRACTED, FIXTURES)
    suite.build_templates()
    test_file = suite.render()
    killed, survived = [], []
    for fn, mutated in mutants(ESCROW):
        result = run_forge(tmp_path / "m", mutated, test_file, "cancun")
        removed = next((l.strip() for l in ESCROW.splitlines() if l.strip() and l.strip() not in mutated), "onlyOwner")
        (survived if result["compiled"] and all(result["results"].values()) else killed).append((fn, removed))
    killed_fns = [fn for fn, _ in killed]
    assert ("release", "onlyOwner") in [(fn, "onlyOwner") for fn, removed in killed if "require" not in removed], killed
    assert any(fn == "refund" and "not payer" in removed for fn, removed in killed), killed
    assert any(fn == "fund" for fn, _ in survived), "double funding is not tested by templates: it must show up as a survivor"
    assert "release" in killed_fns


def test_scan_endpoint_runs_the_scanner_only_and_never_echoes_source():
    seen = []
    def fake_scan(source):
        seen.append(source)
        if "BOOM" in source:
            raise RuntimeError("scanner crashed on BOOM")
        return {"static": [{"rule": "tx_origin", "detail": "tx.origin must not be used for authorization"}], "slither": []}
    srv = serve(runner=lambda *a: None, port=0, token=TOKEN, scanner=fake_scan)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    def post(body, token=TOKEN):
        req = urllib.request.Request(f"{base}/scan", data=json.dumps(body).encode(), method="POST",
                                     headers={"content-type": "application/json", "x-rag-token": token})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())
    try:
        assert post({"source": "contract A {}"}, token="wrong" * 8)[0] == 401
        assert post({"source": ""})[0] == 400
        status, body = post({"source": ESCROW})
        assert status == 200 and body["static"][0]["rule"] == "tx_origin" and body["slither"] == []
        status, body = post({"source": "contract BOOM {}"})
        assert status == 500 and "BOOM" not in json.dumps(body)
        assert seen == [ESCROW, "contract BOOM {}"]
    finally:
        srv.shutdown()


def test_mapping_gate_accepts_anything_the_contract_declares_but_not_invented_names():
    # One rule for every construct: internal helpers/hooks, modifiers, receive(), state variables all count.
    ok, _, contracts = compile_oz(ESCROW)
    abi = contracts["SimpleEscrow"]["abi"]
    extra = ("\nabstract contract Hook { uint256 internal cap; modifier onlyCreator() { _; }"
             " function _update(address, uint256, address) internal virtual returns (address) {}"
             " function _allocate(uint256) internal {} }\n")
    def mapped(*names):
        rest = [m for m in OUTPUT["requirements_mapping"] if m["requirement_id"] != "R1"]
        return {**OUTPUT, "requirements_mapping": [*rest, {"requirement_id": "R1", "functions": list(names)}]}
    assert check_mapping({"extracted": EXTRACTED}, mapped("_update", "_allocate", "onlyCreator", "cap"), abi, ESCROW + extra) == []
    # Not declared anywhere, or only mentioned in a comment: rejected.
    assert any("_allocate" in p for p in check_mapping({"extracted": EXTRACTED}, mapped("_allocate"), abi, ESCROW))
    commented = ESCROW + "\n// function _allocate(uint256 amount) internal\n"
    assert any("_allocate" in p for p in check_mapping({"extracted": EXTRACTED}, mapped("_allocate"), abi, commented))
    assert any("madeUp" in p for p in check_mapping({"extracted": EXTRACTED}, mapped("madeUp"), abi, ESCROW + extra))


RECEIVER = """// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract Receiver {
    address public owner;
    mapping(address => uint256) public credit;
    constructor(address initialOwner) { owner = initialOwner; }
    receive() external payable { credit[msg.sender] += msg.value; }
    function withdraw() external { uint256 a = credit[msg.sender]; credit[msg.sender] = 0; payable(msg.sender).transfer(a); }
}
"""


def test_mapping_gate_and_harness_accept_receive():
    ok, _, contracts = compile_oz(RECEIVER)
    assert ok
    abi = contracts["Receiver"]["abi"]
    extracted = {"requirements": [{"id": "R1", "text": "Accept incoming ETH."}],
                 "actors": [{"role": "payer", "can": ["pay"]}],
                 "value_flows": [{"action": "pay", "asset": "ETH", "direction": "in"}]}
    output = {"requirements_mapping": [{"requirement_id": "R1", "functions": ["receive"]}],
              "test_fixtures": [{"action": "pay", "function": "receive", "value_wei": "1000"}]}
    assert check_mapping({"extracted": extracted}, output, abi, RECEIVER) == []
    suite = Suite("Receiver", abi, extracted, output["test_fixtures"])
    suite.build_templates()
    assert 'call{value: 1000}("")' in "\n".join(t[2] for t in suite.tests)


SPLITTER = """// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract Splitter {
    address public owner;
    mapping(address => uint256) public owed;
    constructor(address initialOwner) { owner = initialOwner; }
    function withdraw() external { uint256 a = owed[msg.sender]; require(a > 0, "nothing"); owed[msg.sender] = 0; payable(msg.sender).transfer(a); }
}
"""


def test_several_actors_with_the_same_exclusive_action_render_unique_test_names(tmp_path):
    ok, _, contracts = compile_oz(SPLITTER)
    assert ok
    abi = contracts["Splitter"]["abi"]
    extracted = {"requirements": [{"id": "R1", "text": "Each payee withdraws their own share.", "quote": "withdraw"}],
                 "actors": [{"role": r, "can": ["withdraw"], "only": ["withdraw"], "quote": "withdraw"}
                            for r in ("alice", "bob", "carol")],
                 "value_flows": []}
    suite = Suite("Splitter", abi, extracted, [{"action": "withdraw", "function": "withdraw"}])
    suite.build_templates()
    names = [t[0] for t in suite.tests]
    assert len(names) == len(set(names)), names
    if FORGE.exists():
        run = run_forge(tmp_path / "forge", SPLITTER, suite.render(), "cancun")
        assert run["compiled"], run.get("error")


# --- review mode: mapping gate vs tests-decide ------------------------------------------------------------------

def _run_job_with(monkeypatch, tmp_path, mode, source=ESCROW):
    """run_job with the LLM, Slither and forge stubbed: every generated test passes, so only the review mode differs."""
    import re as _re
    from solidity_rag import contract_job
    output = {"contract_name": "SimpleEscrow", "source_code": source, "status": "complete",
              "requirements_mapping": OUTPUT["requirements_mapping"][:2] + [{"requirement_id": "R3", "functions": ["madeUp"]}],
              "test_fixtures": FIXTURES[:2] + [{**FIXTURES[2], "function": "refundAll"}]}
    monkeypatch.setenv("CONTRACT_REVIEW_MODE", mode)
    monkeypatch.setattr(contract_job, "_chat_json", lambda messages, generator: (json.dumps(output), None))
    monkeypatch.setattr(contract_job, "slither_findings", lambda *a, **k: [])
    monkeypatch.setattr(contract_job, "blind_tests", lambda *a, **k: [])
    monkeypatch.setattr(contract_job, "mutants", lambda src: [])
    monkeypatch.setattr(contract_job, "run_forge", lambda folder, src, tests, evm: {
        "compiled": True, "results": {n: True for n in _re.findall(r"function (test\w+)", tests)}, "reasons": {}})
    job = {"request_text": "escrow", "extracted": EXTRACTED, "evm_version": "cancun"}
    return contract_job.run_job(job, None, {"model": "fake"}, tmp_path, lambda stage: None)


def test_gate_mode_rejects_an_invented_mapping_and_a_bad_fixture(monkeypatch, tmp_path):
    from solidity_rag.contract_job import StageFailed
    with pytest.raises(StageFailed) as failure:
        _run_job_with(monkeypatch, tmp_path, "gate")
    assert failure.value.stage == "mapping"


def test_tests_mode_reports_mapping_problems_and_lets_the_tests_decide(monkeypatch, tmp_path):
    result = _run_job_with(monkeypatch, tmp_path, "tests")
    reports = result["reports"]
    assert reports["review_mode"] == "tests"
    assert any("madeUp" in p for p in reports["mapping_advisory"]["problems"])
    assert [d["action"] for d in reports["fixtures_dropped"]] == ["refund"]
    assert "R3" in result["untested_requirements"]  # mapped to nothing real and no test checks it
    assert reports["tests"]["failed"] == [] and reports["tests"]["total"] > 0
    assert {"requirement_id": "R3", "functions": ["madeUp"]} in result["requirements_mapping"]


def test_tests_mode_still_requires_the_initial_owner_constructor(monkeypatch, tmp_path):
    from solidity_rag.contract_job import StageFailed
    no_owner = ESCROW.replace("constructor(address initialOwner) Ownable(initialOwner) {}", "constructor() Ownable(address(1)) {}")
    with pytest.raises(StageFailed) as failure:
        _run_job_with(monkeypatch, tmp_path, "tests", no_owner)
    assert failure.value.stage == "mapping"
