import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BuildStandardContractSchema, buildStandardContractTool } from '../../../src/mcp/mcp_tools/build_contract.js';

const JOB = 'job-0f670374-851e-4f09-aff7-e0ec435dccfe';

test('the standard tool accepts a bare jobId so a request routed to custom generation can be polled', () => {
  assert.equal(BuildStandardContractSchema.safeParse({ chainId: 11155111, jobId: JOB }).success, true);
  assert.equal(BuildStandardContractSchema.safeParse({ chainId: 11155111, jobId: 'nope' }).success, false);
});

test('the standard tool still needs a spec when there is no jobId', async () => {
  await assert.rejects(() => buildStandardContractTool({ chainId: 11155111 }), /spec is required/);
});
