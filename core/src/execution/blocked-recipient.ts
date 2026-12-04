import type { ExecutionTicket } from '../domain/execution-ticket.js';

/** Check stored unsigned requests against the live phonebook before asking the wallet to sign. */
export function ticketHasBlockedRecipient(ticket: ExecutionTicket, isBlocked: (userId: string, address: string) => boolean): boolean {
  return ticket.transactionRequests.some((request) => {
    if (isBlocked(ticket.userId, request.to)) return true;
    // ERC-20 transfer(address,uint256): the actual recipient is in calldata, not request.to.
    if (/^0xa9059cbb[0-9a-fA-F]{128}$/.test(request.data)) {
      return isBlocked(ticket.userId, `0x${request.data.slice(34, 74)}`);
    }
    return false;
  });
}
