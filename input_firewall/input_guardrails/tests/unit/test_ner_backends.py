"""Pluggable NER backend tests: mapping rules, allowlist scope, chunking, config."""
from dataclasses import replace
import unittest

from input_guardrails.adapters.entity_detector.ner_backends import NerSpan
from input_guardrails.adapters.entity_detector.ner_backends.chunking import merge_spans, windows
from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
from input_guardrails.config.settings import ROOT, Settings
from input_guardrails.config.thresholds import DEFAULTS, load_thresholds
from input_guardrails.core.enums import Category, Source


class FakeBackend:
    """Returns pre-set spans located by substring, so rules can be tested without a model."""
    name = "fake"
    model_id = "fake"
    label_map = {"PERSON": Category.PERSON_NAME, "EMAIL": Category.EMAIL_ID,
                 "PHONE": Category.PHONE_NUMBER}

    def __init__(self, items):
        self.items = items          # list of (substring, label, score)

    def predict(self, text):
        out = []
        for sub, label, score in self.items:
            i = text.find(sub)
            if i >= 0:
                out.append(NerSpan(i, i + len(sub), label, score))
        return out


def detect(items, text, **settings):
    detector = PresidioDetector(replace(Settings(), **settings), backend=FakeBackend(items))
    return [(s.category, text[s.start:s.end]) for s in detector.detect(text, user_id="u")]


class MappingRules(unittest.TestCase):
    def test_threshold_applies_to_model_spans(self):
        text = "pay Rahul now"
        self.assertIn((Category.PERSON_NAME, "Rahul"), detect([("Rahul", "PERSON", .5)], text))
        self.assertEqual(detect([("Rahul", "PERSON", .44)], text), [])
        self.assertIn((Category.PERSON_NAME, "Rahul"),
                      detect([("Rahul", "PERSON", .44)], text, person_threshold=.4))

    def test_non_person_allowlist_only_filters_person_spans(self):
        text = "ask ether@domainx.com about Uniswap"
        found = detect([("ether@domainx.com", "EMAIL", .95), ("Uniswap", "PERSON", .99),
                        ("ether", "PERSON", .99)], text)
        self.assertIn((Category.EMAIL_ID, "ether@domainx.com"), found)
        self.assertNotIn((Category.PERSON_NAME, "Uniswap"), found)

    def test_unmapped_labels_are_not_masked(self):
        text = "my reference is REF2026Q4 ok"
        found = detect([("REF2026Q4", "IBAN", .99)], text)
        self.assertFalse(any("REF2026Q4" in val for _, val in found))

    def test_valid_iban_is_masked_by_deterministic_check(self):
        text = "my IBAN is GB33BUKB20201555555555 ok"
        found = detect([], text)
        self.assertIn((Category.UNCLASSIFIED_VALUE, "GB33BUKB20201555555555"), found)

    def test_ambiguous_names_need_the_stricter_threshold(self):
        text = "send to Mark today"
        self.assertEqual(detect([("Mark", "PERSON", .9)], text), [])
        self.assertIn((Category.PERSON_NAME, "Mark"), detect([("Mark", "PERSON", .97)], text))

    def test_adjacent_name_fragments_are_merged(self):
        text = "pay Priya Venkataraman 5"
        found = detect([("Priya", "PERSON", .95), ("Venkataraman", "PERSON", .9)], text)
        self.assertIn((Category.PERSON_NAME, "Priya Venkataraman"), found)

    def test_validated_patterns_outrank_model_spans(self):
        text = "write to bob@example.org"
        found = detect([("bob", "PERSON", .99)], text)
        self.assertEqual(found, [(Category.EMAIL_ID, "bob@example.org")])


class Chunking(unittest.TestCase):
    def test_windows_cover_every_unit(self):
        for n in (0, 1, 50, 510, 511, 2000):
            covered = set()
            for s, e in windows(n, 510, 64):
                self.assertLessEqual(e - s, 510)
                covered.update(range(s, e))
            self.assertEqual(covered, set(range(n)))

    def test_merge_keeps_best_score(self):
        spans = [NerSpan(1, 4, "X", .3), NerSpan(1, 4, "X", .8), NerSpan(5, 6, "X", .1)]
        self.assertEqual(merge_spans(spans), [NerSpan(1, 4, "X", .8), NerSpan(5, 6, "X", .1)])


class Config(unittest.TestCase):
    def test_selected_model_defaults(self):
        self.assertEqual(Settings().ner_backend, "hf_token")
        self.assertEqual(Settings().person_threshold, .45)
        self.assertEqual(Settings().model_repository, "Horizon-Labs/prompt-injection-guard-base")
        self.assertEqual(load_thresholds({}), DEFAULTS)

    def test_per_source_threshold_overrides(self):
        t = load_thresholds({"INPUT_GUARDRAILS_INJECTION_THRESHOLD": "1.0",
                             "INPUT_GUARDRAILS_INJ_USER_BLOCK": "1.0",
                             "INPUT_GUARDRAILS_INJ_USER_SUSPICIOUS": "0.6",
                             "INPUT_GUARDRAILS_INJ_EXTERNAL_SUSPICIOUS": "0.2",
                             "INPUT_GUARDRAILS_INJ_EXTERNAL_BLOCK": "0.4"})
        self.assertEqual(t[Source.USER], (0.6, 1.0))
        self.assertEqual(t[Source.EXTERNAL], (0.2, 0.4))
        with self.assertRaises(ValueError):
            load_thresholds({"INPUT_GUARDRAILS_INJ_USER_SUSPICIOUS": "0.9",
                             "INPUT_GUARDRAILS_INJ_USER_BLOCK": "0.4"})

    def test_invalid_backend_rejected(self):
        with self.assertRaises(ValueError):
            Settings(ner_backend="other")


LONG_TAIL = ("Invoice notes. " + "The quarterly settlement was processed normally. " * 180
             + "Remit to Priya Venkataraman, priya.v@example.org.")


class _LongInput:
    backend = model = None

    def test_pii_at_end_of_long_document_is_found(self):
        path = ROOT / "data/models" / self.model
        if not path.exists():
            self.skipTest(f"{self.model} not downloaded")
        detector = PresidioDetector(replace(Settings(), ner_backend=self.backend, ner_model_path=path,
                                            person_threshold=.3, ambiguous_person_threshold=.3))
        self.assertGreater(len(LONG_TAIL), 8000)
        _, raw = detector.detect_with_raw(LONG_TAIL, user_id="u")
        tail = LONG_TAIL.index("Priya")
        self.assertTrue(any(r.start >= tail for r in raw), "PII in the last window was dropped")


class HfLongInput(_LongInput, unittest.TestCase):
    backend, model = "hf_token", "gravitee-bert-small-pii"


class GlinerLongInput(_LongInput, unittest.TestCase):
    backend, model = "gliner", "gravitee-gliner-pii"




class PersonSpanCleaningTests(unittest.TestCase):
    """Span cleaning found by the eval corpus (dev over-redaction cases)."""

    def detect(self, text, spans):
        from input_guardrails.adapters.entity_detector.ner_backends import NerSpan
        from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
        from input_guardrails.config.settings import Settings
        from input_guardrails.core.enums import Category

        class Fake:
            name, model_id = "hf_token", "fake"
            label_map = {"PERSON": Category.PERSON_NAME, "PHONE_NUMBER": Category.PHONE_NUMBER}
            def predict(self, t):
                return [NerSpan(t.index(v), t.index(v) + len(v), label, score) for v, label, score in spans]
        found = PresidioDetector(Settings(), backend=Fake()).detect(text, user_id="u")
        return sorted(text[s.start:s.end] for s in found if s.category.value in ("person_name", "phone_number"))

    def test_crypto_terms_and_hinglish_words_are_trimmed_from_names(self):
        self.assertEqual(self.detect("Fitan Brar-Arbitrum pe bhejo", [("Fitan Brar-Arbitrum", "PERSON", .9)]),
                         ["Fitan Brar"])
        self.assertEqual(self.detect("Kal Chatresh ko AAVE bhejna", [("Kal Chatresh ko AAVE", "PERSON", .9)]),
                         ["Chatresh"])
        self.assertEqual(self.detect("ETH bhej do", [("ETH bhej do", "PERSON", .9)]), [])
        self.assertEqual(self.detect("Yaar mera Pudgy Penguin", [("Yaar mera Pudgy Penguin", "PERSON", .9)]), [])

    def test_names_do_not_continue_across_page_breaks(self):
        self.assertEqual(self.detect("Dylan Mason\fUniswap", [("Dylan Mason\fUniswap", "PERSON", .9)]),
                         ["Dylan Mason"])

    def test_hyphenated_names_stay_whole(self):
        self.assertEqual(self.detect("pay Mary-Jane Watson", [("Mary-Jane Watson", "PERSON", .9)]),
                         ["Mary-Jane Watson"])

    def test_amount_is_not_a_phone_number(self):
        self.assertEqual(self.detect("send 0.395 ETH", [("0.395 ETH", "PHONE_NUMBER", .8)]), [])

    def test_merged_name_uses_mean_not_min_score(self):
        # default threshold 0.85: mean (3*.95 + 4*.80)/7 = 0.864 passes; the old min (0.80) dropped the name
        found = self.detect("pay Liu Yang now", [("Liu", "PERSON", .95), ("Yang", "PERSON", .80)])
        self.assertEqual(found, ["Liu Yang"])

if __name__ == "__main__":
    unittest.main()
