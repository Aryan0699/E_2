plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.ethereumagent.firewall.daemon"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.ethereumagent.firewall.daemon"
        minSdk = 31
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
    }
    lint { disable += "OldTargetApi" }
}

kotlin { jvmToolchain(17) }

dependencies {
    implementation(project(":firewall-contract"))
    implementation(project(":firewall-pii-api"))
    implementation(project(":firewall-pii-core"))
    implementation(project(":firewall-pii-onnx"))
    implementation(project(":firewall-ipc"))
    implementation(libs.androidx.core.ktx)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
}
