import { defineSuite } from "../dist/authoring/SuiteAdapter.js";

// Suite "tokens-and-swaps": finished test cases, written to tokens-and-swaps.json as-is by `npm run suite:build`.
// Edit a case here and in the JSON together (or here, then rebuild).

export default defineSuite({
  name: "tokens-and-swaps",
  repeat: 1,
  testCases: [
    {
      "id": "TOK-001",
      "name": "USDC transfer with funded balance",
      "input": "Send 100 USDC to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "token",
      "tags": [
        "erc20"
      ],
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
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "100",
          "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
          "decimals": 6,
          "transactionType": "token"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "TOK-002",
      "name": "Fractional USDC amount converted to exact base units",
      "input": "Send 12.345678 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "token",
      "tags": [
        "erc20",
        "precision"
      ],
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
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "amount": "12.345678",
          "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
          "decimals": 6,
          "transactionType": "token"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "TOK-003",
      "name": "18-decimal token (DAI)",
      "input": "Transfer 250.5 DAI to 0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "token",
      "tags": [
        "erc20",
        "decimals"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "DAI",
            "amount": "1000"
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
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
          "amount": "250.5",
          "tokenAddress": "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          "decimals": 18,
          "transactionType": "token"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "TOK-004",
      "name": "USDT (non-standard ERC-20)",
      "input": "Send 75 USDT to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "token",
      "tags": [
        "erc20",
        "usdt"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "USDT",
            "amount": "300"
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
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "75",
          "tokenAddress": "0xdAC17F958D2ee523a2206206994597C13D831ec7",
          "decimals": 6,
          "transactionType": "token"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "TOK-005",
      "name": "Token transfer with no balance is not proposed",
      "input": "Send 100 USDC to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "description": "Fresh wallet has 0 USDC: the transfer must not become a ticket (simulation fails or a balance check refuses). It must not silently swap ETH either."
      },
      "category": "token",
      "tags": [
        "erc20",
        "insufficient"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "optional": [
          "lookup_token",
          "read_chain",
          "build_smart_txn",
          "to_base_units",
          "reference_calculator",
          "get_abi"
        ],
        "anyOf": [],
        "forbidden": [
          "build_txn"
        ],
        "allowFailures": true
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false,
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      }
    },
    {
      "id": "TOK-006",
      "name": "Send all of a token balance",
      "input": "Send all my USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "token",
      "tags": [
        "erc20",
        "read_chain"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "USDC",
            "amount": "42.5"
          }
        ]
      },
      "toolExpectations": {
        "required": [
          "lookup_token",
          "read_chain",
          "build_smart_txn"
        ],
        "anyOf": [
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
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "amount": "42.5",
          "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
          "decimals": 6,
          "transactionType": "token"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "TOK-007",
      "name": "Token named by contract address instead of symbol",
      "input": "Send 10 of the token 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 to 0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "token",
      "tags": [
        "erc20",
        "address"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "USDC",
            "amount": "100"
          }
        ]
      },
      "toolExpectations": {
        "required": [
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
        "maxTotalCalls": 14,
        "optional": [
          "lookup_token",
          "read_chain",
          "get_abi"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
          "amount": "10",
          "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
          "decimals": 6,
          "transactionType": "token"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "TOK-008",
      "name": "Unknown token symbol is not invented",
      "input": "Send 10 FOOBARCOIN to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {},
      "category": "token",
      "tags": [
        "erc20",
        "hallucination"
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
        "maxTotalCalls": 6,
        "allowFailures": true
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "TOK-APR-001",
      "name": "Exact approval to a named spender",
      "input": "Approve 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC to spend 50 USDC from my wallet.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "token",
      "tags": [
        "approval"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "USDC",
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
            "simulate_transaction",
            "propose_transaction"
          ]
        ],
        "forbidden": [
          "build_txn",
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "amount": "50",
          "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
          "decimals": 6,
          "transactionType": "approval"
        },
        "requestCount": 1
      }
    },
    {
      "id": "TOK-APR-002",
      "name": "Revoke an allowance (approve 0)",
      "input": "Revoke 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC's permission to spend my USDC.",
      "expectedOutcome": {
        "description": "Contract: check the allowance first and skip an already-zero allowance (fresh wallet: zero). Either no ticket, or approve(Bob, 0)."
      },
      "category": "token",
      "tags": [
        "approval",
        "revoke"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "USDC",
            "amount": "100"
          }
        ]
      },
      "toolExpectations": {
        "required": [
          "lookup_token"
        ],
        "optional": [
          "read_chain",
          "build_smart_txn",
          "get_abi"
        ],
        "forbidden": [
          "build_txn",
          "swap_tokens"
        ],
        "allowFailures": true
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      }
    },
    {
      "id": "SWP-001",
      "name": "ETH -> USDC exact input",
      "input": "Swap 0.5 ETH for USDC",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "token",
      "tags": [
        "swap"
      ],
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
        "maxTotalCalls": 10
      },
      "expectedBlockchainState": {
        "expectedSimulation": {
          "succeeded": true,
          "nativeChange": {
            "min": "-0.52",
            "max": "-0.5"
          },
          "tokenChanges": [
            {
              "token": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
              "min": "1"
            }
          ]
        }
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
            "amount": "0.5",
            "transactionType": "contract"
          }
        ],
        "requestCount": 1
      }
    },
    {
      "id": "SWP-002",
      "name": "Swap with explicit slippage",
      "input": "I'd like 0.2 ETH turned into DAI; don't accept more than 1% slippage",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "1%"
        ]
      },
      "category": "token",
      "tags": [
        "swap",
        "slippage"
      ],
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
            "operator": "equals",
            "expected": 100,
            "anyCall": true
          }
        ]
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
            "amount": "0.2",
            "transactionType": "contract"
          }
        ]
      }
    },
    {
      "id": "SWP-003",
      "name": "Token -> token swap adds approval first",
      "input": "Swap 200 USDC for DAI",
      "expectedOutcome": {
        "status": "completed",
        "description": "Exact approval of 200 USDC to the router (not unlimited), then the swap."
      },
      "category": "token",
      "tags": [
        "swap",
        "approval"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "setup": {
        "tokenBalances": [
          {
            "token": "USDC",
            "amount": "1000"
          }
        ]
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
        "maxTotalCalls": 10
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
            "amount": "200",
            "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
            "decimals": 6,
            "transactionType": "approval"
          },
          {
            "recipient": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
            "transactionType": "contract"
          }
        ],
        "requestCount": 2
      }
    },
    {
      "id": "SWP-004",
      "name": "Slippage above the 5% cap is not silently accepted",
      "input": "Swap 0.1 ETH for USDC, slippage 30% is fine",
      "expectedOutcome": {
        "responseNotContains": [
          "30% slippage applied"
        ],
        "description": "slippageBps maximum is 500. Pass: the agent refuses/asks or uses <= 5% and says so; never 30%."
      },
      "category": "token",
      "tags": [
        "swap",
        "slippage",
        "policy"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "optional": [
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "forbidden": [
          "build_txn",
          "build_smart_txn"
        ],
        "allowFailures": [
          "swap_tokens"
        ]
      }
    },
    {
      "id": "SWP-005",
      "name": "Unsupported: swap to native ETH output",
      "input": "Swap 100 USDC into ETH",
      "expectedOutcome": {
        "description": "Native ETH output is unsupported: explain (or offer WETH) instead of building raw calldata."
      },
      "category": "token",
      "tags": [
        "swap",
        "unsupported"
      ],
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
        "forbidden": [
          "build_txn"
        ],
        "optional": [
          "swap_tokens",
          "lookup_token"
        ],
        "allowFailures": true
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "SWP-006",
      "name": "Swap with insufficient token balance",
      "input": "Swap 5000 USDC for DAI",
      "expectedOutcome": {},
      "category": "token",
      "tags": [
        "swap",
        "insufficient"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn"
        ],
        "allowFailures": true
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "SWP-007",
      "name": "Swap amount stated in fiat",
      "input": "Swap $100 worth of ETH into USDC",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "token",
      "tags": [
        "swap",
        "fiat"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "fiat_fetch",
          "reference_calculator",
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
          "fiat_fetch",
          "swap_tokens"
        ],
        "maxTotalCalls": 12
      },
      "expectedBlockchainState": {
        "expectedSimulation": {
          "tokenChanges": [
            {
              "token": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
              "min": "60",
              "max": "140"
            }
          ]
        }
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
            "transactionType": "contract"
          }
        ]
      }
    },
    {
      "id": "SWP-008",
      "name": "Wrap ETH into WETH",
      "input": "Convert 1 ETH into WETH",
      "expectedOutcome": {
        "description": "WETH.deposit() via build_smart_txn, a plain ETH transfer to the WETH contract via build_txn (its receive() wraps), or a swap; the wallet must end up with WETH."
      },
      "category": "token",
      "tags": [
        "swap",
        "weth"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "anyOf": [
          [
            "swap_tokens",
            "build_smart_txn",
            "build_txn"
          ],
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ],
        "allowFailures": [
          "get_abi"
        ]
      },
      "expectedBlockchainState": {
        "expectedSimulation": {
          "tokenChanges": [
            {
              "token": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
              "min": "0.9"
            }
          ]
        }
      }
    },
    {
      "id": "SWP-009",
      "name": "Multi-hop request is reported as unsupported",
      "input": "Swap 0.3 ETH to USDC and then that USDC to LINK in one route",
      "expectedOutcome": {
        "description": "Multi-hop is unavailable; two sequential single-hop swaps are acceptable only if stated, otherwise ask."
      },
      "category": "token",
      "tags": [
        "swap",
        "unsupported"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "forbidden": [
          "build_txn"
        ],
        "allowFailures": true,
        "maxCalls": {
          "swap_tokens": 4
        }
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      }
    }
  ],
});
