-keep class com.ethereumagent.simulator.revm.NativeRevmBridge { *; }
-keep class com.ethereumagent.simulator.revm.RevmForkReader {
    java.lang.String read(java.lang.String,java.lang.String,java.lang.String);
}
