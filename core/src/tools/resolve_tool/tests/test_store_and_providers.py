import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

from resolve_tool import (
    Category, ENSProvider, PlaceholderRecord, ResolveContext, ResolveError,
    SQLiteResolveStore, Source, WalletNameProvider,
)
from resolve_tool.models import ResolutionCandidate
from resolve_tool.providers import PhonebookProvider, ethereum_address


ADDRESS_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
ADDRESS_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"


class SQLiteStoreTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="resolve-store-")
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "resolve.db"
        self.store = SQLiteResolveStore(self.path)
        self.addCleanup(self.store.close)

    def seed(self, name, value, category):
        self.store.seed_placeholder(PlaceholderRecord(
            "u", "s", Source.USER, name, value, category, datetime.now(timezone.utc),
        ))

    @staticmethod
    def candidate(name, category, value):
        return ResolutionCandidate(
            "u", "s", Source.USER, name, category, value, "vault_direct",
        )

    def test_session_lookup_returns_mapping(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        result = self.store.lookup_placeholders(
            user_id="u", session_id="s", source="USER",
            placeholder_names={"<Number1>"},
        )
        self.assertEqual(result["<Number1>"].placeholder_value, "5")

    def test_resolved_counter_continues_across_calls(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        self.seed("<Number2>", "8", Category.NUMBER)
        first = self.store.persist_resolutions([
            self.candidate("<Number1>", Category.NUMBER, "5"),
        ])
        second = self.store.persist_resolutions([
            self.candidate("<Number2>", Category.NUMBER, "8"),
        ])
        self.assertEqual(first["<Number1>"].resolved_placeholder, "<Resolved1>")
        self.assertEqual(second["<Number2>"].resolved_placeholder, "<Resolved2>")

    def test_resolution_batch_is_atomic(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        with self.assertRaisesRegex(ResolveError, "PLACEHOLDER_NOT_FOUND"):
            self.store.persist_resolutions([
                self.candidate("<Number1>", Category.NUMBER, "5"),
                self.candidate("<Number2>", Category.NUMBER, "8"),
            ])
        self.assertEqual(self.store.lookup_resolved(
            user_id="u", session_id="s", source="USER",
            resolved_names={"<Resolved1>"},
        ), {})

    def test_category_mismatch_fails_closed(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        with self.assertRaisesRegex(ResolveError, "PLACEHOLDER_CATEGORY_MISMATCH"):
            self.store.persist_resolutions([
                self.candidate("<Number1>", Category.EMAIL_ID, "5"),
            ])

    def test_invalid_resolved_lookup_name(self):
        with self.assertRaisesRegex(ResolveError, "INVALID_RESOLVED_PLACEHOLDER"):
            self.store.lookup_resolved(
                user_id="u", session_id="s", source="USER", resolved_names={"<Resolved0>"},
            )

    def test_duplicate_normalized_value_in_session_is_rejected(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        with self.assertRaisesRegex(ResolveError, "PLACEHOLDER_CONFLICT"):
            self.seed("<Number2>", "5", Category.NUMBER)

    def test_same_value_in_different_category_is_allowed(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        self.seed("<Contact_name1>", "5", Category.CONTACT_NAME)

    def test_malformed_source_placeholder_is_rejected_on_seed(self):
        with self.assertRaisesRegex(ResolveError, "INVALID_PLACEHOLDER_RECORD"):
            self.seed("<Number0>", "5", Category.NUMBER)

    def test_concurrent_connections_allocate_unique_resolved_names(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        self.seed("<Number2>", "8", Category.NUMBER)
        second_store = SQLiteResolveStore(self.path)
        self.addCleanup(second_store.close)

        def resolve(store, name, value):
            result = store.persist_resolutions([self.candidate(name, Category.NUMBER, value)])
            return result[name].resolved_placeholder

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(resolve, self.store, "<Number1>", "5"),
                pool.submit(resolve, second_store, "<Number2>", "8"),
            ]
        self.assertEqual({future.result() for future in futures}, {"<Resolved1>", "<Resolved2>"})


class ProviderTest(unittest.TestCase):
    def test_address_validation(self):
        self.assertEqual(ethereum_address(ADDRESS_A.upper().replace("0X", "0x")), ADDRESS_A)
        self.assertIsNone(ethereum_address("0x1234"))
        self.assertIsNone(ethereum_address(None))

    def test_phonebook_is_user_scoped(self):
        provider = PhonebookProvider({"u": {"Aryan": ADDRESS_A}})
        self.assertIsNotNone(provider.resolve(
            Category.CONTACT_NAME, "aryan", user_id="u", other_info=None,
        ))
        self.assertIsNone(provider.resolve(
            Category.CONTACT_NAME, "aryan", user_id="other", other_info=None,
        ))

    def test_wallet_provider_handles_contact_and_ethereum_names(self):
        provider = WalletNameProvider({"u": {"main": ADDRESS_B}})
        for category in (Category.CONTACT_NAME, Category.ETHEREUM_NAME):
            result = provider.resolve(category, "MAIN", user_id="u", other_info=None)
            self.assertEqual(result.value, ADDRESS_B)
        self.assertIsNone(provider.resolve(
            Category.NUMBER, "main", user_id="u", other_info=None,
        ))

    def test_ens_provider_only_handles_ethereum_names(self):
        provider = ENSProvider(lambda name: ADDRESS_A if name == "aryan.eth" else None)
        self.assertEqual(provider.resolve(
            Category.ETHEREUM_NAME, "aryan.eth", user_id="u", other_info=None,
        ).value, ADDRESS_A)
        self.assertIsNone(provider.resolve(
            Category.CONTACT_NAME, "aryan.eth", user_id="u", other_info=None,
        ))


class ContextTest(unittest.TestCase):
    def test_context_parses_source(self):
        context = ResolveContext.validate("u", "s", "USER")
        self.assertEqual(context.source, Source.USER)

    def test_context_rejects_blank_identifiers(self):
        with self.assertRaisesRegex(ResolveError, "INVALID_RESOLVE_CONTEXT"):
            ResolveContext.validate("u", "", "USER")

    def test_context_rejects_unknown_source(self):
        with self.assertRaisesRegex(ResolveError, "INVALID_SOURCE"):
            ResolveContext.validate("u", "s", "MODEL")


if __name__ == "__main__":
    unittest.main()

