# Reown wallet test client

This APK is a standalone feasibility client for WalletConnect-compatible wallet apps. It requests `eth_sendTransaction`; the connected wallet performs the final approval, signing, and broadcast.

## Configure

Create or update `source/android/local.properties` without committing it:

```properties
sdk.dir=/path/to/Android/Sdk
REOWN_PROJECT_ID=your_reown_dashboard_project_id
```

The project ID is embedded in the debug APK because AppKit requires it at runtime, but the application does not display or log it. Without it, the APK builds and shows a setup-required screen.

## Build and install

From `android/`:

```shell
./gradlew :wallet-test-client:assembleDebug
adb install -r wallet-test-client/build/outputs/apk/debug/wallet-test-client-debug.apk
```

Connect a wallet, select Sepolia, load the example, replace the recipient/value if needed, and inspect the generated EIP-1193 parameters before pressing **Request Wallet Approval**. Mainnet requests require a separate real-funds acknowledgement.

The client does not simulate, retry, monitor receipts, or report transactions to the daemon/orchestrator.
