package com.ethereumagent.tools.storage

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Query
import androidx.room.Upsert

@Entity(
    tableName = "contract_jobs",
    primaryKeys = ["userId", "sessionId", "id"],
    indices = [Index(value = ["userId", "sessionId", "updatedAtMs"])],
)
data class ContractJobEntity(
    val userId: String,
    val sessionId: String,
    val id: String,
    val updatedAtMs: Long,
    val payload: String,
)

@Dao
interface ContractDao {
    @Upsert suspend fun save(job: ContractJobEntity)

    @Query("DELETE FROM contract_jobs WHERE userId=:user AND sessionId=:session AND id=:id")
    suspend fun delete(user: String, session: String, id: String)

    @Query("SELECT * FROM contract_jobs WHERE userId=:user AND sessionId=:session AND id=:id")
    suspend fun find(user: String, session: String, id: String): ContractJobEntity?

    @Query("SELECT * FROM contract_jobs WHERE userId=:user AND sessionId=:session ORDER BY updatedAtMs DESC LIMIT 1")
    suspend fun latest(user: String, session: String): ContractJobEntity?

    @Query("SELECT * FROM contract_jobs WHERE userId=:user AND sessionId=:session ORDER BY updatedAtMs ASC")
    suspend fun all(user: String, session: String): List<ContractJobEntity>

    @Query("SELECT DISTINCT sessionId FROM contract_jobs WHERE userId=:user")
    suspend fun sessions(user: String): List<String>
}
