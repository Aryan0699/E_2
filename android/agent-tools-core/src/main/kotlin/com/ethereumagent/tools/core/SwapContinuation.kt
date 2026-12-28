package com.ethereumagent.tools.core

import kotlinx.serialization.Serializable

@Serializable
data class ContractCheck(
    val measurement: SwapMeasurement? = null,
    val blockedReason: String? = null,
    val revertReason: String? = null,
)

@Serializable
data class SwapPreparation(
    val chainId: Long,
    val ticketId: String?,
    val quote: SwapQuote,
    val check: ContractCheck,
)

@Serializable
data class SwapContinuation(
    val approvalTicketId: String,
    val userId: String,
    val sessionId: String,
    val promptId: String,
    val owner: String,
    val chainId: Long,
    val request: SwapRequest,
    val createdAtMs: Long,
    val result: SwapPreparation? = null,
    val terminalReason: String? = null,
)
