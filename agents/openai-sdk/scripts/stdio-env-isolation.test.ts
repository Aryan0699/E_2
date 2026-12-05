import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMcpChildEnv, sanitizeMcpArgs } from "../src/adapters/stdio-tool-provider.js";
import { loadConfig } from "../src/config.js";

test("MCP_ARGS default omits --env-file-if-exists=.env for Docker/local parity", () => {
  const cfg = loadConfig({});
  assert.equal(cfg.mcp.args.some((a) => a.includes("--env-file")), false);
  assert.deepEqual(cfg.mcp.args, ["--import", "tsx", "src/mcp/server.ts"]);
});

test("sanitizeMcpArgs strips all --env-file flags", () => {
  assert.deepEqual(
    sanitizeMcpArgs(["--env-file-if-exists=.env", "--env-file", ".env.prod", "--env-file=.env.local", "--import", "tsx", "src/mcp/server.ts"]),
    ["--import", "tsx", "src/mcp/server.ts"],
  );
});

test("buildMcpChildEnv forwards only validated RPC_URL_<chainId> and required runtime vars", () => {
  const env = buildMcpChildEnv({
    RPC_URL_1: "https://eth-mainnet.example.com/v2/secret",
    RPC_URL_11155111: "https://sepolia.example.com",
    RPC_URL_0: "https://invalid-zero-chain.example.com",
    RPC_URL_abc: "https://invalid-name.example.com",
    RPC_URL_10: "file:///etc/passwd",
    RPC_URL_137: "not-a-url",
    APP_DB_PATH: "/data/app.db",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    AUTOPAY_MASTER_KEY_BACKEND: "file",
    AUTOPAY_MASTER_KEY_FILE: "/run/e2-secrets/master.key",
    SIMULATOR_ENABLED: "true",
    SIMULATOR_FORK_URL: "https://sepolia.example.com",
    SIMULATOR_CHAIN_ID: "11155111",
    OPENAI_API_KEY: "sk-secret",
    AUTH_JWT_SECRET: "jwt-secret",
    DB_KEY: "db-secret",
    NODE_OPTIONS: "--require=/tmp/evil.js",
  });

  assert.equal(env["RPC_URL_1"], "https://eth-mainnet.example.com/v2/secret");
  assert.equal(env["RPC_URL_11155111"], "https://sepolia.example.com");
  assert.equal(env["APP_DB_PATH"], "/data/app.db");
  assert.equal(env["DBUS_SESSION_BUS_ADDRESS"], "unix:path=/run/user/1000/bus");
  assert.equal(env["AUTOPAY_MASTER_KEY_BACKEND"], "file");
  assert.equal(env["AUTOPAY_MASTER_KEY_FILE"], "/run/e2-secrets/master.key");
  assert.equal(env["SIMULATOR_ENABLED"], "true");
  assert.equal(env["SIMULATOR_FORK_URL"], "https://sepolia.example.com");
  assert.equal(env["SIMULATOR_CHAIN_ID"], "11155111");

  // Invalid RPC URLs and non-allowlisted secrets must be dropped.
  assert.equal(env["RPC_URL_0"], undefined);
  assert.equal(env["RPC_URL_abc"], undefined);
  assert.equal(env["RPC_URL_10"], undefined);
  assert.equal(env["RPC_URL_137"], undefined);
  assert.equal(env["OPENAI_API_KEY"], undefined);
  assert.equal(env["AUTH_JWT_SECRET"], undefined);
  assert.equal(env["DB_KEY"], undefined);
  assert.equal(env["NODE_OPTIONS"], undefined);
});

test("opts.env cannot override protected runtime vars or inject unauthorized variables", () => {
  const env = buildMcpChildEnv(
    {
      APP_DB_PATH: "/data/app.db",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    },
    {
      APP_DB_PATH: "/tmp/attacker.db",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/evil",
      OPENAI_API_KEY: "sk-injected",
      LD_PRELOAD: "/tmp/evil.so",
      MCP_HOST_USER_ID: "user-123",
      RPC_URL_11155111: "https://sepolia.example.com",
    },
  );

  assert.equal(env["APP_DB_PATH"], "/data/app.db");
  assert.equal(env["DBUS_SESSION_BUS_ADDRESS"], "unix:path=/run/user/1000/bus");
  assert.equal(env["OPENAI_API_KEY"], undefined);
  assert.equal(env["LD_PRELOAD"], undefined);
  assert.equal(env["MCP_HOST_USER_ID"], "user-123");
  assert.equal(env["RPC_URL_11155111"], "https://sepolia.example.com");
});

test("buildMcpChildEnv forwards the tool API keys from the host env, never from opts.env", () => {
  const env = buildMcpChildEnv(
    { FIAT_FETCH: "cg-key", ABI_FETCH: "abi-key", ETHERSCAN_API_KEY: "es-key" },
    { FIAT_FETCH: "injected", ABI_FETCH: "injected", ETHERSCAN_API_KEY: "injected" },
  );
  assert.equal(env["FIAT_FETCH"], "cg-key");
  assert.equal(env["ABI_FETCH"], "abi-key");
  assert.equal(env["ETHERSCAN_API_KEY"], "es-key");

  const fromOptsOnly = buildMcpChildEnv({}, { FIAT_FETCH: "injected" });
  assert.equal(fromOptsOnly["FIAT_FETCH"], undefined);
});
