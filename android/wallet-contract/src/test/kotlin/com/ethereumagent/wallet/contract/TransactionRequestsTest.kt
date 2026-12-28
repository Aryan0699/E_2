package com.ethereumagent.wallet.contract

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class TransactionRequestsTest {
    @Test
    fun `strict parser and encoder preserve the desktop request boundary`() {
        val request = TransactionRequests.parse(VALID_JSON)

        assertEquals(11_155_111L, request.chainId)
        assertEquals(
            "[{\"from\":\"$FROM\",\"to\":\"$TO\",\"value\":\"0xde0b6b3a7640000\",\"data\":\"0x\",\"gas\":\"0x5208\",\"nonce\":\"0x7\",\"maxFeePerGas\":\"0x77359400\",\"maxPriorityFeePerGas\":\"0x3b9aca00\"}]",
            TransactionRequests.toEthereumParams(request),
        )
    }

    @Test
    fun `zero and values larger than long convert to minimal hex`() {
        assertEquals("0x0", TransactionRequests.toHexQuantity("0"))
        assertEquals("0x10000000000000000", TransactionRequests.toHexQuantity("18446744073709551616"))
    }

    @Test
    fun `unknown fields and explicit nulls are rejected`() {
        assertInvalid(VALID_JSON.replace("\n}", ",\n  \"extra\": true\n}"))
        assertInvalid(VALID_JSON.replace("\"nonce\": \"7\"", "\"nonce\": null"))
    }

    @Test
    fun `invalid native transfer and fee combinations are rejected`() {
        assertInvalid(VALID_JSON.replace("\"data\": \"0x\"", "\"data\": \"0x1234\""))
        assertInvalid(VALID_JSON.replace(",\n  \"maxPriorityFeePerGas\": \"1000000000\"", ""))
        assertInvalid(VALID_JSON.replace("\"maxPriorityFeePerGas\": \"1000000000\"", "\"maxPriorityFeePerGas\": \"3000000000\""))
        assertInvalid(VALID_JSON.replace("\"gas\": \"21000\"", "\"gas\": \"0\""))
        assertInvalid(VALID_JSON.replace("\"value\": \"1000000000000000000\"", "\"value\": \"01\""))
    }

    @Test
    fun `account and chain mismatch have typed errors`() {
        val request = TransactionRequests.parse(VALID_JSON)
        val wrongAccount = assertThrows(WalletException::class.java) {
            TransactionRequests.validateForAccount(request, WalletAccount(TO, request.chainId))
        }
        assertEquals(WalletErrorCode.WRONG_ACCOUNT, wrongAccount.code)

        val wrongChain = assertThrows(WalletException::class.java) {
            TransactionRequests.validateForAccount(request, WalletAccount(FROM, 1L))
        }
        assertEquals(WalletErrorCode.WRONG_CHAIN, wrongChain.code)
    }

    @Test
    fun `optional fields are omitted from wallet parameters`() {
        val request = TransactionRequests.parse(
            """{"stepIndex":1,"chainId":1,"from":"$FROM","to":"$TO","value":"1","data":"0x"}""",
        )
        val params = TransactionRequests.toEthereumParams(request)

        assertTrue(params.contains("\"value\":\"0x1\""))
        assertFalse(params.contains("gas"))
        assertFalse(params.contains("nonce"))
    }

    private fun assertInvalid(source: String) {
        val error = assertThrows(WalletException::class.java) { TransactionRequests.parse(source) }
        assertEquals(WalletErrorCode.INVALID_REQUEST, error.code)
    }

    private companion object {
        const val FROM = "0x1000000000000000000000000000000000000000"
        const val TO = "0x2000000000000000000000000000000000000000"
        const val VALID_JSON = """{
  "stepIndex": 1,
  "chainId": 11155111,
  "from": "$FROM",
  "to": "$TO",
  "value": "1000000000000000000",
  "data": "0x",
  "gas": "21000",
  "nonce": "7",
  "maxFeePerGas": "2000000000",
  "maxPriorityFeePerGas": "1000000000"
}
"""
    }
}
