plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.ethereumagent.firewall.ipc"
    compileSdk = 34
    defaultConfig { minSdk = 31 }
    buildFeatures { aidl = true }
}

kotlin { jvmToolchain(17) }

dependencies {
    api(project(":firewall-contract"))
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
}
