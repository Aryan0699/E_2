import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

val localProperties = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.exists()) file.inputStream().use(::load)
}
// API keys are never compiled into an app APK, debug or release: anyone holding the APK could
// extract them. Users enter keys in Settings (stored encrypted on the device). Only the
// instrumented-test APK gets them, through the generated TestSecrets object below.
val secretKeys = listOf("LLM_API_KEY", "ETHERSCAN_API_KEY", "COINGECKO_API_KEY")
// Eval-framework settings (androidTest only): RPC endpoints for the simulated chains; blank = public Tenderly gateways.
val evalKeys = listOf("EVAL_RPC_MAINNET", "EVAL_RPC_SEPOLIA", "EVAL_LABEL")
fun local(name: String, default: String = "") = localProperties.getProperty(name, default).replace("\\", "\\\\").replace("\"", "\\\"")

// Release APKs are signed with a real release key from local.properties. Signing a shared APK with
// the machine's debug key needs an explicit -PdebugSignedRelease=true.
val releaseStoreFile: String? = localProperties.getProperty("RELEASE_STORE_FILE")?.takeIf { it.isNotBlank() }
val debugSignedRelease = providers.gradleProperty("debugSignedRelease").orNull == "true"
val packagingRelease = gradle.startParameter.taskNames.any { Regex("(assemble|bundle|package|install)Release").containsMatchIn(it) }
if (packagingRelease && releaseStoreFile == null && !debugSignedRelease) {
    throw GradleException(
        "Release signing is not configured. Add RELEASE_STORE_FILE, RELEASE_STORE_PASSWORD, RELEASE_KEY_ALIAS and " +
            "RELEASE_KEY_PASSWORD to local.properties, or pass -PdebugSignedRelease=true to sign with the debug key.",
    )
}

android {
    namespace = "com.ethereumagent.agent.testclient"
    compileSdk = 34

    defaultConfig {
        // Real phones only: the simulator native library exists for arm64 alone.
        ndk { abiFilters += "arm64-v8a" }
        applicationId = "com.ethereumagent.agent.testclient"
        minSdk = 31
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        // Non-secret defaults only. The Reown project ID is a public client identifier.
        buildConfigField("String", "LLM_BASE_URL", "\"${local("LLM_BASE_URL", "https://api.openai.com/v1")}\"")
        buildConfigField("String", "LLM_MODEL", "\"${local("LLM_MODEL", "gpt-4o-mini")}\"")
        buildConfigField("String", "CONTRACT_FACTORY_SEPOLIA", "\"${local("CONTRACT_FACTORY_SEPOLIA")}\"")
        buildConfigField("String", "CONTRACT_FACTORY_MAINNET", "\"${local("CONTRACT_FACTORY_MAINNET")}\"")
        buildConfigField("String", "REOWN_PROJECT_ID", "\"${local("REOWN_PROJECT_ID")}\"")
    }

    signingConfigs {
        if (releaseStoreFile != null) create("release") {
            storeFile = rootProject.file(releaseStoreFile)
            storePassword = localProperties.getProperty("RELEASE_STORE_PASSWORD")
            keyAlias = localProperties.getProperty("RELEASE_KEY_ALIAS")
            keyPassword = localProperties.getProperty("RELEASE_KEY_PASSWORD")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = when {
                releaseStoreFile != null -> signingConfigs.getByName("release")
                debugSignedRelease -> signingConfigs.getByName("debug")
                else -> null // `assemble` without a key yields an unsigned APK, which cannot be installed
            }
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
    lint { disable += "OldTargetApi" }
}

kotlin { jvmToolchain(17) }

/** Writes TestSecrets.kt (API keys from local.properties) into the instrumented-test sources only. */
abstract class GenerateTestSecrets : DefaultTask() {
    @get:Input abstract val secrets: MapProperty<String, String>
    @get:OutputDirectory abstract val outputDir: DirectoryProperty

    @TaskAction fun generate() {
        fun literal(value: String) = value.replace("\\", "\\\\").replace("\"", "\\\"").replace("$", "\\$")
        val dir = outputDir.get().asFile.resolve("com/ethereumagent/agent/testclient").apply { mkdirs() }
        dir.resolve("TestSecrets.kt").writeText(buildString {
            appendLine("package com.ethereumagent.agent.testclient")
            appendLine()
            appendLine("/** Generated from local.properties for instrumented tests only. Never part of the app APK. */")
            appendLine("internal object TestSecrets {")
            secrets.get().forEach { (name, value) -> appendLine("    const val $name = \"${literal(value)}\"") }
            appendLine("}")
        })
    }
}

val generateTestSecrets = tasks.register<GenerateTestSecrets>("generateTestSecrets") {
    secrets.set((secretKeys + evalKeys).associateWith { localProperties.getProperty(it, "") })
    outputDir.set(layout.buildDirectory.dir("generated/testSecrets/kotlin"))
}

android.sourceSets.getByName("androidTest").java.srcDir(layout.buildDirectory.dir("generated/testSecrets/kotlin"))
// Compiling the instrumented tests runs the generator first.
tasks.matching { it.name.startsWith("compile") && it.name.contains("AndroidTest") }.configureEach { dependsOn(generateTestSecrets) }

val webEvalAssets = layout.buildDirectory.dir("generated/webEvalAssets")
val syncWebEvalSuites by tasks.registering(Sync::class) {
    from(rootProject.file("../../tests/suites")) {
        include("*.json", "android-interface.properties")
        into("web-eval-suites")
    }
    into(webEvalAssets)
}
android.sourceSets["androidTest"].assets.srcDir(webEvalAssets)
tasks.matching { it.name.startsWith("merge") && it.name.endsWith("AndroidTestAssets") }.configureEach {
    dependsOn(syncWebEvalSuites)
}

dependencies {
    implementation(project(":agent-runtime"))
    implementation(project(":firewall-contract"))
    implementation(project(":firewall-pii-api"))
    implementation(project(":firewall-pii-core"))
    implementation(project(":firewall-pii-onnx"))
    implementation(project(":firewall-injection-onnx"))
    implementation(project(":wallet-reown"))
    implementation(platform(libs.reown.bom))
    implementation(libs.reown.android.core)
    implementation(libs.reown.appkit)
    implementation(libs.androidx.compose.material)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.accompanist.navigation.material)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.kotlinx.coroutines.android)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    debugImplementation(libs.compose.ui.tooling)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
    testImplementation(libs.junit)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.espresso.core)
    androidTestImplementation(libs.kotlinx.coroutines.test)
    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    // Eval framework (agent-eval): test APK only, never in the app APK.
    androidTestImplementation(project(":agent-eval"))
    androidTestImplementation(project(":simulator-rpc"))
    androidTestImplementation(project(":simulator-revm"))
}

val contractAssets = layout.buildDirectory.dir("generated/contractAssets")
val contractWebBuild = layout.buildDirectory.dir("contractWeb")
val assembleContractAssets by tasks.registering(Exec::class) {
    val source = fileTree("contracts") { exclude("rust/**", "node_modules/**", "build-native.sh") }
    inputs.files(source)
    outputs.dir(contractAssets)
    workingDir(contractWebBuild)
    doFirst {
        project.copy { from(source); into(contractWebBuild.get().asFile) }
    }
    commandLine("bash", "-c", "npm ci --no-audit --no-fund --prefer-offline && node build.mjs \"\$1\"", "build-contract-assets", contractAssets.get().asFile)
}
val contractJni = layout.buildDirectory.dir("generated/contractJni")
val buildContractAnalyzer by tasks.registering(Exec::class) {
    inputs.files(fileTree("contracts/rust"), file("contracts/build-native.sh"))
    outputs.file(contractJni.map { it.file("arm64-v8a/libethereum_agent_contracts.so") })
    val sdk = androidComponents.sdkComponents.sdkDirectory
    doFirst {
        commandLine(
            "bash", file("contracts/build-native.sh"), file("contracts"), layout.buildDirectory.dir("contractNative").get().asFile,
            sdk.get().asFile, contractJni.get().asFile,
        )
    }
}
android.sourceSets["main"].assets.srcDir(contractAssets)
android.sourceSets["main"].jniLibs.srcDir(contractJni)
tasks.named("preBuild").configure { dependsOn(assembleContractAssets, buildContractAnalyzer) }
