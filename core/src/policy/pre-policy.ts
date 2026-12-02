import type {
  PhoneBook,
  PolicyCheckResult,
  PolicyReason,
  PolicyRequest,
  UserConfigurables,
} from './policy.types.js';
import { checkResult, finding, isAddress, normalizeAddress, parseUint } from './policy.utils.js';

export function evaluatePrePolicy(
  request: PolicyRequest,
  user: UserConfigurables,
  phoneBook: PhoneBook,
): PolicyCheckResult {
  const ids = new Set<string>();

  if (request.tasks.length === 0) {
    return fail(finding('DENY', 'EMPTY_BATCH', 'At least one task is required.'));
  }

  for (const task of request.tasks) {
    const smartContractMode = isSmartContractTask(task.kind);

    if (ids.has(task.taskId)) {
      return fail(finding('DENY', 'DUPLICATE_TASK_ID', 'Every task must have a unique task ID.', task.taskId));
    }
    ids.add(task.taskId);

    if (
      !smartContractMode
      && user.supportedOperations.length > 0
      && !user.supportedOperations.includes(task.kind)
    ) {
      return fail(finding('DENY', 'UNSUPPORTED_OPERATION', `Operation ${task.kind} is not enabled.`, task.taskId));
    }
    if (!smartContractMode && user.allowedChains.length > 0 && !user.allowedChains.includes(task.chainId)) {
      return fail(finding('DENY', 'UNSUPPORTED_CHAIN', `Chain ${task.chainId} is not enabled.`, task.taskId));
    }
    if (!['eoa', 'simple', 'kernel'].includes(task.account.type)) {
      return fail(finding('DENY', 'UNSUPPORTED_ACCOUNT_TYPE', 'The account type is not supported.', task.taskId));
    }

    if (!isAddress(task.account.address)) {
      return fail(finding('DENY', 'INVALID_ACCOUNT_ADDRESS', 'The selected account must be a valid address.', task.taskId));
    }

    for (const recipient of [task.recipient, ...(task.additionalRecipients ?? [])]) {
      const recipientFailure = checkRecipient(task.taskId, recipient, phoneBook, smartContractMode);
      if (recipientFailure) return fail(recipientFailure);
    }

    if (smartContractMode) continue;

    for (const spending of [task, ...(task.additionalSpending ?? []), ...(task.approvals ?? [])]) {
      const transactionLimit = findTransactionLimit({ ...task, ...spending }, user);
      if (transactionLimit) {
        const amount = parseUint(spending.amount, 'task amount');
        if (amount > parseUint(transactionLimit.amount, 'maximum transaction amount')) {
          return fail(
            finding(
              'USER_APPROVAL',
              'TRANSACTION_LIMIT_EXCEEDED',
              'The transaction amount exceeds your configured per-transaction limit.',
              task.taskId,
            ),
          );
        }
      }
    }
    // Autopay enforcement is inactive until autopay requests are carried through
    // the orchestrator adapter and scoped permissions can be verified.
    // if (task.autopay) {
    //   const autopayFailure = checkAutopay(
    //     task.taskId, task.account.type, parseUint(task.amount, 'autopay amount'), user,
    //   );
    //   if (autopayFailure) return fail(autopayFailure);
    // }
  }

  return checkResult([]);
}

function isSmartContractTask(kind: PolicyRequest['tasks'][number]['kind']): boolean {
  return kind === 'contract_deploy' || kind === 'contract_setup' || kind === 'contract_call';
}

function fail(reason: PolicyReason): PolicyCheckResult {
  return checkResult([reason]);
}

function findTransactionLimit(task: PolicyRequest['tasks'][number], user: UserConfigurables) {
  const taskAsset = task.asset.kind === 'native' ? 'native' : task.asset.token?.toLowerCase();
  if (taskAsset === undefined) return undefined;
  return user.maximumTransactionAmounts.find(
    (limit) =>
      limit.chainId === task.chainId &&
      (limit.asset === 'native' ? limit.asset : limit.asset.toLowerCase()) === taskAsset,
  );
}

function checkRecipient(
  taskId: string,
  recipient: string,
  phoneBook: PhoneBook,
  smartContractMode = false,
): PolicyReason | undefined {
  if (!isAddress(recipient)) {
    // Contract deploy/setup/call tasks may carry a placeholder or not-yet-known
    // address, so an unparsable recipient is not a denial in smart-contract mode.
    if (smartContractMode) return undefined;
    return finding('DENY', 'INVALID_RECIPIENT', 'The recipient must be a valid address.', taskId);
  }
  const address = normalizeAddress(recipient);
  const blocked = phoneBook.blocked.find((entry) => normalizeAddress(entry.address) === address);
  if (blocked) {
    return finding('DENY', 'RECIPIENT_BLOCKED', `The recipient is blocked: ${blocked.reason}`, taskId);
  }
  return undefined;
}

// Autopay checks are paused until the orchestrator carries and verifies them.
// function checkAutopay(
//   taskId: string,
//   accountType: string,
//   amount: bigint,
//   user: UserConfigurables,
// ): PolicyReason | undefined {
//   if (!user.autopay.enabled) {
//     return finding('DENY', 'AUTOPAY_DISABLED', 'Autopay is disabled in your policy settings.', taskId);
//   }
//   if (accountType === 'eoa') {
//     return finding('DENY', 'EOA_AUTOPAY_UNSUPPORTED', 'Autopay requires a scoped smart-account permission.', taskId);
//   }
//   if (amount > parseUint(user.autopay.maximumTransactionAmount, 'maximum autopay amount')) {
//     return finding('USER_APPROVAL', 'AUTOPAY_LIMIT_EXCEEDED', 'The payment exceeds your configured autopay transaction limit.', taskId);
//   }
//   return undefined;
// }
