package com.ethereumagent.simulator.core

import java.util.logging.Level
import java.util.logging.Logger

/**
 * Centralised debug logger for the EVM Simulator pipeline with explicit per-level debug codes.
 *
 * Debug code prefixes by architectural level:
 *   DBG-UI-*   (SIM_UI)       : simulator-test-client Compose UI actions & rendered outputs
 *   DBG-SES-*  (SIM_SESSION)  : NativeTransferSessionSimulator session lifecycle
 *   DBG-INT-*  (SIM_INTENT)   : IntentRules validation, canonicalization & Keccak-256 hashing
 *   DBG-SNP-*  (SIM_SNAPSHOT) : RpcChainStateProvider block pinning & account state assembly
 *   DBG-RPC-*  (SIM_RPC)      : JsonRpcClient HTTP JSON-RPC transport (never logs endpoint URL)
 *   DBG-JNI-*  (SIM_REVM)     : RevmNativeEngine Kotlin<->JNI boundary
 *   DBG-RUST-* (SIM_REVM_RUST): Native Rust REVM 43.0.3 execution & InMemoryDB commits
 *   DBG-RPT-*  (SIM_REPORT)   : Cumulative SimulationReport assembly & invariant checks
 *
 * Filter all layers in logcat:
 *   adb logcat -s SIM_UI SIM_SESSION SIM_INTENT SIM_SNAPSHOT SIM_RPC SIM_REVM SIM_REVM_RUST SIM_REPORT
 */
object SimulatorLogger {

    // ── Layer tags ───────────────────────────────────────────────────────────
    const val TAG_UI        = "SIM_UI"        // Compose UI events & output
    const val TAG_SESSION   = "SIM_SESSION"   // NativeTransferSessionSimulator lifecycle
    const val TAG_INTENT    = "SIM_INTENT"    // IntentRules validation & hashing
    const val TAG_SNAPSHOT  = "SIM_SNAPSHOT"  // ChainStateProvider snapshot pinning & EOA checks
    const val TAG_RPC       = "SIM_RPC"       // JSON-RPC transport
    const val TAG_REVM      = "SIM_REVM"      // RevmNativeEngine JNI boundary
    const val TAG_REPORT    = "SIM_REPORT"    // Report assembly

    /** Pluggable backend. Replace with [androidBridge] on Android. */
    interface Bridge {
        fun d(tag: String, msg: String)
        fun i(tag: String, msg: String)
        fun w(tag: String, msg: String, t: Throwable? = null)
        fun e(tag: String, msg: String, t: Throwable? = null)
    }

    /** Default backend: java.util.logging (works in JVM unit tests). */
    private object JvmBridge : Bridge {
        private fun logger(tag: String) = Logger.getLogger(tag)
        override fun d(tag: String, msg: String)                   = logger(tag).fine(msg)
        override fun i(tag: String, msg: String)                   = logger(tag).info(msg)
        override fun w(tag: String, msg: String, t: Throwable?)    = if (t != null) logger(tag).log(Level.WARNING, msg, t) else logger(tag).warning(msg)
        override fun e(tag: String, msg: String, t: Throwable?)    = if (t != null) logger(tag).log(Level.SEVERE,  msg, t) else logger(tag).severe(msg)
    }

    @Volatile
    var bridge: Bridge = JvmBridge

    fun d(tag: String, msg: String)                       = bridge.d(tag, msg)
    fun i(tag: String, msg: String)                       = bridge.i(tag, msg)
    fun w(tag: String, msg: String, t: Throwable? = null) = bridge.w(tag, msg, t)
    fun e(tag: String, msg: String, t: Throwable? = null) = bridge.e(tag, msg, t)

    fun d(tag: String, code: String, msg: String)                       = bridge.d(tag, "[$code] $msg")
    fun i(tag: String, code: String, msg: String)                       = bridge.i(tag, "[$code] $msg")
    fun w(tag: String, code: String, msg: String, t: Throwable? = null) = bridge.w(tag, "[$code] $msg", t)
    fun e(tag: String, code: String, msg: String, t: Throwable? = null) = bridge.e(tag, "[$code] $msg", t)
}
