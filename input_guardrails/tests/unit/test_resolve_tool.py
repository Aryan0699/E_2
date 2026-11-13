"""Resolve-tool tests use real SQLCipher and deterministic trusted providers."""
import json
from pathlib import Path
import tempfile
import unittest

from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
from input_guardrails.core.enums import Category, Source
from input_guardrails.core.types import MappingIdentity
from tools.resolve.audit import ResolveAuditLogger
from tools.resolve.models import ResolveContext
from tools.resolve.providers import ENSProvider, PhonebookProvider
from tools.resolve.service import ResolveTool


class StaticTestKeyStore:
    def get_or_create_key(self, *, allow_create=True):
        return b'R' * 32


class ResolveToolTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='resolve-tool-')
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.vault = SQLiteVault(root / 'vault.db', StaticTestKeyStore())
        self.audit = ResolveAuditLogger(root / 'resolve.jsonl')
        self.addCleanup(self.audit.close)
        self.addCleanup(self.vault.close)
        self.context = ResolveContext.validate('user-a', 'session-a', 'p1', 'USER')
        self.providers = (
            PhonebookProvider({'user-a': {
                'alice': '0x1111111111111111111111111111111111111111',
                'bob': '0x2222222222222222222222222222222222222222',
            }}),
            ENSProvider(lambda name: (
                '0x3333333333333333333333333333333333333333'
                if name == 'alice.eth' else None
            )),
        )
        self.tool = ResolveTool(self.vault, providers=self.providers, audit=self.audit)

    def seed(self, prompt_id='p1'):
        values = [
            (Category.NUMBER, '5'),
            (Category.CONTACT_NAME, 'alice'),
            (Category.CONTACT_NAME, 'bob'),
            (Category.PUBLIC_ADDRESS, '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
        ]
        identities = [
            MappingIdentity('user-a', 'session-a', prompt_id, Source.USER, category, value)
            for category, value in values
        ]
        self.vault.resolve(identities)

    def test_canonical_placeholders_resolve_idempotently_without_raw_values_in_response_or_log(self):
        self.seed()
        prompt = (
            'send <Number1> to <Contact_name1> from <Contact_name2> '
            'to <Public_address1>'
        )
        arguments = {'prompt_id': 'p1', 'prompt': prompt, 'other_info': None}
        first = self.tool.call(arguments, context=self.context).to_dict()
        second = self.tool.call(arguments, context=self.context).to_dict()

        self.assertEqual(first['status'], 'SUCCESS')
        self.assertEqual(
            first['resolved_prompt'],
            'send <Resolved1> to <Resolved2> from <Resolved3> to <Resolved4>',
        )
        self.assertEqual(second['resolved_prompt'], first['resolved_prompt'])
        self.assertEqual(
            [item['resolved_placeholder'] for item in first['resolutions']],
            ['<Resolved1>', '<Resolved2>', '<Resolved3>', '<Resolved4>'],
        )
        serialized = json.dumps(first)
        self.assertNotIn('0x1111111111111111111111111111111111111111', serialized)
        self.assertNotIn('alice', serialized)
        log_text = Path(self.directory.name, 'resolve.jsonl').read_text()
        self.assertIn(first['request_id'], log_text)
        self.assertNotIn(prompt, log_text)
        self.assertNotIn('0x1111111111111111111111111111111111111111', log_text)

        stored = self.tool.lookup_for_execution({'<Resolved2>'}, context=self.context)
        self.assertEqual(
            stored['<Resolved2>'],
            '0x1111111111111111111111111111111111111111',
        )

    def test_canonical_ens_resolution_and_untrusted_other_info_warning(self):
        identity = MappingIdentity(
            'user-a', 'session-a', 'p2', Source.USER,
            Category.ETHEREUM_NAME, 'alice.eth',
        )
        self.vault.resolve([identity])
        context = ResolveContext.validate('user-a', 'session-a', 'p2', 'USER')
        output = self.tool.call({
            'prompt_id': 'p2', 'prompt': 'pay <Eth_name1>',
            'other_info': {'suggested_address': 'untrusted'},
        }, context=context).to_dict()
        self.assertEqual(output['status'], 'SUCCESS')
        self.assertEqual(output['resolved_prompt'], 'pay <Resolved1>')
        self.assertEqual(output['resolutions'][0]['resolver'], 'ens')
        self.assertIn('OTHER_INFO_IS_UNTRUSTED_HINT_DATA', output['warnings'])

    def test_scope_isolation_and_partial_resolution(self):
        self.seed()
        wrong_context = ResolveContext.validate('user-b', 'session-a', 'p1', 'USER')
        isolated = self.tool.call({
            'prompt_id': 'p1', 'prompt': 'send <Number1>', 'other_info': None,
        }, context=wrong_context).to_dict()
        self.assertEqual(isolated['status'], 'UNRESOLVED')
        self.assertEqual(isolated['unresolved'][0]['reason'], 'PLACEHOLDER_NOT_FOUND')

        identity = MappingIdentity(
            'user-a', 'session-a', 'p1', Source.USER,
            Category.ETHEREUM_NAME, 'missing.eth',
        )
        self.vault.resolve([identity])
        partial = self.tool.call({
            'prompt_id': 'p1',
            'prompt': 'send <Number1> to <Eth_name1>',
            'other_info': None,
        }, context=self.context).to_dict()
        self.assertEqual(partial['status'], 'PARTIAL')
        self.assertEqual(partial['resolved_prompt'], 'send <Resolved1> to <Eth_name1>')
        self.assertEqual(partial['unresolved'][0]['reason'], 'NO_TRUSTED_RESOLUTION')

    def test_no_match_and_invalid_arguments_are_safe(self):
        no_match = self.tool.call({
            'prompt_id': 'p1', 'prompt': 'hello', 'other_info': None,
        }, context=self.context).to_dict()
        self.assertEqual(no_match['status'], 'NO_MATCH')
        self.assertEqual(no_match['resolved_prompt'], 'hello')

        invalid = self.tool.call({
            'prompt_id': 'p1', 'prompt': 'hello', 'other_info': 'not-an-object',
        }, context=self.context).to_dict()
        self.assertEqual(invalid['status'], 'ERROR')
        self.assertEqual(invalid['error_code'], 'INVALID_OTHER_INFO')
        self.assertIsNone(invalid['resolved_prompt'])

        spoof = self.tool.call({
            'prompt_id': 'p1', 'prompt': 'send <Resolved99>', 'other_info': None,
        }, context=self.context).to_dict()
        self.assertEqual(spoof['status'], 'ERROR')
        self.assertEqual(spoof['error_code'], 'RESOLVED_PLACEHOLDER_SPOOF')

        wrong_prompt = self.tool.call({
            'prompt_id': 'p2', 'prompt': 'send <Number1>', 'other_info': None,
        }, context=self.context).to_dict()
        self.assertEqual(wrong_prompt['status'], 'ERROR')
        self.assertEqual(wrong_prompt['error_code'], 'PROMPT_SCOPE_MISMATCH')


if __name__ == '__main__':
    unittest.main()
