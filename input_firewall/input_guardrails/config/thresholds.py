"""Stage-4 (suspicious, block) thresholds per source.

Defaults are the designed values. Environment overrides, applied in order:
  INPUT_GUARDRAILS_INJECTION_THRESHOLD / INPUT_GUARDRAILS_THRESHOLD  - legacy, sets all four
  INPUT_GUARDRAILS_INJ_{USER,EXTERNAL}_{SUSPICIOUS,BLOCK}            - per source and band
A block value of 1.0 disables blocking (see stage4).
"""
import math
import os
from input_guardrails.core.enums import Source

DEFAULTS = {Source.USER: (0.9963, 0.9996), Source.EXTERNAL: (0.8407, 0.965)}


def load_thresholds(env=os.environ) -> dict:
    values = {src: list(pair) for src, pair in DEFAULTS.items()}
    legacy = env.get("INPUT_GUARDRAILS_INJECTION_THRESHOLD") or env.get("INPUT_GUARDRAILS_THRESHOLD")
    if legacy is not None:
        val = float(legacy)
        values = {src: [val, val] for src in values}
    for src in Source:
        for i, band in enumerate(("SUSPICIOUS", "BLOCK")):
            raw = env.get(f"INPUT_GUARDRAILS_INJ_{src.value}_{band}")
            if raw is not None:
                values[src][i] = float(raw)
    for suspicious, block in values.values():
        if not (math.isfinite(suspicious) and math.isfinite(block) and 0 <= suspicious <= block <= 1):
            raise ValueError("INVALID_INJECTION_THRESHOLDS")
    return {src: tuple(pair) for src, pair in values.items()}


THRESHOLDS = load_thresholds()
