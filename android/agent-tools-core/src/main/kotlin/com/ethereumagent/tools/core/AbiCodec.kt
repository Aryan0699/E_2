package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolException
import java.math.BigInteger
import kotlinx.serialization.json.*
import org.bouncycastle.jcajce.provider.digest.Keccak

internal sealed interface AbiType {
    val canonical: String
    fun dynamic(): Boolean
    fun staticSize(): Int = 32
}
internal data class AbiInt(val signed: Boolean, val bits: Int) : AbiType {
    override val canonical = (if (signed) "int" else "uint") + bits
    override fun dynamic() = false
}
internal data object AbiBool : AbiType { override val canonical = "bool"; override fun dynamic() = false }
internal data object AbiAddress : AbiType { override val canonical = "address"; override fun dynamic() = false }
internal data class AbiFixedBytes(val size: Int) : AbiType { override val canonical = "bytes$size"; override fun dynamic() = false }
internal data object AbiBytes : AbiType { override val canonical = "bytes"; override fun dynamic() = true }
internal data object AbiString : AbiType { override val canonical = "string"; override fun dynamic() = true }
internal data class AbiArray(val element: AbiType, val length: Int?) : AbiType {
    override val canonical = element.canonical + "[${length ?: ""}]"
    override fun dynamic() = length == null || element.dynamic()
    override fun staticSize() = if (dynamic()) 32 else element.staticSize() * length!!
}
internal data class AbiTuple(val elements: List<AbiType>) : AbiType {
    override val canonical = elements.joinToString(",", "(", ")") { it.canonical }
    override fun dynamic() = elements.any { it.dynamic() }
    override fun staticSize() = if (dynamic()) 32 else elements.sumOf { it.staticSize() }
}

internal object AbiCodec {
    fun encodeCall(name: String, typeNames: List<String>, rawValues: List<String>): String {
        if (!Regex("^[A-Za-z_$][A-Za-z0-9_$]*$").matches(name)) {
            throw ToolException("INVALID_FUNCTION_SIGNATURE", "The function name is invalid.")
        }
        val (types, values) = typedArguments(typeNames, rawValues)
        val signature = "$name(${types.joinToString(",") { it.canonical }})"
        val selector = Keccak.Digest256().digest(signature.toByteArray()).copyOfRange(0, 4)
        return "0x" + (selector + encodeSequence(types, values)).toHex()
    }

    fun encodeArguments(typeNames: List<String>, rawValues: List<String>): String {
        val (types, values) = typedArguments(typeNames, rawValues)
        return "0x" + encodeSequence(types, values).toHex()
    }

    private fun typedArguments(typeNames: List<String>, rawValues: List<String>): Pair<List<AbiType>, List<Any>> {
        val types = try { typeNames.map(::parseType) } catch (error: Exception) {
            throw ToolException("INVALID_FUNCTION_SIGNATURE", "The function signature is invalid.", cause = error)
        }
        if (types.size != rawValues.size) invalid("input_types and parameters must contain the same number of items.", "parameters")
        val values = try { types.zip(rawValues).map { (type, raw) -> parseValue(type, raw) } } catch (error: ToolException) {
            throw error
        } catch (error: Exception) {
            throw ToolException("ENCODING_FAILED", "The function parameters could not be encoded.", cause = error)
        }
        return types to values
    }

    fun parseType(source: String): AbiType {
        var raw = source.trim().replace(" ", "")
        val dimensions = mutableListOf<Int?>()
        while (raw.endsWith("]")) {
            val open = raw.lastIndexOf('[')
            require(open >= 0)
            val value = raw.substring(open + 1, raw.length - 1)
            dimensions += value.takeIf { it.isNotEmpty() }?.toInt()
            raw = raw.substring(0, open)
        }
        var type: AbiType = when {
            raw.startsWith("(") && raw.endsWith(")") -> AbiTuple(splitTypes(raw.substring(1, raw.length - 1)).map(::parseType))
            raw == "address" -> AbiAddress
            raw == "bool" -> AbiBool
            raw == "string" -> AbiString
            raw == "bytes" -> AbiBytes
            Regex("^bytes(?:[1-9]|[12][0-9]|3[0-2])$").matches(raw) -> AbiFixedBytes(raw.removePrefix("bytes").toInt())
            Regex("^uint(?:[0-9]+)?$").matches(raw) -> AbiInt(false, intBits(raw.removePrefix("uint")))
            Regex("^int(?:[0-9]+)?$").matches(raw) -> AbiInt(true, intBits(raw.removePrefix("int")))
            else -> error("unsupported ABI type")
        }
        dimensions.asReversed().forEach { type = AbiArray(type, it) }
        return type
    }

    fun decode(typeNames: List<String>, encoded: String): JsonArray {
        if (!Regex("^0x(?:[0-9a-fA-F]{2})*$").matches(encoded)) throw ToolException("UPSTREAM_ERROR", "The RPC returned invalid ABI data.")
        val bytes = encoded.drop(2).chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        val types = try { typeNames.map(::parseType) } catch (error: Exception) { throw ToolException("INVALID_INPUT", "The output ABI is invalid.", cause = error) }
        return JsonArray(decodeSequenceAt(types, bytes, 0).first)
    }

    private fun intBits(raw: String): Int = (raw.ifEmpty { "256" }.toInt()).also { require(it in 8..256 && it % 8 == 0) }

    private fun splitTypes(raw: String): List<String> {
        if (raw.isEmpty()) return emptyList()
        val result = mutableListOf<String>(); var depth = 0; var start = 0
        raw.forEachIndexed { index, c ->
            when (c) { '(', '[' -> depth++; ')', ']' -> depth--; ',' -> if (depth == 0) { result += raw.substring(start, index); start = index + 1 } }
        }
        result += raw.substring(start)
        return result
    }

    private fun parseValue(type: AbiType, raw: String): Any = when (type) {
        is AbiInt -> BigInteger(raw).also {
            val min = if (type.signed) BigInteger.ONE.shiftLeft(type.bits - 1).negate() else BigInteger.ZERO
            val max = if (type.signed) BigInteger.ONE.shiftLeft(type.bits - 1).subtract(BigInteger.ONE) else BigInteger.ONE.shiftLeft(type.bits).subtract(BigInteger.ONE)
            if (it < min || it > max) throw ToolException("ENCODING_FAILED", "An integer parameter is out of range.")
        }
        AbiBool -> raw.toBooleanStrictOrNull() ?: throw ToolException("ENCODING_FAILED", "A boolean parameter must be true or false.")
        AbiAddress -> raw.also { if (!ADDRESS.matches(it)) throw ToolException("ENCODING_FAILED", "An address parameter is invalid.") }
        is AbiFixedBytes, AbiBytes -> parseHex(raw)
        AbiString -> raw
        is AbiArray -> parseComposite(raw).map { parseValue(type.element, jsonScalar(it)) }.also { if (type.length != null && it.size != type.length) throw ToolException("ENCODING_FAILED", "An array parameter has the wrong length.") }
        is AbiTuple -> parseComposite(raw).also { if (it.size != type.elements.size) throw ToolException("ENCODING_FAILED", "A tuple parameter has the wrong length.") }.zip(type.elements).map { (value, itemType) -> parseValue(itemType, jsonScalar(value)) }
    }

    private fun parseComposite(raw: String): JsonArray = Json.parseToJsonElement(raw) as? JsonArray
        ?: throw ToolException("ENCODING_FAILED", "Array and tuple parameters must be JSON arrays.")
    private fun jsonScalar(element: JsonElement): String = if (element is JsonPrimitive && element.isString) element.content else element.toString()
    private fun parseHex(raw: String): ByteArray {
        if (!Regex("^0x(?:[0-9a-fA-F]{2})*$").matches(raw)) throw ToolException("ENCODING_FAILED", "A bytes parameter must be even-length hexadecimal.")
        return raw.drop(2).chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    }

    private fun encodeSequence(types: List<AbiType>, values: List<Any>): ByteArray {
        val headSize = types.sumOf { if (it.dynamic()) 32 else it.staticSize() }
        val heads = mutableListOf<ByteArray>(); val tails = mutableListOf<ByteArray>(); var tailSize = 0
        types.zip(values).forEach { (type, value) ->
            if (type.dynamic()) {
                heads += word(BigInteger.valueOf((headSize + tailSize).toLong()))
                encode(type, value).also { tails += it; tailSize += it.size }
            } else heads += encode(type, value)
        }
        return (heads + tails).fold(ByteArray(0)) { acc, bytes -> acc + bytes }
    }

    private fun decodeSequenceAt(types: List<AbiType>, bytes: ByteArray, base: Int): Pair<List<JsonElement>, Int> {
        var cursor = base
        val values = types.map { type ->
            if (type.dynamic()) {
                val offset = readWord(bytes, cursor).toIntExact(); cursor += 32
                decodeAt(type, bytes, base + offset)
            } else {
                decodeAt(type, bytes, cursor).also { cursor += type.staticSize() }
            }
        }
        return values to cursor
    }

    private fun decodeAt(type: AbiType, bytes: ByteArray, position: Int): JsonElement = when (type) {
        is AbiInt -> {
            var value = readWord(bytes, position)
            if (type.signed && value.testBit(255)) value = value.subtract(BigInteger.ONE.shiftLeft(256))
            JsonPrimitive(value.toString())
        }
        AbiBool -> JsonPrimitive(readWord(bytes, position) != BigInteger.ZERO)
        AbiAddress -> JsonPrimitive("0x" + bytes.copyOfRange(position + 12, position + 32).toHex())
        is AbiFixedBytes -> JsonPrimitive("0x" + bytes.copyOfRange(position, position + type.size).toHex())
        AbiBytes -> { val length = readWord(bytes, position).toIntExact(); JsonPrimitive("0x" + slice(bytes, position + 32, length).toHex()) }
        AbiString -> { val length = readWord(bytes, position).toIntExact(); JsonPrimitive(slice(bytes, position + 32, length).toString(Charsets.UTF_8)) }
        is AbiArray -> {
            val length = type.length ?: readWord(bytes, position).toIntExact()
            val start = if (type.length == null) position + 32 else position
            JsonArray(decodeSequenceAt(List(length) { type.element }, bytes, start).first)
        }
        is AbiTuple -> JsonArray(decodeSequenceAt(type.elements, bytes, position).first)
    }

    private fun readWord(bytes: ByteArray, position: Int): BigInteger {
        if (position < 0 || position + 32 > bytes.size) throw ToolException("UPSTREAM_ERROR", "The RPC returned truncated ABI data.")
        return BigInteger(1, bytes.copyOfRange(position, position + 32))
    }
    private fun BigInteger.toIntExact(): Int = try { intValueExact() } catch (error: ArithmeticException) { throw ToolException("UPSTREAM_ERROR", "The RPC returned an invalid ABI offset.", cause = error) }
    private fun slice(bytes: ByteArray, position: Int, length: Int): ByteArray {
        if (position < 0 || length < 0 || position + length > bytes.size) throw ToolException("UPSTREAM_ERROR", "The RPC returned truncated ABI data.")
        return bytes.copyOfRange(position, position + length)
    }

    @Suppress("UNCHECKED_CAST")
    private fun encode(type: AbiType, value: Any): ByteArray = when (type) {
        is AbiInt -> word(if (value as BigInteger >= BigInteger.ZERO) value else BigInteger.ONE.shiftLeft(256).add(value))
        AbiBool -> word(if (value as Boolean) BigInteger.ONE else BigInteger.ZERO)
        AbiAddress -> word(BigInteger((value as String).drop(2), 16))
        is AbiFixedBytes -> (value as ByteArray).also { if (it.size != type.size) throw ToolException("ENCODING_FAILED", "A fixed bytes parameter has the wrong size.") }.padRight(32)
        AbiBytes -> lengthPrefixed(value as ByteArray)
        AbiString -> lengthPrefixed((value as String).toByteArray())
        is AbiArray -> {
            val list = value as List<Any>
            val body = encodeSequence(List(list.size) { type.element }, list)
            if (type.length == null) word(BigInteger.valueOf(list.size.toLong())) + body else body
        }
        is AbiTuple -> encodeSequence(type.elements, value as List<Any>)
    }

    private fun lengthPrefixed(bytes: ByteArray) = word(BigInteger.valueOf(bytes.size.toLong())) + bytes.padRight(((bytes.size + 31) / 32) * 32)
    private fun word(value: BigInteger): ByteArray = value.toByteArray().let { source ->
        val unsigned = if (source.size > 32) source.copyOfRange(source.size - 32, source.size) else source
        ByteArray(32).also { unsigned.copyInto(it, 32 - unsigned.size) }
    }
    private fun ByteArray.padRight(size: Int) = ByteArray(size).also { copyInto(it) }
    private fun ByteArray.toHex() = joinToString("") { "%02x".format(it.toInt() and 0xff) }
}
