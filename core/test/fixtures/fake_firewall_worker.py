"""Test double for ``input_guardrails.worker``.

Uses the real IPC channel, real IpcVault, real Stage 1, real Stage 3 and the real
ResponseBuilder. Stage 2/4 and the Presidio detector are replaced (regex
detector, no classifier) so the cross-language vault bridge can be tested without
torch, spaCy or model downloads.

The prompt ``__CRASH_WORKER__`` makes the process exit abruptly, to test
supervision and restart.
"""
import os
import queue
import re
import sys
from uuid import uuid4

sys.path.insert(0, os.environ['INPUT_GUARDRAILS_TEST_PACKAGE_DIR'])

from input_guardrails.adapters.storage.ipc_vault import IpcVault  # noqa: E402
from input_guardrails.config.settings import Settings  # noqa: E402
from input_guardrails.core.enums import Category, Verdict  # noqa: E402
from input_guardrails.core.exceptions import GuardrailError  # noqa: E402
from input_guardrails.core.interfaces import EntitySpan  # noqa: E402
from input_guardrails.core.types import Request  # noqa: E402
from input_guardrails.ipc.channel import PROTOCOL_VERSION, StdioChannel  # noqa: E402
from input_guardrails.output.response_builder import ResponseBuilder  # noqa: E402
from input_guardrails.stages.stage1_canonicalization import CanonicalizationStage  # noqa: E402
from input_guardrails.stages.stage3_entity_replacement import EntityReplacementStage  # noqa: E402


class RegexDetector:
    def detect(self, text, *, user_id):
        spans = [EntitySpan(m.start(), m.end(), Category.ETHEREUM_NAME, m.group(0).lower())
                 for m in re.finditer(r'\b[a-z0-9-]+\.eth\b', text, re.I)]
        spans += [EntitySpan(m.start(), m.end(), Category.NUMBER, m.group(0))
                  for m in re.finditer(r'(?<![\w.])\d+(?:\.\d+)?(?![\w.])', text)]
        return spans


def main() -> int:
    protocol_out = os.fdopen(os.dup(1), 'wb')
    os.dup2(2, 1)
    requests: queue.Queue = queue.Queue()
    channel = StdioChannel(sys.stdin.buffer, protocol_out, max_message_bytes=4 * 1024 * 1024,
                           on_request=requests.put, on_close=lambda _r: requests.put(None))
    channel.start()

    settings = Settings()
    vault = IpcVault(channel, timeout_seconds=5)
    stage1 = CanonicalizationStage(settings)
    stage3 = EntityReplacementStage(settings, RegexDetector(), vault)
    builder = ResponseBuilder()
    channel.emit('ready', {'protocol_version': PROTOCOL_VERSION, 'pid': os.getpid(),
                           'components': {'stub_pipeline': {'status': 'ready'}}})

    while (message := requests.get()) is not None:
        params = message['params']
        if message['method'] == 'worker.health':
            channel.respond(message['id'], result={
                'protocol_version': PROTOCOL_VERSION,
                'components': {'stub_pipeline': {'status': 'ready'}}})
            continue
        if params.get('prompt') == '__CRASH_WORKER__':
            os._exit(9)
        request = Request.validate(params['prompt_id'], params['session_id'], params['prompt'],
                                   params['source'], params['user_id'], params.get('wallet_address'))
        trace = uuid4().hex
        try:
            prepared = stage3.run(request, stage1.run(request.prompt))
            response = builder.build(request, trace, Verdict.ALLOW, prepared.flags,
                                     reason_code='SCAN_COMPLETE', score=0.0, prepared=prepared)
        except GuardrailError as exc:
            response = builder.build(request, trace, Verdict.BLOCK, set(),
                                     reason_code=exc.code, blocking_stage='STAGE_3_ENTITY_PREPARATION')
        channel.respond(message['id'], result=response.to_dict())
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
