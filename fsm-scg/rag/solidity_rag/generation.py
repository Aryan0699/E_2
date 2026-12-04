import json
import os
import time
from typing import Any

from openai import OpenAI, OpenAIError


def _clip_tokens(text: str, token_budget: int) -> str:
    """Dependency-free conservative request budget: three characters per token."""
    limit = max(0, token_budget) * 3
    if len(text) <= limit:
        return text
    return text[:limit] + "\n[truncated by generation request budget]"


def _client(generation_config: dict[str, Any]) -> OpenAI:
    # The user's own key for this job (sent by core per request), else the environment's.
    key = generation_config.get("api_key") or os.getenv("CONTRACT_LLM_API_KEY")
    if not key:
        raise RuntimeError("No model key: add one in Settings → API keys.")
    base_url = (generation_config.get("user_base_url") or os.getenv("CONTRACT_LLM_BASE_URL")
                or generation_config.get("base_url") or "https://api.openai.com/v1")
    return OpenAI(api_key=key, base_url=base_url)


def _chat_json(messages: list[dict[str, str]], generation_config: dict[str, Any]) -> tuple[str | None, str | None]:
    """One JSON-mode completion with retries for transient failures: 429 rate limits, 503s and Groq
    json_validate_failed (usually output cut off mid-JSON), linear backoff. Returns (raw, error)."""
    client = _client(generation_config)
    attempts = int(generation_config.get("max_attempts", 4))
    safe_error = "provider_error"
    # Sampling parameters a model refused (e.g. "only the default temperature is supported"): dropped for later calls.
    params: dict[str, Any] = {
        "temperature": generation_config["temperature"], "top_p": generation_config["top_p"],
        "max_completion_tokens": generation_config["max_tokens"],
    }
    for attempt in range(1, attempts + 1):
        try:
            response = client.chat.completions.create(
                model=generation_config["model"], messages=messages,
                **params,
                response_format={"type": "json_object"},
                # Older OpenAI SDKs do not accept Groq reasoning controls as named
                # Python arguments. extra_body passes them through unchanged.
                # Only Groq understands these; other OpenAI-compatible endpoints may reject them.
                extra_body={
                    "reasoning_effort": generation_config.get("reasoning_effort", "low"),
                    "reasoning_format": generation_config.get("reasoning_format", "hidden"),
                } if "groq" in str(client.base_url) else None,
            )
            return response.choices[0].message.content or "", None
        except OpenAIError as exc:
            # Raw messages are inspected only in memory, never logged or returned.
            last_error = str(exc)
            status = getattr(exc, "status_code", None)
            safe_error = f"provider_http_{status}" if type(status) is int and 100 <= status <= 599 else "provider_error"
            rejected = [p for p in ("temperature", "top_p") if p in params and f"'{p}'" in last_error and "400" in last_error]
            if rejected:
                for p in rejected:
                    params.pop(p)
                print(f"[generation] provider rejected {rejected}; retrying without them", flush=True)
                continue
            # A per-DAY quota will not clear within the retry window: stop at once so the
            # runner can pause and leave the remaining cases for --resume.
            if "per day" in last_error or "(TPD)" in last_error or "(RPD)" in last_error:
                return None, "provider_daily_quota"
            retryable = any(tag in last_error for tag in ("429", "rate_limit", "503", "json_validate_failed"))
            if not retryable or attempt == attempts:
                break
            wait = float(generation_config.get("retry_base_seconds", 20)) * attempt
            print(f"[generation] attempt {attempt} failed ({safe_error}); retrying in {wait:.0f}s", flush=True)
            time.sleep(wait)
    return None, safe_error


def _parse_json(raw: str) -> dict[str, Any]:
    return json.loads(raw.strip().removeprefix("```json").removesuffix("```").strip())
