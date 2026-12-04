"""Vault adapter that delegates storage to the TypeScript core over stdio IPC.

The core owns the only SQLCipher connection. ``resolve`` is still called from
after Stage 4, and the core commits the mapping transaction before replying, so
placeholders are persisted before ``sanitized_prompt`` is built, exactly as with
the in-process ``SQLiteVault``.
"""
from datetime import datetime, timezone
import logging
import math
import re
from time import monotonic

from input_guardrails.core.enums import PLACEHOLDER_PREFIX, Category
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import Mapping, MappingIdentity
from input_guardrails.ipc.channel import ChannelClosed, StdioChannel

_MAX_DISPLAY_CHARS = 256
_CODE = re.compile(r'[A-Z0-9_]{1,64}')
_PLACEHOLDER = {
    category: re.compile(r'<' + re.escape(prefix) + r'[1-9]\d*>')
    for category, prefix in PLACEHOLDER_PREFIX.items()
}
_LEGACY_CONTACT = re.compile(r'<(?:PlaceholderContactName|Placeholder_(?:Contact_name|Name))[1-9]\d*>')
_LEGACY_PERSON = re.compile(r'<PlaceholderName[1-9]\d*>')

logger = logging.getLogger('input_guardrails.ipc_vault')


class IpcVault:
    def __init__(self, channel: StdioChannel, *, timeout_seconds: float):
        self._channel = channel
        self._timeout = timeout_seconds
        self._closed = False

    def resolve(self, identities: list[MappingIdentity], *,
                display_values: dict[MappingIdentity, str] | None = None) -> dict[MappingIdentity, Mapping]:
        if self._closed:
            raise GuardrailError('VAULT_CLOSED')
        if len(set(identities)) != len(identities):
            raise GuardrailError('DUPLICATE_MAPPING_IDENTITY')
        if not identities:
            return {}
        scope = {(i.user_id, i.session_id, i.prompt_id, i.source) for i in identities}
        if len(scope) != 1:
            raise GuardrailError('MAPPING_SCOPE_MISMATCH')

        payload = []
        for i in identities:
            item = {
                'user_id': i.user_id,
                'session_id': i.session_id,
                'prompt_id': i.prompt_id,
                'source': i.source.value,
                'category': Category(i.category).value,
                'normalized_value': i.normalized_value,
                'wallet_address': i.wallet_address,
            }
            # The exact words the user typed. Core accepts at most 256 characters; a longer value is simply not
            # kept, and the literal-field check then asks the user to type the name again.
            text = (display_values or {}).get(i)
            if text and len(text) <= 256:
                item['display_value'] = text
            payload.append(item)
        started = monotonic()
        logger.info('vault.resolve request', extra={'fields': {'identity_count': len(payload)}})
        try:
            reply = self._channel.call('vault.resolve', {'identities': payload},
                                       timeout=self._timeout)
        except TimeoutError:
            logger.error('vault.resolve timed out', extra={'fields': {'timeout_s': self._timeout}})
            raise GuardrailError('VAULT_RPC_TIMEOUT') from None
        except ChannelClosed:
            logger.error('vault.resolve failed: channel closed')
            raise GuardrailError('VAULT_RPC_UNAVAILABLE') from None

        if not reply.get('ok'):
            code = (reply.get('error') or {}).get('code')
            code = code if isinstance(code, str) and _CODE.fullmatch(code) else 'PLACEHOLDER_STORAGE_FAILED'
            logger.error('vault.resolve rejected by core', extra={'fields': {'reason_code': code}})
            raise GuardrailError(code)

        mappings = (reply.get('result') or {}).get('mappings')
        if not isinstance(mappings, list) or len(mappings) != len(identities):
            raise GuardrailError('VAULT_CONTRACT_VIOLATION')
        result: dict[MappingIdentity, Mapping] = {}
        for identity, item in zip(identities, mappings):
            name = item.get('placeholder_name') if isinstance(item, dict) else None
            value = item.get('placeholder_value') if isinstance(item, dict) else None
            created = item.get('created_at') if isinstance(item, dict) else None
            if (not isinstance(name, str)
                    or (_PLACEHOLDER[Category(identity.category)].fullmatch(name) is None
                        and not (identity.category == Category.CONTACT_NAME
                                 and _LEGACY_CONTACT.fullmatch(name))
                        and not (identity.category == Category.PERSON_NAME
                                 and _LEGACY_PERSON.fullmatch(name)))
                    or value != identity.normalized_value
                    or isinstance(created, bool) or not isinstance(created, (int, float))
                    or not math.isfinite(created)):
                raise GuardrailError('VAULT_CONTRACT_VIOLATION')
            result[identity] = Mapping(
                identity, name, value, datetime.fromtimestamp(created, timezone.utc),
            )
        logger.info('vault.resolve committed', extra={'fields': {
            'identity_count': len(result),
            'duration_ms': round((monotonic() - started) * 1000, 3),
        }})
        return result

    def close(self) -> None:
        self._closed = True
