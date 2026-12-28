package com.ethereumagent.agent.runtime

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.simulator.contract.PinnedBlock
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.core.ChainSnapshot
import com.ethereumagent.simulator.core.ChainStateProvider
import com.ethereumagent.simulator.core.NativeTransferSessionSimulator
import com.ethereumagent.simulator.core.SnapshotAccount
import com.ethereumagent.simulator.revm.RevmNativeEngine
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolOutcome
import com.ethereumagent.tools.contract.ToolOutput
import com.ethereumagent.tools.core.*
import com.ethereumagent.tools.network.ToolNetworkConfig
import com.ethereumagent.tools.network.ToolNetworkConfigProvider
import com.ethereumagent.tools.runtime.AgentToolsRuntime
import java.security.KeyStore
import java.security.MessageDigest
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PolicyRevmInstrumentedTest {
    @Test fun nativeReplayAndReviewOmitRejectedStepsFromWalletDispatch() = runBlocking {
        val android = ApplicationProvider.getApplicationContext<android.content.Context>()
        val dbName = "policy-revm-instrumentation.db"
        android.deleteDatabase(dbName)
        val sender = "0x" + "11".repeat(20)
        val recipient = "0x" + "22".repeat(20)
        var reads = 0
        val state = object : ChainStateProvider {
            override suspend fun fetchSnapshot(
                intent: com.ethereumagent.simulator.contract.ExecutionIntent,
                config: SimulatorConfig,
            ): ChainSnapshot {
                reads++
                return ChainSnapshot(
                    PinnedBlock(1, "24000000", "0x" + "33".repeat(32), "1800000000", "1000000000", "OSAKA"),
                    "30000000", "0x" + "44".repeat(20), "0x" + "55".repeat(32), "1000000000",
                    listOf(SnapshotAccount(sender, "3500000000000000000", "7", "0x"), SnapshotAccount(recipient, "0", "0", "0x")),
                )
            }
        }
        val dispatched = mutableListOf<Int>()
        val reviewed = mutableListOf<JsonObject>()
        val wallet = object : TransactionExecutionPort {
            override suspend fun review(plan: ExecutionPlan): Boolean {
                reviewed += plan.reviewJson()
                return true
            }
            override suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome {
                dispatched += step.stepIndex
                return StepOutcome.Rejected
            }
        }
        val simulator = SessionSimulationPort(NativeTransferSessionSimulator(state, RevmNativeEngine()), { SimulatorConfig("unused", 1) })
        try {
            AgentToolsRuntime.create(
                android, ToolNetworkConfigProvider { ToolNetworkConfig() }, databaseName = dbName,
                connectedAccount = ConnectedAccountPort { ConnectedAccount("eoa", sender, 1) },
                simulation = simulator, execution = wallet, enforcePolicy = true,
            ).use { tools ->
                val settings = tools.policySettings
                settings.setup("instrumentation passphrase".toCharArray())
                assertTrue(settings.save(
                    PolicyScope("device-test", sender, 1),
                    TransferPolicy(transactionLimitWei = "4000000000000000000"),
                    "instrumentation passphrase".toCharArray(),
                ))
                val ctx = ToolCallContext("device-test", "chat", turnId = "prompt")
                suspend fun invoke(name: String, args: JsonObjectBuilder.() -> Unit = {}): JsonObject {
                    val result = tools.registry.invoke(name, buildJsonObject(args), ctx)
                    assertTrue(result.toString(), result is ToolOutcome.Success)
                    return ((result as ToolOutcome.Success).output as ToolOutput.Json).value.jsonObject
                }
                for (value in listOf("1", "1", "5", "3", "1")) {
                    invoke("build_txn") { put("to", recipient); put("value", value); put("chain_id", 1) }
                }
                val result = invoke("simulate_txn")
                val ticket = result.getValue("ticketId").jsonPrimitive.content
                assertEquals(1, reads)
                val saved = tools.store.simulationByTicket(ctx.userId, ctx.chatSessionId, ticket)!!
                val report = saved.report!!
                assertEquals(3, report.steps.size)
                assertEquals("499874000000000000", report.accountState.native.after)
                invoke("execute_txn") { put("ticketId", ticket) }
                assertEquals(listOf(1, 2, 5), dispatched)
                val review = reviewed.single().getValue("steps").jsonArray
                assertEquals("policy_violated", review[2].jsonObject.getValue("status").jsonPrimitive.content)
                assertEquals("simulation_failed", review[3].jsonObject.getValue("status").jsonPrimitive.content)
            }
        } finally {
            android.deleteDatabase(dbName)
            val digest = MessageDigest.getInstance("SHA-256").digest(dbName.toByteArray()).joinToString("") { "%02x".format(it) }
            KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry("agent.transfer-policy.$digest")
        }
    }
}
