package com.ethereumagent.agent.testclient

import com.ethereumagent.agent.testclient.ui.TxStatus
import java.math.BigInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TransactionHistoryTest {
    private val eth = BigInteger.TEN.pow(18)
    private fun step(i: Int, status: TxStatus, to: String = "0x" + "$i".repeat(40), milli: Long = 10) =
        HistoryStep(i, to, eth.multiply(BigInteger.valueOf(milli)).divide(BigInteger.valueOf(1000)), status)
    private fun request(vararg steps: HistoryStep, at: Long = 1) = TransferRequest(
        "ticket-$at", "ticket-$at", "s", "p", SEPOLIA, "0x" + "a".repeat(40), at, at, steps.toList(), null, null, null, null, null,
    )

    @Test fun overallStatusNeverClaimsMoreThanHappened() {
        assertEquals(TxStatus.SENT, request(step(1, TxStatus.SENT), step(2, TxStatus.SENT)).status)
        assertEquals(TxStatus.PARTIAL, request(step(1, TxStatus.SENT), step(2, TxStatus.REJECTED), step(3, TxStatus.BLOCKED)).status)
        assertEquals(TxStatus.PARTIAL, request(step(1, TxStatus.SENT), step(2, TxStatus.UNCONFIRMED)).status)
        assertEquals(TxStatus.UNCONFIRMED, request(step(1, TxStatus.UNCONFIRMED), step(2, TxStatus.REJECTED)).status)
        assertEquals(TxStatus.AWAITING, request(step(1, TxStatus.SENT), step(2, TxStatus.AWAITING)).status)
        assertEquals(TxStatus.REJECTED, request(step(1, TxStatus.CANCELLED), step(2, TxStatus.REJECTED)).status)
        assertEquals(TxStatus.BLOCKED, request(step(1, TxStatus.BLOCKED)).status)
        assertEquals(TxStatus.CANCELLED, request(step(1, TxStatus.CANCELLED), step(2, TxStatus.CANCELLED)).status)
    }

    @Test fun onlySentStepsCountAsSent() {
        val r = request(step(1, TxStatus.SENT, milli = 20), step(2, TxStatus.REJECTED, milli = 15), step(3, TxStatus.UNCONFIRMED, milli = 5))
        assertEquals("0.02", ethText(r.sentWei))
        assertEquals("0.04", ethText(r.requestedWei))
        assertEquals("0.015", ethText(r.notExecutedWei))
        assertFalse(TxStatus.UNCONFIRMED.notExecuted)
        assertTrue(TxStatus.BLOCKED.notExecuted)
    }

    @Test fun filtersMatchAnyStep() {
        val r = request(step(1, TxStatus.SENT), step(2, TxStatus.BLOCKED))
        assertTrue(r.matches(HistoryFilter.Sent)); assertTrue(r.matches(HistoryFilter.Blocked))
        assertFalse(r.matches(HistoryFilter.Rejected)); assertFalse(r.matches(HistoryFilter.Failed))
        assertTrue(request(step(1, TxStatus.CANCELLED)).matches(HistoryFilter.Rejected))
    }

    @Test fun recipientsKeepTheirFirstAppearanceColour() {
        val a = "0x" + "a1".repeat(20); val b = "0x" + "b2".repeat(20)
        val older = request(step(1, TxStatus.SENT, b), at = 1)
        val newer = request(step(1, TxStatus.SENT, a.uppercase().replace("0X", "0x")), step(2, TxStatus.SENT, b), at = 2)
        val index = recipientIndex(listOf(newer, older))
        assertEquals(0, index[b]); assertEquals(1, index[a])
    }

    @Test fun ethFormatting() {
        assertEquals("0", ethText(BigInteger.ZERO))
        assertEquals("<0.0001", ethText(BigInteger.ONE))
        assertEquals("1.5", ethText(eth.multiply(BigInteger.valueOf(3)).divide(BigInteger.TWO)))
        assertEquals("0x4B2e…19aF", shortAddress("0x4B2e00000000000000000000000000000000019aF"))
    }

    @Test fun policyFormConvertsEthToWeiAndValidates() {
        val form = PolicyForm().apply { perTransfer = "0.05"; daily = ""; gas = "0.002"; blocked.add("0x" + "AB".repeat(20)) }
        val rules = form.rules()!!
        assertEquals("50000000000000000", rules.transactionLimitWei)
        assertNull(rules.dailyLimitWei)
        assertEquals("2000000000000000", rules.gasEstimateLimitWei)
        assertEquals(setOf("0x" + "ab".repeat(20)), rules.blockedRecipients)
        form.daily = "1,5"
        assertNull(form.rules()); assertEquals("Enter an ETH amount, e.g. 0.05", form.error(form.daily))
    }
}
