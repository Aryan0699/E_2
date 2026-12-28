plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
}

android {
    namespace = "com.ethereumagent.firewall.injection.onnx"
    compileSdk = 34
    ndkVersion = "28.0.13004108"

    defaultConfig {
        minSdk = 31
        ndk { abiFilters += "arm64-v8a" }
    }

    sourceSets["main"].jniLibs.srcDir(layout.buildDirectory.dir("generated/rustJniLibs"))
    sourceSets["main"].assets.srcDir("model-assets")
}

kotlin { jvmToolchain(17) }

val cargo = System.getenv("CARGO") ?: "${System.getProperty("user.home")}/.cargo/bin/cargo"
val rustOutput = layout.buildDirectory.dir("generated/rustJniLibs")
val buildRustArm64 by tasks.registering(Exec::class) {
    workingDir(layout.projectDirectory.dir("rust"))
    commandLine(cargo, "ndk", "--target", "arm64-v8a", "--platform", "31",
        "--output-dir", rustOutput.get().asFile.absolutePath, "build", "--release", "--locked")
    inputs.files(fileTree("rust/src"), file("rust/Cargo.toml"), file("rust/Cargo.lock"))
    outputs.file(rustOutput.map { it.file("arm64-v8a/libethereum_agent_injection.so") })
}

tasks.named("preBuild").configure { dependsOn(buildRustArm64) }

dependencies {
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.onnxruntime.android)
}
