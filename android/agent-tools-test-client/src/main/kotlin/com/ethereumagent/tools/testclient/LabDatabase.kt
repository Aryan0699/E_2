package com.ethereumagent.tools.testclient

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

/**
 * Test-only database ("agent-tools-lab.db") that records every tool call and firewall run.
 * It is separate from the runtime's Room database so the production schema is untouched.
 */
class LabDatabase(context: Context) : SQLiteOpenHelper(context, NAME, null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """CREATE TABLE tool_calls (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                createdAtMs INTEGER NOT NULL,
                sessionId TEXT NOT NULL,
                tool TEXT NOT NULL,
                argsJson TEXT NOT NULL,
                ok INTEGER NOT NULL,
                outputJson TEXT NOT NULL,
                durationMs INTEGER NOT NULL
            )""",
        )
        db.execSQL(
            """CREATE TABLE firewall_runs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                createdAtMs INTEGER NOT NULL,
                sessionId TEXT NOT NULL,
                inputText TEXT NOT NULL,
                processedText TEXT,
                entitiesJson TEXT NOT NULL,
                modelStatus TEXT,
                error TEXT,
                durationMs INTEGER NOT NULL
            )""",
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    fun recordToolCall(sessionId: String, tool: String, argsJson: String, ok: Boolean, outputJson: String, durationMs: Long) {
        writableDatabase.insert("tool_calls", null, ContentValues().apply {
            put("createdAtMs", System.currentTimeMillis()); put("sessionId", sessionId); put("tool", tool)
            put("argsJson", argsJson); put("ok", if (ok) 1 else 0); put("outputJson", outputJson); put("durationMs", durationMs)
        })
    }

    fun recordFirewallRun(
        sessionId: String, inputText: String, processedText: String?, entitiesJson: String,
        modelStatus: String?, error: String?, durationMs: Long,
    ) {
        writableDatabase.insert("firewall_runs", null, ContentValues().apply {
            put("createdAtMs", System.currentTimeMillis()); put("sessionId", sessionId); put("inputText", inputText)
            put("processedText", processedText); put("entitiesJson", entitiesJson); put("modelStatus", modelStatus)
            put("error", error); put("durationMs", durationMs)
        })
    }

    companion object { const val NAME = "agent-tools-lab.db" }
}

data class QueryResult(
    val columns: List<String>,
    val rows: List<List<String>>,
    val message: String,
    val truncated: Boolean = false,
)

/**
 * SQL console over the runtime's Room database ("agent-tools.db", tables tool_*), with the
 * lab database attached as schema "lab" (lab.tool_calls, lab.firewall_runs).
 * Each query opens a short-lived connection; SQLite's locking keeps it safe alongside Room.
 */
class SqlConsole(private val context: Context, private val toolsDbName: String = "agent-tools.db") {
    fun execute(sql: String, maxRows: Int = 200): QueryResult {
        val statement = sql.trim().trimEnd(';').trim()
        require(statement.isNotEmpty()) { "Query is empty." }
        val toolsFile = context.getDatabasePath(toolsDbName)
        if (!toolsFile.exists()) throw IllegalStateException("agent-tools.db does not exist yet. Invoke any tool once first.")
        val labFile = context.getDatabasePath(LabDatabase.NAME)

        val db = SQLiteDatabase.openDatabase(toolsFile.path, null, SQLiteDatabase.OPEN_READWRITE)
        try {
            if (labFile.exists()) db.execSQL("ATTACH DATABASE ? AS lab", arrayOf(labFile.path))
            val keyword = statement.substringBefore(' ').substringBefore('\n').uppercase()
            return if (keyword in READ_KEYWORDS) {
                db.rawQuery(statement, null).use { cursor -> read(cursor, maxRows) }
            } else {
                db.execSQL(statement)
                val changes = db.rawQuery("SELECT changes()", null).use { if (it.moveToFirst()) it.getInt(0) else 0 }
                QueryResult(emptyList(), emptyList(), "OK — $changes row(s) changed.")
            }
        } finally {
            db.close()
        }
    }

    private fun read(cursor: Cursor, maxRows: Int): QueryResult {
        val columns = cursor.columnNames.toList()
        val rows = mutableListOf<List<String>>()
        var truncated = false
        while (cursor.moveToNext()) {
            if (rows.size == maxRows) { truncated = true; break }
            rows += columns.indices.map { index ->
                when (cursor.getType(index)) {
                    Cursor.FIELD_TYPE_NULL -> "NULL"
                    Cursor.FIELD_TYPE_BLOB -> "<blob ${cursor.getBlob(index).size} bytes>"
                    else -> cursor.getString(index)
                }
            }
        }
        val message = "${rows.size} row(s)" + if (truncated) " (truncated at $maxRows)" else ""
        return QueryResult(columns, rows, message, truncated)
    }

    private companion object {
        val READ_KEYWORDS = setOf("SELECT", "PRAGMA", "WITH", "EXPLAIN", "VALUES")
    }
}
