"""Optional contract test when the standalone resolve-tool package is installed."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
from input_guardrails.core.enums import Category, Source
from input_guardrails.core.types import MappingIdentity


RESOLVER_AVAILABLE = importlib.util.find_spec('resolve_tool') is not None


class StaticTestKeyStore:
    def get_or_create_key(self, *, allow_create=True):
        return b'I' * 32


@unittest.skipUnless(RESOLVER_AVAILABLE, 'standalone resolve-tool package is not installed')
class StandaloneResolverContractTests(unittest.TestCase):
    def test_guardrail_vault_can_be_passed_directly_to_resolve_tool(self):
        from resolve_tool import PhonebookProvider, ResolveContext, ResolveTool

        with tempfile.TemporaryDirectory(prefix='guardrail-resolver-contract-') as directory:
            vault = SQLiteVault(Path(directory).resolve() / 'vault.db', StaticTestKeyStore())
            self.addCleanup(vault.close)
            vault.resolve([
                MappingIdentity(
                    'user-a', 'session-a', 'prompt-1', Source.USER,
                    Category.CONTACT_NAME, 'Aryan',
                ),
            ])
            vault.resolve([
                MappingIdentity(
                    'user-a', 'session-a', 'prompt-2', Source.USER,
                    Category.NUMBER, '5',
                ),
            ])
            tool = ResolveTool(vault, providers=(PhonebookProvider({
                'user-a': {'Aryan': '0x1111111111111111111111111111111111111111'},
            }),))
            response = tool.call({
                'prompt': 'Send <Number1> ETH to <Contact_name1>',
                'other_info': None,
            }, context=ResolveContext.validate(
                'user-a', 'session-a', 'USER',
            )).to_dict()
            self.assertEqual(response['status'], 'SUCCESS')
            self.assertEqual(
                response['resolved_prompt'],
                'Send <Resolved1> ETH to <Resolved2>',
            )
            self.assertEqual(tool.lookup_for_execution(
                {'<Resolved1>', '<Resolved2>'},
                context=ResolveContext.validate('user-a', 'session-a', 'USER'),
            ), {
                '<Resolved1>': '5',
                '<Resolved2>': '0x1111111111111111111111111111111111111111',
            })


if __name__ == '__main__':
    unittest.main()
