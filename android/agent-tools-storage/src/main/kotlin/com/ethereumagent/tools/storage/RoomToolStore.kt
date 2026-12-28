package com.ethereumagent.tools.storage

import androidx.room.withTransaction
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.core.*
import com.ethereumagent.simulator.contract.SimulationReport
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

class RoomToolStore(private val database: ToolDatabase) :
    ContractReferenceRepository, ResolutionRepository, CalculatorRepository, TransactionStore {
    private val dao get() = database.tools()

    override suspend fun addressFor(name: String) = dao.contractAddress(name.lowercase())

    suspend fun putContractReference(name: String, address: String) =
        dao.putContractReference(ContractReferenceEntity(name.lowercase(), address))

    override suspend fun find(context: ToolCallContext, placeholder: String, tag: String): StoredResolution? =
        dao.resolution(context.userId, context.chatSessionId, placeholder, tag)?.let {
            StoredResolution(it.placeholder, it.tag, it.value, it.resolvedPlaceholder, it.resolver)
        }

    override suspend fun save(context: ToolCallContext, resolution: StoredResolution) {
        dao.putResolution(ResolutionEntity(context.userId, context.chatSessionId, resolution.placeholder, resolution.tag, resolution.value, resolution.resolvedPlaceholder, resolution.resolver))
    }

    override suspend fun value(context: ToolCallContext, reference: String) =
        dao.resolvedValue(context.userId, context.chatSessionId, reference)

    override suspend fun findByValue(context: ToolCallContext, value: String): StoredResolution? =
        dao.resolutionByValue(context.userId, context.chatSessionId, value)?.let {
            StoredResolution(it.placeholder, it.tag, it.value, it.resolvedPlaceholder, it.resolver)
        }

    override suspend fun get(context: ToolCallContext, reference: String) =
        dao.calculation(context.userId, context.chatSessionId, reference)

    override suspend fun save(context: ToolCallContext, reference: String, value: String, expression: String) {
        dao.putCalculation(CalculationEntity(context.userId, context.chatSessionId, reference, value, expression, System.currentTimeMillis()))
    }

    // ---------------------------------------------------------------- transactions

    override suspend fun <T> atomically(block: suspend () -> T): T = database.withTransaction { block() }

    override suspend fun proposal(userId: String, sessionId: String, proposalId: String) =
        dao.proposal(userId, sessionId, proposalId)?.toModel()

    override suspend fun openProposalForPrompt(userId: String, sessionId: String, promptId: String) =
        dao.openProposalForPrompt(userId, sessionId, promptId, ProposalStatus.OPEN.toList())?.toModel()

    override suspend fun latestOpenProposal(userId: String, sessionId: String) =
        dao.latestOpenProposal(userId, sessionId, ProposalStatus.OPEN.toList())?.toModel()

    override suspend fun saveProposal(proposal: Proposal) = dao.putProposal(proposal.run {
        ProposalEntity(proposalId, userId, sessionId, promptId, chainId, json.encodeToString(STEPS, steps), status, createdAtMs, updatedAtMs)
    })

    override suspend fun supersedeOpenProposals(userId: String, sessionId: String, exceptProposalId: String, nowMs: Long) {
        dao.supersedeProposals(userId, sessionId, exceptProposalId, ProposalStatus.OPEN.toList(), ProposalStatus.SUPERSEDED, nowMs)
    }

    override suspend fun compareAndSetProposalStatus(proposalId: String, sessionId: String, expected: Set<String>, status: String, nowMs: Long) =
        dao.compareAndSetProposalStatus(proposalId, sessionId, expected.toList(), status, nowMs) == 1

    override suspend fun saveSimulation(record: SimulationRecord) = dao.putSimulation(record.run {
        SimulationEntity(
            simulationId, proposalId, userId, sessionId, promptId, account, chainId, blockNumber, intentHash,
            if (passed) "passed" else "failed", failedStep, reasonCode, report?.let { json.encodeToString(SimulationReport.serializer(), it) },
            ticketId, ticketStatus, ticketExpiresAtMs, createdAtMs, policyRevision, json.encodeToString(DECISIONS, stepDecisions),
            contractCheck?.let { json.encodeToString(ContractCheck.serializer(), it) },
        )
    })

    override suspend fun latestSimulation(userId: String, sessionId: String) = dao.latestSimulation(userId, sessionId)?.toModel()

    override suspend fun latestNativeSimulation(userId: String, sessionId: String) = dao.latestNativeSimulation(userId, sessionId)?.toModel()

    override suspend fun saveSwapContinuation(continuation: SwapContinuation) = dao.putSwapContinuation(
        SwapContinuationEntity(
            continuation.approvalTicketId, continuation.userId, continuation.sessionId,
            continuation.result == null && continuation.terminalReason == null,
            json.encodeToString(SwapContinuation.serializer(), continuation),
        ),
    )

    override suspend fun swapContinuation(userId: String, sessionId: String, approvalTicketId: String) =
        dao.swapContinuation(userId, sessionId, approvalTicketId)?.let { json.decodeFromString(SwapContinuation.serializer(), it.payload) }

    override suspend fun pendingSwapContinuations(userId: String) =
        dao.pendingSwapContinuations(userId).map { json.decodeFromString(SwapContinuation.serializer(), it.payload) }

    /** UI history only (not part of [TransactionStore]): the user's simulations across chats, newest first. */
    suspend fun simulations(userId: String, sinceMs: Long = 0, limit: Int = 500) = dao.simulationsSince(userId, sinceMs, limit).map { it.toModel() }

    override suspend fun simulationByTicket(userId: String, sessionId: String, ticketId: String) =
        dao.simulationByTicket(userId, sessionId, ticketId)?.toModel()

    override suspend fun supersedeActiveTickets(userId: String, sessionId: String) {
        dao.supersedeTickets(userId, sessionId, TicketStatus.ACTIVE, TicketStatus.SUPERSEDED)
    }

    override suspend fun compareAndSetTicketStatus(ticketId: String, sessionId: String, expected: String, status: String) =
        dao.compareAndSetTicketStatus(ticketId, sessionId, expected, status) == 1

    override suspend fun saveExecutionStep(step: ExecutionStepRecord) = dao.putExecutionStep(step.run {
        ExecutionStepEntity(ticketId, stepIndex, simulationId, proposalId, userId, sessionId, to, value, status, policyStatus, txHash, errorCode, updatedAtMs, nonceBefore, blockBefore, attemptedAtMs, data)
    })

    override suspend fun executionSteps(userId: String, sessionId: String, ticketId: String) = dao.executionSteps(userId, sessionId, ticketId).map { it.toModel() }

    override suspend fun unresolvedExecutionSteps(userId: String) = dao.executionStepsInStatus(userId, ExecutionStepStatus.UNRESOLVED.toList()).map { it.toModel() }

    override suspend fun recentExecutionSteps(userId: String, sinceMs: Long) = dao.executionStepsSince(userId, sinceMs).map { it.toModel() }

    override suspend fun trackedSpend(scope: PolicyScope, sinceMs: Long, untilMs: Long) =
        dao.trackedSpend(scope.userId, scope.wallet, scope.chainId, sinceMs, untilMs)

    override suspend fun proposalsInStatus(userId: String, status: String) = dao.proposalsInStatus(userId, status).map { it.toModel() }

    override suspend fun recentTickets(userId: String, sessionId: String, limit: Int) = dao.recentTickets(userId, sessionId, limit)

    private fun ExecutionStepEntity.toModel() = ExecutionStepRecord(
        ticketId, stepIndex, simulationId, proposalId, userId, sessionId, recipient, value, status, policyStatus, txHash, errorCode, updatedAtMs, nonceBefore, blockBefore, attemptedAtMs, data,
    )

    private fun ProposalEntity.toModel() = Proposal(proposalId, userId, sessionId, promptId, chainId, json.decodeFromString(STEPS, stepsJson), status, createdAtMs, updatedAtMs)

    private fun SimulationEntity.toModel() = SimulationRecord(
        simulationId, proposalId, userId, sessionId, promptId, account, chainId, blockNumber, intentHash,
        status == "passed", failedStep, reasonCode, reportJson?.let { json.decodeFromString(SimulationReport.serializer(), it) },
        ticketId, ticketStatus, ticketExpiresAtMs, createdAtMs, policyRevision, json.decodeFromString(DECISIONS, stepDecisionsJson),
        contractCheckJson?.let { json.decodeFromString(ContractCheck.serializer(), it) },
    )

    private companion object {
        val json = Json { encodeDefaults = true; ignoreUnknownKeys = true }
        val STEPS = ListSerializer(ProposalStep.serializer())
        val DECISIONS = ListSerializer(SimulationStepDecision.serializer())
    }
}
