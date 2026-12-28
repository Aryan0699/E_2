# Android REVM transaction simulator

The simulator runs native ETH transfers and swap-related contract calls locally with REVM. It reads a pinned Mainnet or Sepolia snapshot, then applies an ordered 1–10-step intent to one in-memory REVM database. It never signs, broadcasts, or mutates remote state.

## Modules

- `simulator-contract`: serializable v1 intent/report contracts and session interfaces.
- `simulator-core`: validation, desktop-compatible canonical hashing, lifecycle rules, and cumulative reports.
- `simulator-rpc`: read-only OkHttp JSON-RPC snapshot provider with one reorg retry.
- `simulator-revm`: JNI wrapper and the Rust crate pinned to REVM 43.0.3.
- `simulator-test-client`: standalone Compose manual-test APK.

No simulator module depends on the firewall/application modules.

## Build

Prerequisites are Rust stable, the `aarch64-linux-android` target, `cargo-ndk` 4.1.2, Android SDK 34, and NDK 28.0.13004108.

```shell
rustup target add aarch64-linux-android
cargo install cargo-ndk --version 4.1.2 --locked
ANDROID_HOME=/path/to/Android/Sdk ./gradlew :simulator-test-client:assembleDebug
```

Gradle builds only `arm64-v8a`, targets native API 31, and writes the generated `.so` under `simulator-revm/build/`. Generated native binaries are not source artifacts.

## Test

```shell
cargo test --manifest-path simulator-revm/rust/Cargo.toml --locked
./gradlew :simulator-core:test :simulator-rpc:test
ANDROID_HOME=/path/to/Android/Sdk ./gradlew :simulator-revm:connectedDebugAndroidTest
```

Install `simulator-test-client/build/outputs/apk/debug/simulator-test-client-debug.apk`, enter a Mainnet or Sepolia RPC endpoint, edit the complete intent if needed, and open a session. The endpoint stays in Compose memory and is never placed in a report, error, or log.

## Scope limits

Native transfer steps require code-empty recipients. Contract steps fetch bytecode and storage on demand at the pinned block hash. The Android agent admits contract steps for registered Uniswap V3 swaps, their allowance approvals, and revocations. The simulator handles EOA senders and returns the simulated gas, output, and logs for use by the policy and review layers.

The selected execution spec is explicit: Mainnet uses Osaka; Sepolia uses Osaka before timestamp `1791294816` and Amsterdam at or after it. Amsterdam can require more than the 21,000 default gas limit because of its state-gas rules; callers may provide a larger decimal `gas` value.
