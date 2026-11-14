import json
import re
from uuid import uuid4

from resolve_tool.enums import Category, PLACEHOLDER_PREFIX
from resolve_tool.errors import ResolveError
from resolve_tool.models import ResolveContext, ResolveResponse, ResolutionCandidate
from resolve_tool.providers import ResolutionProvider, ResolutionValue
from resolve_tool.store import ResolveStore


RESOLVE_TOOL_SCHEMA = {
    "type": "function",
    "name": "resolve",
    "description": "Resolve placeholders using authenticated session context.",
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["prompt", "other_info"],
        "properties": {
            "prompt": {"type": "string"},
            "other_info": {"type": ["object", "null"]},
        },
    },
}

_PREFIXES = "|".join(re.escape(value) for value in PLACEHOLDER_PREFIX.values())
_CANONICAL = re.compile(rf"<(?P<prefix>{_PREFIXES})(?P<index>[1-9]\d*)>")
_RESOLVED_SPOOF = re.compile(r"<Resolved[1-9]\d*>", re.IGNORECASE)
_DIRECT = {
    Category.NUMBER, Category.PHONE_NUMBER, Category.EMAIL_ID,
    Category.PUBLIC_ADDRESS, Category.TRANSACTION_HASH,
}


class ResolveTool:
    def __init__(self, store: ResolveStore, *, providers: tuple[ResolutionProvider, ...] = (),
                 max_prompt_bytes: int = 65536, max_identifier_bytes: int = 1024,
                 owns_store: bool = False):
        self.store = store
        self.providers = tuple(providers)
        self.max_prompt_bytes = max_prompt_bytes
        self.max_identifier_bytes = max_identifier_bytes
        self._owns_store = owns_store

    def _validate(self, arguments, context: ResolveContext):
        if not isinstance(arguments, dict) or set(arguments) != {"prompt", "other_info"}:
            raise ResolveError("INVALID_RESOLVE_ARGUMENT")
        prompt, other_info = arguments["prompt"], arguments["other_info"]
        if not isinstance(prompt, str):
            raise ResolveError("INVALID_RESOLVE_ARGUMENT")
        if other_info is not None and not isinstance(other_info, dict):
            raise ResolveError("INVALID_OTHER_INFO")
        try:
            if len(prompt.encode()) > self.max_prompt_bytes:
                raise ResolveError("RESOLVE_PROMPT_BYTE_LIMIT")
            if any(len(value.encode()) > self.max_identifier_bytes
                   for value in (context.user_id, context.session_id)):
                raise ResolveError("RESOLVE_IDENTIFIER_BYTE_LIMIT")
            if other_info is not None and len(json.dumps(other_info).encode()) > 16384:
                raise ResolveError("OTHER_INFO_BYTE_LIMIT")
        except (UnicodeError, TypeError, ValueError):
            raise ResolveError("INVALID_RESOLVE_ARGUMENT") from None
        return prompt, other_info

    def _provider_value(self, category, value, context, other_info):
        failed = False
        for provider in self.providers:
            try:
                result = provider.resolve(
                    category, value, user_id=context.user_id, other_info=other_info,
                )
            except Exception:
                failed = True
                continue
            if result is not None:
                if (not isinstance(result, ResolutionValue) or not result.value.strip()
                        or len(result.value.encode()) > 2048
                        or re.fullmatch(r"[a-z0-9_.:-]{1,64}", result.resolver) is None):
                    failed = True
                    continue
                return result, failed
        return None, failed

    def call(self, arguments: dict, *, context: ResolveContext) -> ResolveResponse:
        request_id = uuid4().hex
        prompt = None
        resolutions: list[dict[str, str]] = []
        unresolved: list[dict[str, str]] = []
        warnings: list[str] = []
        error_code = None
        status = "ERROR"
        try:
            if not isinstance(context, ResolveContext):
                raise ResolveError("INVALID_RESOLVE_CONTEXT")
            context = ResolveContext.validate(
                context.user_id, context.session_id, context.source,
            )
            prompt, other_info = self._validate(arguments, context)
            if _RESOLVED_SPOOF.search(prompt):
                raise ResolveError("RESOLVED_PLACEHOLDER_SPOOF")
            matches = list(_CANONICAL.finditer(prompt))
            tokens = list(dict.fromkeys(match.group() for match in matches))
            stored = self.store.lookup_placeholders(
                user_id=context.user_id, session_id=context.session_id,
                source=context.source, placeholder_names=set(tokens),
            )
            candidates = []
            for token in tokens:
                mapping = stored.get(token)
                if mapping is None:
                    unresolved.append({"placeholder": token, "reason": "PLACEHOLDER_NOT_FOUND"})
                    continue
                if mapping.category in _DIRECT:
                    value, provider_failed = ResolutionValue(mapping.placeholder_value, "vault_direct"), False
                else:
                    value, provider_failed = self._provider_value(
                        mapping.category, mapping.placeholder_value, context, other_info,
                    )
                if value is None:
                    unresolved.append({
                        "placeholder": token,
                        "reason": "PROVIDER_ERROR" if provider_failed else "NO_TRUSTED_RESOLUTION",
                        "tag": mapping.category.value,
                    })
                    continue
                candidates.append(ResolutionCandidate(
                    context.user_id, context.session_id, context.source, token,
                    mapping.category, value.value, value.resolver,
                ))
            persisted = self.store.persist_resolutions(candidates)
            replacements = {}
            for candidate in candidates:
                saved = persisted[candidate.source_placeholder]
                replacements[candidate.source_placeholder] = saved.resolved_placeholder
                resolutions.append({
                    "placeholder": candidate.source_placeholder,
                    "resolved_placeholder": saved.resolved_placeholder,
                    "tag": candidate.source_category.value,
                    "resolver": saved.candidate.resolver,
                })
            for match in reversed(matches):
                replacement = replacements.get(match.group())
                if replacement:
                    prompt = prompt[:match.start()] + replacement + prompt[match.end():]
            status = (
                "NO_MATCH" if not tokens else
                "PARTIAL" if resolutions and unresolved else
                "SUCCESS" if resolutions else "UNRESOLVED"
            )
            if other_info is not None:
                warnings.append("OTHER_INFO_IS_UNTRUSTED_HINT_DATA")
        except ResolveError as exc:
            error_code = exc.code
        except Exception:
            error_code = "RESOLVE_TOOL_FAILED"
        return ResolveResponse(
            request_id, status, None if error_code else prompt,
            tuple(resolutions), tuple(unresolved),
            tuple(sorted(set(warnings))), error_code,
        )

    def lookup_for_execution(self, resolved_names: set[str], *,
                             context: ResolveContext) -> dict[str, str]:
        if not isinstance(context, ResolveContext):
            raise ResolveError("INVALID_RESOLVE_CONTEXT")
        context = ResolveContext.validate(
            context.user_id, context.session_id, context.source,
        )
        stored = self.store.lookup_resolved(
            user_id=context.user_id, session_id=context.session_id,
            source=context.source, resolved_names=resolved_names,
        )
        return {name: item.candidate.resolved_value for name, item in stored.items()}

    def close(self) -> None:
        if self._owns_store:
            self.store.close()

