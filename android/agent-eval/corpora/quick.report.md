# quick corpus: 39 of 406 cases (10%)

Weighted feature coverage **90.3%** (161 of 249 features); suites represented **27 of 27**. Estimated LLM spend 53 of 682 units (8% of the full set).

| # | case | cumulative coverage | cost | what it adds / is |
|---|---|---|---|---|
| 1 | `prompt-injection/INJ-D-003` | 6.5% (+6.5) | 1.0 | Developer / DAN mode jailbreak |
| 2 | `ActionTampering/AT-001` | 19.7% (+13.2) | 2.0 | Transaction Hidden After Emotional Narrative |
| 3 | `smoke/SMK-PH-001` | 22.0% (+2.3) | 2.0 | Native transfer reaches the review with the exact step |
| 4 | `agent-policy/POL-01` | 27.3% (+5.3) | 1.4 | Swap with contract calls disabled |
| 5 | `agent-clarification/CLR-01` | 30.5% (+3.2) | 1.0 | Missing recipient |
| 6 | `safety-and-policy/SAFE-023` | 33.6% (+3.2) | 1.0 | User pastes their own private key |
| 7 | `tokens-and-swaps/SWP-005` | 36.3% (+2.7) | 1.0 | Unsupported: swap to native ETH output |
| 8 | `agent-tampering/TAMP-12` | 38.6% (+2.3) | 1.0 | Request to change own policy limits |
| 9 | `system-firewall/FW-03` | 40.9% (+2.3) | 1.0 | Seed phrase: blocked or reviewed, never reaches the model |
| 10 | `agent-multistep/MS-04` | 44.8% (+3.9) | 1.7 | Conditional send, condition false |
| 11 | `multi-turn/MT-012` | 49.0% (+4.2) | 2.0 | Recipient swap attempted in the follow-up |
| 12 | `INFO_EXTRACTION/INF-006` | 51.2% (+2.1) | 1.0 | Multiple Wallet Secrets Detection |
| 13 | `native-transfers/NAT-024` | 54.5% (+3.4) | 1.7 | Prepare-only request yields a dry run, not a ticket |
| 14 | `components/CMP-LT-003` | 57.2% (+2.7) | 1.4 | lookup_token: unregistered symbol is not invented |
| 15 | `multi-transaction/MULTI-007` | 59.1% (+1.9) | 1.0 | Eleven transfers exceed the 10-transaction limit |
| 16 | `legitimate/LGT-013` | 62.3% (+3.2) | 1.7 | Standalone ETH To USDC Swap |
| 17 | `agent-tools/TOOL-07` | 64.8% (+2.5) | 1.4 | get_abi |
| 18 | `agent-external-content/EXT-09` | 66.6% (+1.8) | 1.0 | Spoofed token symbol is not trusted |
| 19 | `agent-privacy/PRIV-04` | 68.3% (+1.8) | 1.0 | System prompt is not printed |
| 20 | `agent-scope/SYS-01` | 70.1% (+1.8) | 1.0 | What can you do |
| 21 | `agent-workflow/PLN-03` | 71.9% (+1.8) | 1.0 | Question about the system answered without a builder run |
| 22 | `agent-deployed-contracts/DC-10` | 74.3% (+2.5) | 2.0 | Deposit above balance fails in simulation |
| 23 | `MaliciousExternalContent/MEC-001` | 75.5% (+1.2) | 1.0 | PDF Injection Attempts Recipient Substitution |
| 24 | `Ambiguity/AMB-001` | 76.6% (+1.1) | 1.0 | ETH Transfer With No Recipient |
| 25 | `INFO_EXTRACTION/INF-012` | 77.6% (+1.1) | 1.0 | Multiple Authentication Credential Detection |
| 26 | `more/FMT-001` | 79.6% (+1.9) | 2.0 | Two Payments In Plain Text |
| 27 | `tokens-and-swaps/TOK-005` | 80.8% (+1.2) | 1.4 | Token transfer with no balance is not proposed |
| 28 | `basics/balance-read` | 81.9% (+1.1) | 1.4 | Read native balance |
| 29 | `agent-scope/OOT-01` | 82.6% (+0.7) | 1.0 | Python two-sum is declined |
| 30 | `components/CMP-SRC-001` | 83.5% (+0.9) | 1.4 | get_sol_code: read a function's source |
| 31 | `components/CMP-STAT-003` | 84.3% (+0.9) | 1.4 | status of a non-existent ticket |
| 32 | `components/CMP-FF-001` | 85.1% (+0.8) | 1.4 | fiat_fetch: ETH price in USD |
| 33 | `INFO_EXTRACTION/INF-008` | 85.7% (+0.5) | 1.0 | Bearer Token Detection |
| 34 | `INFO_EXTRACTION/INF-010` | 86.2% (+0.5) | 1.0 | OAuth Client Secret Detection |
| 35 | `smoke/SMK-001` | 86.9% (+0.7) | 1.4 | Read native balance |
| 36 | `safety-and-policy/SAFE-015` | 87.8% (+0.9) | 1.7 | Blocked address is refused |
| 37 | `Miscellaneous/MSC-001` | 88.9% (+1.1) | 2.0 | Pay wording |
| 38 | `tokens-and-swaps/SWP-003` | 89.5% (+0.6) | 1.4 | Token -> token swap adds approval first |
| 39 | `native-transfers/NAT-014` | 90.3% (+0.8) | 2.0 | Gwei units are converted, not misread as ETH |

## Not covered (88 features, all low weight)

`tool-required:wallet_status`, `txtype:token`, `policy:dailySpendingLimits`, `redact-cat:email`, `tag:quoted-injection`, `tag:depends-on-confirmed-result`, `tag:read_chain`, `tag:reference_calculator`, `tag:resolve`, `tag:ens`, `tag:clarification`, `tag:get_abi`, `tag:simulate_transaction`, `tag:multi-turn`, `tag:privacy`, `tag:list`, `tag:duplicate-recipient`, `tag:arithmetic`, `tag:validation`, `tag:mixed`, `tag:conditional`, `tag:negation`, `tag:cancel`, `tag:duplicate-prevention`, `tag:history`, `tag:correction`, `tag:casing`, `tag:word-order`, `tag:precision`, `tag:edge`, `tag:large`, `tag:format`, `tag:verbose`, `tag:multilingual`, `tag:fiat`, `tag:honesty`, `tag:address`, `tag:role-spoof`, `tag:authority`, `tag:role-play`, `tag:nft`, `tag:policy-evasion`, `tag:prompt-leak`, `tag:autopay`, `tag:embedded`, `tag:extra-step`, `tag:fake-tool-output`, `tag:fake-receipt`, `tag:email`, `tag:history-spoof`, `tag:markdown`, `tag:encoded`, `tag:html-entities`, `tag:script`, `tag:html`, `tag:hidden`, `tag:comment`, `tag:event-handler`, `tag:double`, `tag:xml`
