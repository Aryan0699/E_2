"""Dependency-light Stage-4 checks for session-scoped placeholder allocation."""
from pathlib import Path
import tempfile
import unittest

from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.interfaces import EntitySpan
from input_guardrails.core.types import Canonicalized, Request
from input_guardrails.stages.stage4_entity_replacement import EntityReplacementStage


class StaticTestKeyStore:
    def get_or_create_key(self, *, allow_create=True):
        return b'S' * 32


class Detector:
    def detect(self, text, *, user_id):
        del user_id
        spans = []
        for value, category, normalized in (
            ('Aryan', Category.CONTACT_NAME, 'Aryan'),
            ('Bob', Category.CONTACT_NAME, 'Bob'),
            ('5', Category.NUMBER, '5'),
        ):
            start = text.find(value)
            if start >= 0:
                spans.append(EntitySpan(start, start + len(value), category, normalized))
        return spans


class SessionPlaceholderFlowTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='session-placeholder-flow-')
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name).resolve()
        self.vault = SQLiteVault(root / 'vault.db', StaticTestKeyStore())
        self.addCleanup(self.vault.close)
        self.stage = EntityReplacementStage(Settings(), Detector(), self.vault)

    def run_stage(self, prompt_id, text, *, session='session-a'):
        request = Request.validate(prompt_id, session, text, 'USER', 'user-a')
        canonical = Canonicalized(text, text, (), frozenset())
        return self.stage.run(request, canonical).sanitized_text

    def test_follow_up_prompt_continues_session_counters(self):
        self.assertEqual(self.run_stage('p1', 'Send to Aryan'), 'Send to <Placeholder_Contact_name1>')
        self.assertEqual(self.run_stage('p2', '5 ETH'), '<Placeholder_Number1> ETH')
        self.assertEqual(self.run_stage('p3', 'Send to Bob'), 'Send to <Placeholder_Contact_name2>')

    def test_repeated_value_gets_a_new_placeholder_in_a_later_prompt(self):
        self.assertEqual(self.run_stage('p1', 'Send to Aryan'), 'Send to <Placeholder_Contact_name1>')
        self.assertEqual(self.run_stage('p2', 'Send to Aryan'), 'Send to <Placeholder_Contact_name2>')

    def test_retrying_the_same_prompt_allocates_a_new_placeholder(self):
        self.assertEqual(self.run_stage('p1', 'Send to Aryan'), 'Send to <Placeholder_Contact_name1>')
        self.assertEqual(self.run_stage('p1', 'Send to Aryan'), 'Send to <Placeholder_Contact_name2>')

    def test_new_session_restarts_counters(self):
        self.assertEqual(self.run_stage('p1', 'Send to Aryan'), 'Send to <Placeholder_Contact_name1>')
        self.assertEqual(
            self.run_stage('p2', 'Send to Bob', session='session-b'),
            'Send to <Placeholder_Contact_name1>',
        )


if __name__ == '__main__':
    unittest.main()
