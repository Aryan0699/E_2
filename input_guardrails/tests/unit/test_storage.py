"""Real SQLCipher contract checks using disposable OS-keyring-backed vaults.

Only synthetic mapping records are used. No model predictions or security metrics
are mocked. These exercise storage independently of classifier policy.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
import secrets
import sqlite3
import tempfile
from threading import Barrier
import unittest
from uuid import uuid4

from sqlcipher3 import dbapi2
from input_guardrails.adapters.key_store.os_keyring import OSKeyring
from input_guardrails.adapters.storage.encryption import SQLCipherEncryption
from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category, Tag
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import Mapping, MappingIdentity


class DirectLookupTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.store = OSKeyring('input-guardrails-storage-tests', uuid4().hex)
        try:
            cls.key = cls.store.get_or_create_key()
        except GuardrailError as exc:
            raise unittest.SkipTest(exc.code) from None

    @classmethod
    def tearDownClass(cls):
        import keyring
        keyring.delete_password(cls.store.service, cls.store.account)
        cls.key = b''

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='guardrails-direct-')
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / 'private' / 'vault.db'
        self.now = datetime(2026, 1, 1, tzinfo=timezone.utc)

    def vault(self):
        vault = SQLiteVault(self.path, self.store)
        self.addCleanup(vault.close)
        return vault

    def mapping(self, category=Category.ENS, *, user='scope-a', tag=Tag.USER,
                value='alice.eth', at=None, token=None):
        at = at or self.now
        return Mapping(MappingIdentity(user, tag, category, value),
                       token or '<TEST_USER_' + str(secrets.randbits(128)) + '>',
                       at, at + timedelta(days=Settings().entity_ttl_days[category]))

    def test_encryption_indexes_and_query_plans_all_categories(self):
        vault = self.vault()
        for category in Category:
            table = category.value
            columns = {r[1] for r in vault._connection.execute(f'PRAGMA table_info({table})')}
            self.assertNotIn('lookup_hmac', columns)
            details = vault._connection.execute(f'''EXPLAIN QUERY PLAN SELECT placeholder FROM {table}
                WHERE user_id=? AND tag=? AND original_value=? AND expires_at>?''',
                ('scope-a', 'USER', 'alice.eth', self.now.timestamp())).fetchall()
            self.assertTrue(any('SEARCH' in r[3] and 'INDEX' in r[3] for r in details))
            details = vault._connection.execute(f'EXPLAIN QUERY PLAN DELETE FROM {table} WHERE expires_at<=?',
                                                (self.now.timestamp(),)).fetchall()
            self.assertTrue(any('INDEX' in r[3] for r in details))
        diagnostic = vault.diagnostics()
        self.assertTrue(diagnostic['cipher_version'])
        self.assertEqual(diagnostic['cipher_integrity_errors'], 0)
        self.assertEqual(diagnostic['database_mode'], '0o600')
        self.assertEqual(diagnostic['directory_mode'], '0o700')
        ordinary = sqlite3.connect(f'file:{self.path}?mode=ro', uri=True)
        try:
            with self.assertRaises(sqlite3.DatabaseError):
                ordinary.execute('SELECT * FROM sqlite_master').fetchall()
        finally:
            ordinary.close()

    def test_scope_reuse_and_database_uniqueness_all_categories(self):
        vault = self.vault()
        for category in Category:
            first = self.mapping(category)
            vault.commit([first, first], self.now)
            self.assertEqual(vault.lookup(first.identity, self.now), first)
            for user, tag in [('scope-b', Tag.USER), ('scope-a', Tag.EXTERNAL)]:
                other = self.mapping(category, user=user, tag=tag)
                self.assertIsNone(vault.lookup(other.identity, self.now))
                vault.commit([other], self.now)
                self.assertEqual(vault.lookup(other.identity, self.now), other)
            with self.assertRaises(dbapi2.IntegrityError):
                vault._connection.execute(f'''INSERT INTO {category.value}
                    (original_value, placeholder, user_id, tag, created_at, expires_at)
                    VALUES (?,?,?,?,?,?)''', ('alice.eth', 'different-placeholder', 'scope-a', 'USER',
                                             first.created_at.timestamp(), first.expires_at.timestamp()))
            with self.assertRaises(dbapi2.IntegrityError):
                vault._connection.execute(f'''INSERT INTO {category.value}
                    (original_value, placeholder, user_id, tag, created_at, expires_at)
                    VALUES (?,?,?,?,?,?)''', ('other-value', first.placeholder, 'scope-a', 'USER',
                                             first.created_at.timestamp(), first.expires_at.timestamp()))

    def test_ttl_before_exact_after_expiry_and_replacement(self):
        vault = self.vault()
        for category in Category:
            first = self.mapping(category)
            vault.commit([first], self.now)
            self.assertIsNotNone(vault.lookup(first.identity, first.expires_at - timedelta(microseconds=1)))
            self.assertIsNone(vault.lookup(first.identity, first.expires_at))
            self.assertIsNone(vault.lookup(first.identity, first.expires_at + timedelta(microseconds=1)))
            new = self.mapping(category, at=first.expires_at)
            vault.commit([new], first.expires_at)
            self.assertEqual(vault.lookup(new.identity, first.expires_at), new)
            self.assertEqual(vault._connection.execute(f'SELECT count(*) FROM {category.value}').fetchone()[0], 1)

    def test_cleanup_all_tables_preserves_live_scope(self):
        vault = self.vault()
        for category in Category:
            expired = self.mapping(category)
            # Align expiry across the configured 1-day and 15-day groups.
            live = self.mapping(category, tag=Tag.EXTERNAL)
            live = Mapping(live.identity, live.placeholder, self.now, self.now + timedelta(days=30))
            vault.commit([expired, live], self.now)
        self.assertEqual(vault.cleanup(self.now + timedelta(days=15)), 8)
        for category in Category:
            self.assertEqual(vault._connection.execute(f'SELECT count(*) FROM {category.value}').fetchone()[0], 1)

    def test_conflicting_or_expired_commit_rolls_back_entire_batch(self):
        vault = self.vault()
        first = self.mapping()
        vault.commit([first], self.now)
        pending = self.mapping(value='new.eth')
        conflicting = self.mapping()
        with self.assertRaises(GuardrailError) as caught:
            vault.commit([pending, conflicting], self.now)
        self.assertEqual(caught.exception.code, 'MAPPING_CONFLICT_RETRY')
        self.assertIsNone(vault.lookup(pending.identity, self.now))
        pending = self.mapping(value='new.eth', at=first.expires_at)
        with self.assertRaises(GuardrailError) as caught:
            vault.commit([pending, first], first.expires_at)
        self.assertEqual(caught.exception.code, 'MAPPING_EXPIRED_RETRY')
        self.assertIsNone(vault.lookup(pending.identity, self.now))

    def test_two_connections_cannot_commit_conflicting_mappings(self):
        first, second = self.vault(), self.vault()
        barrier = Barrier(2)
        candidates = [self.mapping(), self.mapping()]
        def commit(pair):
            vault, mapping = pair
            barrier.wait(timeout=10)
            try:
                vault.commit([mapping], self.now)
                return 'committed'
            except GuardrailError as exc:
                return exc.code
        with ThreadPoolExecutor(2) as pool:
            outcomes = list(pool.map(commit, zip([first, second], candidates)))
        self.assertCountEqual(outcomes, ['committed', 'MAPPING_CONFLICT_RETRY'])
        self.assertEqual(first._connection.execute('SELECT count(*) FROM ethereum_names').fetchone()[0], 1)

    def test_real_detector_normalization_and_stage3_request_reuse(self):
        from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
        from input_guardrails.core.types import Request, SecretResult
        from input_guardrails.core.enums import Verdict
        from input_guardrails.stages.stage1_canonicalization import CanonicalizationStage
        from input_guardrails.stages.stage3_entity_detection import EntityDetectionStage
        settings = Settings(contact_aliases={'scope-a': {'Alice Johnson': 'Alice Johnson'}})
        detector = PresidioDetector(settings)
        canonicalizer = CanonicalizationStage(settings)
        address = '0x52908400098527886E0F7030069857D2E4169EE7'
        # Format fixtures only, not a classifier dataset or accuracy evaluation.
        pairs = [
            (Category.ENS, 'Alice.ETH', 'alice.eth', 'alice.eth'),
            (Category.ADDRESS, address, address.lower(), address.lower()),
            (Category.PERSON, 'ALICE JOHNSON', 'Alice Johnson', 'alice johnson'),
            (Category.EMAIL, 'Alice.Name@EXAMPLE.ORG', 'Alice.Name@example.org', 'Alice.Name@example.org'),
            (Category.PHONE, '+1 415-555-2671', '+14155552671', '+14155552671'),
            (Category.IDENTITY, 'ABCPD1234F', 'ABCPD1234F', 'PAN:ABCPD1234F'),
            (Category.CARD, '4111 1111 1111 1111', '4111111111111111', '4111111111111111'),
            (Category.TXHASH, 'transaction hash 0x' + 'AB' * 32,
             'transaction hash ' + 'ab' * 32, 'ab' * 32),
        ]
        for category, first, second, expected in pairs:
            for text in (first, second):
                spans = detector.detect(canonicalizer.run(text).clean_text, user_id='scope-a')
                values = [span.normalized_value for span in spans if span.category == category]
                self.assertTrue(values == [expected], 'Category normalization mismatch: ' + category.value)
        email = detector.detect('alice.Name@example.org', user_id='scope-a')
        self.assertTrue(any(span.category == Category.EMAIL and span.normalized_value == 'alice.Name@example.org'
                            for span in email), 'Email local-part case was lost')
        vault = self.vault()
        stage = EntityDetectionStage(settings, detector, vault)
        text = 'alice.eth Alice.ETH'
        request = Request.validate(text, 'scope-a', 'USER')
        prepared = stage.run(request, canonicalizer.run(text), SecretResult())
        self.assertEqual(len(prepared.placeholders), 1)
        token = prepared.placeholders[0]['placeholder']
        self.assertEqual(prepared.sanitized_text.count(token), 2)
        self.assertEqual(vault._connection.execute('SELECT count(*) FROM ethereum_names').fetchone()[0], 0)
        # Stage-3 component test of the permitted-commit branch, not a fake model verdict.
        stage.commit_after_verdict(prepared, Verdict.ALLOW)
        later = Request.validate('ALICE.ETH', 'scope-a', 'USER')
        reused = stage.run(later, canonicalizer.run(later.prompt), SecretResult())
        self.assertEqual(reused.placeholders[0]['placeholder'], token)
        stage.commit_after_verdict(reused, Verdict.ALLOW)
        external = Request.validate('alice.eth', 'scope-a', 'EXTERNAL')
        separate = stage.run(external, canonicalizer.run(external.prompt), SecretResult())
        self.assertNotEqual(separate.placeholders[0]['placeholder'], token)
        stage.commit_after_verdict(separate, Verdict.BLOCK)
        self.assertEqual(vault._connection.execute('SELECT count(*) FROM ethereum_names').fetchone()[0], 1)
        prepared.discard()
        reused.discard()

    def legacy(self, duplicate=False):
        self.path.parent.mkdir(mode=0o700, parents=True)
        connection = SQLCipherEncryption().connect(str(self.path), self.key)
        before = {}
        for category in Category:
            connection.execute(f'''CREATE TABLE {category.value} (
                id INTEGER PRIMARY KEY, original_value TEXT NOT NULL,
                placeholder TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL,
                tag TEXT NOT NULL, lookup_hmac BLOB NOT NULL UNIQUE,
                created_at REAL NOT NULL, expires_at REAL NOT NULL)''')
            mapping = self.mapping(category)
            values = (7, mapping.identity.normalized_value, mapping.placeholder, 'scope-a', 'USER',
                      mapping.created_at.timestamp(), mapping.expires_at.timestamp())
            connection.execute(f'INSERT INTO {category.value} VALUES (?,?,?,?,?,?,?,?)',
                               (*values[:5], secrets.token_bytes(32), *values[5:]))
            before[category] = values
            if duplicate and category == list(Category)[-1]:
                connection.execute(f'INSERT INTO {category.value} VALUES (?,?,?,?,?,?,?,?)',
                                   (8, values[1], 'conflicting-placeholder', 'scope-a', 'USER',
                                    secrets.token_bytes(32), *values[5:]))
        connection.close()
        return before

    def test_migration_preserves_all_mapping_fields_and_is_reopenable(self):
        before = self.legacy()
        vault = self.vault()
        for category, expected in before.items():
            row = vault._connection.execute(f'''SELECT id, original_value, placeholder,
                user_id, tag, created_at, expires_at FROM {category.value}''').fetchone()
            self.assertTrue(row == expected, 'Migration changed mapping fields')
            identity = MappingIdentity('scope-a', Tag.USER, category, expected[1])
            self.assertIsNotNone(vault.lookup(identity, self.now))
        vault.close()
        self.vault()  # Second open validates the new schema and indexes again.

    def test_migration_duplicates_fail_without_partial_schema_changes(self):
        self.legacy(duplicate=True)
        with self.assertRaises(GuardrailError):
            SQLiteVault(self.path, self.store)
        connection = SQLCipherEncryption().connect(str(self.path), self.key)
        try:
            for category in Category:
                self.assertIn('lookup_hmac', {r[1] for r in connection.execute(f'PRAGMA table_info({category.value})')})
            self.assertFalse(connection.execute("SELECT name FROM sqlite_master WHERE name LIKE '%direct_migration%'").fetchall())
        finally:
            connection.close()


if __name__ == '__main__':
    unittest.main()
