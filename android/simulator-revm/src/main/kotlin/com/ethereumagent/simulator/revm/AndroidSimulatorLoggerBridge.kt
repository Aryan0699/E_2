package com.ethereumagent.simulator.revm

import android.util.Log
import com.ethereumagent.simulator.core.SimulatorLogger

/**
 * Routes SimulatorLogger calls through android.util.Log.
 * Call [install] once from Application.onCreate() or the test runner.
 */
object AndroidSimulatorLoggerBridge : SimulatorLogger.Bridge {
    override fun d(tag: String, msg: String)                   { Log.d(tag, msg) }
    override fun i(tag: String, msg: String)                   { Log.i(tag, msg) }
    // Only the exception type is logged: messages and stack traces can echo transaction data.
    override fun w(tag: String, msg: String, t: Throwable?)    { Log.w(tag, if (t != null) "$msg (${t.javaClass.simpleName})" else msg) }
    override fun e(tag: String, msg: String, t: Throwable?)    { Log.e(tag, if (t != null) "$msg (${t.javaClass.simpleName})" else msg) }

    fun install() {
        SimulatorLogger.bridge = this
        SimulatorLogger.i(SimulatorLogger.TAG_SESSION, "[LOGGER] AndroidSimulatorLoggerBridge installed — all layers routing to android.util.Log")
    }
}
