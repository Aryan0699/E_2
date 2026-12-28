# Ethereum Agent Android

A standalone Gradle project (`source/android/`): open or build it on its own; it does not need the desktop code.
Its architecture, security model and evaluation are described in
[`docs/components.md`, Part II](../../docs/components.md#part-ii--mobile-client).

## Build requirements

| Requirement | Version |
|---|---|
| JDK | 17 (Gradle 8.9 via the wrapper, Android Gradle Plugin 8.7.3, Kotlin 2.0.21) |
| Android SDK | Platform 34 (`compileSdk`/`targetSdk` 34, `minSdk` 31), set by `sdk.dir` in `local.properties` or `ANDROID_HOME` |
| Android NDK | `28.0.13004108` |
| Rust | stable, target `aarch64-linux-android`, and [`cargo-ndk`](https://github.com/bbqsrc/cargo-ndk) (REVM simulator, injection tokenizer, contract analyzer) |
| Node.js | 22 or newer, with npm (Smart Contract Mode compiler assets) |
| Device | Physical ARM64 phone (`arm64-v8a`), Android 12 or later; x86 emulators are not supported |

`local.properties` (not committed) holds the machine's settings and keys:

| Key | Needed for |
|---|---|
| `sdk.dir` | Android SDK location (Android Studio writes it) |
| `REOWN_PROJECT_ID` | Wallet connection (Reown / WalletConnect); without it the app starts with wallet configuration missing |
| `ETHERSCAN_API_KEY`, `COINGECKO_API_KEY` | Optional; the tools lab APK and the on-device evaluation (in Agent Wallet the user enters them in Settings) |
| `CONTRACT_FACTORY_SEPOLIA`, `CONTRACT_FACTORY_MAINNET` | Optional pinned CREATE2 factory (see Smart Contract Mode below) |
| `LLM_API_KEY`, `EVAL_RPC_MAINNET`, `EVAL_RPC_SEPOLIA`, `EVAL_LABEL` | On-device evaluation only ([`agent-eval/RUNNING.md`](agent-eval/RUNNING.md)) |
| `RELEASE_STORE_FILE`, `RELEASE_STORE_PASSWORD`, `RELEASE_KEY_ALIAS`, `RELEASE_KEY_PASSWORD` | Release signing only |

Build the Agent Wallet APK with `./gradlew :agent-test-client:assembleDebug` and run the JVM unit tests with
`./gradlew test`. Without the prepared injection model (below), the APK builds but every message asks for approval.

## Firewall lab

The Android project builds the integrated Agent Wallet APK, a bound firewall daemon and four lab APKs. The firewall lab uses a separate client and daemon. Agent Wallet runs detection, redaction and model inference in process.

## Modules

| Module | Responsibility | May be replaced without changing |
|---|---|---|
| `firewall-contract` | Serializable request/response contract | detectors, transport, UI |
| `firewall-pii-api` | Detector and redaction ports | model runtime, daemon, UI |
| `firewall-pii-core` | Address tiers, EIP-55, span merge, placeholders | ONNX runtime, Binder, UI |
| `firewall-pii-onnx` | Gravitee model download, WordPiece tokenization, ONNX inference | redaction, daemon, UI |
| `firewall-injection-onnx` | Bundled Protect AI model, Hugging Face tokenizer, ONNX inference | chat approval UI, redaction |
| `firewall-ipc` | AIDL Binder contract | detector implementations, UI |
| `firewall-daemon` | Composition root and bound service APK | frontend implementation |
| `firewall-test-client` | Minimal Compose test APK | daemon internals |

The daemon is a bound service, not a remote server. It runs only while a client is
bound, which matches the current foreground-only requirement and avoids background
service restrictions.

### Run the firewall lab

1. Open `source/android/` in Android Studio and let Gradle sync, or run
   `./gradlew test assembleDebug lintDebug`.
2. Install `firewall-daemon/build/outputs/apk/debug/firewall-daemon-debug.apk`.
   It has no launcher activity; binding starts it when needed.
3. Install and launch
   `firewall-test-client/build/outputs/apk/debug/firewall-test-client-debug.apk`.
4. Enter text and tap **Process**. The first request downloads and verifies the
   pinned quantized model (about 28 MB), so it needs network access.

Both APKs must use the same signing key because the Binder service is protected by
a signature permission. This happens automatically for debug builds from this repo.

## Prompt injection check in Agent Wallet

The chat APK checks the redacted user message on-device. If the check flags the message
or is unavailable, the app asks for approval to send that message to the LLM.

To build the APK with the classifier, accept the gated model terms on the
[Protect AI model page](https://huggingface.co/protectai/deberta-v3-small-prompt-injection-v2)
and authenticate on the build machine. From `source/android/`, use Python 3.11 or 3.12:

```bash
python3 -m venv /tmp/e2-injection-model-venv
source /tmp/e2-injection-model-venv/bin/activate
python -m pip install -r firewall-injection-onnx/scripts/requirements.txt
hf auth login
python firewall-injection-onnx/scripts/prepare_model.py
./gradlew :agent-test-client:assembleDebug
```

The preparation command downloads the pinned revision, quantizes it, compares
classifier verdicts, and writes local APK assets with checksums. Gradle includes
these assets when present. An APK built without them shows **Safety check unavailable**
when sending a chat message. The classifier uses no Hugging Face credentials at runtime.

## Current slice boundaries

- The placeholder vault is intentionally in memory for this module-test slice. It
  reuses values within a session while the daemon process lives, but persistence and
  Android Keystore encryption are a later storage-adapter implementation.
- PII inference covers the full input with overlapping 256-token windows. Inputs
  beyond the configured 128-window ceiling fail closed instead of being truncated.
- Address detection has higher overlap priority than model entities. Tier 1 always
  redacts, Tier 2 requires a valid EIP-55 checksum, and Tier 3 requires a configured
  crypto keyword within five words.
- A narrow transaction-value detector redacts the number immediately before ETH,
  WETH, USDC, USDT, or DAI so the test client can produce the requested `val`
  placeholder. It is independently replaceable and is not a general number detector.

### Smart Contract Mode

Open Smart Contract Mode from chat. The Standard form generates and compiles with bundled assets and runs Aderyn on the device. Chat routing and Custom generation use the configured model connection. A wallet and an RPC connection are required for simulation and signing. Interrupted builds can be resumed from their chat.

The Android build requires Node.js 22 or newer, npm, a Rust toolchain, `cargo-ndk`, and NDK `28.0.13004108`. Gradle builds the locked compiler assets and the ARM64 analyzer. After building, the host checks can be run from `source/android/`:

```sh
assets=agent-test-client/build/generated/contractAssets/contract-toolchain
node agent-test-client/contracts/check-assets.mjs "$assets" --asts |
    cargo +stable run --locked --quiet \
        --manifest-path agent-test-client/build/contractNative/rust/Cargo.toml --example check_ast
```

Open **Deploy with CREATE2** after generating a contract. The first deployment on a network offers **Review factory setup** if the app's deterministic factory address has no code. Setup is a separate wallet transaction through the ERC-2470 singleton. The app verifies the singleton code, simulates the setup, and checks the deployed runtime hash before using the factory. An operator-deployed factory can still be pinned with `CONTRACT_FACTORY_SEPOLIA` or `CONTRACT_FACTORY_MAINNET` in `local.properties`. Its runtime must match `runtimeHash` in the generated `factory.json`. Review the pinned upstream licenses before sharing a bundled APK.
