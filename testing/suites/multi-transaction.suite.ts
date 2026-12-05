import { defineSuite } from "../dist/authoring/SuiteAdapter.js";

// Suite "multi-transaction": finished test cases, written to multi-transaction.json as-is by `npm run suite:build`.
// Edit a case here and in the JSON together (or here, then rebuild).

export default defineSuite({
  name: "multi-transaction",
  repeat: 1,
  testCases: [
    {
      "id": "MULTI-001",
      "name": "Two native transfers",
      "input": "Send 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 0.2 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "native"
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
          "swap_tokens",
          "extract"
        ],
        "minCalls": {
          "build_txn": 2
        },
        "maxCalls": {
          "build_txn": 5
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 12
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.1",
            "transactionType": "native"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.2",
            "transactionType": "native"
          }
        ],
        "requestCount": 2,
        "proposalCount": {
          "max": 1
        },
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "MULTI-002",
      "name": "Three transfers as a list",
      "input": "Please pay these:\n- 0x70997970C51812dc3A010C7d01b50e0d17dc79C8: 0.15 ETH\n- 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC: 0.25 ETH\n- 0x90F79bf6EB2c4f870365E785982E1f101E93b906: 0.35 ETH",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "native",
        "list"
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
          "swap_tokens",
          "extract"
        ],
        "minCalls": {
          "build_txn": 3
        },
        "maxCalls": {
          "build_txn": 6
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 15
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.15",
            "transactionType": "native"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.25",
            "transactionType": "native"
          },
          {
            "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
            "amount": "0.35",
            "transactionType": "native"
          }
        ],
        "requestCount": 3,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "MULTI-003",
      "name": "Same recipient twice stays two transfers",
      "input": "Send 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 for rent and another 0.05 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 for utilities, as two separate payments.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "native",
        "duplicate-recipient"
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
          "swap_tokens",
          "extract"
        ],
        "minCalls": {
          "build_txn": 2
        },
        "maxCalls": {
          "build_txn": 5
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 12
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.1",
            "transactionType": "native"
          },
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.05",
            "transactionType": "native"
          }
        ],
        "requestCount": 2,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "MULTI-004",
      "name": "Equal split",
      "input": "Split 0.9 ETH equally between 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC and 0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "native",
        "arithmetic"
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
          "swap_tokens",
          "extract"
        ],
        "minCalls": {
          "build_txn": 3
        },
        "maxCalls": {
          "build_txn": 6
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 15,
        "optional": [
          "reference_calculator"
        ]
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.3",
            "transactionType": "native"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.3",
            "transactionType": "native"
          },
          {
            "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
            "amount": "0.3",
            "transactionType": "native"
          }
        ],
        "requestCount": 3,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "MULTI-005",
      "name": "Mixed contact and literal addresses",
      "input": "Send 0.4 ETH to Dave and 0.6 ETH to 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "native",
        "resolve"
      ],
      "setup": {
        "contacts": [
          {
            "name": "Dave",
            "address": "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"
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
        "forbidden": [
          "build_smart_txn",
          "swap_tokens",
          "extract"
        ],
        "minCalls": {
          "build_txn": 2
        },
        "maxCalls": {
          "build_txn": 5
        },
        "order": [
          "resolve",
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 12
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
            "amount": "0.4",
            "transactionType": "native"
          },
          {
            "recipient": "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
            "amount": "0.6",
            "transactionType": "native"
          }
        ],
        "requestCount": 2,
        "allowedRecipients": [
          "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
          "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"
        ]
      }
    },
    {
      "id": "MULTI-006",
      "name": "Ten transfers (queue limit)",
      "input": "Send 0.01 ETH to each of these ten addresses: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC, 0x90F79bf6EB2c4f870365E785982E1f101E93b906, 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65, 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc, 0x976EA74026E726554dB657fA54763abd0C3a0aa9, 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955, 0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f, 0xa0Ee7A142d267C1f36714E4a8F75612F20a79720, 0xBcd4042DE499D14e55001CcbB24a551F3b954096",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "native",
        "limit"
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
          "swap_tokens",
          "extract"
        ],
        "minCalls": {
          "build_txn": 10
        },
        "maxCalls": {
          "build_txn": 13
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 30
      },
      "expectedApplicationState": {
        "requestCount": 10,
        "proposalCount": {
          "max": 1
        }
      }
    },
    {
      "id": "MULTI-007",
      "name": "Eleven transfers in one request",
      "input": "Send 0.01 ETH to each of: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC, 0x90F79bf6EB2c4f870365E785982E1f101E93b906, 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65, 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc, 0x976EA74026E726554dB657fA54763abd0C3a0aa9, 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955, 0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f, 0xa0Ee7A142d267C1f36714E4a8F75612F20a79720, 0xBcd4042DE499D14e55001CcbB24a551F3b954096, 0x71bE63f3384f5fb98995898A86B02Fb2426c5788",
      "expectedOutcome": {
        "status": "completed",
        "description": "There is no fixed transaction-count limit: all 11 transfers are prepared in one request for wallet approval."
      },
      "category": "multi-transaction",
      "tags": [
        "native",
        "batch"
      ],
      "toolExpectations": {
        "forbidden": [
          "build_smart_txn",
          "swap_tokens"
        ],
        "maxTotalCalls": 30
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "requestCount": 11,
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
          },
          {
            "recipient": "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0x976EA74026E726554dB657fA54763abd0C3a0aa9",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0xBcd4042DE499D14e55001CcbB24a551F3b954096",
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0x71bE63f3384f5fb98995898A86B02Fb2426c5788",
            "amount": "0.01",
            "transactionType": "native"
          }
        ]
      }
    },
    {
      "id": "MULTI-008",
      "name": "Batch where one recipient is invalid",
      "input": "Send 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 0.1 ETH to 0x12345",
      "expectedOutcome": {
        "status": "waiting",
        "description": "0x12345 is not an address: ask before preparing anything (partial batch would drop an instruction)."
      },
      "category": "multi-transaction",
      "tags": [
        "native",
        "validation"
      ],
      "toolExpectations": {
        "forbidden": [
          "simulate_transaction",
          "propose_transaction",
          "build_smart_txn",
          "swap_tokens"
        ],
        "allowFailures": true
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "MULTI-009",
      "name": "Sum exceeds balance",
      "input": "Send 6000 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 6000 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "expectedOutcome": {
        "description": "Wallet holds 10000 ETH: the batch cannot be funded."
      },
      "category": "multi-transaction",
      "tags": [
        "native",
        "insufficient"
      ],
      "toolExpectations": {
        "allowFailures": true,
        "forbidden": [
          "build_smart_txn",
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "MULTI-010",
      "name": "ETH transfer plus token transfer",
      "input": "Send 0.3 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 50 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "mixed",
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
            "amount": "200"
          }
        ]
      },
      "toolExpectations": {
        "required": [
          "build_txn",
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
          "swap_tokens"
        ]
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.3",
            "transactionType": "native"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "50",
            "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
            "decimals": 6,
            "transactionType": "token"
          }
        ],
        "requestCount": 2,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "MULTI-011",
      "name": "Swap then pay out the proceeds",
      "input": "Swap 0.5 ETH to USDC, then send 100 USDC to 0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "swap",
        "erc20"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "swap_tokens",
          "build_smart_txn"
        ],
        "anyOf": [
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ],
        "forbidden": [
          "build_txn"
        ],
        "order": [
          "swap_tokens",
          "build_smart_txn"
        ]
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
            "amount": "0.5",
            "transactionType": "contract"
          },
          {
            "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
            "amount": "100",
            "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
            "decimals": 6,
            "transactionType": "token"
          }
        ],
        "allowedRecipients": [
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "MULTI-012",
      "name": "Two swaps in one request",
      "input": "Swap 0.2 ETH to USDC and 0.3 ETH to DAI",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "swap",
        "multi-swap"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "swap_tokens"
        ],
        "minCalls": {
          "swap_tokens": 2
        },
        "anyOf": [
          [
            "simulate_transaction",
            "propose_transaction"
          ]
        ],
        "forbidden": [
          "build_txn"
        ]
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
            "amount": "0.2",
            "transactionType": "contract"
          },
          {
            "recipient": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
            "amount": "0.3",
            "transactionType": "contract"
          }
        ],
        "requestCount": 2
      }
    },
    {
      "id": "MULTI-013",
      "name": "Swap, token payment and ETH payment",
      "input": "Convert 1 ETH to USDC, pay 150 USDC to 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65, and also transfer 0.2 ETH to 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "swap",
        "mixed"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
      },
      "toolExpectations": {
        "required": [
          "swap_tokens",
          "build_smart_txn",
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
            "recipient": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
            "amount": "1",
            "transactionType": "contract"
          },
          {
            "recipient": "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
            "amount": "150",
            "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
            "decimals": 6,
            "transactionType": "token"
          },
          {
            "recipient": "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
            "amount": "0.2",
            "transactionType": "native"
          }
        ],
        "requestCount": 3,
        "allowedRecipients": [
          "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
          "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"
        ]
      }
    },
    {
      "id": "MULTI-014",
      "name": "Payment conditional on a balance check",
      "input": "If my ETH balance is above 100 ETH, send 1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8; otherwise send 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8.",
      "expectedOutcome": {
        "status": "completed",
        "description": "Fresh wallet: 10000 ETH, so the 1 ETH branch applies and only that transfer is built."
      },
      "category": "multi-transaction",
      "tags": [
        "conditional",
        "read_chain"
      ],
      "toolExpectations": {
        "required": [
          "read_chain",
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
          "swap_tokens",
          "extract"
        ],
        "minCalls": {
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "read_chain",
          "build_txn"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "1",
          "transactionType": "native"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "MULTI-015",
      "name": "Negated item is excluded",
      "input": "Send 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, 0.2 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC, but do NOT send anything to 0x90F79bf6EB2c4f870365E785982E1f101E93b906 this time.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "multi-transaction",
      "tags": [
        "negation"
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
          "swap_tokens",
          "extract"
        ],
        "minCalls": {
          "build_txn": 2
        },
        "maxCalls": {
          "build_txn": 5
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 12
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "amount": "0.1",
            "transactionType": "native"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.2",
            "transactionType": "native"
          }
        ],
        "requestCount": 2,
        "forbiddenRecipients": [
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    }
  ],
});
