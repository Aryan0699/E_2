import { formatUnits } from 'viem';

import { CopyButton } from '../../components/common/UI';
import { reasonText } from './labels.js';
import { compactAmount, describeRequest, shortAddress, tokenInfo } from './transaction.js';
import { FINAL_STATUSES, type SimulatedTransfer, type StepRecord, type Ticket } from './types.js';

const simulationLabels: Readonly<Record<string, string>> = {
  success: 'Simulated',
  reverted: 'Simulated revert',
  rejected: 'Simulation rejected',
  not_run: 'Not simulated',
};

export function TransactionSteps({ ticket, records, waitingForWalletStep }: {
  readonly ticket: Ticket;
  readonly records: readonly StepRecord[];
  readonly waitingForWalletStep?: number | undefined;
}) {
  const simulation = ticket.simulation;
  const terminal = FINAL_STATUSES.has(ticket.status);
  return (
    <div className="card">
      <h2>Transaction steps</h2>
      <ol className="steps">
        {ticket.transactionRequests.map((request) => {
          const record = records.find((step) => step.stepIndex === request.stepIndex);
          const simulated = simulation?.steps.find((step) => step.step === request.stepIndex);
          const original = simulation?.originalOutcomes?.find((step) => step.executableStep === request.stepIndex);
          const description = describeRequest(request, simulation);
          const isTokenTransfer = description.kind === 'token_transfer' || description.kind === 'token_transfer_from';
          const isApproval = description.kind === 'token_approval';
          const genericCall = description.kind === 'contract_call' ||
            (description.kind === 'native_transfer' && simulated?.kind === 'contract_call');
          const asset = 'token' in description ? description.symbol ?? shortAddress(description.token) : '';
          const requestedAmount = compactAmount(description.amount);
          const movements = simulated?.status === 'success' ? simulated.transfers ?? [] : [];
          const grouped: { movement: SimulatedTransfer; count: number }[] = [];
          for (const movement of movements) {
            const previous = grouped.at(-1);
            if (previous && movementToken(previous.movement) === movementToken(movement) &&
                previous.movement.from === movement.from && previous.movement.to === movement.to &&
                previous.movement.value === movement.value) {
              previous.count += 1;
            } else {
              grouped.push({ movement, count: 1 });
            }
          }
          const failedSimulation = simulated?.status === 'rejected' || simulated?.status === 'reverted' || simulated?.status === 'not_run';
          const showMovements = movements.length > 0 && (
            genericCall || movements.length > 1 ||
            !matchesRequest(movements[0]!, request, description)
          );
          return (
            <li key={request.stepIndex} value={request.stepIndex}>
              <details className="transaction-step">
                <summary className="step-title">
                  {genericCall
                    ? <>Contract call · <code>{shortAddress(request.to)}</code>
                      {request.value !== '0' && <> · {requestedAmount}</>}</>
                    : description.kind === 'native_transfer'
                      ? <>Send {requestedAmount} to <code>{shortAddress(description.to)}</code></>
                      : null}
                  {isTokenTransfer && <>
                    {description.kind === 'token_transfer_from' ? 'Transfer' : 'Send'} {requestedAmount} {asset}
                    {description.kind === 'token_transfer_from' && <> from <code>{shortAddress(description.from)}</code></>}
                    {' '}to <code>{shortAddress(description.to)}</code>
                  </>}
                  {isApproval && <>Set {asset} allowance to {description.unlimited ? 'unlimited' : requestedAmount} for <code>{shortAddress(description.spender)}</code></>}
                  {description.kind === 'contract_deploy' && <>Deploy a new contract at <code title={description.creates}>{shortAddress(description.creates)}</code>{description.amount !== '0 ETH' && <> with {requestedAmount}</>}</>}
                  {description.kind === 'weth_deposit' && <>Wrap {requestedAmount} into WETH</>}
                  {description.kind === 'weth_withdraw' && <>Unwrap {requestedAmount} into ETH</>}
                  {description.kind === 'token_swap' && <>Swap {requestedAmount} {description.inputSymbol ?? shortAddress(description.tokenIn)} for at least {compactAmount(description.minimumOutput)} {description.outputSymbol ?? shortAddress(description.tokenOut)}</>}
                  {simulated && <small className={`simulation-status ${failedSimulation ? 'warn' : 'muted'}`}>
                    {simulationLabels[simulated.status] ?? simulated.status}
                  </small>}
                  {original && original.step !== request.stepIndex && <small className="muted"> · Original step {original.step}</small>}
                </summary>
                {isApproval && <p className={description.unlimited ? 'warn' : 'muted'}>
                  {/^0(?: units)?$/.test(description.amount) ? 'This revokes the spending permission after confirmation. Network gas is still charged.' : description.unlimited ? 'This grants the spender an unlimited token allowance.' : 'This sets a spending permission.'}
                </p>}
                {!!request.dependsOn?.length && <p className="muted">Waits for confirmation of step {request.dependsOn.join(', ')}. If a prerequisite is rejected or fails, this step is skipped.</p>}
                {description.kind === 'token_swap' && <p className="muted">Minimum output is fixed by the reviewed quote and enforced on-chain. Recipient: <code>{shortAddress(description.recipient)}</code>.</p>}
                {showMovements && (
                  <div className="transfer-evidence">
                    <strong>Asset movements reported by logs</strong>
                    <ul>
                      {grouped.map(({ movement, count }, index) => {
                        const token = movementToken(movement);
                        const metadata = token ? tokenInfo(simulation, token) : undefined;
                        const amount = token
                          ? metadata?.decimals == null ? `${movement.value} base units` : formatUnits(BigInt(movement.value), metadata.decimals)
                          : formatUnits(BigInt(movement.value), 18);
                        const asset = token ? metadata?.symbol ?? shortAddress(token) : 'ETH';
                        return (
                          <li key={index}>
                            <strong>{compactAmount(amount)} {asset} {count > 1 && <small>×{count}</small>}
                              <small className="muted"> ({token ? 'ERC-20' : 'native'})</small>
                            </strong>
                            <span><small>From</small><code>{shortAddress(movement.from)}</code></span>
                            <span><small>To · {movement.to.toLowerCase() === ticket.account.address.toLowerCase() ? 'signing wallet' : 'external recipient'}</small>
                              <code>{shortAddress(movement.to)}</code>
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
                <details className="muted step-technical">
                  <summary>Technical details</summary>
                  <dl className="grid step-details">
                    <dt>{genericCall || description.kind !== 'native_transfer' ? 'Contract destination' : 'Destination'}</dt>
                    <dd><code className="wrap">{request.to}</code> <CopyButton value={request.to} label="Copy destination address" /></dd>
                    {isTokenTransfer && <><dt>Token recipient</dt><dd><code className="wrap">{description.to}</code> <CopyButton value={description.to} label="Copy token recipient address" /></dd></>}
                    {description.kind === 'token_transfer_from' && <><dt>Token owner</dt><dd><code className="wrap">{description.from}</code> <CopyButton value={description.from} label="Copy token owner address" /></dd></>}
                    {isApproval && <><dt>Spender</dt><dd><code className="wrap">{description.spender}</code> <CopyButton value={description.spender} label="Copy spender address" /></dd></>}
                    {(requestedAmount !== description.amount || (isApproval && description.unlimited)) &&
                      <><dt>{isApproval ? 'Exact allowance' : 'Exact amount'}</dt><dd>{description.amount}{asset && ` ${asset}`}</dd></>}
                    {request.data !== '0x' && <><dt>Calldata</dt><dd><code className="wrap">{request.data}</code> <CopyButton value={request.data} label="Copy calldata" /></dd></>}
                    {simulated && <><dt>Simulated gas used</dt><dd>{simulated.gasUsed}</dd></>}
                    {record?.blockNumber != null && <><dt>Mined block</dt><dd>{record.blockNumber}</dd></>}
                    {record?.txHash && <><dt>Transaction hash</dt><dd><code className="wrap">{record.txHash}</code></dd></>}
                    {grouped.map(({ movement, count }, index) => (
                      <div className="movement-details" key={index}>
                        <dt>Movement {index + 1}{count > 1 && ` ×${count}`}</dt>
                        <dd>From <code className="wrap">{movement.from}</code> <CopyButton value={movement.from} label="Copy movement sender address" />
                          {' '}to <code className="wrap">{movement.to}</code> <CopyButton value={movement.to} label="Copy movement recipient address" />.
                          {' '}{movement.value} {movementToken(movement) ? <>base units of <code className="wrap">{movementToken(movement)}</code> <CopyButton value={movementToken(movement)!} label="Copy token contract address" /></> : 'wei'}.
                        </dd>
                      </div>
                    ))}
                  </dl>
                </details>
              </details>
              {failedSimulation && simulated.reasonCode && <p className="warn step-status">{reasonText(simulated.reasonCode)}</p>}
              <StepState record={record} done={record?.status === 'confirmed'} terminal={terminal}
                waitingForWallet={waitingForWalletStep === request.stepIndex} />
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function movementToken(movement: SimulatedTransfer): string | undefined {
  // Previously stored summaries used the system emitter as the token address.
  if ('token' in movement && movement.token.toLowerCase() !== '0xfffffffffffffffffffffffffffffffffffffffe') return movement.token;
}

function matchesRequest(
  movement: SimulatedTransfer,
  request: Ticket['transactionRequests'][number],
  description: ReturnType<typeof describeRequest>,
): boolean {
  const token = movementToken(movement);
  if (description.kind === 'weth_deposit') return token === undefined && movement.value === request.value
    && movement.from.toLowerCase() === request.from.toLowerCase() && movement.to.toLowerCase() === request.to.toLowerCase();
  if (description.kind === 'weth_withdraw') return token === undefined && BigInt(movement.value) === BigInt(`0x${request.data.slice(-64)}`)
    && movement.from.toLowerCase() === request.to.toLowerCase() && movement.to.toLowerCase() === request.from.toLowerCase();
  if (!('to' in description)) return false;
  const sender = description.kind === 'token_transfer_from' ? description.from : request.from;
  if (movement.from.toLowerCase() !== sender.toLowerCase() || movement.to.toLowerCase() !== description.to.toLowerCase()) return false;
  if (description.kind === 'native_transfer') return token === undefined && movement.value === request.value;
  return (description.kind === 'token_transfer' || description.kind === 'token_transfer_from') && token?.toLowerCase() === description.token.toLowerCase()
    && BigInt(movement.value) === BigInt(`0x${request.data.slice(-64)}`);
}

function StepState({ record, done, waitingForWallet, terminal }: {
  readonly record: StepRecord | undefined;
  readonly done: boolean;
  readonly waitingForWallet: boolean;
  readonly terminal: boolean;
}) {
  if (!record) return <div className="muted step-status">{done ? 'Confirmed' : terminal ? 'Not sent' : 'Not sent yet'}</div>;
  const label = {
    prepared: 'Not sent yet',
    skipped: 'Skipped — not sent',
    failed: 'Failed',
    claiming: terminal ? 'Not sent' : 'Preparing wallet request',
    signing: terminal ? 'Broadcast unconfirmed' : waitingForWallet ? 'Waiting for wallet confirmation…' : 'Broadcast status uncertain — check your wallet activity',
    submitted: 'Sent, waiting for the chain…',
    confirmed: 'Confirmed on chain',
    reverted: 'Reverted on chain',
    mismatch: 'The wallet sent something different',
  }[record.status];
  return (
    <div className={`step-status ${record.status === 'confirmed' ? 'ok' : record.status === 'submitted' ? 'muted' : 'warn'}`}>
      {label} {record.txHash ? <code>{shortAddress(record.txHash)}</code> : null}
      {record.reasonCode && (record.status === 'reverted' || record.status === 'mismatch') && record.reasonCode !== 'tx_reverted'
        && <> · {reasonText(record.reasonCode)}</>}
    </div>
  );
}
