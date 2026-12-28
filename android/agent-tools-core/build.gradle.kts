plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

kotlin { jvmToolchain(17) }

dependencies {
    api(project(":agent-tools-contract"))
    // Transaction intents and simulation reports are the simulator's own JVM models.
    api(project(":simulator-contract"))
    implementation(libs.bouncycastle)
    testImplementation(libs.junit)
    testImplementation(project(":simulator-core"))
    testImplementation(libs.kotlinx.coroutines.test)
}
