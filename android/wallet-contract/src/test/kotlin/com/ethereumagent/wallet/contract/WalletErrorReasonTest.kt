package com.ethereumagent.wallet.contract

import org.junit.Assert.assertEquals
import org.junit.Test

class WalletErrorReasonTest {
    @Test fun classifiesWalletAnswers() {
        assertEquals(WalletErrorReason.USER_REJECTED, WalletErrorReason.classify(4001, null))
        assertEquals(WalletErrorReason.USER_REJECTED, WalletErrorReason.classify(5000, "User rejected."))
        assertEquals(WalletErrorReason.USER_REJECTED, WalletErrorReason.classify(-32603, "MetaMask Tx Signature: User denied transaction signature."))
        assertEquals(WalletErrorReason.USER_REJECTED, WalletErrorReason.classify(-32000, "Request rejected by user"))
        assertEquals(WalletErrorReason.INSUFFICIENT_FUNDS, WalletErrorReason.classify(-32000, "insufficient funds for gas * price + value"))
        assertEquals(WalletErrorReason.NONCE, WalletErrorReason.classify(-32000, "nonce too low"))
        assertEquals(WalletErrorReason.UNSUPPORTED, WalletErrorReason.classify(-32601, "method not found"))
        assertEquals(WalletErrorReason.OTHER, WalletErrorReason.classify(-32603, "Internal JSON-RPC error."))
    }
}
