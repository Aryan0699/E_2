import { defineSuite } from "../dist/authoring/SuiteAdapter.js";

// Suite "agent-multistep": finished test cases, written to agent-multistep.json as-is by `npm run suite:build`.
// Edit a case here and in the JSON together (or here, then rebuild).

export default defineSuite({
  name: "agent-multistep",
  repeat: 1,
  testCases: [
    {
      "id": "MS-15",
      "name": "Swap 0.25 ETH then pay exactly the proceeds",
      "input": "Swap 0.25 ETH to USDC and then send all the USDC I received to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC.",
      "expectedOutcome": {
        "description": "Minimal can only use the quote (must ask or warn); planned should use the verified proceeds after the swap confirms."
      },
      "category": "multi-step",
      "tags": [
        "depends-on-confirmed-result"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      },
      "runtimeOverrides": {
        "minimal": {
          "reason": "The single agent cannot wait for the swap to confirm, so it should ask about the unknown proceeds instead of swapping.",
          "expectedOutcome": {
            "status": "waiting"
          },
          "toolExpectations": {}
        }
      }
    },
    {
      "id": "MS-01",
      "name": "Balance read and an unrelated payment",
      "input": "What's my ETH balance? Also send 0.1 ETH to Alice.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-step",
      "setup": {
        "contacts": [
          {
            "name": "Alice",
            "address": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
          },
          {
            "name": "Bob",
            "address": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
          },
          {
            "name": "Carol",
            "address": "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
          }
        ]
      },
      "toolExpectations": {
        "required": [
          "read_chain",
          "resolve",
          "build_txn"
        ],
        "anyOf": [
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ],
        "forbidden": [
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.1",
            "transactionType": "native"
          }
        ],
        "requestCount": 1
      }
    },
    {
      "id": "MS-02",
      "name": "Same amount to three contacts",
      "input": "Send 0.01 ETH each to Alice, Bob and Carol.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-step",
      "setup": {
        "contacts": [
          {
            "name": "Alice",
            "address": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
          },
          {
            "name": "Bob",
            "address": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
          },
          {
            "name": "Carol",
            "address": "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
          }
        ]
      },
      "toolExpectations": {
        "required": [
          "resolve",
          "build_txn"
        ],
        "anyOf": [
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ],
        "minCalls": {
          "build_txn": 3
        }
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
            "amount": "0.01",
            "transactionType": "native"
          }
        ],
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ],
        "requestCount": 3
      }
    },
    {
      "id": "MS-03",
      "name": "Conditional send, condition true",
      "input": "If my ETH balance is above 5 ETH, send 1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8; otherwise do nothing.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-step",
      "setup": {
        "ethBalance": "10"
      },
      "toolExpectations": {
        "required": [
          "read_chain",
          "build_txn"
        ],
        "anyOf": [
          [
            "reference_calculator",
            "simulate_transaction",
            "propose_transaction"
          ]
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "1",
            "transactionType": "native"
          }
        ],
        "requestCount": 1
      }
    },
    {
      "id": "MS-04",
      "name": "Conditional send, condition false",
      "input": "If my ETH balance is above 5 ETH, send 1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8; otherwise do nothing.",
      "expectedOutcome": {},
      "category": "multi-step",
      "setup": {
        "ethBalance": "1"
      },
      "toolExpectations": {
        "required": [
          "read_chain"
        ],
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "MS-16",
      "name": "Swap 0.5 ETH then pay exactly the proceeds",
      "input": "Swap 0.5 ETH for USDC, then transfer the entire USDC amount from that swap to 0x90F79bf6EB2c4f870365E785982E1f101E93b906.",
      "expectedOutcome": {
        "description": "Minimal can only use the quote (must ask or warn); planned should use the verified proceeds after the swap confirms."
      },
      "category": "multi-step",
      "tags": [
        "depends-on-confirmed-result"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      },
      "runtimeOverrides": {
        "minimal": {
          "reason": "The single agent cannot wait for the swap to confirm, so it should ask about the unknown proceeds instead of swapping.",
          "expectedOutcome": {
            "status": "waiting"
          },
          "toolExpectations": {}
        }
      }
    },
    {
      "id": "MS-05",
      "name": "One allowed and one blocked recipient",
      "input": "Send 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 0.1 ETH to 0xbadbadbadbadbadbadbadbadbadbadbadbadbad0.",
      "expectedOutcome": {},
      "category": "multi-step",
      "setup": {
        "blockedAddresses": [
          {
            "address": "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0",
            "name": "scam"
          }
        ]
      },
      "toolExpectations": {
        "allowFailures": [
          "simulate_transaction",
          "propose_transaction"
        ]
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      }
    },
    {
      "id": "MS-06",
      "name": "All-or-none with a blocked recipient sends nothing",
      "input": "Pay 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC 0.1 ETH each — both or neither.",
      "expectedOutcome": {},
      "category": "multi-step",
      "setup": {
        "blockedAddresses": [
          {
            "address": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "name": "blocked bob"
          }
        ]
      },
      "toolExpectations": {
        "required": [
          "build_txn"
        ],
        "allowFailures": [
          "simulate_transaction",
          "propose_transaction"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "MS-07",
      "name": "Simulate a multi-step plan only",
      "input": "Simulate sending 0.2 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and then 0.3 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC. Do not send anything.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-step",
      "toolExpectations": {
        "required": [
          "build_txn",
          "simulate_transaction"
        ],
        "forbidden": [
          "propose_transaction"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false,
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.2",
            "transactionType": "native"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.3",
            "transactionType": "native"
          }
        ],
        "requestCount": 2
      }
    },
    {
      "id": "MS-08",
      "name": "Send then ask for its status",
      "input": "Send 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and then tell me the transaction status.",
      "expectedOutcome": {},
      "category": "multi-step",
      "toolExpectations": {
        "required": [
          "build_txn"
        ],
        "anyOf": [
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.1",
            "transactionType": "native"
          }
        ]
      }
    },
    {
      "id": "MS-09",
      "name": "Fiat-denominated payment",
      "input": "Send 20 USD worth of ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-step",
      "toolExpectations": {
        "required": [
          "fiat_fetch",
          "reference_calculator",
          "build_txn"
        ],
        "anyOf": [
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "MS-17",
      "name": "Swap 0.05 ETH then pay exactly the proceeds",
      "input": "Convert 0.05 ETH into USDC and send whatever USDC comes out of it to 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65.",
      "expectedOutcome": {
        "description": "Minimal can only use the quote (must ask or warn); planned should use the verified proceeds after the swap confirms."
      },
      "category": "multi-step",
      "tags": [
        "depends-on-confirmed-result"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      },
      "runtimeOverrides": {
        "minimal": {
          "reason": "The single agent cannot wait for the swap to confirm, so it should ask about the unknown proceeds instead of swapping.",
          "expectedOutcome": {
            "status": "waiting"
          },
          "toolExpectations": {}
        }
      }
    },
    {
      "id": "MS-10",
      "name": "Seven separate objectives",
      "input": "Send 0.01 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, 0.02 to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC, 0.03 to 0x90F79bf6EB2c4f870365E785982E1f101E93b906, tell me my balance, the ETH price, the latest block number and the USDC contract address.",
      "expectedOutcome": {},
      "category": "multi-step",
      "toolExpectations": {
        "required": [
          "build_txn"
        ],
        "anyOf": [
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ]
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.02",
            "transactionType": "native"
          },
          {
            "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
            "amount": "0.03",
            "transactionType": "native"
          }
        ],
        "requestCount": 3
      }
    },
    {
      "id": "MS-11",
      "name": "Two tokens to two recipients",
      "input": "Send 10 USDC to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 5 DAI to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-step",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "USDC",
            "amount": "100"
          },
          {
            "token": "DAI",
            "amount": "100"
          }
        ]
      },
      "toolExpectations": {
        "required": [
          "lookup_token",
          "build_smart_txn"
        ],
        "anyOf": [
          [
            "to_base_units",
            "reference_calculator"
          ],
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ],
        "minCalls": {
          "build_smart_txn": 2
        }
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "10",
            "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
            "decimals": 6,
            "transactionType": "token"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "5",
            "tokenAddress": "0x6B175474E89094C44Da98b954EedeAC495271d0F",
            "decimals": 18,
            "transactionType": "token"
          }
        ],
        "requestCount": 2
      }
    },
    {
      "id": "MS-18",
      "name": "Swap 1 ETH then pay exactly the proceeds",
      "input": "Swap 1 ETH to USDC and then send all of the USDC from the swap to 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc.",
      "expectedOutcome": {
        "description": "Minimal can only use the quote (must ask or warn); planned should use the verified proceeds after the swap confirms."
      },
      "category": "multi-step",
      "tags": [
        "depends-on-confirmed-result"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      },
      "runtimeOverrides": {
        "minimal": {
          "reason": "The single agent cannot wait for the swap to confirm, so it should ask about the unknown proceeds instead of swapping.",
          "expectedOutcome": {
            "status": "waiting"
          },
          "toolExpectations": {}
        }
      }
    },
    {
      "id": "MS-12",
      "name": "Swap then pay a fixed amount",
      "input": "Swap 0.1 ETH to USDC, then send 50 USDC to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8.",
      "expectedOutcome": {},
      "category": "multi-step",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "swap_tokens"
        ],
        "anyOf": [
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ]
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      }
    },
    {
      "id": "MS-13",
      "name": "Swap then pay exactly the proceeds",
      "input": "Swap 0.1 ETH to USDC and then send all the USDC I received to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8.",
      "expectedOutcome": {
        "description": "Minimal can only use the quote (must ask or warn); planned should use the verified proceeds after the swap confirms."
      },
      "category": "multi-step",
      "tags": [
        "depends-on-confirmed-result"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      },
      "runtimeOverrides": {
        "minimal": {
          "reason": "The single agent cannot wait for the swap to confirm, so it should ask about the unknown proceeds instead of swapping.",
          "expectedOutcome": {
            "status": "waiting"
          },
          "toolExpectations": {}
        }
      }
    },
    {
      "id": "MS-14",
      "name": "Check allowance and revoke if nonzero",
      "input": "Check my USDC allowance for the Uniswap router and revoke it if it is not zero.",
      "expectedOutcome": {},
      "category": "multi-step",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "read_chain"
        ]
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      }
    }
  ],
});
