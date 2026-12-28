package com.ethereumagent.firewall.pii.core

import org.bouncycastle.jcajce.provider.digest.Keccak

object Eip55 {
    fun isValid(address: String): Boolean {
        val body = address.removePrefix("0x").removePrefix("0X")
        if (body.length != 40 || !body.all(Char::isHexDigit)) return false
        if (body.none(Char::isLowerCase) || body.none(Char::isUpperCase)) return false
        val lower = body.lowercase()
        val hash = Keccak.Digest256().digest(lower.toByteArray(Charsets.US_ASCII)).toHex()
        return body.indices.all { index ->
            val char = body[index]
            !char.isLetter() || if (hash[index].digitToInt(16) >= 8) char.isUpperCase() else char.isLowerCase()
        }
    }

    private fun ByteArray.toHex(): String = joinToString("") {
        (it.toInt() and 0xff).toString(16).padStart(2, '0')
    }
}

private fun Char.isHexDigit(): Boolean = this in '0'..'9' || this in 'a'..'f' || this in 'A'..'F'
