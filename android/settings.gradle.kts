pluginManagement {
    repositories {
        google()
        mavenCentral()
        maven("https://jitpack.io")
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        maven("https://jitpack.io")
    }
}

rootProject.name = "ethereum-agent-android"

include(
    ":firewall-contract",
    ":firewall-pii-api",
    ":firewall-pii-core",
    ":firewall-pii-onnx",
    ":firewall-injection-onnx",
    ":firewall-ipc",
    ":firewall-daemon",
    ":firewall-test-client",
    ":simulator-contract",
    ":simulator-core",
    ":simulator-rpc",
    ":simulator-revm",
    ":simulator-test-client",
    ":wallet-contract",
    ":wallet-reown",
    ":wallet-test-client",
    ":agent-tools-contract",
    ":agent-tools-core",
    ":agent-tools-network",
    ":agent-tools-storage",
    ":agent-tools-runtime",
    ":agent-tools-test-client",
    ":agent-core",
    ":agent-llm-openai",
    ":agent-runtime",
    ":agent-test-client",
    // Behavioural eval engine; test-only (androidTestImplementation of :agent-test-client).
    ":agent-eval",
)
