package com.ethereumagent.simulator.revm

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.NativeTransferStep
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.core.NativeTransferSessionSimulator
import com.ethereumagent.simulator.rpc.RpcChainStateProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Opt in with -e liveSepolia true. All chain calls are read-only. */
@RunWith(AndroidJUnit4::class)
class SepoliaSwapForkTest {
    @Test fun simulatesEthToUsdcThenApprovalAndUsdcToWethOnTheSameFork() = runBlocking {
        val arguments = InstrumentationRegistry.getArguments()
        assumeTrue(arguments.getString("liveSepolia") == "true")
        val endpoint = arguments.getString("swapRpc") ?: "https://gateway.tenderly.co/public/sepolia"
        val owner = arguments.getString("swapSender") ?: findFundedEoa(endpoint)
        val eth = "100000000000000"
        val usdc = "10000"
        val incoming = exactInput(WETH, USDC, 500, owner, eth)
        val approval = "095ea7b3" + address(ROUTER) + number(usdc)
        val outgoing = exactInput(USDC, WETH, 500, owner, usdc)
        val intent = ExecutionIntent(
            "1", "sepolia-swap-fork", SEPOLIA, ExecutionAccount("eoa", owner),
            listOf(
                NativeTransferStep("contract_call", ROUTER, eth, multiCall(listOf(incoming, "12210e8a")), "1000000"),
                NativeTransferStep("contract_call", USDC, "0", "0x$approval", "1000000"),
                NativeTransferStep("contract_call", ROUTER, "0", "0x$outgoing", "1000000"),
            ),
        )
        val simulator = NativeTransferSessionSimulator(RpcChainStateProvider(), RevmNativeEngine())
        simulator.openSession(intent, SimulatorConfig(endpoint, SEPOLIA)).use { session ->
            for (step in 1..3) {
                val report = session.runStep(step)
                val facts = report.steps.last()
                assertEquals("Fork step $step failed: ${facts.reasonCode} ${facts.output}", "success", facts.status)
                val asset = if (step == 3) WETH else USDC
                assertTrue("Expected token log for step $step", facts.logs.any { it.address.equals(asset, true) })
                assertEquals(session.pinnedBlock.hash, report.chain.blockHash)
            }
        }
    }

    private suspend fun findFundedEoa(endpoint: String): String = withContext(Dispatchers.IO) {
        val client = OkHttpClient()
        fun rpc(method: String, vararg arguments: JsonElement): JsonElement {
            val body = buildJsonObject {
                put("jsonrpc", "2.0"); put("id", 1); put("method", method); put("params", JsonArray(arguments.toList()))
            }
            val request = Request.Builder().url(endpoint).post(body.toString().toRequestBody("application/json".toMediaType())).build()
            return client.newCall(request).execute().use { response ->
                check(response.isSuccessful)
                Json.parseToJsonElement(response.body!!.string()).jsonObject.getValue("result")
            }
        }
        val head = rpc("eth_blockNumber").jsonPrimitive.content.drop(2).toLong(16)
        for (offset in 0..3) {
            val block = rpc("eth_getBlockByNumber", JsonPrimitive("0x" + (head - offset).toString(16)), JsonPrimitive(true))
            val transactions = block.jsonObject.getValue("transactions").jsonArray
            val senders = transactions.mapNotNull { it.jsonObject["from"]?.jsonPrimitive?.contentOrNull }.distinct().take(8)
            for (sender in senders) {
                val latest = JsonPrimitive("latest")
                val address = JsonPrimitive(sender)
                val balance = rpc("eth_getBalance", address, latest).jsonPrimitive.content.drop(2).toBigInteger(16)
                if (balance >= "10000000000000000".toBigInteger() &&
                    rpc("eth_getCode", address, latest).jsonPrimitive.content == "0x"
                ) return@withContext sender
            }
        }
        error("No funded Sepolia EOA was found in the latest blocks.")
    }

    private fun exactInput(input: String, output: String, fee: Int, owner: String, amount: String): String =
        "04e45aaf" + address(input) + address(output) + number(fee.toString()) + address(owner) + number(amount) + number("1") + number("0")

    private fun multiCall(calls: List<String>): String {
        var offset = calls.size * 32
        val offsets = StringBuilder()
        val data = StringBuilder()
        for (call in calls) {
            offsets.append(number(offset.toString()))
            val padded = call.padEnd((call.length + 63) / 64 * 64, '0')
            data.append(number((call.length / 2).toString())).append(padded)
            offset += 32 + padded.length / 2
        }
        return "0xac9650d8" + number("32") + number(calls.size.toString()) + offsets + data
    }

    private fun address(value: String) = value.removePrefix("0x").padStart(64, '0')
    private fun number(value: String) = value.toBigInteger().toString(16).padStart(64, '0')

    private companion object {
        const val SEPOLIA = 11_155_111L
        const val USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238"
        const val WETH = "0xfff9976782d46cc05630d1f6ebab18b2324d6b14"
        const val ROUTER = "0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e"
    }
}
