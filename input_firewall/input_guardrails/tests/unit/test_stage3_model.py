"""Real Stage-3 model compatibility guards; no fabricated predictions or scores."""
from copy import deepcopy
import json
import unittest

from input_guardrails.adapters.injection_classifier.horizon_classifier import verify_manifest
from input_guardrails.adapters.injection_classifier.runtime_validation import (
    verify_runtime_versions, verify_model_configuration,
)
from input_guardrails.config.settings import Settings
from input_guardrails.core.exceptions import GuardrailError


@unittest.skipUnless(Settings.from_env().classifier_backend == 'horizon',
                     'Horizon runtime checks run only with INPUT_GUARDRAILS_CLASSIFIER_BACKEND=horizon')
class HorizonRuntimeValidationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        verify_runtime_versions()
        import torch
        from transformers import AutoModelForSequenceClassification
        settings = Settings.from_env()
        torch.set_num_threads(settings.cpu_threads)
        verify_manifest(settings.model_path, settings.model_repository)
        cls.serialized = json.loads((settings.model_path / 'config.json').read_text())
        cls.model, loading = AutoModelForSequenceClassification.from_pretrained(
            settings.model_path, local_files_only=True, trust_remote_code=False,
            use_safetensors=True, output_loading_info=True,
        )
        if any(loading.get(key) for key in (
            'missing_keys', 'unexpected_keys', 'mismatched_keys', 'error_msgs'
        )):
            raise RuntimeError('MODEL_WEIGHTS_INCOMPLETE')
        cls.model.eval()

    @classmethod
    def tearDownClass(cls):
        del cls.model

    def test_installed_versions_and_initialized_configuration_match(self):
        verify_runtime_versions()
        verify_model_configuration(self.model, self.serialized)

    def test_rejects_different_declared_rotary_configuration(self):
        changed = deepcopy(self.serialized)
        changed['rope_parameters']['sliding_attention']['rope_theta'] = 10000
        with self.assertRaises(GuardrailError) as caught:
            verify_model_configuration(self.model, changed)
        self.assertEqual(caught.exception.code, 'MODEL_ROPE_CONFIG_MISMATCH')

    def test_rejects_initialized_buffer_drift_even_when_config_matches(self):
        import torch
        actual = self.model.model.rotary_emb.sliding_attention_inv_freq
        original = actual.clone()
        try:
            with torch.no_grad():
                actual.mul_(2)
            with self.assertRaises(GuardrailError) as caught:
                verify_model_configuration(self.model, self.serialized)
            self.assertEqual(caught.exception.code, 'MODEL_ROPE_CONFIG_MISMATCH')
        finally:
            with torch.no_grad():
                actual.copy_(original)

    def test_rejects_layer_layout_mismatch(self):
        changed = deepcopy(self.serialized)
        changed['layer_types'][0] = 'sliding_attention'
        with self.assertRaises(GuardrailError):
            verify_model_configuration(self.model, changed)

    def test_rejects_normalization_configuration_mismatch(self):
        changed = deepcopy(self.serialized)
        changed['norm_eps'] *= 10
        with self.assertRaises(GuardrailError):
            verify_model_configuration(self.model, changed)


if __name__ == '__main__':
    unittest.main()
