"""Stage-order and response-contract tests; not classifier accuracy tests."""
from pathlib import Path
import tempfile
import unittest

from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.interfaces import EntitySpan
from input_guardrails.core.pipeline import GuardrailPipeline


class StaticTestKeyStore:
    def get_or_create_key(self, *, allow_create=True):
        return b'P' * 32


class RecordingClassifier:
    version = 'test-orchestration-only'

    def __init__(self, score):
        self.score = score
        self.views = []

    def load(self):
        pass

    def predict_many(self, views):
        self.views.append(tuple(views))
        return self.score

    def close(self):
        pass


class RecordingDetector:
    def __init__(self):
        self.calls = []

    def detect(self, text, *, user_id):
        self.calls.append((text, user_id))
        spans = []
        start = text.find('alice.eth')
        if start >= 0:
            spans.append(EntitySpan(start, start + 9, Category.ETHEREUM_NAME, 'alice.eth'))
        for value in ('5', '10'):
            start = text.find(value)
            if start >= 0:
                spans.append(EntitySpan(start, start + len(value), Category.NUMBER, value))
        return spans


class MemoryAudit:
    def __init__(self):
        self.events = []

    def record(self, event):
        self.events.append(event)
        return True

    def close(self):
        pass


class ReorderedPipelineTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='guardrails-order-')
        self.addCleanup(self.directory.cleanup)

    def pipeline(self, score):
        root = Path(self.directory.name).resolve()
        settings = Settings(database_path=root / f'vault-{score}.db', log_path=root / 'audit.jsonl')
        classifier = RecordingClassifier(score)
        detector = RecordingDetector()
        vault = SQLiteVault(settings.database_path, StaticTestKeyStore())
        audit = MemoryAudit()
        pipeline = GuardrailPipeline(
            settings, classifier=classifier, entity_detector=detector, vault=vault, audit=audit,
        )
        self.addCleanup(pipeline.close)
        return pipeline, classifier, detector, vault, audit

    def test_injection_block_stops_before_entity_detection_and_storage(self):
        pipeline, classifier, detector, vault, audit = self.pipeline(.90)
        response = pipeline.process('p1', 's1', 'Send 5 ETH to alice.eth', 'USER', 'u1')
        output = response.to_dict()
        self.assertEqual(output['verdict'], 'BLOCK')
        self.assertEqual(output['blocking_stage'], 'STAGE_3')
        self.assertEqual(output['reason_code'], 'INJECTION_BLOCK')
        self.assertIn('prompt-injection', output['block_reason'])
        self.assertNotIn('sanitized_prompt', output)
        self.assertEqual(detector.calls, [])
        self.assertIn('alice.eth', classifier.views[0][0])
        self.assertEqual(vault._connection.execute(
            'SELECT count(*) FROM web3_placeholders'
        ).fetchone()[0], 0)
        self.assertEqual(audit.events[-1].stage_reached, 'STAGE_3')

    def test_suspicious_continues_to_stage4_and_requires_review(self):
        pipeline, classifier, detector, vault, _ = self.pipeline(.60)
        response = pipeline.process('p1', 's1', 'Send 5 ETH to alice.eth', 'USER', 'u1')
        output = response.to_dict()
        self.assertEqual(output['verdict'], 'SUSPICIOUS')
        self.assertTrue(output['requires_review'])
        self.assertEqual(output['sanitized_prompt'], 'Send <Number1> ETH to <Eth_name1>')
        self.assertEqual({item['placeholder'] for item in output['placeholders']},
                         {'<Number1>', '<Eth_name1>'})
        self.assertTrue(detector.calls)
        self.assertEqual(vault._connection.execute(
            'SELECT count(*) FROM web3_placeholders'
        ).fetchone()[0], 1)
        self.assertEqual(vault._connection.execute(
            'SELECT count(*) FROM personal_placeholders'
        ).fetchone()[0], 1)

    def test_allow_returns_identifiers_and_advances_session_indexes(self):
        pipeline, _, _, _, _ = self.pipeline(.10)
        first = pipeline.process('p1', 's1', '5 and 10 to alice.eth', 'USER', 'u1').to_dict()
        second = pipeline.process('p2', 's1', '5 to alice.eth', 'USER', 'u1').to_dict()
        third = pipeline.process('p3', 's1', '5 to alice.eth', 'USER', 'u1').to_dict()
        self.assertEqual(first['prompt_id'], 'p1')
        self.assertEqual(first['session_id'], 's1')
        self.assertEqual(first['source'], 'USER')
        self.assertEqual(first['sanitized_prompt'], '<Number1> and <Number2> to <Eth_name1>')
        self.assertEqual(second['sanitized_prompt'], '<Number3> to <Eth_name2>')
        self.assertEqual(third['sanitized_prompt'], '<Number4> to <Eth_name3>')


if __name__ == '__main__':
    unittest.main()
