import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConfigError } from '../../../src/config/env.js';
import { testConfig } from '../../helpers.js';

test('execution settings have defaults and RPC_URL_<chainId> variables map to chains', () => {
  const config = testConfig({
    RPC_URL_31337: 'http://127.0.0.1:8545',
    RPC_URL_8453: 'https://base.example',
    RPC_URL_: 'http://ignored',
    RPC_URL_EMPTY: 'http://ignored',
  });
  assert.equal(config.execution.ticketTtlMs, 900_000);
  assert.equal(config.execution.confirmations, 1);
  assert.equal(config.execution.receiptTimeoutMs, 60_000);
  assert.deepEqual(config.execution.rpcUrls, { 31337: 'http://127.0.0.1:8545', 8453: 'https://base.example' });
});

test('an RPC_URL_<chainId> that is not an http(s) URL is a configuration error', () => {
  assert.throws(() => testConfig({ RPC_URL_1: 'not a url' }), ConfigError);
  assert.throws(() => testConfig({ RPC_URL_1: 'ws://127.0.0.1:8545' }), ConfigError);
});

test('the HTTP endpoint defaults to loopback and parses allowed origins', () => {
  const defaults = testConfig({});
  assert.deepEqual(defaults.execution.http, {
    host: '127.0.0.1', port: 8788, basePath: '', allowedOrigins: [], heartbeatMs: 15_000, maxStreamsPerUser: 10,
  });
  const custom = testConfig({
    EXECUTION_ALLOWED_ORIGINS: ' http://localhost:5173 , https://app.example ,',
    EXECUTION_HTTP_BASE_PATH: '/api/execution',
  });
  assert.deepEqual(custom.execution.http.allowedOrigins, ['http://localhost:5173', 'https://app.example']);
  assert.equal(custom.execution.http.basePath, '/api/execution');
  assert.throws(() => testConfig({ EXECUTION_HTTP_BASE_PATH: 'no-leading-slash' }), ConfigError);
});
