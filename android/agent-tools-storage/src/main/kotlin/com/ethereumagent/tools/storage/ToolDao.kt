package com.ethereumagent.tools.storage

import androidx.room.*

@Dao
interface ToolDao {
    @Query("SELECT address FROM tool_contract_references WHERE name = :name") suspend fun contractAddress(name: String): String?
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun putContractReference(value: ContractReferenceEntity)

    @Query("SELECT * FROM tool_resolutions WHERE userId=:user AND sessionId=:session AND placeholder=:placeholder AND tag=:tag")
    suspend fun resolution(user: String, session: String, placeholder: String, tag: String): ResolutionEntity?
    @Query("SELECT value FROM tool_resolutions WHERE userId=:user AND sessionId=:session AND resolvedPlaceholder=:reference")
    suspend fun resolvedValue(user: String, session: String, reference: String): String?
    @Query("SELECT * FROM tool_resolutions WHERE userId=:user AND sessionId=:session AND value = :value COLLATE NOCASE LIMIT 1")
    suspend fun resolutionByValue(user: String, session: String, value: String): ResolutionEntity?
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun putResolution(value: ResolutionEntity)

    @Query("SELECT value FROM tool_calculations WHERE userId=:user AND sessionId=:session AND reference=:reference")
    suspend fun calculation(user: String, session: String, reference: String): String?
    @Insert(onConflict = OnConflictStrategy.ABORT) suspend fun putCalculation(value: CalculationEntity)

    // ---- transactions; every query is scoped to one chat (userId, sessionId)
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun putProposal(value: ProposalEntity)
    @Query("SELECT * FROM tool_proposals WHERE userId=:user AND sessionId=:session AND proposalId=:id")
    suspend fun proposal(user: String, session: String, id: String): ProposalEntity?
    @Query("SELECT * FROM tool_proposals WHERE userId=:user AND sessionId=:session AND promptId=:prompt AND status IN (:statuses) ORDER BY createdAtMs DESC, rowid DESC LIMIT 1")
    suspend fun openProposalForPrompt(user: String, session: String, prompt: String, statuses: List<String>): ProposalEntity?
    @Query("SELECT * FROM tool_proposals WHERE userId=:user AND sessionId=:session AND status IN (:statuses) ORDER BY createdAtMs DESC, rowid DESC LIMIT 1")
    suspend fun latestOpenProposal(user: String, session: String, statuses: List<String>): ProposalEntity?
    @Query("UPDATE tool_proposals SET status=:status, updatedAtMs=:now WHERE userId=:user AND sessionId=:session AND proposalId != :except AND status IN (:statuses)")
    suspend fun supersedeProposals(user: String, session: String, except: String, statuses: List<String>, status: String, now: Long): Int
    @Query("UPDATE tool_proposals SET status=:status, updatedAtMs=:now WHERE proposalId=:id AND sessionId=:session AND status IN (:expected)")
    suspend fun compareAndSetProposalStatus(id: String, session: String, expected: List<String>, status: String, now: Long): Int

    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun putSimulation(value: SimulationEntity)
    @Query("SELECT * FROM tool_simulations WHERE userId=:user AND sessionId=:session ORDER BY createdAtMs DESC, rowid DESC LIMIT 1")
    suspend fun latestSimulation(user: String, session: String): SimulationEntity?
    @Query("SELECT * FROM tool_simulations WHERE userId=:user AND sessionId=:session AND contractCheckJson IS NULL ORDER BY createdAtMs DESC, rowid DESC LIMIT 1")
    suspend fun latestNativeSimulation(user: String, session: String): SimulationEntity?
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun putSwapContinuation(value: SwapContinuationEntity)
    @Query("SELECT * FROM tool_swap_continuations WHERE approvalTicketId=:id AND userId=:user AND sessionId=:session")
    suspend fun swapContinuation(user: String, session: String, id: String): SwapContinuationEntity?
    @Query("SELECT * FROM tool_swap_continuations WHERE userId=:user AND pending=1")
    suspend fun pendingSwapContinuations(user: String): List<SwapContinuationEntity>
    /** Read-only history for the app UI: the user's simulations across chats, newest first. */
    @Query("SELECT * FROM tool_simulations WHERE userId=:user AND createdAtMs >= :since ORDER BY createdAtMs DESC, rowid DESC LIMIT :limit")
    suspend fun simulationsSince(user: String, since: Long, limit: Int): List<SimulationEntity>
    @Query("SELECT * FROM tool_simulations WHERE userId=:user AND sessionId=:session AND ticketId=:ticket")
    suspend fun simulationByTicket(user: String, session: String, ticket: String): SimulationEntity?
    @Query("UPDATE tool_simulations SET ticketStatus=:status WHERE userId=:user AND sessionId=:session AND ticketStatus=:active AND contractCheckJson IS NULL")
    suspend fun supersedeTickets(user: String, session: String, active: String, status: String): Int
    @Query("UPDATE tool_simulations SET ticketStatus=:status WHERE ticketId=:ticket AND sessionId=:session AND ticketStatus=:expected")
    suspend fun compareAndSetTicketStatus(ticket: String, session: String, expected: String, status: String): Int

    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun putExecutionStep(value: ExecutionStepEntity)
    @Query("SELECT * FROM tool_execution_steps WHERE userId=:user AND sessionId=:session AND ticketId=:ticket ORDER BY stepIndex")
    suspend fun executionSteps(user: String, session: String, ticket: String): List<ExecutionStepEntity>
    @Query("SELECT * FROM tool_execution_steps WHERE userId=:user AND status IN (:statuses) ORDER BY updatedAtMs")
    suspend fun executionStepsInStatus(user: String, statuses: List<String>): List<ExecutionStepEntity>
    @Query("SELECT * FROM tool_execution_steps WHERE userId=:user AND updatedAtMs >= :since ORDER BY updatedAtMs DESC")
    suspend fun executionStepsSince(user: String, since: Long): List<ExecutionStepEntity>
    @Query("""
        SELECT step.value FROM tool_execution_steps AS step
        JOIN tool_simulations AS simulation ON simulation.simulationId = step.simulationId
        WHERE step.userId = :user AND simulation.userId = :user
          AND simulation.chainId = :chainId AND simulation.account = :wallet COLLATE NOCASE
          AND COALESCE(step.attemptedAtMs, step.updatedAtMs) BETWEEN :since AND :until
          AND step.status IN ('sent', 'confirmed', 'pending', 'unconfirmed')
    """)
    suspend fun trackedSpend(user: String, wallet: String, chainId: Long, since: Long, until: Long): List<String>
    @Query("SELECT * FROM tool_proposals WHERE userId=:user AND status=:status")
    suspend fun proposalsInStatus(user: String, status: String): List<ProposalEntity>
    @Query("SELECT ticketId FROM tool_execution_steps WHERE userId=:user AND sessionId=:session GROUP BY ticketId ORDER BY MAX(updatedAtMs) DESC LIMIT :limit")
    suspend fun recentTickets(user: String, session: String, limit: Int): List<String>
}
