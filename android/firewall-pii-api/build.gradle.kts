plugins { alias(libs.plugins.kotlin.jvm) }

kotlin { jvmToolchain(17) }

dependencies {
    implementation(project(":firewall-contract"))
    implementation(libs.kotlinx.coroutines.core)
}
