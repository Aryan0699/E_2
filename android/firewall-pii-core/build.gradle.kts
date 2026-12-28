plugins { alias(libs.plugins.kotlin.jvm) }

kotlin { jvmToolchain(17) }

dependencies {
    api(project(":firewall-pii-api"))
    implementation(libs.kotlinx.coroutines.core)
    implementation(libs.bouncycastle)
    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}
