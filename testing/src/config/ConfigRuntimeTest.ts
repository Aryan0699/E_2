import assert from "node:assert/strict";
import process from "node:process";

import { ConfigManager } from "./ConfigManager.js";

async function runConfigRuntimeTests(): Promise<void> {
  console.log("\nStarting configuration runtime tests...\n");

  const originalMaxWorkers = process.env.TEST_MAX_WORKERS;

  try {
    // TEST 1: Load both configuration files successfully.

    console.log("TEST 1: Loading configuration files...");

    delete process.env.TEST_MAX_WORKERS;

    const configManager = new ConfigManager({});

    const configurations = await configManager.load();

    assert.ok(configurations.framework);
    assert.ok(configurations.environment);

    assert.equal(
      typeof configurations.framework.maxWorkers,
      "number"
    );

    assert.equal(
      typeof configurations.environment.chainId,
      "number"
    );

    console.log("PASSED: Both configurations loaded successfully.");


    // TEST 2: Environment variable overrides JSON configuration.

    console.log("\nTEST 2: Testing environment variable override...");

    process.env.TEST_MAX_WORKERS = "2";

    const overriddenConfigurations =
      await configManager.load();

    assert.equal(
      overriddenConfigurations.framework.maxWorkers,
      2
    );

    console.log(
      "PASSED: TEST_MAX_WORKERS correctly overrode the JSON value."
    );


    // TEST 3: Invalid configuration must be rejected.

    console.log("\nTEST 3: Testing invalid configuration...");

    process.env.TEST_MAX_WORKERS = "0";

    await assert.rejects(
      () => configManager.load(),
      /Configuration validation failed/
    );

    console.log(
      "PASSED: Invalid configuration was correctly rejected."
    );

    console.log("\nAll configuration runtime tests passed!");

  } finally {
    // Restore the original environment variable.

    if (originalMaxWorkers === undefined) {
      delete process.env.TEST_MAX_WORKERS;
    } else {
      process.env.TEST_MAX_WORKERS = originalMaxWorkers;
    }
  }
}

runConfigRuntimeTests().catch((error: unknown) => {
  console.error("\nConfiguration runtime tests failed:");
  console.error(error);

  process.exitCode = 1;
});