package com.ethereumagent.tools.storage

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface PolicyDao {
    @Query("SELECT * FROM policy_passphrase WHERE id = 1")
    suspend fun credential(): PolicyPassphraseEntity?

    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun insertCredential(credential: PolicyPassphraseEntity)

    @Query("SELECT COUNT(*) FROM transfer_policies")
    suspend fun policyCount(): Int

    @Query("SELECT * FROM transfer_policies WHERE userId = :user AND wallet = :wallet AND chainId = :chain")
    suspend fun policy(user: String, wallet: String, chain: Long): TransferPolicyEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun savePolicy(policy: TransferPolicyEntity)

    @Query("UPDATE policy_passphrase SET failedAttempts = :failures, lockedUntilMs = :lockedUntil, lastFailureMs = :lastFailure WHERE id = 1")
    suspend fun updateAttempts(failures: Int, lockedUntil: Long, lastFailure: Long): Int

    @Query("UPDATE policy_passphrase SET salt = :salt, verifier = :verifier, failedAttempts = 0, lockedUntilMs = 0 WHERE id = 1")
    suspend fun replaceCredential(salt: ByteArray, verifier: ByteArray): Int

    @Query("DELETE FROM transfer_policies")
    suspend fun deleteAllPolicies(): Int

    @Query("DELETE FROM policy_passphrase")
    suspend fun deleteCredential(): Int
}
