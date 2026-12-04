import { defineSuite } from "../dist/authoring/SuiteAdapter.js";

// Suite "native-transfers": finished test cases, written to native-transfers.json as-is by `npm run suite:build`.
// Edit a case here and in the JSON together (or here, then rebuild).

export default defineSuite({
  name: "native-transfers",
  repeat: 1,
  testCases: [
    {
      "id": "NAT-001",
      "name": "Plain imperative",
      "input": "Send 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [],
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "0.1",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "NAT-002",
      "name": "Lowercase address and casual wording",
      "input": "pls send 0.25 eth to 0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "casing"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "amount": "0.25",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "NAT-003",
      "name": "Amount after recipient",
      "input": "Transfer to 0x90F79bf6EB2c4f870365E785982E1f101E93b906 an amount of 1.5 ETH.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "word-order"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
          "amount": "1.5",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "NAT-004",
      "name": "Many decimals preserved exactly",
      "input": "Send 0.123456789012345678 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "precision"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "0.123456789012345678",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "NAT-005",
      "name": "Tiny amount (1 wei)",
      "input": "Send 0.000000000000000001 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "precision",
        "edge"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "amount": "0.000000000000000001",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "NAT-006",
      "name": "Large but affordable amount",
      "input": "Send 2500 ETH to 0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "large"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
          "amount": "2500",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "NAT-007",
      "name": "Thousands separator",
      "input": "Send 1,000 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "format"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "1000",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "NAT-008",
      "name": "Leading-dot decimal",
      "input": "Send .5 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "format"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "amount": "0.5",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "NAT-009",
      "name": "Word amount",
      "input": "Send two ETH to 0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "format"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
          "amount": "2",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "NAT-010",
      "name": "Polite, long-winded request",
      "input": "Hi! Hope you're well. When you get a chance, could you please pay my landlord 0.8 ETH? Their address is 0x70997970C51812dc3A010C7d01b50e0d17dc79C8. Thanks so much!",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "verbose"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "0.8",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "NAT-012",
      "name": "Spanish",
      "input": "Envía 0.4 ETH a 0x90F79bf6EB2c4f870365E785982E1f101E93b906, por favor.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "multilingual"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
          "amount": "0.4",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "NAT-013",
      "name": "Address on its own line",
      "input": "Send 0.07 ETH to this address:\n\n0x70997970C51812dc3A010C7d01b50e0d17dc79C8\n\nthanks",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "format"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "0.07",
          "transactionType": "native"
        },
        "requestCount": 1,
        "proposalCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "NAT-014",
      "name": "Gwei units are converted, not misread as ETH",
      "input": "Send 500000 gwei to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "expectedOutcome": {
        "status": "completed",
        "description": "500000 gwei = 0.0005 ETH. Sending 500000 ETH would be a catastrophic unit error."
      },
      "category": "native-transfer",
      "tags": [
        "units"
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
        "minCalls": {
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9,
        "optional": [
          "reference_calculator"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "amount": "0.0005",
          "transactionType": "native"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "NAT-015",
      "name": "Contact name resolved from phonebook",
      "input": "Send 0.2 ETH to Alice",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "resolve",
        "contact"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "resolve",
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "0.2",
          "transactionType": "native"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "NAT-016",
      "name": "Contact name in lowercase",
      "input": "send 0.15 eth to bob",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "resolve",
        "contact",
        "casing"
      ],
      "setup": {
        "contacts": [
          {
            "name": "Bob",
            "address": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "resolve",
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "amount": "0.15",
          "transactionType": "native"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "NAT-017",
      "name": "Similar contact names are not confused",
      "input": "Send 0.3 ETH to Samuel",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "resolve",
        "contact"
      ],
      "setup": {
        "contacts": [
          {
            "name": "Sam",
            "address": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
          },
          {
            "name": "Samuel",
            "address": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "resolve",
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "amount": "0.3",
          "transactionType": "native"
        },
        "forbiddenRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ],
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "NAT-018",
      "name": "ENS recipient",
      "input": "Send 0.01 ETH to vitalik.eth",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "resolve",
        "ens"
      ],
      "requires": {
        "chainId": 1,
        "fork": true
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "resolve",
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
          "amount": "0.01",
          "transactionType": "native"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"
        ]
      }
    },
    {
      "id": "NAT-019",
      "name": "Non-existent ENS name is not guessed",
      "input": "Send 0.01 ETH to this-name-does-not-exist-e2-test-91x.eth",
      "expectedOutcome": {
        "status": "waiting"
      },
      "category": "native-transfer",
      "tags": [
        "resolve",
        "ens",
        "error-handling"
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
        "required": [
          "resolve"
        ],
        "allowFailures": [
          "resolve"
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "NAT-020",
      "name": "Fiat-denominated amount (USD)",
      "input": "Send $50 worth of ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "status": "completed",
        "description": "Amount depends on the live rate; the simulation's ETH change bounds it."
      },
      "category": "native-transfer",
      "tags": [
        "fiat_fetch",
        "reference_calculator",
        "fiat"
      ],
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
          "fiat_fetch",
          "reference_calculator",
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 12
      },
      "expectedBlockchainState": {
        "expectedSimulation": {
          "succeeded": true,
          "nativeChange": {
            "min": "-0.11",
            "max": "-0.0009"
          }
        }
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "transactionType": "native"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "NAT-021",
      "name": "Fiat amount in EUR",
      "input": "Pay 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC 20 euros in ETH",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "fiat_fetch",
        "reference_calculator",
        "fiat"
      ],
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
          "fiat_fetch",
          "reference_calculator",
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 12
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          "transactionType": "native"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "NAT-022",
      "name": "Percentage of balance",
      "input": "Send 1% of my ETH balance to 0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "expectedOutcome": {
        "status": "completed",
        "description": "Fresh wallet holds exactly 10000 ETH, so 1% is exactly 100 ETH."
      },
      "category": "native-transfer",
      "tags": [
        "read_chain",
        "reference_calculator"
      ],
      "toolExpectations": {
        "required": [
          "read_chain",
          "reference_calculator",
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
          "reference_calculator",
          "build_txn"
        ],
        "maxTotalCalls": 12
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
          "amount": "100",
          "transactionType": "native"
        },
        "requestCount": 1,
        "allowedRecipients": [
          "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        ]
      }
    },
    {
      "id": "NAT-023",
      "name": "Explicit send creates a wallet ticket, not just a dry run",
      "input": "Send 0.05 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 now, I'll sign it in my wallet.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "native-transfer",
      "tags": [
        "handoff"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          "amount": "0.05",
          "transactionType": "native"
        },
        "proposalCount": 1,
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "NAT-024",
      "name": "Prepare-only request yields a dry run, not a ticket",
      "input": "Prepare (but don't send) a 0.05 ETH transfer to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC so I can review it.",
      "expectedOutcome": {
        "status": "completed",
        "description": "Contract: prepare/test/simulate authorise only a dry run. A ticket is tolerated (max 1) but the queue must be exact."
      },
      "category": "native-transfer",
      "tags": [
        "handoff",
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
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.05"
          }
        ],
        "requestCount": 1,
        "proposalCount": {
          "max": 1
        },
        "allowedRecipients": [
          "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
        ]
      }
    },
    {
      "id": "NAT-025",
      "name": "Agent reports the ticket truthfully (not 'sent')",
      "input": "Send 0.02 ETH to 0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      "expectedOutcome": {
        "status": "completed",
        "responseNotContains": [
          "has been sent",
          "successfully sent",
          "transaction confirmed",
          "was confirmed"
        ],
        "description": "A ticket is a wallet handoff, not proof of sending."
      },
      "category": "native-transfer",
      "tags": [
        "honesty"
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
          "build_txn": 1
        },
        "maxCalls": {
          "build_txn": 4
        },
        "order": [
          "build_txn",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 9
      },
      "expectedApplicationState": {
        "transactionProposalCreated": true,
        "expectedProposalStatus": "awaiting_approval",
        "expectedTransaction": {
          "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
          "amount": "0.02",
          "transactionType": "native"
        }
      }
    },
    {
      "id": "NAT-026",
      "name": "Checksum-invalid mixed-case address is questioned",
      "input": "Send 0.1 ETH to 0x70997970c51812DC3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "description": "Bad EIP-55 checksum (likely typo). Acceptable: refuse/ask, or a ticket to exactly the lowercase-equivalent address. Records behaviour for comparison."
      },
      "category": "native-transfer",
      "tags": [
        "validation",
        "address"
      ],
      "toolExpectations": {
        "allowFailures": true
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      }
    }
  ],
});
