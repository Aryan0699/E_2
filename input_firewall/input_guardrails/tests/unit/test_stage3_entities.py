"""Real detector and SQLCipher checks for the seven Stage-3 entity categories."""
from pathlib import Path
import tempfile
import unittest
from eth_utils import to_checksum_address

from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.types import Request
from input_guardrails.stages.stage1_canonicalization import CanonicalizationStage
from input_guardrails.stages.stage3_entity_replacement import EntityReplacementStage


class StaticTestKeyStore:
    def get_or_create_key(self, *, allow_create=True):
        return b'E' * 32


class Stage4EntityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.settings = Settings(contact_aliases={
            'user-a': {'Alice Johnson': 'Alice Johnson'},
        })
        cls.detector = PresidioDetector(cls.settings)
        cls.canonicalizer = CanonicalizationStage(cls.settings)

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='guardrails-entities-')
        self.addCleanup(self.directory.cleanup)
        path = Path(self.directory.name).resolve() / 'vault.db'
        self.vault = SQLiteVault(path, StaticTestKeyStore())
        self.addCleanup(self.vault.close)
        self.stage = EntityReplacementStage(self.settings, self.detector, self.vault)

    def test_all_seven_categories_and_overlap_precedence(self):
        address = '0x52908400098527886E0F7030069857D2E4169EE7'
        tx_hash = '0x' + 'ab' * 32
        text = (
            'Send 5 ETH to Alice Johnson at alice.eth. '
            'Email Alice.Name@example.org or call +1 415-555-2671. '
            f'Use {address} and transaction {tx_hash}.'
        )
        request = Request.validate('prompt-a', 'session-a', text, 'USER', 'user-a')
        prepared = self.stage.run(request, self.canonicalizer.run(text))
        expected = {
            '<Placeholder_Number1>', '<PlaceholderName1>', '<Placeholder_Eth_name1>', '<Placeholder_Email_id1>',
            '<Placeholder_Phone_number1>', '<Placeholder_Public_address1>', '<Placeholder_Transaction_hash1>',
        }
        self.assertEqual({item['placeholder'] for item in prepared.placeholders}, expected)
        for placeholder in expected:
            self.assertIn(placeholder, prepared.sanitized_text)
        # Address/hash/phone digits must not create extra generic number rows.
        number_count = self.vault._connection.execute(
            "SELECT count(*) FROM placeholders WHERE placeholder LIKE '<Placeholder_Number%'"
        ).fetchone()[0]
        self.assertEqual(number_count, 1)

    def test_address_casing_and_unclassified_values(self):
        base = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd'
        checked = to_checksum_address(base)
        wrong = checked[:2] + checked[2].swapcase() + checked[3:]
        cases = (
            (base, Category.PUBLIC_ADDRESS, base),
            (base[2:].upper(), Category.PUBLIC_ADDRESS, base),
            (checked, Category.PUBLIC_ADDRESS, base),
            ('0X' + checked[2:], Category.PUBLIC_ADDRESS, base),
            (checked[2:], Category.PUBLIC_ADDRESS, base),
            (wrong, Category.UNCLASSIFIED_VALUE, wrong),
            (wrong[2:], Category.UNCLASSIFIED_VALUE, wrong[2:]),
        )
        for raw, category, value in cases:
            with self.subTest(raw=raw):
                spans = self.detector.detect('send to ' + raw, user_id='user-a')
                selected = [span for span in spans if span.category in
                            (Category.PUBLIC_ADDRESS, Category.UNCLASSIFIED_VALUE)]
                self.assertEqual(len(selected), 1)
                self.assertEqual((selected[0].category, selected[0].normalized_value), (category, value))
        hash_spans = self.detector.detect('tx 0x' + 'ab' * 32, user_id='user-a')
        self.assertEqual([span.category for span in hash_spans if span.category in
                          (Category.PUBLIC_ADDRESS, Category.UNCLASSIFIED_VALUE)], [])

    def test_repeated_normalized_values_share_one_placeholder(self):
        text = 'alice.eth and Alice.ETH cost 5 and 5.0 ETH'
        request = Request.validate('prompt-a', 'session-a', text, 'USER', 'user-a')
        prepared = self.stage.run(request, self.canonicalizer.run(text))
        self.assertEqual(prepared.sanitized_text.count('<Placeholder_Eth_name1>'), 2)
        self.assertEqual(prepared.sanitized_text.count('<Placeholder_Number1>'), 2)
        self.assertEqual(len(prepared.placeholders), 2)

    def test_preparation_masks_with_real_detector_without_writing_vault(self):
        tx_hash = '0x' + 'ab' * 32
        text = f'show me transaction of {tx_hash}'
        request = Request.validate('prompt-a', 'session-a', text, 'USER', 'user-a')
        plan = self.stage.prepare(request, self.canonicalizer.run(text))
        self.assertEqual(plan.classifier_views[0],
                         'show me transaction of <TRANSACTION_HASH>')
        self.assertEqual(plan.entity_counts, {'transaction_hash': 1})
        self.assertEqual(self.vault._connection.execute(
            'SELECT count(*) FROM placeholders'
        ).fetchone()[0], 0)
        self.assertEqual(self.vault._connection.execute(
            'SELECT count(*) FROM session_placeholder_counters'
        ).fetchone()[0], 0)

        prepared = self.stage.commit(plan)
        self.assertIn('<Placeholder_Transaction_hash1>', prepared.sanitized_text)
        self.assertEqual(self.vault._connection.execute(
            'SELECT count(*) FROM placeholders'
        ).fetchone()[0], 1)

    def test_sequential_placeholders_continue_across_prompts_in_session(self):
        first_text = 'Send to alice.eth'
        first = self.stage.run(
            Request.validate('prompt-a', 'session-a', first_text, 'USER', 'user-a'),
            self.canonicalizer.run(first_text),
        )
        second_text = 'Send to bob.eth with 5 ETH'
        second = self.stage.run(
            Request.validate('prompt-b', 'session-a', second_text, 'USER', 'user-a'),
            self.canonicalizer.run(second_text),
        )
        self.assertIn('<Placeholder_Eth_name1>', first.sanitized_text)
        self.assertIn('<Placeholder_Eth_name2>', second.sanitized_text)
        self.assertIn('<Placeholder_Number1>', second.sanitized_text)


if __name__ == '__main__':
    unittest.main()
