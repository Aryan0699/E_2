package com.ethereumagent.firewall.pii.core

import com.ethereumagent.firewall.pii.api.PlaceholderVault
import com.ethereumagent.firewall.pii.api.VaultEntry
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

class InMemoryPlaceholderVault : PlaceholderVault {
    private val mutex = Mutex()
    private val sessions = mutableMapOf<String, SessionState>()

    override suspend fun resolve(sessionId: String, category: String, normalizedValue: String, originalValue: String): String = mutex.withLock {
        val session = sessions.getOrPut(sessionId, ::SessionState)
        session.values.getOrPut(category to normalizedValue) {
            val next = (session.counters[category] ?: 0) + 1
            session.counters[category] = next
            "<Placeholder_${category}_$next>".also { session.byPlaceholder[it] = VaultEntry(category, originalValue) }
        }
    }

    override suspend fun reveal(sessionId: String, placeholder: String): VaultEntry? = mutex.withLock {
        sessions[sessionId]?.byPlaceholder?.get(placeholder.trim())
    }

    override suspend fun clear(sessionId: String) {
        mutex.withLock { sessions.remove(sessionId) }
    }

    private class SessionState {
        val values = mutableMapOf<Pair<String, String>, String>()
        val counters = mutableMapOf<String, Int>()
        val byPlaceholder = mutableMapOf<String, VaultEntry>()
    }
}
