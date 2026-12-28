package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.*
import kotlinx.serialization.json.*

internal suspend fun ToolHandlers.getSolCode(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(setOf("contract_address", "function_name", "chain_id"))
    val explorer = ports.explorer ?: throw ToolException("INTERNAL_ERROR", "Source lookup is not configured.")
    val chain = (args["chain_id"]?.let { (it as? JsonPrimitive)?.longOrNull ?: invalid("chain_id must be an integer.", "chain_id") } ?: 1L)
        .also { if (it <= 0) invalid("chain_id must be positive.", "chain_id") }
    val address = resolveAddress(codec.resolveString(context, args.requiredString("contract_address"), "contract_address").trim(), ports.contractReferences, chain)
    val function = args.optionalString("function_name")?.also {
        if (!Regex("^[A-Za-z_$][A-Za-z0-9_$]*$").matches(it)) invalid("function_name is invalid.", "function_name")
    }
    val primary = explorer.source(address, chain)
    val sources = mutableListOf<Pair<String, ExplorerSource>>()
    primary.proxyImplementation?.takeIf(ADDRESS::matches)?.takeIf { !it.equals(address, true) }?.let { implementation ->
        try { sources += "implementation $implementation" to explorer.source(implementation, chain) }
        catch (error: ToolException) { if (error.code == "CANCELLED" || error.code == "INTERNAL_ERROR") throw error }
    }
    sources += "contract $address" to primary
    val output = sources.flatMap { (label, source) -> parseSourceFiles(source).map { (path, code) -> Triple(label, path, code) } }
        .joinToString("\n\n") { (label, path, code) ->
            val selected = function?.let { extractFunctions(code, it) } ?: code
            "// ===== $label: $path =====\n$selected"
        }
    if (function != null && output.lines().none { Regex("\\bfunction\\s+${Regex.escape(function)}\\s*\\(").containsMatchIn(it) }) {
        throw ToolException("FUNCTION_NOT_FOUND", "The requested function was not found in verified source.")
    }
    // Source code can embed addresses (constants, the proxy header); they leave the tool redacted.
    return ToolOutput.Text(codec.redactText(context, output, "get_sol_code"))
}

internal suspend fun ToolHandlers.getAbi(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(setOf("contract_address", "tag", "chain_id"))
    val tag = (args["tag"] as? JsonPrimitive)?.intOrNull ?: invalid("tag must be 0 or 1.", "tag")
    if (tag !in 0..1) invalid("tag must be 0 or 1.", "tag")
    val chain = (args["chain_id"] as? JsonPrimitive)?.longOrNull ?: if ("chain_id" in args) invalid("chain_id must be an integer.", "chain_id") else 1L
    if (chain <= 0) invalid("chain_id must be positive.", "chain_id")
    val called = resolveAddress(codec.resolveString(context, args.requiredString("contract_address"), "contract_address").trim(), ports.contractReferences, chain)
    val slotImplementation = proxyImplementation(ports.chainReads, chain, called)
    // Registered tokens are standard ERC-20s: without an explorer (no key, rate limit, unverified proxy)
    // their calls still get a real ABI. Other contracts keep the explorer's specific error.
    val registeredToken = swapDeploymentOrNull(chain)?.tokens?.any { it.address.equals(called, true) } == true
    val fetched = try {
        val explorer = ports.explorer ?: throw ToolException("INTERNAL_ERROR", "ABI lookup is not configured.")
        suspend fun fetch(target: String): JsonArray =
            try { Json.parseToJsonElement(explorer.abi(target, chain)) as? JsonArray }
            catch (error: ToolException) { throw error }
            catch (error: Exception) { throw ToolException("INTERNAL_ERROR", "The explorer returned an invalid ABI.", cause = error) }
                ?: throw ToolException("INTERNAL_ERROR", "The explorer returned an invalid ABI.")
        val first = fetch(slotImplementation ?: called)
        // A proxy whose logic address is not in a standard slot: ask the explorer which implementation it detected.
        if (slotImplementation == null && looksLikeProxy(first)) {
            val detected = try { explorer.source(called, chain).proxyImplementation?.takeIf(ADDRESS::matches)?.takeIf { !it.equals(called, true) } }
                catch (error: ToolException) { if (error.code == "CANCELLED") throw error else null }
            detected?.let { implementation -> try { fetch(implementation) } catch (error: ToolException) { if (error.code == "CANCELLED") throw error else null } } ?: first
        } else first
    } catch (error: ToolException) {
        if (!registeredToken || error.code == "CANCELLED") throw error
        ERC20_ABI
    }
    // Registered tokens are ERC-20s whatever the explorer returned (a proxy shell, a partial ABI): make sure
    // the standard functions are there, without dropping the contract's own extras.
    val abi = if (registeredToken) withStandardFunctions(fetched, ERC20_ABI) else fetched
    // Calls go to the contract the caller named (the proxy), so the ABI is cached under that address.
    abis.put(context, chain, called, abiFunctions(abi))
    val readMutability = setOf("view", "pure")
    val functions = abi.mapNotNull { it as? JsonObject }.filter { item ->
        if (item["type"]?.jsonPrimitive?.contentOrNull != "function") false else {
            val read = item["stateMutability"]?.jsonPrimitive?.contentOrNull in readMutability
            if (tag == 1) read else !read
        }
    }.map { item -> buildJsonObject {
        put("name", item["name"] ?: JsonPrimitive("")); put("type", "function")
        put("stateMutability", item["stateMutability"] ?: JsonPrimitive("nonpayable"))
        put("access_type", if (tag == 1) "read" else "write")
        put("description", "${if (tag == 1) "Read" else "Write"} ${item["name"]?.jsonPrimitive?.contentOrNull ?: "function"}")
        put("inputs", item["inputs"] ?: JsonArray(emptyList())); put("outputs", item["outputs"] ?: JsonArray(emptyList()))
    } }
    return ToolOutput.Json(JsonArray(functions))
}

// Storage slots where proxies keep their logic (implementation) address.
private const val EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"
private const val EIP1822_PROXIABLE_SLOT = "0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7"
/** OpenZeppelin's pre-EIP-1967 proxies (ZeppelinOS), e.g. USDC. */
private const val ZEPPELINOS_IMPLEMENTATION_SLOT = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3"
private const val EIP1967_BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50"
private const val IMPLEMENTATION_SELECTOR = "0x5c60da1b" // implementation()
private val PROXY_ADMIN_FUNCTIONS = setOf("upgradeTo", "upgradeToAndCall", "changeAdmin", "implementation", "admin")

/**
 * The logic contract behind a proxy at [address], from the standard proxy storage slots (EIP-1967, EIP-1822,
 * ZeppelinOS) or an EIP-1967 beacon; null when it is not a recognised proxy or the chain cannot be read.
 */
internal suspend fun proxyImplementation(rpc: ChainReadPort?, chain: Long, address: String): String? {
    rpc ?: return null
    suspend fun read(method: String, params: JsonArray): String? = try {
        addressWord(rpc.call(chain, method, params))
    } catch (error: kotlinx.coroutines.CancellationException) { throw error } catch (_: Exception) { null }
    suspend fun slot(slot: String) = read("eth_getStorageAt", buildJsonArray { add(address); add(slot); add("latest") })
    for (slot in listOf(EIP1967_IMPLEMENTATION_SLOT, EIP1822_PROXIABLE_SLOT, ZEPPELINOS_IMPLEMENTATION_SLOT)) {
        slot(slot)?.takeIf { !it.equals(address, true) }?.let { return it }
    }
    val beacon = slot(EIP1967_BEACON_SLOT) ?: return null
    return read("eth_call", buildJsonArray { add(buildJsonObject { put("to", beacon); put("data", IMPLEMENTATION_SELECTOR) }); add("latest") })
}

/** The address in the low 20 bytes of a 32-byte word, or null for anything else or zero. */
private fun addressWord(value: JsonElement?): String? {
    val hex = (value as? JsonPrimitive)?.contentOrNull ?: return null
    if (!Regex("^0x[0-9a-fA-F]{64}$").matches(hex) || hex.takeLast(40).all { it == '0' }) return null
    return "0x${hex.takeLast(40)}"
}

/** An ABI that only manages upgrades (a proxy shell): it has proxy-admin functions and nothing else callable. */
private fun looksLikeProxy(abi: JsonArray): Boolean {
    val names = abi.mapNotNull { item -> (item as? JsonObject)?.takeIf { it["type"]?.jsonPrimitive?.contentOrNull == "function" }?.get("name")?.jsonPrimitive?.contentOrNull }
    return names.any { it in PROXY_ADMIN_FUNCTIONS } && names.all { it in PROXY_ADMIN_FUNCTIONS }
}

/** [abi] plus every function of [standard] it lacks (matched by name). */
private fun withStandardFunctions(abi: JsonArray, standard: JsonArray): JsonArray {
    fun name(item: JsonElement) = (item as? JsonObject)?.takeIf { it["type"]?.jsonPrimitive?.contentOrNull == "function" }?.get("name")?.jsonPrimitive?.contentOrNull
    val present = abi.mapNotNull(::name).toSet()
    return JsonArray(abi + standard.filter { name(it)?.let { n -> n !in present } == true })
}

private fun parseSourceFiles(source: ExplorerSource): List<Pair<String, String>> {
    val raw = source.sourceCode.trim()
    if (raw.isEmpty()) throw ToolException("CONTRACT_NOT_VERIFIED", "The contract source is not verified.")
    val candidate = if (raw.startsWith("{{") && raw.endsWith("}}")) raw.drop(1).dropLast(1) else raw
    val json = runCatching { Json.parseToJsonElement(candidate) }.getOrNull()
    val root = json as? JsonObject
    val sources = (root?.get("sources") as? JsonObject) ?: root
    if (sources != null) {
        val files = sources.mapNotNull { (path, value) ->
            val content = (value as? JsonObject)?.get("content")?.jsonPrimitive?.contentOrNull
            content?.let { path to it }
        }
        if (files.isNotEmpty()) return files
    }
    return listOf((source.contractName?.let { "$it.sol" } ?: "Contract.sol") to raw)
}

private fun extractFunctions(source: String, name: String): String {
    val masked = maskNonCode(source); val regex = Regex("\\bfunction\\s+${Regex.escape(name)}\\s*\\(")
    val ranges = mutableListOf<IntRange>()
    regex.findAll(masked).forEach { match ->
        var i = match.range.last; var parens = 0
        while (i < masked.length) {
            if (masked[i] == '(') parens++ else if (masked[i] == ')') { parens--; if (parens == 0) { i++; break } }; i++
        }
        while (i < masked.length && masked[i] != '{' && masked[i] != ';') i++
        if (i >= masked.length || masked[i] == ';') ranges += match.range.first..i
        else {
            var braces = 1; i++
            while (i < masked.length && braces > 0) { if (masked[i] == '{') braces++ else if (masked[i] == '}') braces--; i++ }
            ranges += match.range.first until i
        }
    }
    return ranges.joinToString("\n\n") { source.substring(it) }
}

private fun maskNonCode(source: String): String {
    val out = source.toCharArray(); var i = 0
    while (i < source.length) {
        when {
            i + 1 < source.length && source[i] == '/' && source[i + 1] == '/' -> { while (i < source.length && source[i] != '\n') out[i++] = ' ' }
            i + 1 < source.length && source[i] == '/' && source[i + 1] == '*' -> { out[i++] = ' '; out[i++] = ' '; while (i + 1 < source.length && !(source[i] == '*' && source[i + 1] == '/')) out[i++] = ' '; if (i < source.length) out[i++] = ' '; if (i < source.length) out[i++] = ' ' }
            source[i] == '"' || source[i] == '\'' -> { val q = source[i]; out[i++] = ' '; while (i < source.length) { val c = source[i]; out[i++] = ' '; if (c == '\\' && i < source.length) out[i++] = ' ' else if (c == q) break } }
            else -> i++
        }
    }
    return String(out)
}
