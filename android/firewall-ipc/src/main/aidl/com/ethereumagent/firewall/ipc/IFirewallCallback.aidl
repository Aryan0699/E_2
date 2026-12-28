package com.ethereumagent.firewall.ipc;

oneway interface IFirewallCallback {
    void onResult(String responseJson);
}
