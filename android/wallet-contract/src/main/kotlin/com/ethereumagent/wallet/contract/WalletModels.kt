package com.ethereumagent.wallet.contract

import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable

@Serializable
data class TransactionRequest(
    val stepIndex: Int,
    val chainId: Long,
    val from: String,
    val to: String,
    val value: String,
    val data: String,
    val gas: String? = null,
    val nonce: String? = null,
    val maxFeePerGas: String? = null,
    val maxPriorityFeePerGas: String? = null,
    @kotlinx.serialization.Transient val deployment: Boolean = false,
)

data class WalletAccount(
    val address: String,
    val chainId: Long,
)

data class WalletSubmission(
    val requestId: Long?,
    val txHash: String,
)

sealed interface WalletState {
    data object ConfigurationMissing : WalletState
    data object Initializing : WalletState
    data object Disconnected : WalletState
    data object Connecting : WalletState
    data class Connected(val account: WalletAccount) : WalletState
    data class AwaitingWallet(
        val account: WalletAccount,
        val requestId: Long? = null,
    ) : WalletState
    data class Failed(
        val code: WalletErrorCode,
        val message: String,
        val account: WalletAccount? = null,
    ) : WalletState
}

enum class WalletErrorCode {
    INVALID_REQUEST,
    NOT_CONNECTED,
    WRONG_ACCOUNT,
    WRONG_CHAIN,
    REQUEST_IN_FLIGHT,
    USER_REJECTED,
    REQUEST_EXPIRED,
    WALLET_FAILURE,
    INVALID_RESPONSE,
    INTERNAL_ERROR,
}

class WalletException(
    val code: WalletErrorCode,
    override val message: String,
    cause: Throwable? = null,
    /** The wallet's own JSON-RPC error code, when the wallet answered with an error. */
    val walletCode: Int? = null,
    /** Why the wallet said no, classified from its answer. The provider's text itself is never kept. */
    val walletReason: WalletErrorReason? = null,
) : Exception(message, cause)

/** A privacy-safe classification of a wallet's error answer (its raw text can contain addresses and amounts). */
enum class WalletErrorReason {
    USER_REJECTED, INSUFFICIENT_FUNDS, NONCE, GAS, UNSUPPORTED, OTHER;

    companion object {
        /** EIP-1193 4001 and WalletConnect 5000–5002 are user rejections; so are "user rejected/denied/cancelled" messages. */
        private val REJECTION_CODES = setOf(4001, 5000, 5001, 5002)
        private val REJECTION_TEXT = Regex("(?i)user\\s*(rejected|denied|declined|cancel)|rejected\\s+by\\s+(the\\s+)?user|(request|transaction)\\s+(was\\s+)?(rejected|denied|cancell?ed)|denied transaction")

        fun classify(code: Int, message: String?): WalletErrorReason {
            val text = message.orEmpty().lowercase()
            return when {
                code in REJECTION_CODES || REJECTION_TEXT.containsMatchIn(text) -> USER_REJECTED
                "insufficient" in text -> INSUFFICIENT_FUNDS
                "nonce" in text -> NONCE
                "gas" in text || "fee" in text -> GAS
                code == -32601 || code == 4200 || "not supported" in text || "unsupported" in text -> UNSUPPORTED
                else -> OTHER
            }
        }
    }
}

interface WalletConnector : AutoCloseable {
    val state: StateFlow<WalletState>

    suspend fun sendTransaction(request: TransactionRequest): WalletSubmission

    suspend fun disconnect()

    override fun close()
}
