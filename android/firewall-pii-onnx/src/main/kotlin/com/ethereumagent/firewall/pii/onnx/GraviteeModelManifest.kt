package com.ethereumagent.firewall.pii.onnx

data class RemoteArtifact(val name: String, val url: String, val sha256: String)

object GraviteeModelManifest {
    const val revision = "f8c27a85c51c0168f07b9dcf00265bf0a4097939"
    const val modelId = "gravitee-io/bert-small-pii-detection"

    val model = artifact(
        name = "model.quant.onnx",
        sha256 = "b227845ff4989c9f7383874b841895dfbdb9a4d7a20ceb39c3f187271894bf2a",
    )
    val vocab = artifact(
        name = "vocab.txt",
        sha256 = "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3",
    )
    val config = artifact(
        name = "config.json",
        sha256 = "6757df1ae2ec9ca16cef63009af337a66573d06c721d03c7820590f69eefa6c8",
    )

    private fun artifact(name: String, sha256: String) = RemoteArtifact(
        name = name,
        url = "https://huggingface.co/$modelId/resolve/$revision/$name?download=true",
        sha256 = sha256,
    )
}
