package com.ethereumagent.tools.storage

import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.simulator.contract.*
import com.ethereumagent.tools.core.*
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RoomTransactionStoreTest {
    private fun proposal(id: String, session: String, prompt: String, at: Long) =
        Proposal(id, "u", session, prompt, 11155111, listOf(ProposalStep(1, "native_transfer", "0x2000000000000000000000000000000000000000", "1")), ProposalStatus.DRAFT, at, at)

    private fun report() = SimulationReport(
        simulationId = "sim", requestId = "r", intentHash = "0x00", chain = SimulatedChain(11155111, "100", "1"),
        account = SimulatedAccount("eoa", "0x1000000000000000000000000000000000000000"), outcome = SimulationOutcome(true),
        steps = listOf(StepReport(1, status = "success", gasUsed = "21000", estimatedGasCost = "21", maxGasCost = "42")),
        gas = GasSummary("21", "42"), accountState = AccountStateReport(BalanceChange("100", "78", "-22")),
        notices = emptyList(), checks = SimulationChecks(true, true), durationMs = 1,
    )

    private fun simulation(id: String, session: String, ticket: String, at: Long) = SimulationRecord(
        id, "p-$session", "u", session, "prompt", "0x1000000000000000000000000000000000000000", 11155111, "100", "0x00",
        true, null, null, report(), ticket, TicketStatus.ACTIVE, at + 60_000, at,
    )

    @Test fun proposalsAndTicketsAreScopedPerChatAndClaimedOnce() = runTest {
        val db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext(), ToolDatabase::class.java).build()
        try {
            val store = RoomToolStore(db)
            store.saveProposal(proposal("p-a", "chat-a", "prompt-1", 1))
            store.saveProposal(proposal("p-b", "chat-b", "prompt-1", 2))
            store.supersedeOpenProposals("u", "chat-b", "p-b", 3) // must not touch chat-a
            assertEquals("p-a", store.latestOpenProposal("u", "chat-a")?.proposalId)
            assertEquals("p-b", store.latestOpenProposal("u", "chat-b")?.proposalId)
            assertEquals(1, store.openProposalForPrompt("u", "chat-a", "prompt-1")!!.steps.size)

            store.saveSimulation(simulation("s-a", "chat-a", "ticket-a", 10))
            store.saveSimulation(simulation("s-b", "chat-b", "ticket-b", 11))
            assertNull(store.simulationByTicket("u", "chat-a", "ticket-b"))
            assertEquals("-22", store.simulationByTicket("u", "chat-a", "ticket-a")!!.report!!.accountState.native.change)

            store.supersedeActiveTickets("u", "chat-b")
            assertEquals(TicketStatus.ACTIVE, store.simulationByTicket("u", "chat-a", "ticket-a")!!.ticketStatus)
            assertFalse(store.compareAndSetTicketStatus("ticket-a", "chat-b", TicketStatus.ACTIVE, TicketStatus.CONSUMED))
            assertTrue(store.compareAndSetTicketStatus("ticket-a", "chat-a", TicketStatus.ACTIVE, TicketStatus.CONSUMED))
            assertFalse(store.compareAndSetTicketStatus("ticket-a", "chat-a", TicketStatus.ACTIVE, TicketStatus.CONSUMED))

            store.atomically {
                store.saveExecutionStep(ExecutionStepRecord("ticket-a", 1, "s-a", "p-a", "u", "chat-a", "0x2000000000000000000000000000000000000000", "1", ExecutionStepStatus.SENT, txHash = "0x" + "ab".repeat(32), updatedAtMs = 20))
            }
            assertEquals(POLICY_NOT_CHECKED, store.executionSteps("u", "chat-a", "ticket-a").single().policyStatus)
            assertTrue(store.executionSteps("u", "chat-b", "ticket-a").isEmpty())
        } finally { db.close() }
    }
}
