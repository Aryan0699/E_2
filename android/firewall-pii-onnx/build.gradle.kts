plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
}

android {
    namespace = "com.ethereumagent.firewall.pii.onnx"
    compileSdk = 34
    defaultConfig { minSdk = 31 }
}

kotlin { jvmToolchain(17) }

dependencies {
    api(project(":firewall-pii-api"))
    implementation(libs.androidx.core.ktx)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.onnxruntime.android)
    implementation(libs.okhttp)
    testImplementation(libs.junit)
}
