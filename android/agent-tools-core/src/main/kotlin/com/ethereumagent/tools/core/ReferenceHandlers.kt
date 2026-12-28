package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.*
import java.math.BigDecimal
import java.math.MathContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.*
import kotlin.coroutines.coroutineContext


private const val TAG_ETHEREUM_NAME = "ethereum_name"
private val ENS_NAME = Regex("(?i)^(?:[a-z0-9-]{1,63}\\.)+eth$")
private val BARE_HEX_40 = Regex("^[0-9a-fA-F]{40}$")

/**
 * Turns a revealed value (exactly what the user typed, from the firewall vault) into the form the
 * other tools accept, or null when it cannot be used. ENS names are looked up here and only here.
 */
private suspend fun ToolHandlers.usableValue(tag: String, found: ResolvedValue): ResolvedValue? {
    val value = found.value.trim()
    return when (tag) {
        ReferenceFormat.TAG_PUBLIC_ADDRESS -> when {
            ADDRESS.matches(value) -> found.copy(value = value)
            BARE_HEX_40.matches(value) -> found.copy(value = "0x$value")
            value.length == 42 && value.startsWith("0X") && BARE_HEX_40.matches(value.drop(2)) -> found.copy(value = "0x" + value.drop(2))
            else -> null
        }
        ReferenceFormat.TAG_TRANSACTION_HASH -> ("0x" + value.removePrefix("0x").removePrefix("0X")).takeIf(HASH::matches)?.let { found.copy(value = it) }
        ReferenceFormat.TAG_NUMBER -> value.removePrefix("$").replace(",", "").trim().toBigDecimalOrNull()
            ?.let { found.copy(value = it.stripTrailingZeros().toPlainString()) }
        TAG_ETHEREUM_NAME -> when {
            ADDRESS.matches(value) -> found
            ENS_NAME.matches(value) -> {
                val ens = ports.ens ?: return null
                val address = try { ens.resolve(value.lowercase()) }
                    catch (error: kotlinx.coroutines.CancellationException) { throw error }
                    catch (error: Exception) { throw ToolException("UPSTREAM_ERROR", "ENS could not be read right now.", cause = error) }
                address?.takeIf(ADDRESS::matches)?.let { ResolvedValue(it, "ens") }
            }
            else -> null
        }
        // A contact is usable only once it is an address (e.g. a saved wallet name).
        "contact_name" -> found.takeIf { ADDRESS.matches(value) }
        else -> found
    }
}

/** Whether a saved value is already in the form [usableValue] produces (no network). */
private fun isUsable(tag: String, value: String): Boolean = when (tag) {
    ReferenceFormat.TAG_PUBLIC_ADDRESS, TAG_ETHEREUM_NAME, "contact_name" -> ADDRESS.matches(value)
    ReferenceFormat.TAG_TRANSACTION_HASH -> HASH.matches(value)
    ReferenceFormat.TAG_NUMBER -> value.toBigDecimalOrNull()?.stripTrailingZeros()?.toPlainString() == value
    else -> true
}

internal suspend fun ToolHandlers.resolve(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(setOf("placeholder", "tag", "chain_id"))
    val placeholder = args.requiredString("placeholder").trim()
    if (placeholder.length > 128) invalid("placeholder is too long.", "placeholder")
    val tag = args.requiredString("tag")
    if (tag !in ReferenceFormat.RESOLVE_TAGS) invalid("tag is not supported.", "tag")
    val requestId = ports.ids.next("resolve")
    val requestedChain = if ("chain_id" in args) args.requiredLong("chain_id") else null
    val isNameLookup = tag == ReferenceFormat.TAG_PUBLIC_ADDRESS &&
        !ReferenceFormat.FIREWALL_PLACEHOLDER.matches(placeholder) &&
        !ADDRESS.matches(placeholder) &&
        Regex("[A-Za-z0-9._-]{1,64}").matches(placeholder)
    // Never fall back to the wallet's current network: the network must come from the user.
    val effectiveChain = requestedChain
    val tokenAddress = if (isNameLookup && effectiveChain != null) registeredTokenAddress(placeholder, effectiveChain) else null
    val lookupKey = when {
        isNameLookup && tokenAddress != null -> "token:$effectiveChain:${placeholder.lowercase()}"
        isNameLookup && requestedChain != null -> "token:$requestedChain:${placeholder.lowercase()}"
        isNameLookup -> "contract:${placeholder.lowercase()}"
        else -> placeholder
    }
    // Registered tokens also report their decimals (public metadata) so amounts can be scaled to base units.
    val token = if (tokenAddress != null && effectiveChain != null) {
        runCatching { swapDeployment(effectiveChain) }.getOrNull()?.tokens?.firstOrNull { it.address.equals(tokenAddress, true) }
    } else null
    // Rows saved before values were normalized (e.g. an ENS name stored as its own "address") are redone.
    val stored = ports.resolutions.find(context, lookupKey, tag)?.takeIf { isUsable(tag, it.value) }
    val resolved = stored ?: run {
        var found: ResolvedValue? = tokenAddress?.let { ResolvedValue(it, "local_token_registry") }
        if (found == null && isNameLookup) {
            ports.contractReferences.addressFor(placeholder.lowercase())?.takeIf(ADDRESS::matches)?.let {
                found = ResolvedValue(it, "contract_registry")
            }
        }
        if (found == null) {
            for (provider in ports.resolutionProviders) {
                coroutineContext.ensureActive()
                found = provider.resolve(tag, placeholder, context)
                if (found != null) break
            }
        }
        // A bare ENS name (not hidden by the firewall) is looked up the same way.
        if (found == null && tag == TAG_ETHEREUM_NAME && ENS_NAME.matches(placeholder)) found = ResolvedValue(placeholder, "literal")
        found = found?.let { usableValue(tag, it) }
        found?.let {
            val reference = ReferenceFormat.mintResolved(ports.ids)
            StoredResolution(lookupKey, tag, it.value, reference, it.resolver).also { item -> ports.resolutions.save(context, item) }
        }
    }
    val unresolvedReason = if (resolved == null) {
        if (isNameLookup && effectiveChain == null && isRegisteredTokenSymbol(placeholder)) {
            "Specify chain_id (1 for Ethereum mainnet, 11155111 for Sepolia) to resolve this token symbol."
        } else {
            when (tag) {
                TAG_ETHEREUM_NAME -> "This ENS name has no Ethereum address (checked on Ethereum mainnet), or ENS could not be read."
                "contact_name" -> "No saved address for this contact. Ask the user for the address or ENS name."
                else -> "No configured resolver found a valid value."
            }
        }
    } else null
    val output = buildJsonObject {
        put("requestId", requestId); put("status", if (resolved == null) "UNRESOLVED" else "SUCCESS")
        put("placeholder", placeholder); put("tag", tag)
        if (resolved != null) {
            put("resolvedPlaceholder", resolved.resolvedPlaceholder); put("resolver", resolved.resolver)
            token?.let {
                put("symbol", it.symbol); put("decimals", it.decimals)
                // 10^decimals as a number reference: reference_calculator takes no raw numbers, so a token
                // amount is scaled to base units as "<amount> * <unitMultiplier>".
                put("unitMultiplier", codec.redact(context, java.math.BigInteger.TEN.pow(it.decimals).toString(), ReferenceFormat.TAG_NUMBER, "resolve"))
            }
        } else {
            put("unresolvedReason", unresolvedReason!!)
        }
        put("warnings", JsonArray(emptyList())); put("errorCode", JsonNull)
    }
    return ToolOutput.Json(output)
}

internal suspend fun ToolHandlers.fiatFetch(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(setOf("base_asset", "target_asset"))
    val rates = ports.exchangeRates ?: throw ToolException("INTERNAL_ERROR", "Exchange-rate lookup is not configured.")
    val base = args.requiredString("base_asset").trim().lowercase()
    val target = args.requiredString("target_asset").trim().lowercase()
    if (base.isEmpty() || target.isEmpty()) invalid("Asset identifiers must not be empty.")
    val result = rates.rate(base, target)
    // The rate is an amount, so it leaves the tool as a number reference usable by reference_calculator.
    val rate = codec.redactAmount(context, result.rate, "fiat_fetch")
    return ToolOutput.Text("LIVE EXCHANGE RATE (${result.mode})\nBase Asset: ${result.base}\nTarget Asset: ${result.target}\nExchange Rate: $rate\nRaw Float: $rate")
}

internal suspend fun ToolHandlers.referenceCalculator(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(setOf("expression"))
    val expression = args.requiredString("expression")
    val evaluator = ReferenceExpression(expression) { reference ->
        val raw = if (reference.startsWith("calc_")) ports.calculators.get(context, reference)
        else ports.resolutions.value(context, reference)
        raw ?: throw ToolException("REFERENCE_NOT_FOUND", "A numeric reference was not found in this chat.")
        raw.replace(",", "").toBigDecimalOrNull()
            ?: throw ToolException("REFERENCE_DATA_INVALID", "A referenced value is not numeric.")
    }
    val result = evaluator.evaluate().stripTrailingZeros().toPlainString()
    coroutineContext.ensureActive()
    val reference = ports.ids.next("calc").replace('-', '_')
    try { ports.calculators.save(context, reference, result, expression) }
    catch (error: ToolException) { throw error }
    catch (error: Exception) { throw ToolException("RESULT_SAVE_FAILED", "The calculation result could not be saved.", cause = error) }
    return ToolOutput.Json(buildJsonObject {
        put("reference", reference); put("expression", expression)
        // A top-level comparison reveals one bit, which the model needs to branch ("only if my balance is above 5 ETH").
        // Arithmetic results, and comparisons nested inside arithmetic, stay opaque.
        if (evaluator.isComparison) put("result", result == "1")
    })
}

private const val MAX_LITERAL_EXPONENT = 77
private val NUMBER_LITERAL = Regex("[0-9]+(?:[eE][0-9]+)?(?:\\.[0-9]+)?")
private val POWER_OF_TEN = Regex("10*")
private val SCIENTIFIC_POWER_OF_TEN = Regex("1[eE]([0-9]{1,2})")

/**
 * The model never writes user values into a calculation (they come in as references), but unit scaling is
 * structural: wei/gwei/ETH, token decimals, percent and basis points are powers of ten, and an exponent after
 * `^` is a count of digits. Those constants are allowed; every other raw number is still rejected.
 */
private fun isScaleConstant(literal: String, afterPower: Boolean): Boolean = when {
    afterPower -> literal.all(Char::isDigit) && literal.length <= 2 && literal.toInt() <= MAX_LITERAL_EXPONENT
    POWER_OF_TEN.matches(literal) -> literal.length <= MAX_LITERAL_EXPONENT + 1
    else -> SCIENTIFIC_POWER_OF_TEN.matchEntire(literal)?.groupValues?.get(1)?.toInt()?.let { it <= MAX_LITERAL_EXPONENT } == true
}

private fun scaleConstant(literal: String): BigDecimal =
    SCIENTIFIC_POWER_OF_TEN.matchEntire(literal)?.let { BigDecimal.TEN.pow(it.groupValues[1].toInt()) } ?: BigDecimal(literal)

private class ReferenceExpression(private val input: String, private val lookup: suspend (String) -> BigDecimal) {
    private data class Token(val kind: String, val text: String)
    private lateinit var tokens: List<Token>; private var index = 0
    /** True when the whole expression is a comparison, so its value is exactly 1 or 0. */
    var isComparison = false; private set
    suspend fun evaluate(): BigDecimal {
        tokens = tokenize(); if (tokens.isEmpty()) invalid("expression must not be empty.", "expression")
        val value = comparison(topLevel = true)
        if (index != tokens.size) invalid("expression contains invalid syntax.", "expression")
        return value
    }
    private fun tokenize(): List<Token> {
        val out = mutableListOf<Token>(); var i = 0
        while (i < input.length) {
            when {
                input[i].isWhitespace() -> i++
                // `<` opens a placeholder only when a name follows; `a < b` and `a <= b` are comparisons.
                input[i] == '<' && input.getOrNull(i + 1)?.isLetter() == true -> {
                    val end = input.indexOf('>', i + 1); if (end < 0) invalid("expression contains an incomplete placeholder.", "expression")
                    val text = input.substring(i, end + 1)
                    if (ReferenceFormat.FIREWALL_PLACEHOLDER.matches(text)) throw ReferenceCodec.unresolvedPlaceholder(text, "expression")
                    out += Token("ref", text); i = end + 1
                }
                input.startsWith("calc_", i) -> { val match = Regex("calc_[A-Za-z0-9_]+" ).find(input, i)?.takeIf { it.range.first == i } ?: invalid("invalid calculator reference.", "expression"); out += Token("ref", match.value); i = match.range.last + 1 }
                input[i].isDigit() || input[i] == '.' -> {
                    val literal = NUMBER_LITERAL.find(input, i)?.takeIf { it.range.first == i }?.value ?: input.substring(i, i + 1)
                    val afterPower = out.lastOrNull()?.text == "^"
                    if (!isScaleConstant(literal, afterPower)) invalid(
                        "Raw numbers are not allowed; use numeric references. Only unit-scaling constants may be written: powers of ten " +
                            "(1, 10, 100, 1000000000, 1e18, 10^18) and whole exponents after ^ (up to $MAX_LITERAL_EXPONENT). For another number, " +
                            "call resolve with it and tag \"number\", then use the returned reference.", "expression")
                    out += Token("num", literal); i += literal.length
                }
                else -> { val op = listOf(">=", "<=", "==", "!=", "+", "-", "*", "/", "^", "(", ")", ">", "<").firstOrNull { input.startsWith(it, i) } ?: invalid("expression contains an invalid character.", "expression"); out += Token("op", op); i += op.length }
            }
        }
        return out
    }
    private suspend fun comparison(topLevel: Boolean = false): BigDecimal {
        var left = sum(); while (peek() in setOf(">", ">=", "<", "<=", "==", "!=")) { val op = take(); if (topLevel) isComparison = true; val right = sum(); val c = left.compareTo(right); left = if (when (op) { ">" -> c > 0; ">=" -> c >= 0; "<" -> c < 0; "<=" -> c <= 0; "==" -> c == 0; else -> c != 0 }) BigDecimal.ONE else BigDecimal.ZERO }; return left
    }
    private suspend fun sum(): BigDecimal { var left = product(); while (peek() == "+" || peek() == "-") { val op = take(); val right = product(); left = if (op == "+") left.add(right) else left.subtract(right) }; return left }
    private suspend fun product(): BigDecimal { var left = power(); while (peek() == "*" || peek() == "/") { val op = take(); val right = power(); left = if (op == "*") left.multiply(right, MathContext.DECIMAL128) else { if (right.compareTo(BigDecimal.ZERO) == 0) invalid("division by zero.", "expression"); left.divide(right, MathContext.DECIMAL128) } }; return left }
    private suspend fun power(): BigDecimal { var left = unary(); if (peek() == "^") { take(); val exponent = power().toBigIntegerExact().intValueExact(); if (kotlin.math.abs(exponent) > 10000) invalid("exponent is too large.", "expression"); left = if (exponent >= 0) left.pow(exponent, MathContext.DECIMAL128) else BigDecimal.ONE.divide(left.pow(-exponent, MathContext.DECIMAL128), MathContext.DECIMAL128) }; return left }
    private suspend fun unary(): BigDecimal = if (peek() == "-") { take(); unary().negate() } else primary()
    private suspend fun primary(): BigDecimal { if (peek() == "(") { take(); val value = comparison(); if (take() != ")") invalid("missing closing parenthesis.", "expression"); return value }; val token = tokens.getOrNull(index++) ?: invalid("missing value.", "expression"); if (token.kind == "num") return scaleConstant(token.text); if (token.kind != "ref") invalid("a numeric reference was expected.", "expression"); return lookup(token.text) }
    private fun peek() = tokens.getOrNull(index)?.text
    private fun take() = tokens.getOrNull(index++)?.text ?: invalid("expression ended unexpectedly.", "expression")
}
