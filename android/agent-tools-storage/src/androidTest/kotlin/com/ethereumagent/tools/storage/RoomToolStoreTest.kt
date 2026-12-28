package com.ethereumagent.tools.storage

import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.core.StoredResolution
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RoomToolStoreTest {
    @Test fun resolutionsAreScopedToOwnerAndSession() = runTest {
        val db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext(), ToolDatabase::class.java).build()
        try {
            val store = RoomToolStore(db); val owner = ToolCallContext("u1", "s1")
            store.save(owner, StoredResolution("alice", "contact_name", "0x1111111111111111111111111111111111111111", "<Resolved1>", "phonebook"))
            assertNotNull(store.find(owner, "alice", "contact_name"))
            assertNull(store.find(ToolCallContext("u2", "s1"), "alice", "contact_name"))
        } finally { db.close() }
    }

    @Test fun findByValueIsCaseInsensitiveAndSessionScoped() = runTest {
        val db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext(), ToolDatabase::class.java).build()
        try {
            val store = RoomToolStore(db); val owner = ToolCallContext("u1", "s1")
            store.save(owner, StoredResolution("<Placeholder_address_1>", "public_address", "0x000000000000000000000000000000000000dEaD", "<Resolved1>", "firewall_vault"))
            assertEquals("<Resolved1>", store.findByValue(owner, "0x000000000000000000000000000000000000dead")?.resolvedPlaceholder)
            assertNull(store.findByValue(ToolCallContext("u1", "s2"), "0x000000000000000000000000000000000000dead"))
        } finally { db.close() }
    }

    @Test fun fileBackedStateSurvivesReopen() = runTest {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val name = "agent-tools-${System.nanoTime()}.db"
        var db = ToolDatabase.open(context, name)
        val owner = ToolCallContext("u1", "s1")
        RoomToolStore(db).save(owner, StoredResolution("alice", "contact_name", "0x1111111111111111111111111111111111111111", "<Resolved1>", "phonebook"))
        db.close()
        db = ToolDatabase.open(context, name)
        try { assertEquals("<Resolved1>", RoomToolStore(db).find(owner, "alice", "contact_name")?.resolvedPlaceholder) }
        finally { db.close(); context.deleteDatabase(name) }
    }
}
