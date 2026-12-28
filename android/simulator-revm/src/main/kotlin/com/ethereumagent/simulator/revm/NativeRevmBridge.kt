package com.ethereumagent.simulator.revm

internal object NativeRevmBridge {
    init {
        System.loadLibrary("ethereum_agent_revm")
    }

    external fun nativeVersion(): String
    external fun nativeOpenSession(snapshotJson: String, reader: RevmForkReader?): Long
    external fun nativeRunStep(sessionHandle: Long, stepIndex: Long): String
    external fun nativeCloseSession(sessionHandle: Long)
}
