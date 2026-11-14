"""Real SQLCipher tests for v4 session mappings and resolver-store integration."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
import tempfile
from threading import Barrier
import unittest

from input_guardrails.adapters.storage.sqlite_vault import MAPPING_TABLES, SQLiteVault, TABLES
from input_guardrails.core.enums import Category, Source
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import MappingIdentity, ResolutionIdentity


class StaticTestKeyStore:
    key = bytes(range(32))

    def get_or_create_key(self, *, allow_create=True):
        return self.key


def identity(category, value, *, user='user-a', session='session-a',
             prompt='prompt-a', source=Source.USER):
    return MappingIdentity(user, session, prompt, source, category, value)


class SessionScopedVaultTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='guardrails-v4-')
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name).resolve() / 'private' / 'vault.db'
        self.store = StaticTestKeyStore()

    def vault(self):
        vault = SQLiteVault(self.path, self.store)
        self.addCleanup(vault.close)
        return vault

    def test_encrypted_v4_schema_indexes_and_permissions(self):
        vault = self.vault()
        diagnostic = vault.diagnostics()
        self.assertEqual(diagnostic['tables'], sorted(TABLES))
        self.assertEqual(diagnostic['schema_version'], 4)
        self.assertTrue(diagnostic['cipher_version'])
        self.assertEqual(diagnostic['cipher_integrity_errors'], 0)
        self.assertEqual(diagnostic['database_mode'], '0o600')
        self.assertEqual(diagnostic['directory_mode'], '0o700')
        for table in MAPPING_TABLES:
            plans = vault._connection.execute(
                f'''EXPLAIN QUERY PLAN SELECT placeholder_name FROM {table}
                    WHERE user_id=? AND session_id=? AND source=?
                      AND tag=? AND placeholder_value=?''',
                ('u', 's', 'USER', 'number', '1'),
            ).fetchall()
            self.assertTrue(any('INDEX' in row[3] for row in plans))
        ordinary = sqlite3.connect(f'file:{self.path}?mode=ro', uri=True)
        try:
            with self.assertRaises(sqlite3.DatabaseError):
                ordinary.execute('SELECT * FROM sqlite_master').fetchall()
        finally:
            ordinary.close()

    def test_category_counter_continues_across_prompt_ids(self):
        vault = self.vault()
        first = identity(Category.ETHEREUM_NAME, 'alice.eth', prompt='p1')
        second = identity(Category.ETHEREUM_NAME, 'bob.eth', prompt='p2')
        repeated = identity(Category.ETHEREUM_NAME, 'alice.eth', prompt='p3')
        self.assertEqual(vault.resolve([first])[first].placeholder_name, '<Eth_name1>')
        self.assertEqual(vault.resolve([second])[second].placeholder_name, '<Eth_name2>')
        self.assertEqual(vault.resolve([repeated])[repeated].placeholder_name, '<Eth_name1>')

    def test_lookup_crosses_prompt_boundary_but_not_session_boundary(self):
        vault = self.vault()
        recipient = identity(Category.CONTACT_NAME, 'Aryan', prompt='p1')
        amount = identity(Category.NUMBER, '5', prompt='p2')
        vault.resolve([recipient])
        vault.resolve([amount])
        found = vault.lookup_placeholders(
            user_id='user-a', session_id='session-a', source=Source.USER,
            placeholder_names={'<Contact_name1>', '<Number1>'},
        )
        self.assertEqual(set(found), {'<Contact_name1>', '<Number1>'})
        self.assertEqual(found['<Contact_name1>'].origin_prompt_id, 'p1')
        self.assertEqual(found['<Number1>'].origin_prompt_id, 'p2')
        self.assertEqual(vault.lookup_placeholders(
            user_id='user-a', session_id='other', source=Source.USER,
            placeholder_names={'<Contact_name1>'},
        ), {})

    def test_user_session_source_and_category_are_isolated(self):
        vault = self.vault()
        variants = [
            identity(Category.NUMBER, '5'),
            identity(Category.NUMBER, '5', user='user-b'),
            identity(Category.NUMBER, '5', session='session-b'),
            identity(Category.NUMBER, '5', source=Source.EXTERNAL),
            identity(Category.PHONE_NUMBER, '5'),
        ]
        for item in variants:
            self.assertTrue(vault.resolve([item])[item].placeholder_name.endswith('1>'))

    def test_concurrent_connections_reuse_one_session_mapping(self):
        first, second = self.vault(), self.vault()
        left = identity(Category.ETHEREUM_NAME, 'alice.eth', prompt='p1')
        right = identity(Category.ETHEREUM_NAME, 'alice.eth', prompt='p2')
        barrier = Barrier(2)

        def resolve(vault, item):
            barrier.wait(timeout=10)
            return vault.resolve([item])[item].placeholder_name

        with ThreadPoolExecutor(2) as pool:
            names = list(pool.map(resolve, (first, second), (left, right)))
        self.assertEqual(names, ['<Eth_name1>', '<Eth_name1>'])
        self.assertEqual(first._connection.execute(
            'SELECT count(*) FROM web3_placeholders'
        ).fetchone()[0], 1)

    def test_resolver_store_methods_are_session_scoped_and_idempotent(self):
        vault = self.vault()
        source = identity(Category.PUBLIC_ADDRESS,
                          '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', prompt='p1')
        vault.resolve([source])
        candidate = ResolutionIdentity(
            'user-a', 'session-a', Source.USER, '<Public_address1>',
            Category.PUBLIC_ADDRESS, source.normalized_value, 'vault_direct',
        )
        first = vault.persist_resolutions([candidate])['<Public_address1>']
        second = vault.persist_resolutions([candidate])['<Public_address1>']
        self.assertEqual(first.resolved_placeholder, '<Resolved1>')
        self.assertEqual(second.resolved_placeholder, '<Resolved1>')
        self.assertEqual(vault.lookup_resolved(
            user_id='user-a', session_id='session-a', source=Source.USER,
            resolved_names={'<Resolved1>'},
        )['<Resolved1>'].candidate.resolved_value, source.normalized_value)

    def test_resolver_cannot_persist_unknown_source_placeholder(self):
        vault = self.vault()
        candidate = ResolutionIdentity(
            'user-a', 'session-a', Source.USER, '<Number1>',
            Category.NUMBER, '5', 'vault_direct',
        )
        with self.assertRaisesRegex(GuardrailError, 'PLACEHOLDER_NOT_FOUND'):
            vault.persist_resolutions([candidate])

    def test_legacy_schema_is_rejected_instead_of_ambiguously_migrated(self):
        vault = self.vault()
        vault._connection.execute('PRAGMA user_version=3')
        vault.close()
        with self.assertRaises(GuardrailError) as caught:
            SQLiteVault(self.path, self.store)
        self.assertEqual(caught.exception.code, 'VAULT_SCHEMA_UNSUPPORTED')


if __name__ == '__main__':
    unittest.main()
