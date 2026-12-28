import org.gradle.api.tasks.Exec

plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.ethereumagent.simulator.revm"
    compileSdk = 34
    ndkVersion = "28.0.13004108"

    defaultConfig {
        minSdk = 31
        consumerProguardFiles("consumer-rules.pro")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        ndk { abiFilters += "arm64-v8a" }
    }

    sourceSets["main"].jniLibs.srcDir(layout.buildDirectory.dir("generated/rustJniLibs"))
}

kotlin { jvmToolchain(17) }

val cargo = System.getenv("CARGO")
    ?: "${System.getProperty("user.home")}/.cargo/bin/cargo"
val rustOutput = layout.buildDirectory.dir("generated/rustJniLibs")

val buildRustArm64 by tasks.registering(Exec::class) {
    workingDir(layout.projectDirectory.dir("rust"))
    commandLine(
        cargo,
        "ndk",
        "--target", "arm64-v8a",
        "--platform", "31",
        "--output-dir", rustOutput.get().asFile.absolutePath,
        "build",
        "--release",
        "--locked",
    )
    inputs.files(fileTree("rust/src"), file("rust/Cargo.toml"), file("rust/Cargo.lock"))
    outputs.file(rustOutput.map { it.file("arm64-v8a/libethereum_agent_revm.so") })
}

tasks.named("preBuild").configure { dependsOn(buildRustArm64) }

dependencies {
    api(project(":simulator-core"))
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    testImplementation(libs.junit)
    androidTestImplementation(project(":simulator-rpc"))
    androidTestImplementation(libs.okhttp)
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
}
