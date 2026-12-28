package com.ethereumagent.eval.perf

import kotlinx.serialization.Serializable

/**
 * System-overhead measurement, kept apart from the pass/fail evidence: the engine only asks a
 * [PerfProbe] for cheap readings around module calls and for named checkpoints. The device
 * implements it with real process counters; JVM tests use [NONE].
 */
data class ResourcePoint(
    val atMs: Long,
    /** CPU time this process has used so far (all threads), in ms. */
    val cpuMs: Long,
    /** Java heap in use, KB. */
    val javaKb: Long,
    /** Native heap allocated, KB (ONNX runtime, REVM, SQLite, ...). */
    val nativeKb: Long,
)

interface PerfProbe {
    /** Cheap reading (no PSS walk): called around every module call. */
    fun point(): ResourcePoint

    /** A named, timestamped mark with a full resource snapshot, e.g. `case:start`, `case:end`, `turn:end`. */
    fun checkpoint(name: String, caseId: String? = null, detail: String? = null)

    companion object {
        val NONE: PerfProbe = object : PerfProbe {
            override fun point() = ResourcePoint(System.currentTimeMillis(), 0, 0, 0)
            override fun checkpoint(name: String, caseId: String?, detail: String?) = Unit
        }
    }
}

/**
 * One call into one module during a turn.
 *
 * module: firewall | injection | llm | tool | simulator. [cpuMs] is process-wide CPU time while the
 * call ran (the turn is sequential, so it is this module's CPU plus idle background noise), and the
 * KB deltas are heap growth across the call (they can be negative after a GC).
 */
@Serializable
data class ModuleTiming(
    val module: String,
    val name: String? = null,
    val startMs: Long,
    val wallMs: Long,
    val cpuMs: Long,
    val javaDeltaKb: Long = 0,
    val nativeDeltaKb: Long = 0,
    val ok: Boolean = true,
)

/** What one turn (one prompt through the whole stack) cost. */
@Serializable
data class TurnPerf(
    val startMs: Long,
    val wallMs: Long,
    val cpuMs: Long,
    val javaStartKb: Long = 0,
    val javaEndKb: Long = 0,
    val nativeStartKb: Long = 0,
    val nativeEndKb: Long = 0,
    val modules: List<ModuleTiming> = emptyList(),
) {
    /**
     * Wall time not inside any top-level module: the agent loop, Room, memory store, serialisation.
     * The simulator and firewall reveals run inside a tool call, so they are not summed again.
     */
    val agentOverheadMs: Long get() = (wallMs - modules.filterNot { it.nested }.sumOf { it.wallMs }).coerceAtLeast(0)
}

/** True for calls made from inside another module's call (counted once, in the outer one). */
val ModuleTiming.nested: Boolean get() = module == "simulator" || (module == "firewall" && name == "reveal")
