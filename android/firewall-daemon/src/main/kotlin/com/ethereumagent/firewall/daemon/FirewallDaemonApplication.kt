package com.ethereumagent.firewall.daemon

import android.app.Application
import com.ethereumagent.firewall.pii.api.PiiRedactor
import com.ethereumagent.firewall.pii.core.CompositePiiRedactor
import com.ethereumagent.firewall.pii.core.EnsNameDetector
import com.ethereumagent.firewall.pii.core.HashDetector
import com.ethereumagent.firewall.pii.core.SecretDetector
import com.ethereumagent.firewall.pii.core.CryptoValueDetector
import com.ethereumagent.firewall.pii.core.EthereumAddressDetector
import com.ethereumagent.firewall.pii.core.InMemoryPlaceholderVault
import com.ethereumagent.firewall.pii.onnx.GraviteeOnnxPiiDetector
import com.ethereumagent.firewall.pii.onnx.VerifiedHttpModelProvisioner

class FirewallDaemonApplication : Application() {
    lateinit var redactor: PiiRedactor
        private set
    val vault = InMemoryPlaceholderVault()
    private lateinit var onnxDetector: GraviteeOnnxPiiDetector

    override fun onCreate() {
        super.onCreate()
        onnxDetector = GraviteeOnnxPiiDetector(VerifiedHttpModelProvisioner(this))
        redactor = CompositePiiRedactor(
            detectors = listOf(SecretDetector(), HashDetector(), EnsNameDetector(), EthereumAddressDetector(), CryptoValueDetector(), onnxDetector),
            vault = vault,
        )
    }

    override fun onTerminate() {
        onnxDetector.close()
        super.onTerminate()
    }
}
