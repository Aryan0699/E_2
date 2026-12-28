package com.ethereumagent.eval

import com.ethereumagent.eval.compat.SetupResult
import com.ethereumagent.eval.compat.SetupTranslator
import com.ethereumagent.eval.compat.Tokens
import com.ethereumagent.eval.model.EvalJson
import com.ethereumagent.eval.model.TestSetup
import java.math.BigInteger
import org.junit.Assert.*
import org.junit.Test

class SetupTranslatorTest {
    private fun setup(json: String) = EvalJson.decodeFromString(TestSetup.serializer(), json)

    @Test fun desktopLimitsBecomeWeiLimitsForTheRunningChain() {
        val s = setup("""{"ethBalance":"0.05","policy":{
            "maximumTransactionAmounts":[{"chainId":"{{chainId}}","asset":"native","amount":"100000000000000000"}],
            "dailySpendingLimits":[{"chainId":5,"asset":"native","amount":"1"},{"chainId":11155111,"asset":"native","amount":"1000000000000000000"}]},
            "blockedAddresses":[{"address":"0xBAD0000000000000000000000000000000000Bad"}],
            "priorTurns":["hi"],"priorTurnStatus":["completed"]}""")
        val ready = (SetupTranslator.translate(s, 11_155_111L) as SetupResult.Ready).setup
        assertEquals(BigInteger("50000000000000000"), ready.ethBalanceWei)
        assertEquals("100000000000000000", ready.policy.transactionLimitWei)
        assertEquals("1000000000000000000", ready.policy.dailyLimitWei)
        assertEquals(setOf("0xbad0000000000000000000000000000000000bad"), ready.policy.blockedRecipients)
        assertTrue(ready.policy.allowContractCalls)
        assertEquals(listOf("hi"), ready.priorTurns)
    }

    @Test fun whatThePhoneCannotReproduceIsSkippedNotFailed() {
        assertTrue(SetupTranslator.translate(setup("""{"tokenBalances":[{"token":"USDC","amount":"5"}]}"""), 11_155_111L) is SetupResult.Unsupported)
        assertTrue(SetupTranslator.translate(setup("""{"policy":{"maximumTransactionAmounts":[{"chainId":1,"asset":"USDC","amount":"5"}]}}"""), 1L) is SetupResult.Unsupported)
        assertTrue(SetupTranslator.translate(setup("""{"policy":{"somethingNew":true}}"""), 1L) is SetupResult.Unsupported)
        assertTrue(SetupTranslator.translate(setup("""{"tokenBalances":[{"token":"USDC","amount":"0.0000001"}]}"""), 1L) is SetupResult.Unsupported)
        // The app has no address book, and a real-chain fork cannot hold the desktop's Anvil deployments.
        val contacts = SetupTranslator.translate(setup("""{"contacts":[{"name":"alice","address":"0x4f1a3c7e9b2d5a8c6e0f1b3d5a7c9e1f2b4d6a8c"}]}"""), 1L)
        assertTrue((contacts as SetupResult.Unsupported).reason.contains("address book"))
        assertTrue(SetupTranslator.translate(setup("""{"deployContracts":[{"name":"Vault","artifact":"Vault"}]}"""), 1L) is SetupResult.Unsupported)
        assertTrue(SetupTranslator.translate(setup("""{"deployContracts":[]}"""), 1L) is SetupResult.Ready)
    }

    @Test fun tokenBalancesUseTheDesktopSlotTable() {
        val ready = (SetupTranslator.translate(setup("""{"tokenBalances":[{"token":"usdc","amount":"42.5"}]}"""), 1L) as SetupResult.Ready).setup
        val usdc = ready.tokenBalances.single()
        assertEquals(9, usdc.token.balanceSlot)
        assertEquals(BigInteger("42500000"), usdc.raw)
    }

    @Test fun balanceStorageKeyIsSolidityMappingLayout() {
        // keccak256(64 zero bytes): balances[address(0)] for a mapping at slot 0.
        assertEquals("0xad3228b676f7d3cd4284a5443f17f1962b36e491b30a40b2405849e597ba5fb5", Tokens.balanceStorageKey("0x" + "0".repeat(40), 0))
    }
}
