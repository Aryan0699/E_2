from types import SimpleNamespace

import pytest
from openai import OpenAIError

from solidity_rag import contract_job, generation, util


def test_tool_override_takes_precedence(monkeypatch, tmp_path):
    explicit = tmp_path / "explicit-solc"
    monkeypatch.setenv("RAG_SOLC_BIN", str(explicit))
    assert util.tool_path("RAG_SOLC_BIN", "solc", (tmp_path / "bundled",)) == explicit


def test_tool_discovery_uses_bundled_executable_before_path(monkeypatch, tmp_path):
    monkeypatch.delenv("RAG_SOLC_BIN", raising=False)
    bundled = tmp_path / "solc"
    bundled.write_text("tool")
    bundled.chmod(0o755)
    monkeypatch.setattr(util.shutil, "which", lambda command: str(tmp_path / "path-solc"))
    assert util.tool_path("RAG_SOLC_BIN", "solc", (bundled,)) == bundled


def test_tool_discovery_falls_back_to_path(monkeypatch, tmp_path):
    monkeypatch.delenv("RAG_SOLC_BIN", raising=False)
    found = tmp_path / "path-solc"
    monkeypatch.setattr(util.shutil, "which", lambda command: str(found))
    assert util.tool_path("RAG_SOLC_BIN", "solc", (tmp_path / "missing",)) == found


@pytest.mark.parametrize("status,message,expected", [
    (401, "401 rejected secret-test-key person@example.invalid", "provider_http_401"),
    (503, "503 temporary failure secret-test-key", "provider_http_503"),
    (429, "429 quota per day secret-test-key", "provider_daily_quota"),
    (None, "request failed secret-test-key", "provider_error"),
])
def test_provider_diagnostics_never_return_or_log_raw_errors(monkeypatch, capsys, status, message, expected):
    failure = OpenAIError(message)
    failure.status_code = status

    def create(**kwargs):
        raise failure

    client = SimpleNamespace(base_url="https://provider.invalid/v1", chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    monkeypatch.setattr(generation, "_client", lambda config: client)
    monkeypatch.setattr(generation.time, "sleep", lambda seconds: None)
    result, error = generation._chat_json([], {
        "model": "test-model", "temperature": 0.2, "top_p": 0.9,
        "max_tokens": 100, "max_attempts": 2,
    })
    assert result is None and error == expected
    logs = capsys.readouterr()
    assert "secret-test-key" not in logs.out + logs.err
    assert "person@example.invalid" not in logs.out + logs.err


def test_contract_failure_does_not_persist_provider_details(monkeypatch, capsys, tmp_path):
    monkeypatch.setattr(contract_job, "_chat_json", lambda *args: (None, "secret-test-key person@example.invalid"))
    job = {"request_text": "Make a vault", "extracted": {"requirements": [{"id": "R1", "text": "Owner can withdraw", "quote": "Owner can withdraw"}]}}
    with pytest.raises(contract_job.StageFailed) as failure:
        contract_job.run_job(job, None, {"model": "private-model-label"}, tmp_path, lambda stage: None)
    assert failure.value.code == "provider_error"
    logs = capsys.readouterr()
    stored = "\n".join(p.read_text() for p in tmp_path.rglob("*") if p.is_file())
    for private in ["secret-test-key", "person@example.invalid", "private-model-label"]:
        assert private not in logs.out + logs.err + stored
    assert not (tmp_path / "provider_error.txt").exists()
