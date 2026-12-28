plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

kotlin { jvmToolchain(17) }

dependencies {
    api(project(":agent-tools-contract"))
    api(project(":agent-tools-core"))
    api(project(":firewall-contract"))
    api(libs.kotlinx.coroutines.core)
    api(libs.kotlinx.serialization.json)
    testImplementation(libs.junit)
    testImplementation(project(":firewall-pii-core"))
    testImplementation(libs.kotlinx.coroutines.test)
}
