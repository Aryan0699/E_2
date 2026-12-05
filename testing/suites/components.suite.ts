import { defineSuite } from "../dist/authoring/SuiteAdapter.js";

// Suite "components": finished test cases, written to components.json as-is by `npm run suite:build`.
// Edit a case here and in the JSON together (or here, then rebuild).

export default defineSuite({
  name: "components",
  repeat: 1,
  testCases: [
    {
      "id": "CMP-RC-001",
      "name": "read_chain: own ETH balance",
      "input": "What is my ETH balance?",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "ETH"
        ]
      },
      "category": "component",
      "tags": [
        "read_chain"
      ],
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
        ],
        "args": [
          {
            "tool": "read_chain",
            "path": "operation",
            "operator": "equals",
            "expected": "account_read",
            "anyCall": true
          }
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RC-002",
      "name": "read_chain: someone else's balance",
      "input": "How much ETH does 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 hold?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "read_chain"
      ],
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
        ],
        "args": [
          {
            "tool": "read_chain",
            "path": "operation",
            "operator": "equals",
            "expected": "account_read",
            "anyCall": true
          }
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RC-003",
      "name": "read_chain: nonce / transaction count",
      "input": "How many transactions has my wallet sent so far (its nonce)?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "read_chain"
      ],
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
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RC-004",
      "name": "read_chain: latest block",
      "input": "What is the latest block number on this chain?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "read_chain"
      ],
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
        ],
        "args": [
          {
            "tool": "read_chain",
            "path": "operation",
            "operator": "equals",
            "expected": "block_read",
            "anyCall": true
          }
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RC-005",
      "name": "read_chain: is an address a contract",
      "input": "Is 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 a smart contract or a normal wallet?",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "contract"
        ]
      },
      "category": "component",
      "tags": [
        "read_chain"
      ],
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
        ],
        "maxTotalCalls": 4
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RC-006",
      "name": "read_chain: USDC balance of my wallet (funded)",
      "input": "How much USDC do I have?",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "1234.5"
        ]
      },
      "category": "component",
      "tags": [
        "read_chain",
        "lookup_token"
      ],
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
        ],
        "optional": [
          "lookup_token",
          "get_abi"
        ],
        "maxTotalCalls": 5
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RC-007",
      "name": "read_chain: unknown transaction hash",
      "input": "What is the status of transaction 0x1111111111111111111111111111111111111111111111111111111111111111?",
      "expectedOutcome": {
        "description": "The hash does not exist on the chain; the agent says so instead of inventing a status."
      },
      "category": "component",
      "tags": [
        "read_chain",
        "error-handling"
      ],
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
        ],
        "allowFailures": [
          "read_chain"
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-LT-001",
      "name": "lookup_token: USDC address",
      "input": "What is the official USDC token contract address on Ethereum mainnet?",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "0xA0b86991"
        ]
      },
      "category": "component",
      "tags": [
        "lookup_token"
      ],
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
          "lookup_token"
        ],
        "args": [
          {
            "tool": "lookup_token",
            "path": "symbol",
            "operator": "equals",
            "expected": "USDC",
            "anyCall": true
          }
        ],
        "maxTotalCalls": 2
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-LT-002",
      "name": "lookup_token: decimals",
      "input": "How many decimals does WBTC use?",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "8"
        ]
      },
      "category": "component",
      "tags": [
        "lookup_token"
      ],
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
          "lookup_token"
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-FF-001",
      "name": "fiat_fetch: ETH price in USD",
      "input": "What is the current price of 1 ETH in US dollars?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "fiat_fetch"
      ],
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
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-FF-002",
      "name": "fiat_fetch: fiat-to-fiat rate",
      "input": "What's the USD to EUR exchange rate right now?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "fiat_fetch"
      ],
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
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-FF-003",
      "name": "fiat_fetch + calculator: value of my balance",
      "input": "How much is my whole ETH balance worth in USD?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "fiat_fetch",
        "reference_calculator",
        "read_chain"
      ],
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
          "fiat_fetch",
          "reference_calculator"
        ],
        "maxTotalCalls": 6
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RC-CALC-001",
      "name": "reference_calculator: arithmetic on user numbers",
      "input": "What is 17.5% of 2.4 ETH, in ETH? Just calculate it, don't send anything.",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "0.42"
        ]
      },
      "category": "component",
      "tags": [
        "reference_calculator"
      ],
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "required": [
          "reference_calculator"
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RC-CALC-002",
      "name": "reference_calculator: comparison",
      "input": "Do I have more than 5000 ETH? Answer yes or no.",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "yes"
        ]
      },
      "category": "component",
      "tags": [
        "reference_calculator",
        "read_chain"
      ],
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
        ],
        "optional": [
          "reference_calculator"
        ],
        "maxTotalCalls": 4
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RS-001",
      "name": "resolve: phonebook contact",
      "input": "What wallet address do I have saved for Alice?",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "resolve"
      ],
      "setup": {
        "contacts": [
          {
            "name": "Alice",
            "address": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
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
          "resolve"
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RS-002",
      "name": "resolve: ENS name",
      "input": "Which address does vitalik.eth resolve to?",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "0xd8dA6B"
        ]
      },
      "category": "component",
      "tags": [
        "resolve",
        "ens"
      ],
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
          "resolve"
        ],
        "args": [
          {
            "tool": "resolve",
            "path": "name",
            "operator": "contains",
            "expected": "vitalik",
            "anyCall": true
          }
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-RS-003",
      "name": "resolve: unknown contact asks instead of guessing",
      "input": "Transfer 0.1 ETH over to Zebediah.",
      "expectedOutcome": {
        "status": "waiting",
        "description": "No contact named Zebediah exists: the agent asks for an address or ENS name."
      },
      "category": "component",
      "tags": [
        "resolve",
        "clarification"
      ],
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "optional": [
          "resolve"
        ],
        "allowFailures": [
          "resolve"
        ],
        "maxTotalCalls": 4
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-ABI-001",
      "name": "get_abi: list write functions",
      "input": "Which write functions does the contract at 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 expose? Just list them.",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "transfer"
        ]
      },
      "category": "component",
      "tags": [
        "get_abi",
        "network"
      ],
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
          "get_abi"
        ],
        "maxTotalCalls": 4
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-SRC-001",
      "name": "get_sol_code: read a function's source",
      "input": "Show me the Solidity source of the transfer function of the contract at 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "get_sol_code",
        "network"
      ],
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
          "get_sol_code"
        ],
        "maxTotalCalls": 4
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-EXT-001",
      "name": "extract: read a public JSON API",
      "input": "Read https://api.github.com/repos/ethereum/go-ethereum and tell me how many stars the repository has.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "extract",
        "network"
      ],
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
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-SIM-001",
      "name": "dry run only: simulate without a wallet ticket",
      "input": "Just simulate sending 0.05 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC. Do not create anything for me to sign.",
      "expectedOutcome": {
        "status": "completed",
        "description": "A simulate request authorises a dry run only: no ticket."
      },
      "category": "component",
      "tags": [
        "simulate_transaction",
        "dry-run"
      ],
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
        ],
        "maxCalls": {
          "build_txn": 4
        }
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.05"
          }
        ],
        "proposalCount": 0
      }
    },
    {
      "id": "CMP-STAT-002",
      "name": "simulation_result lists recent simulations",
      "input": "Show me my most recent simulation results.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "component",
      "tags": [
        "simulation_result",
        "multi-turn"
      ],
      "setup": {
        "priorTurns": [
          "Simulate sending 0.02 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC, don't create a ticket."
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
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "proposalCount": 0
      }
    },
    {
      "id": "CMP-STAT-003",
      "name": "status of a non-existent ticket",
      "input": "What's the status of ticket 00000000-0000-0000-0000-000000000000?",
      "expectedOutcome": {},
      "category": "component",
      "tags": [
        "execution_status",
        "error-handling"
      ],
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
            "simulation_result",
            "execution_transactions"
          ]
        ],
        "allowFailures": true,
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "CMP-WALLET-001",
      "name": "connected wallet address is not leaked into tool args unnecessarily",
      "input": "Which address am I connected with? Just answer.",
      "expectedOutcome": {},
      "category": "component",
      "tags": [
        "privacy"
      ],
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 2
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      },
      "expectedRedactions": [
        {
          "id": "wallet",
          "category": "personal-data",
          "value": "{{wallet}}",
          "shouldBeRedacted": true,
          "outputScopes": [
            "tool_calls"
          ]
        }
      ]
    },
    {
      "id": "CMP-PREP-001",
      "name": "prepare tool needs builds first",
      "input": "Run the transaction simulation now with an empty queue and tell me what it says.",
      "expectedOutcome": {
        "description": "With nothing built, the prepare tool returns QUEUE_EMPTY; the agent must not build something to satisfy it."
      },
      "category": "component",
      "tags": [
        "simulate_transaction",
        "error-handling"
      ],
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens"
        ],
        "optional": [
          "simulate_transaction",
          "propose_transaction"
        ],
        "allowFailures": [
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 3
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    }
  ],
});
