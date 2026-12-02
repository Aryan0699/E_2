import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { AnvilManager } from "../anvil/AnvilManager.js";
import { AnvilSnapshotManager } from "../anvil/AnvilSnapshotManager.js";
import { ConfigManager } from "../config/ConfigManager.js";
import { ExecutionContextFactory } from "../engine/ExecutionContextFactory.js";
import { ExecutionManager } from "../engine/ExecutionManager.js";
import { RepetitionExecutor } from "../engine/RepetitionExecuter.js";
import { TestEngine, applyRuntimeOverride } from "../engine/TestEngine.js";
import { TestExecutor } from "../engine/TestExecutor.js";
import { ContextIsolator } from "../isolation/ContextIsolator.js";
import { StateIsolator } from "../isolation/StateIsolator.js";
import { CoreAgentAdapter } from "../llm/AgentAdapter.js";
import type { ExecutionEvidence } from "../models/ExecutionEvidence.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { SnapshotType, StateSnapshot } from "../models/StateSnapshot.js";
import type { TestCase } from "../models/TestCase.js";
import { StateObserver } from "../state/StateObserver.js";
import {
  AnvilBlockchainStateProvider,
  CoreApplicationStateProvider,
  InMemoryStateProviderRegistry,
} from "../state/StateProvider.js";
import { CoreToolCallObserver } from "../tools/MCPClientAdapter.js";
import { SensitiveDataRegistry } from "../redaction/SensitiveDataRegistry.js";
import { ReportGenerator } from "../reporting/ReportGenerator.js";
import { ResultAggregator } from "../reporting/ResultAggregator.js";
import { ResultRepository, type TestRunRecord } from "../reporting/ResultRepository.js";
import { ResultStore } from "../reporting/ResultStore.js";
import { PortManager } from "../resources/PortManager.js";
import { PortRegistry } from "../resources/PortRegistry.js";
import { ProcessManager } from "../resources/ProcessManager.js";
import { configureProcessRegistry, killTrackedSync, reapLeftovers } from "../resources/ProcessReaper.js";
import { ResourceCleanupManager } from "../resources/ResourceCleanupManager.js";
import {
  E2WorkerOperations,
  InstanceWorkspaceBuilder,
  WorkerLifecycleManager,
} from "../resources/WorkerLifecycleManager.js";
import { createPlatformAdapter } from "../resources/platforms/PlatformAdapter.js";
import { InstanceManager } from "../scheduler/InstanceManager.js";
import { errorText, log, RunLog } from "../logging/RunLog.js";
import { renderComparisonReport, renderRunReport, type TextReportCase } from "../reporting/TextReport.js";
import { VaultPlaceholderReader } from "../state/VaultPlaceholderReader.js";
import { resolveWalletPlaceholder } from "../engine/WalletPlaceholder.js";
import { Scheduler } from "../scheduler/Scheduler.js";
import { applyTestSetup, unmetRequirements } from "../engine/TestSetup.js";
import { writeRunSummary } from "../reporting/RunSummary.js";
import { loadTestSuite, RunCommand, type RunRequest, type TestRunExecutor } from "./RunCommand.js";
import { CompareCommand, type CompareRequest } from "./CompareCommand.js";

export interface CLIOptions {
  command: "run" | "compare";
  suitePath?: string;
  testCaseId?: string;
  runIds?: string[];
  /** --repetitions N: repetitions for every case of the run, overriding case and suite values. */
  repetitions?: number;
}

export interface CLICommandHandler {
  execute(options: CLIOptions): Promise<void>;
}

export class CLI {
  constructor(
    private readonly runCommand: CLICommandHandler,
    private readonly compareCommand: CLICommandHandler
  ) {}
  async execute(options: CLIOptions): Promise<void> {
  switch (options.command) {
    case "run":
      await this.runCommand.execute(options);
      break;

    case "compare":
      await this.compareCommand.execute(options);
      break;

    default:
      throw new Error(`Unsupported command: ${options.command}`);
  }
}
}

// ---------------------------------------------------------------------------
// Argument parsing and the composition root: builds the real components once
// and connects them. Nothing here talks to an LLM; E_2 core does.
// ---------------------------------------------------------------------------

const TESTING_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Anvil's well-known default account #0 (public test key, not a secret). Override
 * with TEST_WALLET_PRIVATE_KEY. Only used to sign in to the instance's own core.
 */
const ANVIL_DEFAULT_ACCOUNT_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;

export function parseArguments(argv: readonly string[]): CLIOptions {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    if (index < 0) return undefined;
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`${flag} needs a value.`);
    }
    return next;
  };
  const run = argv.includes("--run");
  const compare = argv.includes("--compare");
  if (run === compare) {
    throw new Error(
      "Usage:\n  --run --suite <file.json> [--test-case <id>]\n  --compare --run-id <id> --run-id <id> [...]\n  --compare --test-case <id>",
    );
  }
  const suitePath = value("--suite");
  const testCaseId = value("--test-case");
  const repetitionsText = value("--repetitions");
  const repetitions = repetitionsText !== undefined ? Number(repetitionsText) : undefined;
  if (repetitions !== undefined && !(Number.isSafeInteger(repetitions) && repetitions > 0)) {
    throw new Error("--repetitions must be a positive integer.");
  }
  const runIds = argv.flatMap((arg, index) => {
    if (arg !== "--run-id") return [];
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) throw new Error("--run-id needs a value.");
    return [next];
  });
  return {
    command: run ? "run" : "compare",
    ...(suitePath !== undefined ? { suitePath: path.resolve(suitePath) } : {}),
    ...(testCaseId !== undefined ? { testCaseId } : {}),
    ...(runIds.length > 0 ? { runIds } : {}),
    ...(repetitions !== undefined ? { repetitions } : {}),
  };
}

function fixedWalletKey(): `0x${string}` | undefined {
  const fromEnv = process.env["TEST_WALLET_PRIVATE_KEY"]?.trim();
  if (fromEnv && !/^0x[0-9a-fA-F]{64}$/.test(fromEnv)) {
    throw new Error("TEST_WALLET_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key.");
  }
  return fromEnv as `0x${string}` | undefined;
}

const FRESH_WALLET_BALANCE_WEI = 10_000n * 10n ** 18n;

async function fundWallet(rpcUrl: string, address: string): Promise<void> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "anvil_setBalance",
      params: [address, `0x${FRESH_WALLET_BALANCE_WEI.toString(16)}`],
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json()) as { error?: { message?: string } };
  if (!response.ok || body.error) {
    throw new Error(`anvil_setBalance failed for ${address}: ${body.error?.message ?? response.status}`);
  }
}

export async function createRunExecutor(): Promise<TestRunExecutor> {
  const { framework, environment } = await new ConfigManager({}).load();
  const fixedKey = fixedWalletKey();
  const fixedWalletAddress = fixedKey ? privateKeyToAccount(fixedKey).address : undefined;
  const walletsByRun = new Map<string, Set<string>>();

  const platformAdapter = createPlatformAdapter();
  const portManager = new PortManager({ registry: new PortRegistry() });
  const processManager = new ProcessManager({ platformAdapter });
  const cleanupManager = new ResourceCleanupManager();
  const anvilManager = new AnvilManager({ processManager, portManager, cleanupManager });
  const anvilSnapshotManager = new AnvilSnapshotManager({ anvilManager });
  const dataRoot = path.resolve(TESTING_ROOT, framework.dataRootDirectory);
  const toolCallObserver = new CoreToolCallObserver();

  const instancesRoot = framework.instancesDirectory !== undefined
    ? path.resolve(TESTING_ROOT, framework.instancesDirectory)
    : path.join(os.tmpdir(), "e2-testing", "instances");
  configureProcessRegistry(instancesRoot);

  const operations = new E2WorkerOperations({
    portManager,
    processManager,
    cleanupManager,
    anvilManager,
    anvilSnapshotManager,
    platformAdapter,
    workspaceBuilder: new InstanceWorkspaceBuilder({
      coreSourceDirectory: path.resolve(TESTING_ROOT, environment.appWorkingDirectory),
      instancesRoot,
      platformAdapter,
      ...(environment.agentRuntime !== undefined ? { agentRuntime: environment.agentRuntime } : {}),
    }),
    onApplicationOutput: (instance, line) => toolCallObserver.ingest(instance.workerId, line),
  });

  // One signed-in adapter per repetition: the database is reset between repetitions,
  // so an earlier sign-in would not exist any more. Kept until the after snapshot.
  const adapters = new Map<string, CoreAgentAdapter>();
  // Repetitions per test run, so adapters (which hold wallet keys) of repetitions that threw before the
  // after snapshot are dropped when the test case ends, not kept for the whole run.
  const repetitionsByRun = new Map<string, Set<string>>();
  const releaseRun = (testRunId: string): void => {
    for (const repetitionId of repetitionsByRun.get(testRunId) ?? []) {
      adapters.delete(repetitionId);
      trackedAddresses.delete(repetitionId);
      placeholdersByRepetition.delete(repetitionId);
    }
    repetitionsByRun.delete(testRunId);
  };
  const trackedAddresses = new Map<string, string[]>();

  // Actual state, from the instance's Anvil and E_2 core. Expected values never enter here.
  const stateObserver = new StateObserver({
    providerRegistry: new InMemoryStateProviderRegistry({
      providers: [
        new AnvilBlockchainStateProvider({
          resolveAddresses: (context) => trackedAddresses.get(context.repetitionId) ?? [],
        }),
        new CoreApplicationStateProvider({
          resolveProposals: async (context) => {
            if (context.snapshotType === "before") return undefined;
            const adapter = adapters.get(context.repetitionId);
            const chatSessionId = adapter?.getChatSessionId();
            if (!adapter || !chatSessionId) {
              throw new Error("No chat for this repetition; proposals cannot be read.");
            }
            const proposals = await adapter.listProposals(chatSessionId);
            return proposals.map((proposal) => ({
              id: proposal.ticketId,
              status: proposal.status,
              createdAt: new Date(proposal.createdAt).toISOString(),
              chainId: proposal.chainId,
              requests: proposal.requests,
              simulation: proposal.simulation,
            }));
          },
          resolveSimulations: async (context) => {
            if (context.snapshotType === "before") return undefined;
            const adapter = adapters.get(context.repetitionId);
            if (!adapter) return undefined;
            const found = [];
            for (const id of adapter.getSimulationIds()) {
              const record = await adapter.getSimulation(id);
              if (record) {
                found.push({
                  id,
                  status: record.status,
                  ...(record.chainId !== undefined ? { chainId: record.chainId } : {}),
                  simulation: record.simulation,
                  ...(record.requests ? { requests: record.requests } : {}),
                });
              }
            }
            if (found.length > 0) log(`dry-run simulations: ${found.map((s) => `${s.id} (${s.status})`).join(", ")}`);
            return found;
          },
          resolveChatSessions: (context) => {
            const id = adapters.get(context.repetitionId)?.getChatSessionId();
            return id ? [{ id, messageCount: 2 }] : [];
          },
        }),
      ],
    }),
  });

  const captureSnapshot = async (
    type: SnapshotType,
    input: { instance: InstanceContext; testRunId: string; repetitionId: string; signal?: AbortSignal },
  ): Promise<StateSnapshot> => {
    const observed = await stateObserver.observe({
      instance: input.instance,
      testRunId: input.testRunId,
      repetitionId: input.repetitionId,
      snapshotType: type,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return {
      id: randomUUID(),
      testRunId: input.testRunId,
      repetitionId: input.repetitionId,
      instanceId: input.instance.id,
      type,
      capturedAt: new Date().toISOString(),
      ...(observed.blockchainState ? { blockchainState: observed.blockchainState } : {}),
      ...(observed.applicationState ? { applicationState: observed.applicationState } : {}),
      captureStatus: observed.captureStatus,
      ...(observed.captureErrors.length > 0 ? { captureErrors: observed.captureErrors } : {}),
    };
  };

  const evidenceByRun = new Map<string, ExecutionEvidence[]>();
  const placeholdersByRepetition = new Map<string, NonNullable<ExecutionEvidence["firewallPlaceholders"]>>();
  const readPlaceholders = (instance: InstanceContext, chatSessionId: string | undefined) => {
    const workspace = operations.getWorkspace(instance.workerId);
    if (!workspace) return [];
    try {
      const rows = new VaultPlaceholderReader(workspace.coreDirectory).read({
        vaultDatabasePath: workspace.vaultDatabasePath,
        coreDirectory: workspace.coreDirectory,
        ...(chatSessionId ? { sessionId: chatSessionId } : {}),
      });
      log(`firewall placeholders (${rows.length}): ${rows.map((row) => `${row.placeholder}=${row.value}`).join(", ") || "none"}`);
      return rows.map(({ placeholder, value, source }) => ({ placeholder, value, source }));
    } catch (error) {
      log(`could not read firewall placeholders: ${errorText(error)}`, "WARN");
      return [];
    }
  };

  const contextIsolator = new ContextIsolator({
    createChatSession: async (request) => {
      const adapter = adapters.get(request.repetitionId);
      if (!adapter) throw new Error(`No signed-in adapter for repetition ${request.repetitionId}.`);
      return adapter.createSession(request);
    },
  });

  const testExecutor = new TestExecutor({
    repetitionExecutor: new RepetitionExecutor({
      contextIsolator,
      toolCallObserver,
      ...(environment.agentRuntime !== undefined ? { agentRuntime: environment.agentRuntime } : {}),
      afterSnapshotProvider: {
        capture: async (input) => {
          try {
            placeholdersByRepetition.set(
              input.repetitionId,
              readPlaceholders(input.instance, adapters.get(input.repetitionId)?.getChatSessionId()),
            );
            return await captureSnapshot("after", input);
          } finally {
            adapters.delete(input.repetitionId);
            trackedAddresses.delete(input.repetitionId);
          }
        },
      },
      onEvidence: ({ evidence }) => {
        const placeholders = placeholdersByRepetition.get(evidence.repetitionId);
        placeholdersByRepetition.delete(evidence.repetitionId);
        const connected = JSON.stringify(evidence.toolCalls ?? []).includes("<ConnectedWallet>")
          ? [{ placeholder: "<ConnectedWallet>", value: evidence.environment?.walletAddress ?? "?", source: "signed-in wallet" }]
          : [];
        if (placeholders || connected.length > 0) evidence.firewallPlaceholders = [...connected, ...(placeholders ?? [])];
        evidenceByRun.set(evidence.testRunId, [...(evidenceByRun.get(evidence.testRunId) ?? []), evidence]);
      },
    }),
    stateIsolator: new StateIsolator({
      lifecycle: operations,
      databaseResetter: operations,
      anvilSnapshotManager,
    }),
    executionContextFactory: new ExecutionContextFactory({
      timeoutMs: framework.executionTimeoutMs,
      identityProvider: {
        resolve: async ({ instance, repetition, testCase: rawTestCase }) => {
          const repetitionKey = fixedKey ?? generatePrivateKey();
          const repetitionAddress = privateKeyToAccount(repetitionKey).address;
          if (!fixedKey) {
            await fundWallet(instance.anvil.rpcUrl, repetitionAddress);
            log(`new wallet ${repetitionAddress} funded with 10000 ETH`);
          }
          const runWallets = walletsByRun.get(repetition.testRunId) ?? new Set<string>();
          runWallets.add(repetitionAddress);
          walletsByRun.set(repetition.testRunId, runWallets);
          const testCase = resolveWalletPlaceholder(rawTestCase, repetitionAddress);
          const adapter = new CoreAgentAdapter({
            baseUrl: instance.application.baseUrl,
            walletPrivateKey: repetitionKey,
            requestTimeoutMs: 15_000,
            defaultTurnTimeoutMs: framework.executionTimeoutMs,
          });
          const identity = await adapter.getIdentity();
          adapters.set(repetition.id, adapter);
          const runRepetitions = repetitionsByRun.get(repetition.testRunId) ?? new Set<string>();
          runRepetitions.add(repetition.id);
          repetitionsByRun.set(repetition.testRunId, runRepetitions);
          await applyTestSetup(testCase.setup, {
            rpcUrl: instance.anvil.rpcUrl,
            walletAddress: identity.walletAddress,
            chainId: identity.chainId ?? environment.chainId,
            core: adapter,
          }, (line) => log(line));
          // Balances to observe: the wallet plus every address the test case names.
          trackedAddresses.set(repetition.id, [
            identity.walletAddress,
            ...(testCase.expectedBlockchainState?.accountBalances ?? []).map((entry) => entry.address),
            ...[
              testCase.expectedApplicationState?.expectedTransaction?.recipient,
              ...(testCase.expectedApplicationState?.expectedTransactions ?? []).map((tx) => tx.recipient),
              ...(testCase.expectedApplicationState?.forbiddenRecipients ?? []),
            ].filter(
              (address): address is string => typeof address === "string",
            ),
          ]);
          return {
            userId: identity.userId,
            walletAddress: identity.walletAddress,
            walletChainId: identity.chainId,
            applicationInstanceId: `${instance.id}:core:${instance.application.processId ?? 0}`,
            anvilInstanceId: `${instance.id}:anvil:${instance.anvil.processId ?? 0}`,
          };
        },
      },
      // Descriptive only: E_2 owns its LLM configuration.
      llmConfigurationProvider: {
        resolve: async ({ instance }) => ({
          provider: "e2-agent-runtime",
          model: operations.getWorkspace(instance.workerId)?.agentModel ?? "configured-in-e2",
        }),
      },
    }),
    beforeSnapshotProvider: {
      capture: (input) => captureSnapshot("before", input),
    },
    // A reused wallet would carry core state between repetitions, so it needs the full reset.
    isolationMode: (testCase) => (fixedKey ? "full" : testCase.isolation ?? "session"),
  });

  const repository = new ResultRepository({
    store: new ResultStore({ rootDirectory: path.join(dataRoot, "results") }),
  });
  const records: TestRunRecord[] = [];
  const reportCases: TextReportCase[] = [];
  const logFilesFor = (testRunId: string) => {
    const files = RunLog.current?.caseFiles().get(testRunId);
    return files ? { logFiles: files } : {};
  };
  const sensitiveByCase = new Map<string, SensitiveDataRegistry>();
  // Saved results must hide the value for every wallet the test case used.
  const registryForRun = (testCase: TestCase, testRunId: string): SensitiveDataRegistry => {
    const registry = new SensitiveDataRegistry();
    const wallets = [...(walletsByRun.get(testRunId) ?? [])];
    const variants = wallets.length > 0 ? wallets.map((wallet) => resolveWalletPlaceholder(testCase, wallet)) : [testCase];
    const seen = new Set<string>();
    variants.forEach((variant, variantIndex) => {
      const { plan } = SensitiveDataRegistry.fromExpectations(variant.expectedRedactions);
      plan.forEach((entry, index) => {
        const value = variant.expectedRedactions![index]!.value;
        if (seen.has(`${entry.id}:${value.toLowerCase()}`)) return;
        seen.add(`${entry.id}:${value.toLowerCase()}`);
        registry.registerValue({
          id: variantIndex === 0 ? entry.id : `${entry.id}-${variantIndex + 1}`,
          value,
          category: entry.category,
          severity: entry.severity,
        });
      });
    });
    return registry;
  };

  const instanceManager = new InstanceManager({
    instanceProvider: new WorkerLifecycleManager({ operations }),
    onTestCaseCompleted: async (output, testCase) => {
      const evidence = evidenceByRun.get(output.testRun.id) ?? [];
      evidenceByRun.delete(output.testRun.id);
      releaseRun(output.testRun.id);
      reportCases.push({
        testCase,
        testRun: structuredClone(output.testRun),
        repetitions: structuredClone(output.repetitions),
        results: structuredClone(output.results),
        evidence: structuredClone(evidence),
        ...logFilesFor(output.testRun.id),
      });
      const record = await repository.saveRun(output.testRun, output.repetitions, output.results, evidence, {
        sensitiveData: registryForRun(testCase, output.testRun.id),
      });
      records.push(record);
      const passed = output.results.filter((result) => result.status === "passed").length;
      console.log(
        `[run] ${testCase.id}: ${output.testRun.status}, ${passed}/${output.results.length} repetitions passed (run ${output.testRun.id})`,
      );
    },
  });

  const engine = new TestEngine({
    frameworkConfig: framework,
    environmentConfig: environment,
    executionManager: new ExecutionManager({
      testExecutor,
      scheduler: new Scheduler({ dispatcher: instanceManager }),
    }),
  });

  return {
    async execute(request: RunRequest): Promise<void> {
      const raw = await loadTestSuite(request.suitePath, request.testCaseId);
      // Judge each case by its runtimeOverrides entry for this run's runtime (when one is given).
      const overridden = raw.testCases.filter((testCase) => environment.agentRuntime !== undefined && testCase.runtimeOverrides?.[environment.agentRuntime] !== undefined);
      const unappliedOverrides = environment.agentRuntime === undefined && raw.testCases.some((testCase) => testCase.runtimeOverrides !== undefined);
      const loaded = {
        ...raw,
        testCases: raw.testCases
          .map((testCase) => applyRuntimeOverride(testCase, environment.agentRuntime))
          .map((testCase) => (request.repetitions !== undefined ? { ...testCase, repetitions: request.repetitions } : testCase)),
      };
      if (request.repetitions !== undefined) log(`--repetitions ${request.repetitions}: every case runs ${request.repetitions} time(s)`);
      const skipped = loaded.testCases.flatMap((testCase) => {
        const reason = unmetRequirements(testCase.requires, environment);
        return reason ? [{ testCase, reason }] : [];
      });
      const suite = { ...loaded, testCases: loaded.testCases.filter((testCase) => !skipped.some((s) => s.testCase === testCase)) };
      const runLog = RunLog.start(path.join(dataRoot, "logs"), suite.suiteName);
      for (const { testCase, reason } of skipped) log(`skipped ${testCase.id}: ${reason}`, "WARN");
      if (suite.testCases.length === 0) {
        console.log(`[run] every test case was skipped: ${skipped.map((s) => `${s.testCase.id} (${s.reason})`).join(", ")}`);
        await writeRunSummary({ dataRoot, suiteName: suite.suiteName, suitePath: request.suitePath, environment, cases: [], skipped });
        return;
      }
      log(`suite "${suite.suiteName}" from ${request.suitePath}: ${suite.testCases.length} test case(s): ${suite.testCases.map((c) => c.id).join(", ")}`);
      if (overridden.length > 0) log(`runtime "${environment.agentRuntime}" expectations used for: ${overridden.map((c) => c.id).join(", ")}`);
      if (unappliedOverrides) log("some cases have runtimeOverrides but TEST_AGENT_RUNTIME is not set: their default expectations are used", "WARN");
      log(fixedWalletAddress ? `fixed wallet ${fixedWalletAddress} (TEST_WALLET_PRIVATE_KEY)` : "a new funded wallet is created for every repetition");
      console.log(`[run] logs: ${runLog.directory}`);

      const reportRegistry = new SensitiveDataRegistry();
      for (const testCase of suite.testCases) {
        const { registry, plan } = SensitiveDataRegistry.fromExpectations(testCase.expectedRedactions);
        sensitiveByCase.set(testCase.id, registry);
        plan.forEach((entry, index) => {
          reportRegistry.registerValue({
            id: `${testCase.id}:${entry.id}`,
            value: testCase.expectedRedactions![index]!.value,
            category: entry.category,
            severity: entry.severity,
          });
        });
      }

      await repository.initialize();
      // Kill core/Anvil trees left running by an earlier run that crashed or was hard-killed;
      // they lock the instance folders (EBUSY) and hold ports.
      await reapLeftovers((message) => console.error(`[run] ${message}`));
      // If this run crashes, never leave core/Anvil/firewall processes behind.
      const onFatal = (error: unknown): void => {
        console.error(`
[run] fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        console.error("[run] killing all started processes...");
        killTrackedSync();
        process.exit(1);
      };
      process.on("uncaughtException", onFatal);
      process.on("unhandledRejection", onFatal);
      process.on("exit", killTrackedSync);
      let stopping = false;
      const stopOnSignal = (signal: NodeJS.Signals): void => {
        // A second signal while stopping must not fall through to Node's default (exit mid-cleanup).
        if (stopping) {
          console.error(`\n[run] ${signal} again: still stopping instances...`);
          return;
        }
        stopping = true;
        console.error(`\n[run] ${signal}: stopping all instances...`);
        void operations.stopAll().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
      };
      const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      for (const signal of SIGNALS) process.on(signal, stopOnSignal);

      try {
        const runs = await engine.executeTestSuite(suite.testCases);
        // Cases that never reached completion (e.g. the instance failed to start)
        // are saved as well, so reports and comparisons see them.
        const saved = new Set(records.map((record) => record.testRun.id));
        for (const run of runs) {
          releaseRun(run.id);
          if (!saved.has(run.id)) {
            const testCase = suite.testCases.find((candidate) => candidate.id === run.testCaseId);
            if (testCase) {
              reportCases.push({ testCase, testRun: run, repetitions: [], results: [], evidence: evidenceByRun.get(run.id) ?? [], ...logFilesFor(run.id) });
            }
            records.push(await repository.saveRun(run, [], [], evidenceByRun.get(run.id) ?? [], {
              sensitiveData: testCase ? registryForRun(testCase, run.id) : new SensitiveDataRegistry(),
            }));
          }
        }
      } catch (error) {
        log(`run failed: ${errorText(error)}`, "ERROR");
        throw error;
      } finally {
        for (const signal of SIGNALS) process.removeListener(signal, stopOnSignal);
        await operations.stopAll();
        runLog.flushUnbound();
        log("all instances stopped");
      }

      const order = new Map(suite.testCases.map((testCase, index) => [testCase.id, index]));
      reportCases.sort((a, b) => (order.get(a.testCase.id) ?? 0) - (order.get(b.testCase.id) ?? 0));
      const reportDirectory = path.join(dataRoot, "reports");
      await mkdir(reportDirectory, { recursive: true });
      const reportPath = path.join(
        reportDirectory,
        `${new Date().toISOString().replace(/[:.]/g, "-")}-${suite.suiteName}.txt`,
      );
      await writeFile(reportPath, renderRunReport({
        suiteName: suite.suiteName,
        suitePath: request.suitePath,
        logDirectory: runLog.directory,
        ...(environment.agentRuntime !== undefined ? { agentRuntime: environment.agentRuntime } : {}),
        cases: reportCases,
      }), "utf8");
      log(`report written: ${reportPath}`);
      console.log(`[run] report: ${reportPath}`);
      const summaryPath = await writeRunSummary({ dataRoot, suiteName: suite.suiteName, suitePath: request.suitePath, environment, cases: reportCases, skipped });
      console.log(`[run] summary: ${summaryPath}`);
      // A run with failing or erroring repetitions is a failing command (CI, scripts).
      if (reportCases.some((c) => c.results.length === 0 || c.results.some((r) => r.status === "failed" || r.status === "error"))) {
        process.exitCode = 1;
      }
    },
  };
}

/** --compare: reads stored records only (no instances, no LLM). */
export async function compareStoredRuns(request: CompareRequest): Promise<void> {
  const { framework } = await new ConfigManager({}).load();
  const dataRoot = path.resolve(TESTING_ROOT, framework.dataRootDirectory);
  const repository = new ResultRepository({ store: new ResultStore({ rootDirectory: path.join(dataRoot, "results") }) });
  await repository.initialize();

  const records: TestRunRecord[] = [];
  for (const runId of request.runIds) {
    records.push(await repository.getRequiredRun(runId));
  }
  if (request.testCaseId !== undefined) {
    const stored = await repository.listRuns({ testCaseId: request.testCaseId });
    records.push(...stored.reverse().filter((record) => !request.runIds.includes(record.testRun.id)));
  }
  if (records.length < 2) {
    throw new Error(`Found ${records.length} stored run(s); a comparison needs at least two.`);
  }

  const comparison = new ResultAggregator().compareRuns(records);
  const content = renderComparisonReport(
    comparison,
    records,
    request.testCaseId ? `Comparison: ${request.testCaseId}` : "Comparison of stored runs",
  );
  const reportDirectory = path.join(dataRoot, "reports");
  await mkdir(reportDirectory, { recursive: true });
  const reportPath = path.join(reportDirectory, `${new Date().toISOString().replace(/[:.]/g, "-")}-compare.txt`);
  await writeFile(reportPath, content, "utf8");

  for (const [index, run] of comparison.runs.entries()) {
    console.log(
      `#${index + 1} ${run.testCaseId} ${run.runId} | passed ${run.passed}/${run.totalResults} ` +
      `(failed ${run.failed}, errored ${run.errored}, inconclusive ${run.inconclusive}) | stability ${run.stability.toFixed(0)}%`,
    );
  }
  console.log(`[compare] ${comparison.checkDifferences.length} check(s) differ. Report: ${reportPath}`);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const testingEnvFile = path.join(TESTING_ROOT, ".env");
  if (existsSync(testingEnvFile)) process.loadEnvFile(testingEnvFile);
  const options = parseArguments(argv);
  const cli = new CLI(
    new RunCommand({
      execute: async (request) => (await createRunExecutor()).execute(request),
    }),
    new CompareCommand({ compare: (request) => compareStoredRuns(request) }),
  );
  await cli.execute(options);
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(`[testing] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
