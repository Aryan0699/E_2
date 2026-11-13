"""Trusted resolution providers. LLM-supplied other_info is never a provider."""
from dataclasses import dataclass
from typing import Callable, Mapping, Protocol

from input_guardrails.core.enums import Category


def _ethereum_address(value: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        from eth_utils import is_address
        return value.lower() if is_address(value) else None
    except (ImportError, TypeError, ValueError):
        return None


@dataclass(frozen=True, repr=False)
class ResolutionValue:
    value: str
    resolver: str


class ResolutionProvider(Protocol):
    def resolve(self, category: Category, value: str, *, user_id: str,
                other_info: dict | None) -> ResolutionValue | None: ...


class PhonebookProvider:
    def __init__(self, records: Mapping[str, Mapping[str, str]]):
        self._records = {
            user: {name.casefold(): address for name, address in values.items()}
            for user, values in records.items()
        }

    def resolve(self, category: Category, value: str, *, user_id: str,
                other_info: dict | None) -> ResolutionValue | None:
        del other_info
        if category != Category.CONTACT_NAME:
            return None
        address = _ethereum_address(self._records.get(user_id, {}).get(value.casefold()))
        return ResolutionValue(address, 'phonebook') if address else None


class WalletNameProvider:
    def __init__(self, records: Mapping[str, Mapping[str, str]]):
        self._records = {
            user: {name.casefold(): address for name, address in values.items()}
            for user, values in records.items()
        }

    def resolve(self, category: Category, value: str, *, user_id: str,
                other_info: dict | None) -> ResolutionValue | None:
        del other_info
        if category not in (Category.CONTACT_NAME, Category.ETHEREUM_NAME):
            return None
        address = _ethereum_address(self._records.get(user_id, {}).get(value.casefold()))
        return ResolutionValue(address, 'wallet_name') if address else None


class ENSProvider:
    """Wrap an application-owned ENS client; no network client is hidden in this package."""

    def __init__(self, lookup: Callable[[str], str | None]):
        self._lookup = lookup

    def resolve(self, category: Category, value: str, *, user_id: str,
                other_info: dict | None) -> ResolutionValue | None:
        del user_id, other_info
        if category != Category.ETHEREUM_NAME:
            return None
        address = _ethereum_address(self._lookup(value))
        return ResolutionValue(address, 'ens') if address else None
