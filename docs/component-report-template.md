# <C1–C5 / supporting ID>: <component name>

> Authoring template. Replace every angle-bracket field; “not applicable” needs a
> reason. Follow [the reporting framework](component-report-framework.md).
> A blank result is pending, not pass. Use only synthetic accounts/data.

## 1. Scope and evidence status

| Field | Value |
| --- | --- |
| Responsibility / exclusions | <what this component owns and does not own> |
| Code revision / report date | <full SHA; date> |
| Evaluated configuration | <runtime/model/wallet/chain/features/config artifact> |
| Implementation entry points | <relative source links> |
| Test/run evidence | <run IDs and relative result links, or pending> |
| Claim status | <code-inspected / measured / historical / pending / proposed> |

## 2. Purpose and contribution to the PS

<One paragraph explaining how this component contributes to a useful task.>

| User control | Privacy | Intent/permissions | Attack resistance | Reproducibility |
| --- | --- | --- | --- | --- |
| <contribution + evidence> | <...> | <...> | <...> | <...> |

## 3. Existing components and team-built work

| Reused component | Version/model revision/license source | Information/authority it receives | Team-built integration/control | Replace/self-host path |
| --- | --- | --- | --- | --- |
| <dependency> | <verified values> | <fields and rights> | <specific code> | <tested or untested> |

## 4. Interfaces and processing

| Caller → interface | Input fields/units/trust | Validation/defaults | Processing | Output and recipient | Stored effects |
| --- | --- | --- | --- | --- | --- |
| <caller/API/tool/event> | <include host vs model fields> | <schema/scope checks> | <ordered operations> | <success/partial/error shape> | <tables/memory/artifacts> |

<Include a short flow/state diagram. Explain cancellation, retry, clarification,
staleness and restart. Label LLM decisions separately from code-enforced decisions.>

For C3, add one row per tool in the evaluated allowlist: inputs, external calls,
private processing, model-visible output, DB writes, errors and signing ability.
Raw MCP output and adapter-visible output may differ; describe both.

## 5. Data, disclosure and retention

| Data | Origin | Where processed | Model/external party exposure | At-rest/log/browser representation | Retention/deletion | Public-chain exposure |
| --- | --- | --- | --- | --- | --- | --- |
| <prompt/reference/address/key/amount/artifact> | <...> | <...> | <exact fields; why needed> | <masked/encrypted/raw/omitted> | <implemented behavior or unknown> | <...> |

<Document diagnostic modes separately. Encryption at rest does not hide data from
the running process. Placeholders are pseudonyms, not a proof of anonymity.>

## 6. Authority and trust boundary

| Principal | May propose | May change permission | May sign/broadcast | Actual enforcement | Revocation/recovery |
| --- | --- | --- | --- | --- | --- |
| <user/model/host/wallet/executor> | <scope> | <scope> | <key and permitted payload> | <code/wallet/contract> | <...> |

<What if the model lies, tool output is malicious, the DB is stale, the RPC fails,
or the local host is compromised? State residual authority honestly.>

## 7. Design decisions and alternatives

| Decision | Requirement/constraint | Alternatives | Chosen design and reason | Cost/remaining weakness | Measured comparison or reasoning only |
| --- | --- | --- | --- | --- | --- |
| <ID> | <...> | <...> | <...> | <...> | <evidence link or not measured> |

## 8. Tests, results and reproducibility

<Exact commands with working directories, setup/fixture prerequisites, model and
prompt versions, fork block, repetitions, hardware and sanitized configuration.>

| Case ID / PS class | Scenario | Expected invariant | Observed result | Pass/fail/error/skipped | Evidence |
| --- | --- | --- | --- | --- | --- |
| <ID> | <...> | <...> | <actual or pending> | <...> | <run link> |

| Metric | Value/unit/denominator | Measurement conditions | Source |
| --- | --- | --- | --- |
| Completion / violation / false refusal | <...> | <...> | <...> |
| Latency / CPU / peak RSS / disk / RPC / model tokens and cost | <...> | <cold/warm; sample count> | <...> |

## 9. Failures, fixes and trade-offs

| Finding ID | Reproducer and technical cause | Impact | Fix status | Same-condition before/after | Remaining weakness |
| --- | --- | --- | --- | --- | --- |
| <ID> | <...> | <...> | <implemented/proposed/open> | <evidence or not run> | <...> |

<Link expanded records to `failure_analysis.md`. Include failures and utility costs.>

## 10. Integration example and handoff

<Follow one request through this component and its neighbors. Identify what the
model proposed, user authorized, wallet signed and chain confirmed. Include a
failure path; do not treat a simulation or ticket as execution.>

<List verified claims ready for `components.md`, evidence still needed, and the
specific setup/failure-analysis sections that should own longer material.>
