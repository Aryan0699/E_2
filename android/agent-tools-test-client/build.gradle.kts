import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.kotlin.compose)
}

val localProperties = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.exists()) file.inputStream().use(::load)
}
val etherscanApiKey = localProperties.getProperty("ETHERSCAN_API_KEY", "")
val coinGeckoApiKey = localProperties.getProperty("COINGECKO_API_KEY", "")

android {
    namespace = "com.ethereumagent.tools.testclient"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.ethereumagent.tools.testclient"
        minSdk = 31
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "ETHERSCAN_API_KEY", "\"$etherscanApiKey\"")
        buildConfigField("String", "COINGECKO_API_KEY", "\"$coinGeckoApiKey\"")
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
    lint { disable += "OldTargetApi" }
}

kotlin { jvmToolchain(17) }

dependencies {
    implementation(project(":agent-tools-runtime"))
    implementation(project(":agent-tools-core"))
    implementation(project(":agent-tools-network"))
    implementation(project(":firewall-ipc"))
    implementation(libs.okhttp)
    implementation(libs.androidx.room.runtime)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    debugImplementation(libs.compose.ui.tooling)
}
