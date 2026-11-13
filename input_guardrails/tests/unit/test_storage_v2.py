"""Real SQLCipher tests for v3 prompt mappings and tool resolutions."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
import tempfile
from threading import Barrier
import unittest

from sqlcipher3 import dbapi2

from input_guardrails.adapters.storage.sqlite_vault import MAPPING_TABLES, SQLiteVault, TABLES
from input_guardrails.core.enums import Category, Source
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import MappingIdentity, ResolutionIdentity


class StaticTestKeyStore:
    """Test-only key source; production still requires an approved OS keyring."""
    key = bytes(range(32))

    def get_or_create_key(self, *, allow_create=True):
        return self.key


def identity(category, value, *, user='user-a', session='session-a',
             prompt='prompt-a', source=Source.USER):
    return MappingIdentity(user, session, prompt, source, category, value)


class PromptScopedVaultTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='guardrails-v2-')
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / 'private' / 'vault.db'
        self.store = StaticTestKeyStore()

    def vault(self):
        vault = SQLiteVault(self.path, self.store)
        self.addCleanup(vault.close)
        return vault

    def test_encryption_three_tables_schema_indexes_and_permissions(self):
        vault = self.vault()
        diagnostic = vault.diagnostics()
        self.assertEqual(diagnostic['tables'], sorted(TABLES))
        self.assertEqual(diagnostic['schema_version'], 3)
        self.assertTrue(diagnostic['cipher_version'])
        self.assertEqual(diagnostic['cipher_integrity_errors'], 0)
        self.assertEqual(diagnostic['database_mode'], '0o600')
        self.assertEqual(diagnostic['directory_mode'], '0o700')
        expected = {
            'id', 'user_id', 'session_id', 'prompt_id', 'source', 'placeholder_name',
            'placeholder_value', 'tag', 'created_at',
        }
        for table in MAPPING_TABLES:
            columns = {row[1] for row in vault._connection.execute(f'PRAGMA table_info({table})')}
            self.assertEqual(columns, expected)
            plans = vault._connection.execute(
                f'''EXPLAIN QUERY PLAN SELECT placeholder_name FROM {table}
                    WHERE user_id=? AND session_id=? AND prompt_id=?
                      AND source=? AND tag=? AND placeholder_value=?''',
                ('u', 's', 'p', 'USER', 'number', '1'),
            ).fetchall()
            self.assertTrue(any('INDEX' in row[3] for row in plans))
        resolution_columns = {
            row[1] for row in vault._connection.execute('PRAGMA table_info(tool_resolutions)')
        }
        self.assertEqual(resolution_columns, {
            'id', 'user_id', 'session_id', 'prompt_id', 'source',
            'source_placeholder', 'resolved_placeholder', 'resolved_value',
            'tag', 'resolver', 'created_at',
        })
        ordinary = sqlite3.connect(f'file:{self.path}?mode=ro', uri=True)
        try:
            with self.assertRaises(sqlite3.DatabaseError):
                ordinary.execute('SELECT * FROM sqlite_master').fetchall()
        finally:
            ordinary.close()

    def test_category_indexing_reuse_and_new_prompt_reset(self):
        vault = self.vault()
        items = [
            identity(Category.ETHEREUM_NAME, 'alice.eth'),
            identity(Category.ETHEREUM_NAME, 'bob.eth'),
            identity(Category.NUMBER, '5'),
            identity(Category.NUMBER, '10'),
        ]
        first = vault.resolve(items)
        self.assertEqual(first[items[0]].placeholder_name, '<Eth_name1>')
        self.assertEqual(first[items[1]].placeholder_name, '<Eth_name2>')
        self.assertEqual(first[items[2]].placeholder_name, '<Number1>')
        self.assertEqual(first[items[3]].placeholder_name, '<Number2>')
        self.assertEqual(vault.resolve(items), first)

        third = identity(Category.ETHEREUM_NAME, 'carol.eth')
        self.assertEqual(vault.resolve([third])[third].placeholder_name, '<Eth_name3>')
        new_prompt = identity(Category.ETHEREUM_NAME, 'carol.eth', prompt='prompt-b')
        self.assertEqual(vault.resolve([new_prompt])[new_prompt].placeholder_name, '<Eth_name1>')

    def test_user_session_source_and_category_are_isolated(self):
        vault = self.vault()
        base = identity(Category.NUMBER, '5')
        variants = [
            base,
            identity(Category.NUMBER, '5', user='user-b'),
            identity(Category.NUMBER, '5', session='session-b'),
            identity(Category.NUMBER, '5', source=Source.EXTERNAL),
            identity(Category.PHONE_NUMBER, '5'),
        ]
        for item in variants:
            self.assertTrue(vault.resolve([item])[item].placeholder_name.endswith('1>'))
        count = vault._connection.execute(
            'SELECT count(*) FROM personal_placeholders'
        ).fetchone()[0]
        self.assertEqual(count, len(variants))

    def test_tag_constraints_and_duplicate_placeholder_constraints(self):
        vault = self.vault()
        with self.assertRaises(dbapi2.IntegrityError):
            vault._connection.execute('''INSERT INTO web3_placeholders
                (user_id,session_id,prompt_id,source,placeholder_name,
                 placeholder_value,tag,created_at) VALUES (?,?,?,?,?,?,?,?)''',
                ('u', 's', 'p', 'USER', '<Bad1>', 'value', 'number', 1.0))
        item = identity(Category.NUMBER, '5')
        mapping = vault.resolve([item])[item]
        with self.assertRaises(dbapi2.IntegrityError):
            vault._connection.execute('''INSERT INTO personal_placeholders
                (user_id,session_id,prompt_id,source,placeholder_name,
                 placeholder_value,tag,created_at) VALUES (?,?,?,?,?,?,?,?)''',
                ('user-a', 'session-a', 'prompt-a', 'USER', mapping.placeholder_name,
                 '6', 'number', 1.0))

    def test_concurrent_connections_allocate_one_consistent_mapping(self):
        first, second = self.vault(), self.vault()
        item = identity(Category.ETHEREUM_NAME, 'alice.eth')
        barrier = Barrier(2)

        def resolve(vault):
            barrier.wait(timeout=10)
            return vault.resolve([item])[item].placeholder_name

        with ThreadPoolExecutor(2) as pool:
            names = list(pool.map(resolve, (first, second)))
        self.assertEqual(names, ['<Eth_name1>', '<Eth_name1>'])
        self.assertEqual(first._connection.execute(
            'SELECT count(*) FROM web3_placeholders'
        ).fetchone()[0], 1)

    def test_concurrent_connections_allocate_one_consistent_tool_resolution(self):
        first, second = self.vault(), self.vault()
        item = ResolutionIdentity(
            'user-a', 'session-a', 'prompt-a', Source.USER,
            '<Public_address1>', Category.PUBLIC_ADDRESS,
            '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'vault_direct',
        )
        barrier = Barrier(2)

        def resolve(vault):
            barrier.wait(timeout=10)
            return vault.resolve_tool_values([item])['<Public_address1>'].resolved_placeholder

        with ThreadPoolExecutor(2) as pool:
            names = list(pool.map(resolve, (first, second)))
        self.assertEqual(names, ['<Resolved1>', '<Resolved1>'])
        self.assertEqual(first._connection.execute(
            'SELECT count(*) FROM tool_resolutions'
        ).fetchone()[0], 1)

    def test_version_one_schema_is_rejected_without_modification(self):
        self.path.parent.mkdir(mode=0o700, parents=True)
        connection = __import__(
            'input_guardrails.adapters.storage.encryption', fromlist=['SQLCipherEncryption']
        ).SQLCipherEncryption().connect(str(self.path), self.store.key)
        connection.execute('CREATE TABLE ethereum_names (id INTEGER PRIMARY KEY)')
        connection.close()
        with self.assertRaises(GuardrailError) as caught:
            SQLiteVault(self.path, self.store)
        self.assertEqual(caught.exception.code, 'VAULT_SCHEMA_UNSUPPORTED')

    def test_version_two_mapping_tables_migrate_additively_to_version_three(self):
        vault = self.vault()
        item = identity(Category.NUMBER, '5')
        vault.resolve([item])
        vault._connection.execute('DROP TABLE tool_resolutions')
        vault._connection.execute('PRAGMA user_version=2')
        vault.close()

        migrated = SQLiteVault(self.path, self.store)
        self.addCleanup(migrated.close)
        self.assertEqual(migrated.diagnostics()['schema_version'], 3)
        self.assertEqual(
            migrated.lookup_placeholders(
                user_id='user-a', session_id='session-a', prompt_id='prompt-a',
                source=Source.USER, placeholder_names={'<Number1>'},
            )['<Number1>'].placeholder_value,
            '5',
        )
        self.assertEqual(migrated._connection.execute(
            'SELECT count(*) FROM tool_resolutions'
        ).fetchone()[0], 0)


if __name__ == '__main__':
    unittest.main()
