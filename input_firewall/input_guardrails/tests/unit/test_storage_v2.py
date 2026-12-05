"""Real SQLCipher tests for v7 unified mappings and session counters."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
import tempfile
from threading import Barrier
import unittest

from input_guardrails.adapters.storage.sqlite_vault import MAPPING_TABLES, SQLiteVault, TABLES
from input_guardrails.core.enums import Category, Source
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import MappingIdentity


class StaticTestKeyStore:
    key = bytes(range(32))

    def get_or_create_key(self, *, allow_create=True):
        return self.key


def identity(category, value, *, user='user-a', session='session-a',
             prompt='prompt-a', source=Source.USER):
    return MappingIdentity(user, session, prompt, source, category, value)


class SessionScopedVaultTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='guardrails-v6-')
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name).resolve() / 'private' / 'vault.db'
        self.store = StaticTestKeyStore()

    def vault(self):
        vault = SQLiteVault(self.path, self.store)
        self.addCleanup(vault.close)
        return vault

    def test_encrypted_v10_schema_indexes_and_permissions(self):
        vault = self.vault()
        diagnostic = vault.diagnostics()
        self.assertEqual(diagnostic['tables'], sorted(TABLES))
        self.assertEqual(diagnostic['schema_version'], 10)
        self.assertTrue(diagnostic['cipher_version'])
        self.assertEqual(diagnostic['cipher_integrity_errors'], 0)
        self.assertEqual(diagnostic['database_mode'], '0o600')
        self.assertEqual(diagnostic['directory_mode'], '0o700')
        self.assertEqual([row[1] for row in vault._connection.execute('PRAGMA table_info(placeholders)')],
                         ['user_id', 'session_id', 'wallet_address', 'source', 'placeholder', 'value'])
        plans = vault._connection.execute(
            '''EXPLAIN QUERY PLAN SELECT value FROM placeholders
               WHERE user_id=? AND session_id=? AND placeholder=?''',
            ('u', 's', '<Placeholder_Number1>'),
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
        self.assertEqual(vault.resolve([first])[first].placeholder_name, '<Placeholder_Eth_name1>')
        self.assertEqual(vault.resolve([second])[second].placeholder_name, '<Placeholder_Eth_name2>')
        self.assertEqual(vault.resolve([repeated])[repeated].placeholder_name, '<Placeholder_Eth_name3>')
        self.assertEqual(vault._connection.execute(
            '''SELECT next_index FROM session_placeholder_counters
               WHERE user_id=? AND session_id=? AND tag=?''',
            ('user-a', 'session-a', 'ethereum_name'),
        ).fetchone()[0], 4)

    def test_same_prompt_retry_allocates_another_mapping(self):
        vault = self.vault()
        first = identity(Category.CONTACT_NAME, 'Victor', prompt='p1')
        retry = identity(Category.CONTACT_NAME, 'Victor', prompt='p1')
        self.assertEqual(vault.resolve([first])[first].placeholder_name, '<Placeholder_ContactName1>')
        self.assertEqual(vault.resolve([retry])[retry].placeholder_name, '<Placeholder_ContactName2>')

    def test_wallet_address_is_stored_with_placeholder_and_value(self):
        vault = self.vault()
        item = MappingIdentity('user-a', 'session-a', 'p1', Source.USER,
                               Category.NUMBER, '10.0', '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD')
        vault.resolve([item])
        self.assertEqual(vault._connection.execute(
            'SELECT user_id, session_id, wallet_address, placeholder, value FROM placeholders'
        ).fetchone(), ('user-a', 'session-a', '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
                       '<Placeholder_Number1>', '10.0'))

    def test_migrates_unambiguous_v5_rows(self):
        vault = self.vault()
        db = vault._connection
        db.execute('DROP TABLE placeholders')
        db.execute('DROP TABLE session_placeholder_counters')
        for table in ('web3_placeholders', 'personal_placeholders'):
            db.execute(f'''CREATE TABLE {table} (id INTEGER PRIMARY KEY, user_id TEXT,
                session_id TEXT, prompt_id TEXT, source TEXT, placeholder_name TEXT,
                placeholder_value TEXT, tag TEXT, created_at REAL)''')
        db.execute('''CREATE TABLE session_placeholder_counters (user_id TEXT, session_id TEXT,
            source TEXT, tag TEXT, next_index INTEGER)''')
        db.execute('''CREATE TABLE tool_resolutions (id INTEGER PRIMARY KEY, user_id TEXT,
            session_id TEXT, source TEXT, source_placeholder TEXT, resolved_placeholder TEXT,
            resolved_value TEXT, tag TEXT, resolver TEXT, created_at REAL)''')
        db.execute('''INSERT INTO personal_placeholders VALUES
            (1,'u','s','p','USER','<Placeholder_Number1>','10.0','number',1)''')
        db.execute("INSERT INTO session_placeholder_counters VALUES ('u','s','USER','number',2)")
        db.execute('PRAGMA user_version=5')
        vault.close()
        migrated = self.vault()
        self.assertEqual(migrated.diagnostics()['schema_version'], 10)
        self.assertEqual(migrated._connection.execute(
            'SELECT wallet_address, source, placeholder, value FROM placeholders'
        ).fetchone(), (None, 'USER', '<Placeholder_Number1>', '10.0'))

    def test_user_session_source_and_category_are_isolated(self):
        vault = self.vault()
        variants = [
            identity(Category.NUMBER, '5'),
            identity(Category.NUMBER, '5', user='user-b'),
            identity(Category.NUMBER, '5', session='session-b'),
            identity(Category.NUMBER, '5', source=Source.EXTERNAL),
            identity(Category.PHONE_NUMBER, '5'),
        ]
        self.assertEqual([vault.resolve([item])[item].placeholder_name for item in variants], [
            '<Placeholder_Number1>', '<Placeholder_Number1>', '<Placeholder_Number1>',
            '<Placeholder_Number2>', '<Placeholder_Phone_number1>',
        ])

    def test_concurrent_prompts_allocate_distinct_session_mappings(self):
        first, second = self.vault(), self.vault()
        left = identity(Category.ETHEREUM_NAME, 'alice.eth', prompt='p1')
        right = identity(Category.ETHEREUM_NAME, 'alice.eth', prompt='p2')
        barrier = Barrier(2)

        def resolve(vault, item):
            barrier.wait(timeout=10)
            return vault.resolve([item])[item].placeholder_name

        with ThreadPoolExecutor(2) as pool:
            names = list(pool.map(resolve, (first, second), (left, right)))
        self.assertEqual(set(names), {'<Placeholder_Eth_name1>', '<Placeholder_Eth_name2>'})
        self.assertEqual(first._connection.execute(
            'SELECT count(*) FROM placeholders'
        ).fetchone()[0], 2)

    def test_v4_schema_is_rejected_instead_of_ambiguously_migrated(self):
        vault = self.vault()
        vault._connection.execute('PRAGMA user_version=4')
        vault.close()
        with self.assertRaises(GuardrailError) as caught:
            SQLiteVault(self.path, self.store)
        self.assertEqual(caught.exception.code, 'VAULT_SCHEMA_UNSUPPORTED')


if __name__ == '__main__':
    unittest.main()
