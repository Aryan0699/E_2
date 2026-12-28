package com.ethereumagent.wallet.reown

import com.ethereumagent.wallet.contract.TransactionRequest
import com.ethereumagent.wallet.contract.WalletAccount
import com.ethereumagent.wallet.contract.WalletErrorCode
import com.ethereumagent.wallet.contract.WalletException
import com.ethereumagent.wallet.contract.WalletState
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ReownWalletClientTest {
    @Test
    fun `restores account and returns correlated transaction hash`() = runTest {
        val facade = FakeFacade(ACCOUNT)
        val client = ReownWalletClient(facade)
        assertEquals(WalletState.Connected(ACCOUNT), client.state.value)

        val result = async(start = CoroutineStart.UNDISPATCHED) { client.sendTransaction(REQUEST) }
        assertEquals(1, facade.requestCount)
        facade.sent(7)
        assertEquals(WalletState.AwaitingWallet(ACCOUNT, 7), client.state.value)
        facade.response(7, WalletResponse.Success("\"$HASH\""))

        assertEquals(HASH, result.await().txHash)
        assertEquals(WalletState.Connected(ACCOUNT), client.state.value)
    }

    @Test
    fun `wrong account and wrong chain send nothing`() = runTest {
        val wrongAccountFacade = FakeFacade(ACCOUNT.copy(address = TO))
        val wrongAccountClient = ReownWalletClient(wrongAccountFacade)
        val accountError = try {
            wrongAccountClient.sendTransaction(REQUEST)
            throw AssertionError("Expected wrong-account error")
        } catch (error: WalletException) { error }
        assertEquals(WalletErrorCode.WRONG_ACCOUNT, accountError.code)
        assertEquals(0, wrongAccountFacade.requestCount)

        val wrongChainFacade = FakeFacade(ACCOUNT.copy(chainId = 1L))
        val wrongChainClient = ReownWalletClient(wrongChainFacade)
        val chainError = try {
            wrongChainClient.sendTransaction(REQUEST)
            throw AssertionError("Expected wrong-chain error")
        } catch (error: WalletException) { error }
        assertEquals(WalletErrorCode.WRONG_CHAIN, chainError.code)
        assertEquals(0, wrongChainFacade.requestCount)
    }

    @Test
    fun `refresh publishes Mainnet and Sepolia selections without a session event`() = runTest {
        val mainnet = ACCOUNT.copy(chainId = 1L)
        val facade = FakeFacade(mainnet)
        val client = ReownWalletClient(facade)
        assertEquals(WalletState.Connected(mainnet), client.state.value)

        facade.account = ACCOUNT
        client.refreshAccount()
        assertEquals(WalletState.Connected(ACCOUNT), client.state.value)

        facade.account = mainnet
        client.refreshAccount()
        assertEquals(WalletState.Connected(mainnet), client.state.value)
    }

    @Test
    fun `refresh keeps approval state until the network actually changes`() = runTest {
        val facade = FakeFacade(ACCOUNT)
        val client = ReownWalletClient(facade)
        val result = async(start = CoroutineStart.UNDISPATCHED) { runCatching { client.sendTransaction(REQUEST) } }
        facade.sent(7)

        client.refreshAccount()
        assertEquals(WalletState.AwaitingWallet(ACCOUNT, 7), client.state.value)

        val mainnet = ACCOUNT.copy(chainId = 1L)
        facade.account = mainnet
        client.refreshAccount()
        assertEquals(WalletErrorCode.WRONG_CHAIN, (result.await().exceptionOrNull() as WalletException).code)
        assertEquals(mainnet, (client.state.value as WalletState.Failed).account)
    }

    @Test
    fun `only one request can be active`() = runTest {
        val facade = FakeFacade(ACCOUNT)
        val client = ReownWalletClient(facade)
        val first = async(start = CoroutineStart.UNDISPATCHED) { client.sendTransaction(REQUEST) }

        val error = try {
            client.sendTransaction(REQUEST)
            throw AssertionError("Expected request-in-flight error")
        } catch (error: WalletException) {
            error
        }
        assertEquals(WalletErrorCode.REQUEST_IN_FLIGHT, error.code)

        facade.sent(1)
        facade.response(1, WalletResponse.Success(HASH))
        first.await()
        assertEquals(1, facade.requestCount)
    }

    @Test
    fun `rejection expiry and malformed hashes are typed and sanitized`() = runTest {
        assertFailure(WalletErrorCode.USER_REJECTED) { facade, id ->
            facade.response(id, WalletResponse.Error(4001, "provider secret details"))
        }
        // MetaMask over WalletConnect: code 5000, or a generic code with a "user denied" message.
        assertFailure(WalletErrorCode.USER_REJECTED) { facade, id -> facade.response(id, WalletResponse.Error(5000, "User rejected.")) }
        assertFailure(WalletErrorCode.USER_REJECTED) { facade, id -> facade.response(id, WalletResponse.Error(-32603, "MetaMask Tx Signature: User denied transaction signature.")) }
        assertFailure(WalletErrorCode.WALLET_FAILURE) { facade, id -> facade.response(id, WalletResponse.Error(-32000, "insufficient funds for gas * price + value")) }
        assertFailure(WalletErrorCode.REQUEST_EXPIRED) { facade, id -> facade.expire(id) }
        assertFailure(WalletErrorCode.INVALID_RESPONSE) { facade, id ->
            facade.response(id, WalletResponse.Success("not-a-hash"))
        }
    }

    @Test
    fun `cancelling caller does not free the live wallet request`() = runTest {
        val facade = FakeFacade(ACCOUNT)
        val client = ReownWalletClient(facade)
        val first = async(start = CoroutineStart.UNDISPATCHED) { client.sendTransaction(REQUEST) }
        facade.sent(9)
        first.cancelAndJoin()

        val error = try {
            client.sendTransaction(REQUEST)
            throw AssertionError("Expected request-in-flight error")
        } catch (error: WalletException) {
            error
        }
        assertEquals(WalletErrorCode.REQUEST_IN_FLIGHT, error.code)

        facade.response(9, WalletResponse.Success(HASH))
        assertEquals(WalletState.Connected(ACCOUNT), client.state.value)
    }

    @Test
    fun `disconnect and close complete an active request once`() = runTest {
        val facade = FakeFacade(ACCOUNT)
        val client = ReownWalletClient(facade)
        val pending = async(start = CoroutineStart.UNDISPATCHED) { runCatching { client.sendTransaction(REQUEST) }.exceptionOrNull() }
        facade.sent(3)
        client.disconnect()

        assertEquals(WalletErrorCode.NOT_CONNECTED, (pending.await() as WalletException).code)
        assertEquals(WalletState.Disconnected, client.state.value)
        client.close()
        client.close()
    }

    private suspend fun assertFailure(
        expected: WalletErrorCode,
        finish: (FakeFacade, Long) -> Unit,
    ) {
        val facade = FakeFacade(ACCOUNT)
        val client = ReownWalletClient(facade)
        val result = kotlinx.coroutines.CoroutineScope(kotlin.coroutines.coroutineContext).async(start = CoroutineStart.UNDISPATCHED) {
            runCatching { client.sendTransaction(REQUEST) }.exceptionOrNull()
        }
        facade.sent(4)
        finish(facade, 4)
        val error = result.await() as WalletException
        assertEquals(expected, error.code)
        assertFalse(error.message.orEmpty().contains("secret"))
    }

    private class FakeFacade(var account: WalletAccount?) : ReownFacade {
        lateinit var eventListener: ReownEventListener
        var requestCount = 0
        private var onSent: ((SentWalletRequest) -> Unit)? = null

        override fun setListener(listener: ReownEventListener) {
            this.eventListener = listener
        }

        override fun currentAccount(): WalletAccount? = account

        override fun request(params: String, onSent: (SentWalletRequest) -> Unit, onError: () -> Unit) {
            requestCount++
            assertTrue(params.contains("eth").not())
            this.onSent = onSent
        }

        override fun disconnect(onSuccess: () -> Unit, onError: () -> Unit) {
            account = null
            onSuccess()
        }

        fun sent(id: Long) = onSent?.invoke(SentWalletRequest(id, ACCOUNT.chainId)) ?: error("No request")
        fun response(id: Long, result: WalletResponse) = eventListener.onResponse(id, ACCOUNT.chainId, result)
        fun expire(id: Long) = eventListener.onRequestExpired(id)
    }

    private companion object {
        const val FROM = "0x1000000000000000000000000000000000000000"
        const val TO = "0x2000000000000000000000000000000000000000"
        const val HASH = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        val ACCOUNT = WalletAccount(FROM, 11_155_111L)
        val REQUEST = TransactionRequest(1, 11_155_111L, FROM, TO, "1", "0x")
    }
}
