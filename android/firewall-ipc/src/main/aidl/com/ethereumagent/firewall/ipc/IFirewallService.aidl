package com.ethereumagent.firewall.ipc;

import com.ethereumagent.firewall.ipc.IFirewallCallback;

oneway interface IFirewallService {
    void process(String requestJson, IFirewallCallback callback);
    void reveal(String requestJson, IFirewallCallback callback);
}
