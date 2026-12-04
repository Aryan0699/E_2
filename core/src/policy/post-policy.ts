import type {
  PolicyCheckResult,
  PolicyReason,
  PolicyRequest,
  SimulationReport,
  UserConfigurables,
} from './policy.types.js';
import { checkResult, finding, parseUint } from './policy.utils.js';

export function evaluatePostPolicy(
  _request: PolicyRequest,
  simulation: SimulationReport,
  user: UserConfigurables,
): PolicyCheckResult {
  const gasFailure = checkGas(simulation, user);
  if (gasFailure) return checkResult([gasFailure]);

  return checkResult([]);
}

function checkGas(simulation: SimulationReport, user: UserConfigurables): PolicyReason | undefined {
  const limit = user.maximumGasCosts.find((candidate) => candidate.chainId === simulation.chain.chainId);
  if (!limit) return undefined;
  try {
    const reportedMaximum = parseUint(simulation.gas.maximum, 'maximum gas cost');
    if (reportedMaximum > parseUint(limit.amount, 'configured maximum gas cost')) {
      return finding(
        'USER_APPROVAL',
        'GAS_LIMIT_EXCEEDED',
        'The simulated maximum gas cost exceeds your configured limit.',
      );
    }
  } catch {
    return finding('DENY', 'INVALID_GAS_REPORT', 'The simulation contains an invalid gas value.');
  }
  return undefined;
}
