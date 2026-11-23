"""Initialize real adapters; optionally process supplied real stdin text.

Prints only safe result metadata, never stdin or the sanitized prompt.
No built-in prompts, predictions, expected scores or benchmark data.
"""
import argparse
import importlib.metadata
import json
import sys
from uuid import uuid4
from input_guardrails import create_guardrail
from input_guardrails.core.exceptions import GuardrailError


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stdin', action='store_true', help='Process caller-supplied real text')
    parser.add_argument('--source', choices=['USER', 'EXTERNAL'], default='USER')
    args = parser.parse_args()
    try:
        with create_guardrail() as guardrail:
            guardrail.classifier.load()
            result = {'initialization': 'PASSED', 'model_revision': guardrail.classifier.version,
                      'classifier_backend': guardrail.settings.classifier_backend,
                      'runtime_configuration_verified': True}
            if guardrail.settings.classifier_backend == 'horizon':
                result['transformers_version'] = importlib.metadata.version('transformers')
            if args.stdin:
                # Bounded read; oversized input is rejected rather than truncated and scanned.
                raw = sys.stdin.buffer.read(guardrail.settings.max_input_bytes + 1)
                if len(raw) > guardrail.settings.max_input_bytes:
                    raise GuardrailError('INPUT_BYTE_LIMIT')
                user_id = uuid4().hex
                try:
                    response = guardrail.process(
                        prompt_id=uuid4().hex,
                        session_id=uuid4().hex,
                        prompt=raw.decode('utf-8'),
                        source=args.source,
                        user_id=user_id,
                    )
                    result['request'] = {k: v for k, v in response.to_dict().items()
                                         if k not in {'user_id', 'session_id', 'prompt_id',
                                                      'sanitized_prompt', 'placeholders'}}
                    result['placeholder_count'] = len(response.placeholders)
                finally:
                    guardrail.clear_user_context(user_id)
            print(json.dumps(result, indent=2))
        return 0
    except Exception as exc:
        code = exc.code if isinstance(exc, GuardrailError) else 'RUNTIME_CHECK_FAILED'
        print(json.dumps({'initialization': 'FAILED', 'reason_code': code}))
        return 1

if __name__ == '__main__':
    raise SystemExit(main())
