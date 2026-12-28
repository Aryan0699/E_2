plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
}

android {
    namespace = "com.ethereumagent.agent.runtime"
    compileSdk = 34
    defaultConfig {
        minSdk = 31
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { jvmToolchain(17) }

dependencies {
    api(project(":agent-core"))
    api(project(":agent-llm-openai"))
    api(project(":agent-tools-runtime"))
    api(project(":wallet-contract"))
    api(project(":firewall-pii-api")) // PersistentPlaceholderVault implements the firewall's vault port
    implementation(project(":simulator-rpc"))
    implementation(project(":simulator-revm"))
    api(libs.androidx.room.runtime) // AgentRuntime.create exposes SupportSQLiteOpenHelper.Factory
    implementation(libs.androidx.room.ktx)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.okhttp)
    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.kotlinx.coroutines.test)
}
