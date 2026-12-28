plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

kotlin { jvmToolchain(17) }

dependencies {
    api(project(":agent-tools-core"))
    implementation(libs.okhttp)
    implementation(libs.bouncycastle)
    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.mockwebserver)
}

tasks.withType<Test>().configureEach { System.getProperty("liveEns")?.let { systemProperty("liveEns", it) } }
