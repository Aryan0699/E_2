package com.ethereumagent.agent.testclient

import java.util.Calendar
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UiSupportTest {
    private val now = Calendar.getInstance().apply { set(2026, Calendar.NOVEMBER, 30, 15, 0, 0) }.timeInMillis
    private fun daysAgo(days: Int, hour: Int = 10) = Calendar.getInstance().apply {
        timeInMillis = now; add(Calendar.DAY_OF_YEAR, -days); set(Calendar.HOUR_OF_DAY, hour)
    }.timeInMillis

    @Test fun historyGroups() {
        assertEquals("Today", historyGroup(daysAgo(0), now))
        assertEquals("Yesterday", historyGroup(daysAgo(1, 23), now))
        assertEquals("Previous 7 days", historyGroup(daysAgo(2), now))
        assertEquals("Previous 7 days", historyGroup(daysAgo(7, 0), now))
        assertEquals("Older", historyGroup(daysAgo(8), now))
        assertEquals("Today", historyGroup(now + 60_000, now))
    }

    @Test fun secretsAreMaskedNeverShownInFull() {
        val key = "sk-proj-1234567890abcd"
        assertEquals("sk-…abcd", maskSecret(key))
        assertEquals("…wxyz", maskSecret("abcdefghijklmnopqrstuvwxyz"))
        assertFalse(maskSecret(key).contains("1234567890"))
        assertTrue(maskSecret("short").all { it == '•' })
    }
}
