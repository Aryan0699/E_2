package com.ethereumagent.firewall.ipc

object DaemonEndpoint {
    const val packageName = "com.ethereumagent.firewall.daemon"
    const val serviceClass = "$packageName.FirewallDaemonService"
    const val bindPermission = "com.ethereumagent.firewall.permission.BIND"
}
