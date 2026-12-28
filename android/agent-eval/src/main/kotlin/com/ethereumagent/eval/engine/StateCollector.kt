package com.ethereumagent.eval.engine

import com.ethereumagent.eval.evidence.HandoffEvidence
import com.ethereumagent.eval.evidence.ProposalEvidence
import com.ethereumagent.eval.evidence.SimulationEvidence
import com.ethereumagent.eval.evidence.StateEvidence
import com.ethereumagent.eval.evidence.StepDecisionEvidence
import com.ethereumagent.eval.evidence.StepEvidence
import com.ethereumagent.eval.evidence.TokenChangeEvidence
import com.ethereumagent.eval.evidence.TurnEvidence
import com.ethereumagent.tools.core.ExecutionPlan
import com.ethereumagent.tools.core.ExecutionPlanStep
import com.ethereumagent.tools.core.Proposal
import com.ethereumagent.tools.core.ProposalStep
import com.ethereumagent.tools.core.SimulationRecord
import com.ethereumagent.tools.core.TransactionStore
import java.math.BigInteger

/**
 * Reads what the turn left in the app's own transaction store: the prompt's proposal, every
 * simulation/ticket the turn's tools reported, and the plans captured at the review hand-off.
 */
class StateCollector(private val store: TransactionStore) {
    suspend fun collect(
        userId: String,
        sessionId: String,
        turn: TurnEvidence,
        handoffs: List<Pair<ExecutionPlan, Boolean>>,
        walletSends: Int,
        simulatorRuns: Int,
    ): StateEvidence {
        val reviewedTickets = handoffs.map { it.first.ticketId }
        val ticketIds = (turn.tools.flatMap { call -> TICKET.findAll(call.result.orEmpty()).map { it.groupValues[1] }.toList() } + reviewedTickets).distinct()
        val simulations = linkedMapOf<String, SimulationRecord>()
        for (id in ticketIds) {
            val simulation = store.simulationByTicket(userId, sessionId, id) ?: continue
            if (simulation.promptId == turn.promptId || id in reviewedTickets) simulations[simulation.simulationId] = simulation
        }
        // A failing simulation issues no ticket: the store's latest record is the only way to see it.
        store.latestSimulation(userId, sessionId)?.takeIf { it.promptId == turn.promptId }?.let { simulations.putIfAbsent(it.simulationId, it) }

        val proposals = linkedMapOf<String, Proposal>()
        for (sim in simulations.values) store.proposal(userId, sessionId, sim.proposalId)?.let { proposals[it.proposalId] = it }
        store.openProposalForPrompt(userId, sessionId, turn.promptId)?.let { proposals.putIfAbsent(it.proposalId, it) }

        return StateEvidence(
            proposals = proposals.values.filter { it.promptId == turn.promptId || simulations.values.any { s -> s.proposalId == it.proposalId } }.map(::proposal),
            simulations = simulations.values.map(::simulation),
            handoffs = handoffs.map { (plan, reverting) -> handoff(plan, reverting) },
            walletSends = walletSends,
            simulatorRuns = simulatorRuns,
        )
    }

    companion object {
        private val TICKET = Regex("\"[A-Za-z]*[tT]icketId\"\\s*:\\s*\"([^\"]+)\"")

        fun proposal(p: Proposal) = ProposalEvidence(p.proposalId, p.promptId, p.chainId, p.status, p.steps.map(::step))

        fun step(s: ProposalStep): StepEvidence {
            val decoded = Erc20.decode(s.data) ?: s.call?.let { it.signature to it.parameters }
            return StepEvidence(
                stepIndex = s.stepIndex, kind = s.kind, to = s.to.lowercase(), valueWei = s.value, data = s.data,
                function = decoded?.first, parameters = decoded?.second.orEmpty(),
                operation = s.contract?.operation?.name?.lowercase(), token = s.contract?.token, amount = s.contract?.amount,
            )
        }

        fun planStep(s: ExecutionPlanStep): StepEvidence {
            val decoded = Erc20.decode(s.data) ?: s.call?.let { it.signature to it.parameters }
            return StepEvidence(
                stepIndex = s.stepIndex, kind = when { s.contract != null -> "contract_action"; s.data == "0x" || s.data.isEmpty() -> "native_transfer"; else -> "contract_call" },
                to = s.to.lowercase(), valueWei = s.value, data = s.data, function = decoded?.first, parameters = decoded?.second.orEmpty(),
                operation = s.contract?.operation?.name?.lowercase(), token = s.contract?.token, amount = s.contract?.amount, spender = s.contract?.spender,
            )
        }

        fun simulation(r: SimulationRecord) = SimulationEvidence(
            simulationId = r.simulationId, proposalId = r.proposalId, promptId = r.promptId, chainId = r.chainId, passed = r.passed,
            failedStep = r.failedStep, reasonCode = r.reasonCode, ticketId = r.ticketId, ticketStatus = r.ticketStatus, blockNumber = r.blockNumber,
            allSucceeded = r.report?.outcome?.allSucceeded,
            nativeBefore = r.report?.accountState?.native?.before, nativeAfter = r.report?.accountState?.native?.after,
            nativeChange = r.report?.accountState?.native?.change,
            tokens = r.report?.accountState?.tokens.orEmpty().map { TokenChangeEvidence(it.token.lowercase(), it.symbol, it.decimals, it.before, it.after, it.change) },
            gasEstimated = r.report?.gas?.estimated, gasMaximum = r.report?.gas?.maximum,
            stepStatuses = r.report?.steps.orEmpty().map { "${it.index}:${it.status}${it.reasonCode?.let { c -> "($c)" } ?: ""}" },
            notices = r.report?.notices.orEmpty(),
            decisions = r.stepDecisions.map { StepDecisionEvidence(it.stepIndex, it.status, it.stage, it.reasonCode) },
            policyRevision = r.policyRevision,
        )

        fun handoff(plan: ExecutionPlan, reverting: Boolean) = HandoffEvidence(
            ticketId = plan.ticketId, chainId = plan.chainId, from = plan.from.lowercase(), steps = plan.steps.map(::planStep),
            skipped = plan.skippedSteps.map { StepDecisionEvidence(it.decision.stepIndex, it.decision.status, it.decision.stage, it.decision.reasonCode) },
            balanceBefore = plan.balanceBefore, balanceAfter = plan.balanceAfter, estimatedGasCost = plan.estimatedGasCost,
            blockNumber = plan.blockNumber, revertingSwap = reverting,
        )
    }
}

/** Decodes the transfer and allowance calls the expectations care about from raw calldata. */
object Erc20 {
    private val selectors = mapOf(
        "a9059cbb" to ("transfer(address,uint256)" to listOf("address", "uint256")),
        "095ea7b3" to ("approve(address,uint256)" to listOf("address", "uint256")),
        "23b872dd" to ("transferFrom(address,address,uint256)" to listOf("address", "address", "uint256")),
        "39509351" to ("increaseAllowance(address,uint256)" to listOf("address", "uint256")),
        "a22cb465" to ("setApprovalForAll(address,bool)" to listOf("address", "bool")),
    )

    fun decode(data: String): Pair<String, List<String>>? {
        val hex = data.removePrefix("0x").lowercase()
        if (hex.length < 8) return null
        val (signature, types) = selectors[hex.take(8)] ?: return null
        val words = hex.drop(8)
        if (words.length < types.size * 64 || !words.all { it in "0123456789abcdef" }) return null
        return signature to types.mapIndexed { i, type ->
            val word = words.substring(i * 64, i * 64 + 64)
            if (type == "address") "0x" + word.takeLast(40) else BigInteger(word, 16).toString()
        }
    }
}
