import sqlite3
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from resolve_tool import (
    Category, PhonebookProvider, PlaceholderRecord, ResolveContext, ResolveError,
    ResolveTool, SQLiteResolveStore, Source,
)
from resolve_tool.providers import ResolutionValue
from resolve_tool.service import RESOLVE_TOOL_SCHEMA


ADDRESS_A = "0x1111111111111111111111111111111111111111"
ADDRESS_B = "0x2222222222222222222222222222222222222222"


class ResolveToolTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="resolve-tool-")
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "resolve.db"
        self.store = SQLiteResolveStore(self.path)
        self.addCleanup(self.store.close)
        self.context = ResolveContext.validate("user-1", "session-1", "USER")

    def seed(self, name, value, category, *, user="user-1", session="session-1",
             source=Source.USER):
        self.store.seed_placeholder(PlaceholderRecord(
            user, session, source, name, value, category, datetime.now(timezone.utc),
        ))

    def call(self, prompt, *, tool=None, context=None, other=None):
        tool = tool or ResolveTool(self.store)
        return tool.call({
            "prompt": prompt, "other_info": other,
        }, context=context or self.context).to_dict()

    def test_cross_prompt_lookup_uses_session_not_prompt(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        self.seed("<Contact_name1>", "Aryan", Category.CONTACT_NAME)
        provider = PhonebookProvider({"user-1": {"Aryan": ADDRESS_A}})
        result = self.call(
            "Send <Number1> ETH to <Contact_name1>",
            tool=ResolveTool(self.store, providers=(provider,)),
        )
        self.assertEqual(result["status"], "SUCCESS")
        self.assertEqual(result["resolved_prompt"], "Send <Resolved1> ETH to <Resolved2>")

    def test_direct_categories(self):
        entries = [
            ("<Number1>", "5", Category.NUMBER),
            ("<Phone_number1>", "+919999999999", Category.PHONE_NUMBER),
            ("<Email_id1>", "a@example.com", Category.EMAIL_ID),
            ("<Public_address1>", ADDRESS_A, Category.PUBLIC_ADDRESS),
            ("<Transaction_hash1>", "0x" + "a" * 64, Category.TRANSACTION_HASH),
        ]
        for name, value, category in entries:
            self.seed(name, value, category)
        result = self.call(" ".join(item[0] for item in entries))
        self.assertEqual(result["status"], "SUCCESS")
        self.assertEqual(len(result["resolutions"]), 5)
        self.assertTrue(all(item["resolver"] == "vault_direct"
                            for item in result["resolutions"]))

    def test_contact_requires_provider(self):
        self.seed("<Contact_name1>", "Aryan", Category.CONTACT_NAME)
        result = self.call("to <Contact_name1>")
        self.assertEqual(result["status"], "UNRESOLVED")
        self.assertEqual(result["unresolved"][0]["reason"], "NO_TRUSTED_RESOLUTION")

    def test_provider_resolves_case_insensitively(self):
        self.seed("<Contact_name1>", "ARYAN", Category.CONTACT_NAME)
        tool = ResolveTool(self.store, providers=(
            PhonebookProvider({"user-1": {"aryan": ADDRESS_A}}),
        ))
        result = self.call("to <Contact_name1>", tool=tool)
        self.assertEqual(result["status"], "SUCCESS")

    def test_provider_failure_is_contained(self):
        class Broken:
            def resolve(self, *args, **kwargs):
                raise RuntimeError("offline")

        self.seed("<Contact_name1>", "Aryan", Category.CONTACT_NAME)
        result = self.call("to <Contact_name1>", tool=ResolveTool(self.store, providers=(Broken(),)))
        self.assertEqual(result["unresolved"][0]["reason"], "PROVIDER_ERROR")

    def test_provider_fallback(self):
        class Empty:
            def resolve(self, *args, **kwargs):
                return None

        self.seed("<Contact_name1>", "Aryan", Category.CONTACT_NAME)
        tool = ResolveTool(self.store, providers=(
            Empty(), PhonebookProvider({"user-1": {"Aryan": ADDRESS_A}}),
        ))
        self.assertEqual(self.call("<Contact_name1>", tool=tool)["status"], "SUCCESS")

    def test_invalid_provider_result_is_rejected(self):
        class Invalid:
            def resolve(self, *args, **kwargs):
                return ResolutionValue("", "bad resolver")

        self.seed("<Contact_name1>", "Aryan", Category.CONTACT_NAME)
        result = self.call("<Contact_name1>", tool=ResolveTool(self.store, providers=(Invalid(),)))
        self.assertEqual(result["unresolved"][0]["reason"], "PROVIDER_ERROR")

    def test_missing_placeholder_is_partial(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        result = self.call("<Number1> <Number2>")
        self.assertEqual(result["status"], "PARTIAL")
        self.assertEqual(result["resolved_prompt"], "<Resolved1> <Number2>")

    def test_no_match(self):
        result = self.call("hello")
        self.assertEqual(result["status"], "NO_MATCH")
        self.assertEqual(result["resolved_prompt"], "hello")

    def test_repeated_token_reuses_one_resolution(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        result = self.call("<Number1> plus <Number1>")
        self.assertEqual(result["resolved_prompt"], "<Resolved1> plus <Resolved1>")
        self.assertEqual(len(result["resolutions"]), 1)

    def test_idempotent_across_calls(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        first = self.call("<Number1>")
        second = self.call("<Number1>")
        self.assertEqual(first["resolved_prompt"], second["resolved_prompt"])

    def test_new_session_resolved_counter_restarts(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        self.assertEqual(self.call("<Number1>")["resolved_prompt"], "<Resolved1>")
        self.seed("<Number1>", "8", Category.NUMBER, session="session-2")
        context = ResolveContext.validate("user-1", "session-2", "USER")
        result = self.call("<Number1>", context=context)
        self.assertEqual(result["resolved_prompt"], "<Resolved1>")

    def test_wrong_session_cannot_read(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        context = ResolveContext.validate("user-1", "other", "USER")
        result = self.call("<Number1>", context=context)
        self.assertEqual(result["status"], "UNRESOLVED")

    def test_wrong_user_cannot_read(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        context = ResolveContext.validate("user-2", "session-1", "USER")
        self.assertEqual(self.call("<Number1>", context=context)["status"], "UNRESOLVED")

    def test_source_isolation(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        context = ResolveContext.validate("user-1", "session-1", "EXTERNAL")
        self.assertEqual(self.call("<Number1>", context=context)["status"], "UNRESOLVED")

    def test_execution_lookup_is_session_scoped(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        tool = ResolveTool(self.store)
        result = self.call("<Number1>", tool=tool)
        name = result["resolutions"][0]["resolved_placeholder"]
        self.assertEqual(tool.lookup_for_execution({name}, context=self.context), {name: "5"})
        other = ResolveContext.validate("user-1", "other", "USER")
        self.assertEqual(tool.lookup_for_execution({name}, context=other), {})

    def test_spoofed_resolved_placeholder_rejected(self):
        result = self.call("send <Resolved1>")
        self.assertEqual(result["error_code"], "RESOLVED_PLACEHOLDER_SPOOF")
        self.assertIsNone(result["resolved_prompt"])

    def test_arguments_are_exact(self):
        tool = ResolveTool(self.store)
        result = tool.call({"prompt": "x"}, context=self.context)
        self.assertEqual(result.error_code, "INVALID_RESOLVE_ARGUMENT")

    def test_other_info_warning(self):
        result = self.call("hello", other={"asset": "ETH"})
        self.assertIn("OTHER_INFO_IS_UNTRUSTED_HINT_DATA", result["warnings"])

    def test_single_table_schema(self):
        connection = sqlite3.connect(self.path)
        self.addCleanup(connection.close)
        tables = [row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        )]
        self.assertEqual(tables, ["resolve_entries"])

    def test_duplicate_placeholder_is_rejected(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        with self.assertRaisesRegex(ResolveError, "PLACEHOLDER_CONFLICT"):
            self.seed("<Number1>", "6", Category.NUMBER)

    def test_same_placeholder_allowed_in_new_session(self):
        self.seed("<Number1>", "5", Category.NUMBER)
        self.seed("<Number1>", "6", Category.NUMBER, session="session-2")

    def test_schema_is_llm_safe(self):
        self.assertEqual(RESOLVE_TOOL_SCHEMA["name"], "resolve")
        properties = RESOLVE_TOOL_SCHEMA["parameters"]["properties"]
        self.assertNotIn("user_id", properties)
        self.assertNotIn("session_id", properties)
        self.assertFalse(RESOLVE_TOOL_SCHEMA["parameters"]["additionalProperties"])


if __name__ == "__main__":
    unittest.main()

