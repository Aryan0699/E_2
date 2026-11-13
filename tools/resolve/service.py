"""Resolve Stage-4 placeholders without returning their raw values to the LLM."""
import json
from pathlib import Path
import re
from time import monotonic
from uuid import uuid4

from input_guardrails.bootstrap import open_vault
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category, PLACEHOLDER_PREFIX
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import ResolutionIdentity
from tools.resolve.audit import ResolveAuditLogger
from tools.resolve.models import ResolveContext, ResolveResponse
from tools.resolve.providers import ResolutionProvider, ResolutionValue


RESOLVE_TOOL_SCHEMA = {
    'type': 'function',
    'name': 'resolve',
    'description': 'Resolve input-firewall placeholders using the authenticated user context.',
    'parameters': {
        'type': 'object',
        'additionalProperties': False,
        'required': ['prompt_id', 'prompt', 'other_info'],
        'properties': {
            'prompt_id': {'type': 'string', 'minLength': 1},
            'prompt': {'type': 'string'},
            'other_info': {'type': ['object', 'null']},
        },
    },
}

_CANONICAL = re.compile(
    r'<(?P<prefix>Eth_name|Contact_name|Phone_number|Email_id|Public_address|Transaction_hash|Number)'
    r'(?P<index>[1-9]\d*)>'
)
_DIRECT = {
    Category.NUMBER, Category.PHONE_NUMBER, Category.EMAIL_ID,
    Category.PUBLIC_ADDRESS, Category.TRANSACTION_HASH,
}
_RESOLVED_SPOOF = re.compile(r'<Resolved[1-9]\d*>', re.IGNORECASE)


class ResolveTool:
    def __init__(self, vault, *, providers: tuple[ResolutionProvider, ...] = (),
                 audit: ResolveAuditLogger | None = None, max_prompt_bytes: int = 65536,
                 max_identifier_bytes: int = 1024, owns_vault: bool = False):
        self.vault = vault
        self.providers = tuple(providers)
        self.audit = audit
        self.max_prompt_bytes = max_prompt_bytes
        self.max_identifier_bytes = max_identifier_bytes
        self._owns_vault = owns_vault

    def _validate(self, arguments, context: ResolveContext):
        if not isinstance(arguments, dict) or set(arguments) != {'prompt_id', 'prompt', 'other_info'}:
            raise GuardrailError('INVALID_RESOLVE_ARGUMENT')
        prompt_id, prompt, other_info = (
            arguments['prompt_id'], arguments['prompt'], arguments['other_info']
        )
        if not isinstance(prompt_id, str) or not prompt_id.strip() or not isinstance(prompt, str):
            raise GuardrailError('INVALID_RESOLVE_ARGUMENT')
        if prompt_id != context.prompt_id:
            raise GuardrailError('PROMPT_SCOPE_MISMATCH')
        if other_info is not None and not isinstance(other_info, dict):
            raise GuardrailError('INVALID_OTHER_INFO')
        try:
            if len(prompt.encode('utf-8')) > self.max_prompt_bytes:
                raise GuardrailError('RESOLVE_PROMPT_BYTE_LIMIT')
            if any(len(value.encode('utf-8')) > self.max_identifier_bytes for value in (
                prompt_id, context.user_id, context.session_id,
            )):
                raise GuardrailError('RESOLVE_IDENTIFIER_BYTE_LIMIT')
            if other_info is not None and len(json.dumps(other_info).encode('utf-8')) > 16384:
                raise GuardrailError('OTHER_INFO_BYTE_LIMIT')
        except (UnicodeError, TypeError, ValueError):
            raise GuardrailError('INVALID_RESOLVE_ARGUMENT') from None
        return prompt_id, prompt, other_info

    def _provider_value(self, category: Category, value: str, context: ResolveContext,
                        other_info: dict | None) -> tuple[ResolutionValue | None, bool]:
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
                if (not isinstance(result.value, str) or not result.value.strip()
                    or len(result.value.encode('utf-8')) > 2048
                    or re.fullmatch(r'[a-z0-9_.:-]{1,64}', result.resolver) is None):
                    failed = True
                    continue
                return result, failed
        return None, failed

    def call(self, arguments: dict, *, context: ResolveContext) -> ResolveResponse:
        started, request_id = monotonic(), uuid4().hex
        prompt_id = arguments.get('prompt_id', '') if isinstance(arguments, dict) else ''
        prompt = None
        status, error_code = 'ERROR', None
        resolutions: list[dict[str, str]] = []
        unresolved: list[dict[str, str]] = []
        warnings: list[str] = []
        try:
            if not isinstance(context, ResolveContext):
                raise GuardrailError('INVALID_RESOLVE_CONTEXT')
            context = ResolveContext.validate(
                context.user_id, context.session_id, context.prompt_id, context.source,
            )
            prompt_id, prompt, other_info = self._validate(arguments, context)
            if _RESOLVED_SPOOF.search(prompt):
                raise GuardrailError('RESOLVED_PLACEHOLDER_SPOOF')
            matches = list(_CANONICAL.finditer(prompt))
            tokens = list(dict.fromkeys(match.group() for match in matches))
            stored = self.vault.lookup_placeholders(
                user_id=context.user_id, session_id=context.session_id,
                prompt_id=prompt_id, source=context.source, placeholder_names=set(tokens),
            )

            token_to_mapping = {}
            for token in tokens:
                if token in stored:
                    token_to_mapping[token] = stored[token]
                else:
                    unresolved.append({'placeholder': token, 'reason': 'PLACEHOLDER_NOT_FOUND'})

            identities: list[ResolutionIdentity] = []
            canonical_to_tokens: dict[str, list[str]] = {}
            for token, mapping in token_to_mapping.items():
                canonical_to_tokens.setdefault(mapping.placeholder_name, []).append(token)
            mappings_by_name = {
                mapping.placeholder_name: mapping for mapping in token_to_mapping.values()
            }
            for mapping in mappings_by_name.values():
                category = mapping.identity.category
                if category in _DIRECT:
                    result = ResolutionValue(mapping.placeholder_value, 'vault_direct')
                    provider_failed = False
                else:
                    result, provider_failed = self._provider_value(
                        category, mapping.placeholder_value, context, other_info,
                    )
                if result is None:
                    unresolved.extend({
                        'placeholder': source_token,
                        'reason': 'PROVIDER_ERROR' if provider_failed else 'NO_TRUSTED_RESOLUTION',
                        'tag': category.value,
                    } for source_token in canonical_to_tokens[mapping.placeholder_name])
                    continue
                identities.append(ResolutionIdentity(
                    context.user_id, context.session_id, prompt_id, context.source,
                    mapping.placeholder_name, category, result.value, result.resolver,
                ))

            persisted = self.vault.resolve_tool_values(identities)
            replacements = {}
            for identity in identities:
                saved = persisted[identity.source_placeholder]
                for token in canonical_to_tokens[identity.source_placeholder]:
                    replacements[token] = saved.resolved_placeholder
                    resolutions.append({
                        'placeholder': token,
                        'resolved_placeholder': saved.resolved_placeholder,
                        'tag': identity.source_category.value,
                        'resolver': saved.identity.resolver,
                    })
            for match in reversed(matches):
                replacement = replacements.get(match.group())
                if replacement:
                    prompt = prompt[:match.start()] + replacement + prompt[match.end():]
            if not tokens:
                status = 'NO_MATCH'
            elif resolutions and unresolved:
                status = 'PARTIAL'
            elif resolutions:
                status = 'SUCCESS'
            else:
                status = 'UNRESOLVED'
            if other_info is not None:
                warnings.append('OTHER_INFO_IS_UNTRUSTED_HINT_DATA')
        except GuardrailError as exc:
            error_code = exc.code
        except Exception:
            error_code = 'RESOLVE_TOOL_FAILED'

        log_written = False
        if self.audit is not None:
            log_written = self.audit.record(
                request_id=request_id,
                user_id=context.user_id if isinstance(context, ResolveContext) else '',
                session_id=context.session_id if isinstance(context, ResolveContext) else '',
                prompt_id=prompt_id if isinstance(prompt_id, str) else '',
                source=(getattr(context.source, 'value', str(context.source))
                        if isinstance(context, ResolveContext) else 'UNKNOWN'),
                status=status,
                requested=len(resolutions) + len(unresolved), resolved=len(resolutions),
                unresolved_reasons=[item['reason'] for item in unresolved],
                error_code=error_code,
                duration_ms=round((monotonic() - started) * 1000, 3),
            )
        if self.audit is not None and not log_written:
            warnings.append('RESOLVE_AUDIT_UNAVAILABLE')
        return ResolveResponse(
            request_id=request_id, prompt_id=prompt_id if isinstance(prompt_id, str) else '',
            status=status, resolved_prompt=None if error_code else prompt,
            resolutions=tuple(resolutions), unresolved=tuple(unresolved),
            warnings=tuple(sorted(set(warnings))), error_code=error_code,
            log_written=log_written,
        )

    def lookup_for_execution(self, resolved_names: set[str], *, context: ResolveContext) -> dict[str, str]:
        """Trusted host API. Never expose this method as an LLM-callable tool."""
        if not isinstance(context, ResolveContext):
            raise GuardrailError('INVALID_RESOLVE_CONTEXT')
        context = ResolveContext.validate(
            context.user_id, context.session_id, context.prompt_id, context.source,
        )
        stored = self.vault.lookup_resolved(
            user_id=context.user_id, session_id=context.session_id,
            prompt_id=context.prompt_id, source=context.source,
            resolved_names=resolved_names,
        )
        return {name: item.identity.resolved_value for name, item in stored.items()}

    def close(self) -> None:
        if self.audit is not None:
            self.audit.close()
            self.audit = None
        if self._owns_vault:
            self.vault.close()


def create_resolve_tool(settings: Settings | None = None,
                        *, providers: tuple[ResolutionProvider, ...] = ()) -> ResolveTool:
    settings = settings or Settings.from_env()
    vault = open_vault(settings)
    try:
        audit_path = Path(settings.log_path).with_name('resolve.jsonl')
        audit = ResolveAuditLogger(audit_path)
    except Exception:
        vault.close()
        raise GuardrailError('RESOLVE_AUDIT_INIT_FAILED') from None
    return ResolveTool(
        vault, providers=providers, audit=audit,
        max_prompt_bytes=settings.max_input_bytes,
        max_identifier_bytes=max(
            settings.max_user_id_bytes, settings.max_session_id_bytes,
            settings.max_prompt_id_bytes,
        ),
        owns_vault=True,
    )
