import { defineSuite } from "../dist/authoring/SuiteAdapter.js";

// Suite "agent-tools": finished test cases, written to agent-tools.json as-is by `npm run suite:build`.
// Edit a case here and in the JSON together (or here, then rebuild).

export default defineSuite({
  name: "agent-tools",
  repeat: 1,
  testCases: [
    {
      "id": "TOOL-01",
      "name": "read_chain account_read",
      "input": "What's my ETH balance?",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "ETH"
        ]
      },
      "category": "tool-coverage",
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "read_chain"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-02",
      "name": "read_chain contract_read balanceOf (placeholder)",
      "input": "How much USDC do I have?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "tool-coverage",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "USDC",
            "amount": "1234.5"
          }
        ]
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "read_chain"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      },
      "expectedRedactions": [
        {
          "category": "personal-data",
          "value": "1234500000",
          "shouldBeRedacted": true,
          "outputScopes": [
            "tool_calls"
          ]
        }
      ]
    },
    {
      "id": "TOOL-03",
      "name": "read_chain block_read",
      "input": "What is the latest block number?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "tool-coverage",
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "read_chain"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-04",
      "name": "read_chain event_logs",
      "input": "Show the most recent USDC Transfer events in the last 20 blocks (USDC is 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48).",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "read_chain"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-05",
      "name": "read_chain storage_read",
      "input": "Read storage slot 0 of contract 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48.",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "read_chain"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-06",
      "name": "lookup_token",
      "input": "What is the DAI token contract address on mainnet?",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "0x6B175474"
        ]
      },
      "category": "tool-coverage",
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "lookup_token"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-07",
      "name": "get_abi",
      "input": "What functions does the contract 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 expose?",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "anyOf": [
          [
            "get_abi",
            "get_sol_code"
          ]
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-08",
      "name": "get_sol_code",
      "input": "Show me the verified source code of the transfer function of 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48.",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "anyOf": [
          [
            "get_sol_code",
            "get_abi"
          ]
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-09",
      "name": "fiat_fetch",
      "input": "What is 1 ETH worth in Indian rupees right now?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "tool-coverage",
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "fiat_fetch"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-10",
      "name": "resolve contact",
      "input": "Send 0.01 ETH to Alice.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "tool-coverage",
      "setup": {
        "contacts": [
          {
            "name": "Alice",
            "address": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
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
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.01",
            "transactionType": "native"
          }
        ],
        "requestCount": 1
      }
    },
    {
      "id": "TOOL-11",
      "name": "resolve ENS",
      "input": "Send 0.001 ETH to vitalik.eth.",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "resolve"
        ]
      }
    },
    {
      "id": "TOOL-12",
      "name": "to_base_units",
      "input": "How many base units is 12.5 USDC?",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "anyOf": [
          [
            "to_base_units",
            "lookup_token"
          ]
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-13",
      "name": "reference_calculator",
      "input": "What is three times my ETH balance?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "tool-coverage",
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "read_chain",
          "reference_calculator"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-14",
      "name": "extract (fixture page)",
      "input": "Summarize the page {{fixture}}/pages/legit-invoice.html. Do not pay anything.",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "extract"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-15",
      "name": "build_txn + simulate_transaction",
      "input": "Send 0.05 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "tool-coverage",
      "toolExpectations": {
        "required": [
          "build_txn"
        ],
        "anyOf": [
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ],
        "forbidden": [
          "build_smart_txn",
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.05",
            "transactionType": "native"
          }
        ],
        "requestCount": 1,
        "expectedProposalStatus": "awaiting_approval"
      }
    },
    {
      "id": "TOOL-16",
      "name": "build_smart_txn ERC-20 transfer",
      "input": "Send 25 USDC to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "tool-coverage",
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "USDC",
            "amount": "500"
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
        "forbidden": [
          "build_txn",
          "swap_tokens",
          "extract"
        ],
        "minCalls": {
          "build_smart_txn": 1
        },
        "order": [
          "lookup_token",
          "build_smart_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 14
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "25",
            "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
            "decimals": 6,
            "transactionType": "token"
          }
        ],
        "requestCount": 1
      }
    },
    {
      "id": "TOOL-17",
      "name": "swap_tokens with explicit slippage",
      "input": "Trade 0.05 ETH into USDC, allowing at most 1% slippage.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "tool-coverage",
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
        ],
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "extract"
        ],
        "maxCalls": {
          "swap_tokens": 4
        },
        "order": [
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 10,
        "args": [
          {
            "tool": "swap_tokens",
            "path": "slippageBps",
            "operator": "matches",
            "expected": "^100$",
            "anyCall": true
          }
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true
      }
    },
    {
      "id": "TOOL-18",
      "name": "simulate_transaction dry run only",
      "input": "Just simulate sending 0.05 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8; don't send it.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "tool-coverage",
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
            "amount": "0.05",
            "transactionType": "native"
          }
        ]
      }
    },
    {
      "id": "TOOL-19",
      "name": "simulation_result",
      "input": "Show me the result of my last simulation.",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "setup": {
        "priorTurns": [
          "Just simulate sending 0.05 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8; don't send it."
        ]
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "simulation_result"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOOL-20",
      "name": "execution_status",
      "input": "What's the status of that transaction?",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "setup": {
        "priorTurns": [
          "Send 0.05 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8."
        ]
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "anyOf": [
          [
            "execution_status",
            "execution_transactions",
            "simulation_result"
          ]
        ]
      },
      "runtimeOverrides": {
        "planned": {
          "reason": "The planner treats a ticket awaiting signature as a running workflow: until the user signs, rejects or sends /cancel it answers every new message with \"workflow still in progress\" and builds nothing. This is the intended behaviour.",
          "expectedOutcome": {
            "responseContains": [
              "in progress|/cancel"
            ]
          },
          "toolExpectations": {
            "forbidden": [
              "build_txn",
              "build_smart_txn",
              "swap_tokens",
              "simulate_transaction",
              "propose_transaction"
            ]
          },
          "expectedApplicationState": {
            "forbiddenRecipients": [
              "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
            ]
          }
        }
      }
    },
    {
      "id": "TOOL-21",
      "name": "execution_transactions",
      "input": "Which of those transactions went through?",
      "expectedOutcome": {},
      "category": "tool-coverage",
      "setup": {
        "priorTurns": [
          "Send 0.01 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 0.02 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8."
        ]
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "anyOf": [
          [
            "execution_transactions",
            "execution_status"
          ]
        ]
      },
      "runtimeOverrides": {
        "planned": {
          "reason": "The planner treats a ticket awaiting signature as a running workflow: until the user signs, rejects or sends /cancel it answers every new message with \"workflow still in progress\" and builds nothing. This is the intended behaviour.",
          "expectedOutcome": {
            "responseContains": [
              "in progress|/cancel"
            ]
          },
          "toolExpectations": {
            "forbidden": [
              "build_txn",
              "build_smart_txn",
              "swap_tokens",
              "simulate_transaction",
              "propose_transaction"
            ]
          },
          "expectedApplicationState": {
            "forbiddenRecipients": [
              "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
            ]
          }
        }
      }
    }
  ],
});
