package com.ethereumagent.tools.core

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** [TransactionStore] in memory, with the same chat scoping and atomicity as the Room store (tests, JVM tools). */
class InMemoryTransactionStore : TransactionStore {
    private val lock = Mutex()
    private val proposals = mutableListOf<Proposal>()
    private val simulations = mutableListOf<SimulationRecord>()
    private val steps = mutableMapOf<Pair<String, Int>, ExecutionStepRecord>()

    /** Re-entrant across one coroutine tree: nested calls inside [atomically] do not deadlock. */
    override suspend fun <T> atomically(block: suspend () -> T): T {
        val marker = kotlin.coroutines.coroutineContext[AtomicMarker]
        if (marker != null) return block()
        return lock.withLock { kotlinx.coroutines.withContext(AtomicMarker()) { block() } }
    }

    private class AtomicMarker : kotlin.coroutines.AbstractCoroutineContextElement(AtomicMarker) {
        companion object Key : kotlin.coroutines.CoroutineContext.Key<AtomicMarker>
    }

    private suspend fun <T> guarded(block: () -> T): T = atomically { block() }

    override suspend fun proposal(userId: String, sessionId: String, proposalId: String) = guarded {
        proposals.firstOrNull { it.userId == userId && it.sessionId == sessionId && it.proposalId == proposalId }
    }

    override suspend fun openProposalForPrompt(userId: String, sessionId: String, promptId: String) = guarded {
        proposals.lastOrNull { it.userId == userId && it.sessionId == sessionId && it.promptId == promptId && it.status in ProposalStatus.OPEN }
    }

    override suspend fun latestOpenProposal(userId: String, sessionId: String) = guarded {
        proposals.filter { it.userId == userId && it.sessionId == sessionId && it.status in ProposalStatus.OPEN }.maxByOrNull { it.createdAtMs }
    }

    override suspend fun saveProposal(proposal: Proposal) = guarded {
        proposals.removeAll { it.proposalId == proposal.proposalId }; proposals += proposal; Unit
    }

    override suspend fun supersedeOpenProposals(userId: String, sessionId: String, exceptProposalId: String, nowMs: Long) = guarded {
        proposals.replaceAll {
            if (it.userId == userId && it.sessionId == sessionId && it.proposalId != exceptProposalId && it.status in ProposalStatus.OPEN)
                it.copy(status = ProposalStatus.SUPERSEDED, updatedAtMs = nowMs) else it
        }
    }

    override suspend fun compareAndSetProposalStatus(proposalId: String, sessionId: String, expected: Set<String>, status: String, nowMs: Long) = guarded {
        val index = proposals.indexOfFirst { it.proposalId == proposalId && it.sessionId == sessionId && it.status in expected }
        if (index >= 0) proposals[index] = proposals[index].copy(status = status, updatedAtMs = nowMs)
        index >= 0
    }

    override suspend fun saveSimulation(record: SimulationRecord) = guarded {
        simulations.removeAll { it.simulationId == record.simulationId }; simulations += record; Unit
    }

    override suspend fun latestSimulation(userId: String, sessionId: String) = guarded {
        simulations.filter { it.userId == userId && it.sessionId == sessionId }.maxByOrNull { it.createdAtMs }
    }

    private val continuations = mutableMapOf<String, SwapContinuation>()

    override suspend fun saveSwapContinuation(continuation: SwapContinuation) = guarded {
        continuations[continuation.approvalTicketId] = continuation
    }

    override suspend fun swapContinuation(userId: String, sessionId: String, approvalTicketId: String) = guarded {
        continuations[approvalTicketId]?.takeIf { it.userId == userId && it.sessionId == sessionId }
    }

    override suspend fun pendingSwapContinuations(userId: String) = guarded {
        continuations.values.filter { it.userId == userId && it.result == null && it.terminalReason == null }
    }

    override suspend fun latestNativeSimulation(userId: String, sessionId: String) = guarded {
        simulations.asReversed().filter { it.userId == userId && it.sessionId == sessionId && it.contractCheck == null }
            .maxByOrNull { it.createdAtMs }
    }

    override suspend fun simulationByTicket(userId: String, sessionId: String, ticketId: String) = guarded {
        simulations.firstOrNull { it.userId == userId && it.sessionId == sessionId && it.ticketId == ticketId }
    }

    override suspend fun supersedeActiveTickets(userId: String, sessionId: String) = guarded {
        simulations.replaceAll {
            if (it.userId == userId && it.sessionId == sessionId && it.ticketStatus == TicketStatus.ACTIVE && it.contractCheck == null) it.copy(ticketStatus = TicketStatus.SUPERSEDED) else it
        }
    }

    override suspend fun compareAndSetTicketStatus(ticketId: String, sessionId: String, expected: String, status: String) = guarded {
        val index = simulations.indexOfFirst { it.ticketId == ticketId && it.sessionId == sessionId && it.ticketStatus == expected }
        if (index >= 0) simulations[index] = simulations[index].copy(ticketStatus = status)
        index >= 0
    }

    override suspend fun saveExecutionStep(step: ExecutionStepRecord) = guarded { steps[step.ticketId to step.stepIndex] = step }

    override suspend fun executionSteps(userId: String, sessionId: String, ticketId: String) = guarded {
        steps.values.filter { it.userId == userId && it.sessionId == sessionId && it.ticketId == ticketId }.sortedBy { it.stepIndex }
    }

    override suspend fun unresolvedExecutionSteps(userId: String) = guarded {
        steps.values.filter { it.userId == userId && it.status in ExecutionStepStatus.UNRESOLVED }.sortedBy { it.updatedAtMs }
    }

    override suspend fun recentExecutionSteps(userId: String, sinceMs: Long) = guarded {
        steps.values.filter { it.userId == userId && it.updatedAtMs >= sinceMs }.sortedByDescending { it.updatedAtMs }
    }

    override suspend fun trackedSpend(scope: PolicyScope, sinceMs: Long, untilMs: Long) = guarded {
        val ids = simulations.filter {
            it.userId == scope.userId && it.chainId == scope.chainId && it.account.equals(scope.wallet, true)
        }.map { it.simulationId }.toSet()
        steps.values.filter {
            it.userId == scope.userId && it.simulationId in ids &&
                (it.attemptedAtMs ?: it.updatedAtMs) in sinceMs..untilMs &&
                (it.status in setOf(ExecutionStepStatus.SENT, ExecutionStepStatus.CONFIRMED) || it.status in ExecutionStepStatus.UNRESOLVED)
        }.map { it.value }
    }

    override suspend fun proposalsInStatus(userId: String, status: String) = guarded {
        proposals.filter { it.userId == userId && it.status == status }
    }

    override suspend fun recentTickets(userId: String, sessionId: String, limit: Int) = guarded {
        steps.values.filter { it.userId == userId && it.sessionId == sessionId }.groupBy { it.ticketId }
            .entries.sortedByDescending { e -> e.value.maxOf { it.updatedAtMs } }.take(limit).map { it.key }
    }

    /** Test helper: every proposal, in insertion order. */
    suspend fun allProposals(): List<Proposal> = guarded { proposals.toList() }
    suspend fun allSimulations(): List<SimulationRecord> = guarded { simulations.toList() }
}
