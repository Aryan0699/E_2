package com.ethereumagent.tools.contract

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class ToolErrorsTest {
    @Test fun unknownFailureIsSanitized() {
        val error = IllegalStateException("rpc=https://secret").toSanitizedToolError().payload()
        assertEquals("INTERNAL_ERROR", error.code)
        assertFalse(error.message.contains("secret"))
    }
}
