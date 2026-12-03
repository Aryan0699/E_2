import { afterEach, expect, test, vi } from 'vitest';
import { AutopayApiError, type AutopayStatus } from '../api';
import { pollAutopay } from '../polling';

const status: AutopayStatus = { available: true, chainId: 1, hasRpc: true, state: 'none', vault: null, hard: null, soft: null,
  ready: false, notReady: 'autopay_not_set_up', previousVaults: [], chainError: null };
afterEach(() => vi.useRealTimers());

test('an unavailable server is queried once and no results requests or polling follow', async () => {
  vi.useFakeTimers();
  const api = { status: vi.fn().mockResolvedValue({ ...status, available: false }), results: vi.fn() };
  const onUpdate = vi.fn();
  const onError = vi.fn();
  const stop = pollAutopay(api, 1, onUpdate, onError);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(api.status).toHaveBeenCalledTimes(1);
  expect(api.results).not.toHaveBeenCalled();
  expect(onUpdate).toHaveBeenCalledWith({ status: { ...status, available: false }, results: [] });
  expect(onError).not.toHaveBeenCalled();
  stop();
});

test('no vault yet still loads history and polls an available server', async () => {
  vi.useFakeTimers();
  const api = { status: vi.fn().mockResolvedValue(status), results: vi.fn().mockResolvedValue([]) };
  const stop = pollAutopay(api, 1, vi.fn(), vi.fn());
  await vi.advanceTimersByTimeAsync(8_000);
  expect(api.status).toHaveBeenCalledTimes(3);
  expect(api.results).toHaveBeenCalledTimes(3);
  stop();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(api.status).toHaveBeenCalledTimes(3);
});

test.each(['NOT_FOUND', 'HTTP_404', 'AUTOPAY_DISABLED', 'TOKEN_INVALID', 'TOKEN_EXPIRED'])('a terminal %s response does not repeat indefinitely', async (code) => {
  vi.useFakeTimers();
  const error = new AutopayApiError(code);
  const api = { status: vi.fn().mockRejectedValue(error), results: vi.fn() };
  const onError = vi.fn();
  const stop = pollAutopay(api, 1, vi.fn(), onError);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(api.status).toHaveBeenCalledTimes(1);
  expect(api.results).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  stop();
});

test('requests do not overlap and a response from an unmounted session cannot update the panel', async () => {
  vi.useFakeTimers();
  let resolve!: (value: AutopayStatus) => void;
  const api = { status: vi.fn(() => new Promise<AutopayStatus>((done) => { resolve = done; })), results: vi.fn().mockResolvedValue([]) };
  const onUpdate = vi.fn();
  const stop = pollAutopay(api, 1, onUpdate, vi.fn());
  await vi.advanceTimersByTimeAsync(20_000);
  expect(api.status).toHaveBeenCalledTimes(1);
  stop();
  resolve(status);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(onUpdate).not.toHaveBeenCalled();
  expect(api.status).toHaveBeenCalledTimes(1);
});
