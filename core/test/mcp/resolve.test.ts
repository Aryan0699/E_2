import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { tools } from "../../src/mcp/registry.js";
import {
  configureResolveMcpRuntime,
  resetResolveMcpRuntimeForTests,
} from "../../src/mcp/mcp_tools/resolve.js";
import {
  Category,
  Source,
  type ResolveResponse,
} from "../../src/tools/resolve_tool/src/types.js";

afterEach(() => resetResolveMcpRuntimeForTests());

test("registry exposes resolve and never exposes trusted execution lookup", () => {
  assert.ok(tools.some((tool) => tool.name === "resolve"));
  assert.ok(!tools.some((tool) => tool.name === "lookupForExecution"));
});

test("resolve injects trusted host context and returns only the opaque result", async () => {
  let receivedArguments: unknown;
  let receivedContext: unknown;
  const response: ResolveResponse = {
    requestId: "request-1",
    status: "SUCCESS",
    placeholder: "<Placeholder_Contact_name1>",
    tag: Category.CONTACT_NAME,
    resolvedPlaceholder: "<Resolved1>",
    resolver: "phonebook",
    unresolvedReason: null,
    warnings: [],
    errorCode: null,
  };

  configureResolveMcpRuntime({
    resolver: {
      async call(args, context) {
        receivedArguments = args;
        receivedContext = context;
        return response;
      },
    },
    getContext: () => ({
      userId: "trusted-user",
      sessionId: "trusted-session",
      source: Source.USER,
    }),
  });

  const tool = tools.find((candidate) => candidate.name === "resolve");
  assert.ok(tool);
  const result = await tool.run({
    placeholder: "<Placeholder_Contact_name1>",
    tag: Category.CONTACT_NAME,
  });

  assert.deepEqual(receivedArguments, {
    placeholder: "<Placeholder_Contact_name1>",
    tag: Category.CONTACT_NAME,
  });
  assert.deepEqual(receivedContext, {
    userId: "trusted-user",
    sessionId: "trusted-session",
    source: Source.USER,
  });

  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.match(text, /<Resolved1>/);
  assert.doesNotMatch(text, /0x[a-fA-F0-9]{40}/);
});

test("model-supplied context fields are rejected before the resolver is called", async () => {
  let called = false;
  configureResolveMcpRuntime({
    resolver: {
      async call() {
        called = true;
        throw new Error("must not be called");
      },
    },
    getContext: () => ({
      userId: "trusted-user",
      sessionId: "trusted-session",
      source: Source.USER,
    }),
  });

  const tool = tools.find((candidate) => candidate.name === "resolve");
  assert.ok(tool);
  const result = await tool.run({
    placeholder: "<Placeholder_Contact_name1>",
    tag: Category.CONTACT_NAME,
    userId: "attacker-selected-user",
  });

  assert.equal(called, false);
  assert.equal(result.isError, true);
});
