from types import SimpleNamespace
import pytest
from solidity_rag import generation


@pytest.mark.parametrize("api", ["responses", "chat_completions"])
def test_json_generation_uses_selected_protocol(monkeypatch, api):
    calls = []
    def responses(**body):
        calls.append(("responses", body))
        return SimpleNamespace(status="completed", output_text='{"ok":true}')
    def completions(**body):
        calls.append(("chat_completions", body))
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content='{"ok":true}'))])
    client = SimpleNamespace(base_url="https://provider.example/v1", responses=SimpleNamespace(create=responses),
                             chat=SimpleNamespace(completions=SimpleNamespace(create=completions)))
    monkeypatch.setattr(generation, "_client", lambda _: client)
    raw, error = generation._chat_json([{"role": "user", "content": "Build a contract"}],
        {"api": api, "model": "test", "temperature": 0, "top_p": 1, "max_tokens": 1024})
    assert raw == '{"ok":true}' and error is None
    protocol, body = calls[0]
    assert protocol == api
    if api == "responses":
        assert body["max_output_tokens"] == 1024 and "max_completion_tokens" not in body
        assert body["text"] == {"format": {"type": "json_object"}}
        assert "JSON" in body["input"][0]["content"] and body["store"] is False
    else:
        assert body["max_completion_tokens"] == 1024
        assert body["response_format"] == {"type": "json_object"}


def test_incomplete_response_is_not_accepted(monkeypatch):
    client = SimpleNamespace(responses=SimpleNamespace(create=lambda **_: SimpleNamespace(status="incomplete", output_text="{}")))
    monkeypatch.setattr(generation, "_client", lambda _: client)
    raw, error = generation._chat_json([], {"api": "responses", "model": "test", "temperature": 0, "top_p": 1, "max_tokens": 32})
    assert raw is None and error
