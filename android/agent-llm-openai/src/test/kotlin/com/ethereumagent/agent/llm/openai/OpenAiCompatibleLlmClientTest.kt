package com.ethereumagent.agent.llm.openai

import com.ethereumagent.agent.core.*
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class OpenAiCompatibleLlmClientTest {
    private val server = MockWebServer().apply { start() }
    private val client = OpenAiCompatibleLlmClient { LlmConfig(server.url("/v1/").toString(), "sk-test", "test-model", temperature = 0.0) }

    @After fun stop() = server.shutdown()

    @Test fun sendsMessagesAndToolsAndParsesToolCalls() = runTest {
        server.enqueue(MockResponse().setBody("""
            {"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,
              "tool_calls":[{"id":"call_1","type":"function","function":{"name":"resolve","arguments":"{\"placeholder\":\"<Placeholder_address_1>\",\"tag\":\"public_address\"}"}}]}}]}
        """.trimIndent()))
        val messages = listOf(
            LlmMessage(AgentRoles.SYSTEM, "sys"),
            LlmMessage(AgentRoles.USER, "send to <Placeholder_address_1>"),
            LlmMessage(AgentRoles.ASSISTANT, null, listOf(LlmToolCall("c0", "fiat_fetch", "{}"))),
            LlmMessage(AgentRoles.TOOL, "{\"ok\":true}", toolCallId = "c0", name = "fiat_fetch"),
        )
        val tools = listOf(LlmToolSpec("resolve", "Resolve", buildJsonObject { put("type", "object") }))
        val response = client.complete(messages, tools)

        assertEquals("tool_calls", response.finishReason)
        assertEquals(listOf(LlmToolCall("call_1", "resolve", "{\"placeholder\":\"<Placeholder_address_1>\",\"tag\":\"public_address\"}")), response.message.toolCalls)

        val recorded = server.takeRequest()
        assertEquals("/v1/chat/completions", recorded.path)
        assertEquals("Bearer sk-test", recorded.getHeader("Authorization"))
        val body = Json.parseToJsonElement(recorded.body.readUtf8()).jsonObject
        assertEquals("test-model", body["model"]!!.jsonPrimitive.content)
        assertFalse("reasoning_effort" in body)
        assertEquals("auto", body["tool_choice"]!!.jsonPrimitive.content)
        assertEquals("resolve", body["tools"]!!.jsonArray[0].jsonObject["function"]!!.jsonObject["name"]!!.jsonPrimitive.content)
        val sent = body["messages"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf("system", "user", "assistant", "tool"), sent.map { it["role"]!!.jsonPrimitive.content })
        assertEquals(JsonNull, sent[2]["content"])
        assertEquals("c0", sent[2]["tool_calls"]!!.jsonArray[0].jsonObject["id"]!!.jsonPrimitive.content)
        assertEquals("c0", sent[3]["tool_call_id"]!!.jsonPrimitive.content)
    }

    @Test fun retriesOnceWhenProviderRequiresReasoningDisabledForTools() = runTest {
        val rejection = """{"error":{"message":"To use function tools, use /v1/responses or set reasoning_effort to 'none'.","param":"reasoning_effort"}}"""
        repeat(2) { server.enqueue(MockResponse().setResponseCode(400).setBody(rejection)) }
        val tools = listOf(LlmToolSpec("resolve", "Resolve", buildJsonObject { put("type", "object") }))

        val error = runCatching { client.complete(listOf(LlmMessage(AgentRoles.USER, "hi")), tools) }.exceptionOrNull() as LlmException

        assertEquals(400, error.httpCode)
        assertFalse(error.retryable)
        assertEquals(2, server.requestCount)
        val first = Json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        val second = Json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        assertFalse("reasoning_effort" in first)
        assertEquals(JsonObject(first + ("reasoning_effort" to JsonPrimitive("none"))), second)
    }

    @Test fun parsesAPlainAnswerAndOmitsEmptyTools() = runTest {
        server.enqueue(MockResponse().setBody("""{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"Hello"}}]}"""))
        val response = client.complete(listOf(LlmMessage(AgentRoles.USER, "hi")), emptyList())
        assertEquals("Hello", response.message.content)
        assertTrue(response.message.toolCalls.isEmpty())
        val body = Json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        assertFalse("tools" in body); assertFalse("tool_choice" in body)
    }

    @Test fun httpErrorsMapToRetryability() = runTest {
        server.enqueue(MockResponse().setResponseCode(429).setBody("""{"error":{"message":"rate limited"}}"""))
        val limited = runCatching { client.complete(listOf(LlmMessage(AgentRoles.USER, "hi")), emptyList()) }.exceptionOrNull() as LlmException
        assertEquals(429, limited.httpCode); assertTrue(limited.retryable)
        assertTrue(limited.message!!.contains("rate limited"))

        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":{"message":"tool call validation failed: parameters for tool build_txn did not match schema","code":"tool_use_failed"}}"""))
        val malformed = runCatching { client.complete(listOf(LlmMessage(AgentRoles.USER, "hi")), emptyList()) }.exceptionOrNull() as LlmException
        assertEquals(400, malformed.httpCode); assertTrue(malformed.retryable)

        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":{"message":"invalid model"}}"""))
        val badRequest = runCatching { client.complete(listOf(LlmMessage(AgentRoles.USER, "hi")), emptyList()) }.exceptionOrNull() as LlmException
        assertFalse(badRequest.retryable)

        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":{"message":"bad key"}}"""))
        val auth = runCatching { client.complete(listOf(LlmMessage(AgentRoles.USER, "hi")), emptyList()) }.exceptionOrNull() as LlmException
        assertEquals(401, auth.httpCode); assertFalse(auth.retryable)
    }

    @Test fun rateLimitWaitIsTakenFromTheProvider() = runTest {
        server.enqueue(MockResponse().setResponseCode(429).setBody("""{"error":{"message":"Rate limit reached ... Please try again in 6.53s. Need more tokens?"}}"""))
        val error = runCatching { client.complete(listOf(LlmMessage(AgentRoles.USER, "hi")), emptyList()) }.exceptionOrNull() as LlmException
        assertEquals(6530L, error.retryAfterMs)
        assertEquals(2000L, OpenAiCompatibleLlmClient.retryAfterMs("2", null))
        assertEquals(62500L, OpenAiCompatibleLlmClient.retryAfterMs(null, "try again in 1m2.5s"))
        assertEquals(750L, OpenAiCompatibleLlmClient.retryAfterMs(null, "Please try again in 750ms"))
        assertNull(OpenAiCompatibleLlmClient.retryAfterMs(null, "bad key"))
    }

    @Test fun missingKeyFailsWithoutARequest() = runTest {
        val unconfigured = OpenAiCompatibleLlmClient { LlmConfig(server.url("/v1").toString(), "", "m") }
        assertTrue(runCatching { unconfigured.complete(emptyList(), emptyList()) }.exceptionOrNull() is LlmException)
        assertEquals(0, server.requestCount)
    }

    @Test fun configNeverPrintsTheKey() {
        assertFalse(LlmConfig(apiKey = "sk-secret", model = "m").toString().contains("sk-secret"))
    }
}
