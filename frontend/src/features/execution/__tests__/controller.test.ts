import { expect, test, vi } from 'vitest';
import type { RunnerDependencies } from '../runner';
import type { TicketUpdate } from '../types';

const calls = vi.hoisted(() => ({ ids: [] as string[], release: undefined as (() => void) | undefined }));
vi.mock('../runner.js', () => ({ runTicket: async (update: TicketUpdate) => {
  calls.ids.push(update.ticket.id);
  if (update.ticket.id === 'controller-first') await new Promise<void>((resolve) => { calls.release = resolve; });
  return { outcome: 'submitted', ticket: update.ticket };
} }));
import { executionController } from '../controller';

const update = (id: string) => ({ ticket: { id, chainId: 1, account: { address: '0x1111111111111111111111111111111111111111' } }, steps: [] }) as unknown as TicketUpdate;
test('Chat and Activity share the same job and different tickets serialize per wallet', async () => {
  const deps = {} as RunnerDependencies;
  const first = executionController.run(update('controller-first'), deps);
  expect(executionController.run(update('controller-first'), deps)).toBe(first);
  const second = executionController.run(update('controller-second'), deps);
  await vi.waitFor(() => expect(calls.release).toBeTypeOf('function'));
  expect(calls.ids).toEqual(['controller-first']);
  expect(executionController.get('controller-second').busy).toBe(true);
  calls.release!();
  await Promise.all([first, second]);
  expect(calls.ids).toEqual(['controller-first', 'controller-second']);
  expect(executionController.get('controller-first').busy).toBe(false);
  expect(executionController.get('controller-second').busy).toBe(false);
});
