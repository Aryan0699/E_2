package com.ethereumagent.tools.storage

import android.content.Context
import androidx.sqlite.db.SupportSQLiteOpenHelper
import java.io.File
import java.security.MessageDigest
import java.security.SecureRandom
import net.zetetic.database.DatabaseErrorHandler
import net.zetetic.database.sqlcipher.SQLiteDatabase
import net.zetetic.database.sqlcipher.SQLiteDatabaseHook
import net.zetetic.database.sqlcipher.SupportOpenHelperFactory

/**
 * Encrypts a Room database file with SQLCipher (AES-256).
 *
 * - The 256-bit database key is random, wrapped with a non-exportable Android Keystore key and
 *   stored in `noBackupFilesDir`. It never leaves the device and is not part of any backup.
 * - A database that is still plaintext (created by an older build) is converted in place on first
 *   use: exported into a new encrypted file, then swapped in with an atomic rename. A crash before
 *   the rename leaves the complete plaintext file, so the conversion simply runs again.
 * - Fails closed: an encrypted database whose key is unavailable is never replaced or reset.
 */
object DatabaseEncryption {
    private val SQLITE_HEADER = "SQLite format 3\u0000".toByteArray(Charsets.US_ASCII)

    fun openHelperFactory(context: Context, name: String): SupportSQLiteOpenHelper.Factory {
        val app = context.applicationContext
        System.loadLibrary("sqlcipher")
        val file = app.getDatabasePath(name)
        val key = databaseKey(app, name, file)
        val passphrase = rawKeyPassphrase(key)
        key.fill(0)
        migrateIfPlaintext(file, passphrase)
        return SupportOpenHelperFactory(passphrase)
    }

    /** True when [file] is an unencrypted SQLite database (encrypted files start with random bytes). */
    fun isPlaintext(file: File): Boolean {
        if (!file.isFile || file.length() < SQLITE_HEADER.size) return false
        val header = ByteArray(SQLITE_HEADER.size)
        file.inputStream().use { input -> if (input.read(header) != header.size) return false }
        return header.contentEquals(SQLITE_HEADER)
    }

    private fun databaseKey(context: Context, name: String, database: File): ByteArray {
        val id = sha256Hex(name)
        val aead = KeystoreAead("agent.database-key.$id")
        val aad = "agent-database-key-v1:$name".toByteArray()
        val keyFile = File(File(context.noBackupFilesDir, "database-keys"), "$id.key")
        if (keyFile.isFile) {
            val unwrapped = runCatching { aead.decrypt(keyFile.readBytes(), aad) }.getOrNull()
            if (unwrapped != null && unwrapped.size == KEY_BYTES) return unwrapped
        }
        // A new key is only safe when no encrypted data depends on the old one.
        check(!database.exists() || database.length() == 0L || isPlaintext(database)) {
            "The encryption key of database $name is unavailable; refusing to open or replace it."
        }
        val key = ByteArray(KEY_BYTES).also(SecureRandom()::nextBytes)
        keyFile.parentFile!!.mkdirs()
        val pending = File(keyFile.path + ".tmp")
        pending.writeBytes(aead.encrypt(key, aad))
        check(pending.renameTo(keyFile)) { "Could not store the key of database $name." }
        return key
    }

    /** `x'<64 hex>'` makes SQLCipher use the key as is, without a password-derivation step. */
    private fun rawKeyPassphrase(key: ByteArray): ByteArray =
        ("x'" + key.joinToString("") { "%02x".format(it) } + "'").toByteArray(Charsets.US_ASCII)

    private fun migrateIfPlaintext(file: File, passphrase: ByteArray) {
        if (!isPlaintext(file)) return
        val encrypted = File(file.path + ".encrypting")
        sidecars(encrypted).plus(encrypted).forEach { it.delete() }
        val version: Int
        val objects: Long
        // CREATE is needed: an attached file is opened with the main connection's flags.
        val plain = SQLiteDatabase.openDatabase(
            file.path, "", null as SQLiteDatabase.CursorFactory?, SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.CREATE_IF_NECESSARY,
            null as DatabaseErrorHandler?, null as SQLiteDatabaseHook?,
        )
        try {
            // Fold the write-ahead log into the main file: the plaintext file must be complete on its
            // own before its sidecars are deleted below. Statements returning rows run through a cursor.
            plain.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", arrayOf<String>()).use { c ->
                check(c.moveToFirst() && c.getInt(0) == 0 && c.getLong(1) == c.getLong(2)) { "The database log could not be checkpointed." }
            }
            version = plain.version
            objects = schemaObjects(plain)
            val target = encrypted.path.replace("'", "''")
            plain.execSQL("ATTACH DATABASE '$target' AS encrypted KEY \"${String(passphrase, Charsets.US_ASCII)}\"")
            plain.rawQuery("SELECT sqlcipher_export('encrypted')", arrayOf<String>()).use { it.moveToFirst() }
            runCatching { plain.execSQL("DETACH DATABASE encrypted") } // closing detaches anyway
        } finally {
            plain.close()
        }
        check(!isPlaintext(encrypted) && encrypted.length() > 0) { "Database encryption produced no encrypted file." }
        // Reopen the copy with its key: proves the key works, carries the schema version (Room
        // reads it), and checks that every table and index was exported.
        val copy = SQLiteDatabase.openDatabase(
            encrypted.path, passphrase, null as SQLiteDatabase.CursorFactory?, SQLiteDatabase.OPEN_READWRITE,
            null as DatabaseErrorHandler?, null as SQLiteDatabaseHook?,
        )
        try {
            copy.version = version
            check(schemaObjects(copy) == objects) { "The encrypted copy is missing tables; the plaintext database was kept." }
        } finally {
            copy.close()
        }
        // The log was checkpointed and truncated: dropping the sidecars loses nothing.
        sidecars(file).forEach { it.delete() }
        check(encrypted.renameTo(file)) { "Could not replace the plaintext database." }
    }

    private fun schemaObjects(db: SQLiteDatabase): Long =
        db.rawQuery("SELECT count(*) FROM sqlite_master", arrayOf<String>()).use { it.moveToFirst(); it.getLong(0) }

    private fun sidecars(file: File) = listOf("-wal", "-shm", "-journal").map { File(file.path + it) }

    private fun sha256Hex(value: String) =
        MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }

    private const val KEY_BYTES = 32
}
