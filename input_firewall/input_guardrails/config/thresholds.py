import os
from input_guardrails.core.enums import Source

_env_thresh = os.environ.get("INPUT_GUARDRAILS_INJECTION_THRESHOLD") or os.environ.get("INPUT_GUARDRAILS_THRESHOLD")
if _env_thresh is not None:
    _val = float(_env_thresh)
    THRESHOLDS = {Source.USER: (_val, _val), Source.EXTERNAL: (_val, _val)}
else:
    THRESHOLDS = {Source.USER: (0.50, 0.70), Source.EXTERNAL: (0.30, 0.50)}
