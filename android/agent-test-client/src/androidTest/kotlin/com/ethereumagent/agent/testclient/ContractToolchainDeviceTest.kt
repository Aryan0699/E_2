package com.ethereumagent.agent.testclient

import android.net.Uri
import android.webkit.WebMessage
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.ethereumagent.agent.core.AgentRoles
import com.ethereumagent.tools.storage.ToolDatabase
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(AndroidJUnit4::class)
class ContractToolchainDeviceTest {
    /** The Wizard capitalizes the contract identifier ("gold" → "Gold"); the build must still find its bytecode. */
    @Test fun lowercaseNamesProduceDeployableBuilds() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val databaseName = "contract-name-test-${System.nanoTime()}.db"
        val database = ToolDatabase.open(context, databaseName)
        try {
            val pipeline = ContractPipeline(context, ContractCompiler(context), database.contracts())
            for ((kind, name) in listOf("erc20" to "gold", "erc721" to "my art", "erc1155" to "items")) {
                val result = pipeline.start("owner", "names", buildJsonObject {
                    put("kind", kind)
                    put("options", buildJsonObject { put("name", name); if (kind != "erc1155") put("symbol", "SYM") })
                })
                assertEquals("$kind/$name: ${result.message}", "compiled", result.status)
                assertTrue("$kind/$name has no bytecode",
                    !result.data.obj("compiled")?.obj("evm")?.obj("bytecode")?.text("object").isNullOrBlank())
                assertTrue("$kind/$name was not scanned", result.data.obj("report") != null)
            }
        } finally {
            database.close()
            context.deleteDatabase(databaseName)
        }
    }

    @Test fun bundledWorkerCompilesAndNativeAnalyzerFindsKnownPragma() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val result = compile(ContractCompiler(context), "erc20", "DeviceToken") { put("symbol", "DT") }
        val findings = AderynBridge.analyze(buildJsonObject {
            put("root", "DeviceToken.sol")
            put("files", requireNotNull(result.obj("files")))
        }).items("findings")
        assertTrue(findings.filterIsInstance<JsonObject>().any { it.text("id") == "unspecific-solidity-pragma" })
    }

    @Test fun bundledCatalogCompilesProxyImplementationsAndGovernorOnDevice() = runBlocking {
        val compiler = ContractCompiler(InstrumentationRegistry.getInstrumentation().targetContext)
        val uups = compile(compiler, "erc721", "DeviceNFT") { put("symbol", "DN"); put("upgradeable", "uups") }
        assertNotNull(uups.obj("dependencies")?.obj("ERC1967Proxy"))
        val transparent = compile(compiler, "erc1155", "DeviceItems") { put("upgradeable", "transparent") }
        assertNotNull(transparent.obj("dependencies")?.obj("TransparentUpgradeableProxy"))
        val governor = compile(compiler, "governor", "DeviceGovernor")
        assertNotNull(governor.obj("dependencies")?.obj("TimelockController"))
        val report = AderynBridge.analyze(buildJsonObject {
            put("root", "DeviceGovernor.sol")
            put("files", requireNotNull(governor.obj("files")))
        })
        assertNotNull(report.toString().take(150), report["findings"])
        assertEquals("DeviceBase", compile(compiler, "custom", "DeviceBase").text("name"))
    }

    @Test fun rendererTerminationInterruptsCompileAndNextBuildSucceeds() = runBlocking {
        val terminateNext = AtomicBoolean(true)
        val terminated = AtomicBoolean(false)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val compiler = ContractCompiler(context) { appContext ->
            object : WebView(appContext) {
                override fun postWebMessage(message: WebMessage, targetOrigin: Uri) {
                    super.postWebMessage(message, targetOrigin)
                    if (terminateNext.getAndSet(false)) {
                        terminated.set(webViewRenderProcess?.terminate() == true)
                    }
                }
            }
        }
        val interrupted = runCatching { compile(compiler, "governor", "InterruptedGovernor") }.exceptionOrNull()
        assertTrue("Could not terminate the test renderer", terminated.get())
        assertTrue("Expected an interrupted compile, got $interrupted", interrupted is ContractUnavailable)
        val result = compile(compiler, "erc20", "RecoveredToken") { put("symbol", "RT") }
        assertEquals("RecoveredToken", result.text("name"))
    }

    @Test fun offlineStandardBuildPersistsAndStaysScopedToItsChat() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val databaseName = "contract-device-test-${System.nanoTime()}.db"
        val compiler = ContractCompiler(context)
        try {
            val first = ToolDatabase.open(context, databaseName)
            val id = try {
                val pipeline = ContractPipeline(context, compiler, first.contracts())
                val result = pipeline.start("owner", "original", buildJsonObject {
                    put("kind", "erc20")
                    put("options", buildJsonObject { put("name", "SavedToken"); put("symbol", "SV") })
                })
                assertEquals(result.message, "compiled", result.status)
                assertNotNull(result.source)
                result.id
            } finally {
                first.close()
            }
            val reopened = ToolDatabase.open(context, databaseName)
            try {
                val pipeline = ContractPipeline(context, compiler, reopened.contracts())
                assertEquals(id, pipeline.latest("owner", "original")?.id)
                assertNull(pipeline.latest("owner", "other-chat"))
                assertNull(pipeline.latest("other-user", "original"))
                assertEquals("compiled", pipeline.resume("owner", "original", id).status)
            } finally {
                reopened.close()
            }
        } finally {
            context.deleteDatabase(databaseName)
        }
    }

    @Test fun standardBuildAppearsInTheLiveAndSavedChatTrace() = runBlocking {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as AgentChatApplication
        withContext(Dispatchers.Main) {
            val chat = app.chat
            val previous = chat.sessionId
            chat.newChat()
            val testSession = chat.sessionId
            try {
                chat.startStandard("erc20", buildJsonObject { put("name", "TraceToken"); put("symbol", "TR") })
                val completed = withTimeout(75_000) {
                    var answer = chat.messages.lastOrNull { it.role == AgentRoles.ASSISTANT }
                    while (answer == null) {
                        delay(50)
                        answer = chat.messages.lastOrNull { it.role == AgentRoles.ASSISTANT }
                    }
                    answer
                }
                assertEquals("Compiled TraceToken.", completed.content)
                chat.refreshContract(testSession)
                val card = chat.contractBuilds[testSession].orEmpty().single()
                assertEquals("The build is shown under the turn that made it", completed.promptId, card.turnId)
                assertNotNull(card.source)
                chat.refresh()
                assertTrue("A contract chat is listed in history as a contract chat", testSession in chat.contractSessions)
                chat.openChat(testSession)
                chat.toggleTrace(completed.promptId)
                val saved = traceLines(chat.traces[completed.promptId].orEmpty())
                assertTrue(saved.any { it.title == "contract.wizard_compile ✓" && it.detail.endsWith("ms") })
                assertTrue(saved.any { it.title == "contract.aderyn ✓" })
                assertTrue(saved.all { "TraceToken" !in it.detail })
                assertEquals(chat.liveTrace[testSession], saved)
            } finally {
                if (chat.busy[testSession] == true) {
                    chat.stop(testSession)
                    withTimeout(10_000) { while (chat.busy[testSession] == true) delay(50) }
                }
                chat.deleteChat(testSession)
                chat.openChat(previous)
            }
        }
    }

    private suspend fun compile(
        compiler: ContractCompiler,
        kind: String,
        name: String,
        options: JsonObjectBuilder.() -> Unit = {},
    ): JsonObject {
        val result = compiler.compile(buildJsonObject {
            put("kind", kind)
            put("options", buildJsonObject { put("name", name); options() })
        })
        assertNotNull(result.text("error") ?: result.toString().take(150), result.obj("compiled"))
        return result
    }
}
