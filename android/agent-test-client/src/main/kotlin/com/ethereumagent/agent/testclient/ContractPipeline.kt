package com.ethereumagent.agent.testclient

import android.content.Context
import com.ethereumagent.tools.core.ReferenceFormat
import com.ethereumagent.tools.storage.ContractDao
import com.ethereumagent.tools.storage.ContractJobEntity
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*

internal fun JsonObject.text(key: String): String? = (get(key) as? JsonPrimitive)?.contentOrNull
internal fun JsonObject.obj(key: String): JsonObject? = get(key) as? JsonObject
internal fun JsonObject.items(key: String): List<JsonElement> = (get(key) as? JsonArray).orEmpty()

internal data class ContractJob(val id: String, val data: JsonObject) {
    val status get() = data.text("status").orEmpty()
    val name get() = data.text("name").orEmpty()
    val kind get() = data.text("kind").orEmpty()
    val source get() = data.text("source")
    val message get() = data.text("message")
    /** The chat turn that produced this build, so the chat can show it under that turn. */
    val turnId get() = data.text("turnId")
    val findings get() = data.obj("report")?.items("findings").orEmpty().mapNotNull { it as? JsonObject }

    fun with(vararg values: Pair<String, JsonElement?>) = copy(data = buildJsonObject {
        data.forEach { (key, value) -> put(key, value) }
        values.forEach { (key, value) -> put(key, value ?: JsonNull) }
    })

    fun status(status: String, message: String? = null) =
        with("status" to JsonPrimitive(status), "message" to message?.let(::JsonPrimitive))
}

/**
 * Builds OpenZeppelin Wizard contracts from the catalog form, fully on device: the bundled Wizard and solc compile the
 * source, and the native analyzer scans it. No model is involved.
 */
internal class ContractPipeline(
    context: Context,
    private val compiler: ContractCompiler,
    private val store: ContractDao,
    private val reveal: suspend (String, String) -> String? = { _, _ -> null },
) {
    private val assets = context.applicationContext.assets
    private fun manifest(name: String): JsonObject =
        assets.open("contract-toolchain/$name.json").bufferedReader().use { Json.parseToJsonElement(it.readText()).jsonObject }

    val catalog: JsonObject by lazy { manifest("catalog") }

    suspend fun latest(user: String, session: String): ContractJob? = store.latest(user, session)?.job()

    /** Every build saved in this chat, oldest first. */
    /** Chats that hold at least one contract build; they open in the Smart contracts tab. */
    suspend fun sessions(user: String): Set<String> = store.sessions(user).toSet()

    suspend fun jobs(user: String, session: String): List<ContractJob> = store.all(user, session).map { it.job() }

    suspend fun start(user: String, session: String, input: JsonObject, trace: ContractTrace = ContractTrace.None): ContractJob {
        val job = ContractJob(UUID.randomUUID().toString(), input).status("generating")
        save(user, session, job)
        return run(user, session, job.id, trace)
    }

    suspend fun resume(user: String, session: String, id: String, trace: ContractTrace = ContractTrace.None): ContractJob {
        trace.note(ContractStage.RESUME, "Reading the saved checkpoint")
        return run(user, session, id, trace)
    }

    private suspend fun run(user: String, session: String, id: String, trace: ContractTrace): ContractJob {
        var job = store.find(user, session, id)?.job() ?: throw ContractUnavailable("Build not found in this chat.")
        if (job.status in setOf("compiled", "needs_clarification", "needs_fix")) return job
        suspend fun checkpoint(value: ContractJob) {
            job = value
            save(user, session, value)
        }

        return try {
            checkpoint(job.status("generating"))
            val kind = job.kind
            val raw = job.data.obj("options").orEmpty().filterValues { it != JsonNull }
            val unresolved = mutableListOf<String>()
            val options = JsonObject(raw.mapValues { (field, value) ->
                val token = (value as? JsonPrimitive)?.contentOrNull?.let(::contractPlaceholder)
                val actual = if (token == null) value else reveal(session, token)?.let { revealed ->
                    if (catalog.obj(kind)?.obj("fields")?.text(field) == "number") {
                        revealed.toDoubleOrNull()?.let(::JsonPrimitive) ?: JsonPrimitive(revealed)
                    } else JsonPrimitive(revealed)
                }
                when {
                    actual == null -> { unresolved += field; value }
                    field == "name" -> solidityName(actual)
                    else -> actual
                }
            })
            val questions = if (unresolved.isNotEmpty()) {
                unresolved.map { "What value should I use for $it? Its placeholder could not be resolved locally." }
            } else standardQuestions(kind, options, job.data.text("useDefaults") == "true")
            if (questions.isNotEmpty()) {
                trace.note(ContractStage.CATALOG, "Waiting for Standard options")
                checkpoint(job.clarify(questions))
            } else {
                trace.note(ContractStage.CATALOG, "Standard options validated")
                checkpoint(compile(job.with("options" to options), buildJsonObject { put("kind", kind); put("options", options) }, trace))
            }
            job
        } catch (error: TimeoutCancellationException) {
            job.status("interrupted", "The contract operation timed out. Resume to try again.").also { save(user, session, it) }
        } catch (error: CancellationException) {
            withContext(NonCancellable) { save(user, session, job.status("interrupted", "Resume to continue this build.")) }
            throw error
        } catch (error: ContractUnavailable) {
            val status = if (error.message.orEmpty().startsWith("Compilation was interrupted")) "interrupted" else "needs_fix"
            job.status(status, error.message).also { save(user, session, it) }
        } catch (_: Exception) {
            job.status("interrupted", "The build could not complete. Resume the build to try again.").also { save(user, session, it) }
        }
    }

    internal fun standardQuestions(kind: String, options: JsonObject, useDefaults: Boolean): List<String> {
        val entry = catalog.obj(kind) ?: return listOf("Which standard contract do you want?")
        val fields = requireNotNull(entry.obj("fields"))
        val required = entry.items("required").map { it.jsonPrimitive.content }.filter {
            !useDefaults || it in setOf("name", "symbol", "proxyType")
        }
        return buildList {
            for ((name, shape) in fields) {
                val value = options[name] as? JsonPrimitive
                val missing = value == null || value is JsonNull || value.isString && value.content.isBlank()
                val valid = when {
                    missing -> name !in required
                    shape is JsonArray -> shape.contains(value)
                    name == "name" -> value?.isString == true && contractPlaceholder(value.content) != null ||
                        SOLIDITY_NAME.matches((solidityName(value!!) as JsonPrimitive).content)
                    shape == JsonPrimitive("boolean") -> value?.isString == false && value.booleanOrNull != null
                    name == "quorumPercent" -> value?.isString == false && value.doubleOrNull?.let { it in 0.0..100.0 } == true
                    shape == JsonPrimitive("number") -> value?.isString == false && value.doubleOrNull?.isFinite() == true
                    else -> value?.isString == true
                }
                if (!valid) add(optionQuestion(name, shape))
            }
        }
    }

    private fun optionQuestion(name: String, shape: JsonElement): String = when (name) {
        "name" -> "Enter a contract name using letters and numbers."
        "symbol" -> "Enter a token symbol."
        "votes" -> "Choose ERC-20 or ERC-721 voting power."
        "delay" -> "Enter the voting delay, including units (for example 1 day)."
        "period" -> "Enter the voting period, including units (for example 1 week)."
        "quorumPercent" -> "Enter a quorum between 0 and 100 percent."
        "timelock" -> "Choose whether to use an OpenZeppelin Timelock."
        "proxyType" -> "Choose Transparent or UUPS."
        else -> if (shape is JsonArray) "Choose a value for ${fieldLabel(name)}." else "Enter ${fieldLabel(name)}."
    }

    private suspend fun compile(job: ContractJob, input: JsonObject, trace: ContractTrace): ContractJob {
        val output = trace.measure(ContractStage.WIZARD_COMPILE, { result ->
            val errors = result.items("diagnostics").filterIsInstance<JsonObject>().count { it.text("severity") == "error" }
            val deployable = !result.obj("compiled")?.obj("evm")?.obj("bytecode")?.text("object").isNullOrBlank()
            (errors == 0 && deployable) to if (errors > 0) "$errors compiler error(s)" else if (!deployable) "No deployable bytecode" else null
        }) {
            compiler.compile(input).also { result -> result.text("error")?.let { throw ContractUnavailable(it) } }
        }
        val diagnostics = output.items("diagnostics").filterIsInstance<JsonObject>()
        val errors = diagnostics.filter { it.text("severity") == "error" }
        val compiled = output.obj("compiled")
        val name = output.text("name") ?: throw ContractUnavailable("Compiler returned an invalid contract.")
        val source = output.text("source") ?: throw ContractUnavailable("Compiler returned no source.")
        val draft = job.with(
            "name" to JsonPrimitive(name), "source" to JsonPrimitive(source),
            "diagnostics" to JsonArray(diagnostics),
            "diagnosticCodes" to JsonArray(errors.mapNotNull { it.text("errorCode")?.let(::JsonPrimitive) }),
        )
        if (errors.isNotEmpty() || compiled?.obj("evm")?.obj("bytecode")?.text("object").isNullOrBlank()) {
            return draft.status("needs_fix", errors.firstOrNull()?.text("message")?.take(280) ?: "No deployable bytecode was produced.")
        }
        val files = output.obj("files") ?: throw ContractUnavailable("Compiler returned no AST.")
        val report = trace.measure(ContractStage.ANALYSIS, { result ->
            val findings = result.items("findings").filterIsInstance<JsonObject>()
            val high = findings.count { it.text("severity") == "high" }
            true to "${findings.size} finding(s), $high High"
        }) {
            AderynBridge.analyze(buildJsonObject { put("root", output.text("filename") ?: "$name.sol"); put("files", files) }).also { result ->
                result.text("error")?.let { throw ContractUnavailable("The on-device scan failed: $it.") }
            }
        }
        return draft.with(
            "compiler" to output["compiler"], "compiled" to compiled, "report" to report,
            "dependencies" to output["dependencies"],
        ).status("compiled", "Compiled $name.")
    }

    private fun ContractJobEntity.job() = ContractJob(id, Json.parseToJsonElement(payload).jsonObject)

    suspend fun save(user: String, session: String, job: ContractJob) =
        store.save(ContractJobEntity(user, session, job.id, System.currentTimeMillis(), job.data.toString()))
}

private val SOLIDITY_NAME = Regex("^[A-Za-z_\$][A-Za-z0-9_\$]{0,79}$")

/** "quorumPercent" → "quorum percent", for questions and form labels. */
internal fun fieldLabel(field: String): String =
    field.replace(Regex("([a-z])([A-Z])"), "$1 $2").lowercase(java.util.Locale.ROOT)

internal fun JsonObject.questions(): List<String> =
    (items("questions").mapNotNull { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull } +
        listOfNotNull(text("clarification"))).map { it.trim().take(500) }.filter(String::isNotBlank).distinct().take(6)

internal fun ContractJob.clarify(questions: List<String>): ContractJob =
    with("questions" to JsonArray(questions.map(::JsonPrimitive)))
        .status("needs_clarification", questions.joinToString("\n") { "- $it" })

internal fun contractPlaceholder(value: String): String? {
    val token = if (value.startsWith("Placeholder_")) "<$value>" else value
    return token.takeIf(ReferenceFormat.FIREWALL_PLACEHOLDER::matches)
}

/** "My Token" → "MyToken". The Wizard needs a Solidity identifier. */
internal fun solidityName(value: JsonElement): JsonElement {
    val text = (value as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return value
    if (SOLIDITY_NAME.matches(text)) return value
    val cleaned = text.split(Regex("[^A-Za-z0-9_$]+")).filter(String::isNotEmpty)
        .joinToString("") { part -> part.replaceFirstChar(Char::uppercaseChar) }
        .let { if (it.firstOrNull()?.isDigit() == true) "_$it" else it }
        .take(80)
    return if (cleaned.isEmpty()) value else JsonPrimitive(cleaned)
}
