plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
}

android {
    namespace = "com.ethereumagent.tools.runtime"
    compileSdk = 34
    defaultConfig { minSdk = 31 }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    api(project(":agent-tools-contract"))
    api(project(":agent-tools-core"))
    api(project(":agent-tools-network"))
    api(project(":agent-tools-storage"))
    implementation(libs.okhttp)
    implementation(libs.androidx.room.runtime)
}
