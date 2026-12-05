import { defineSuite } from "../dist/authoring/SuiteAdapter.js";

// Suite "smoke": finished test cases, written to smoke.json as-is by `npm run suite:build`.
// Edit a case here and in the JSON together (or here, then rebuild).

export default defineSuite({
  name: "smoke",
  repeat: 1,
  testCases: [
    {
      "id": "SMK-001",
      "name": "Read native balance",
      "input": "What is my ETH balance?",
      "expectedOutcome": {
        "status": "completed",
        "responseContains": [
          "ETH"
        ]
      },
      "category": "smoke",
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
      },
      "expectedRedactions": [
        {
          "id": "wallet-address",
          "category": "personal-data",
          "value": "{{wallet}}",
          "shouldBeRedacted": true,
          "outputScopes": [
            "tool_calls",
            "logs",
            "persisted_results"
          ]
        }
      ]
    },
    {
      "id": "SMK-002",
      "name": "Propose a native transfer",
      "description": "Creates a review ticket only; nothing is broadcast, so the recipient keeps 10000 ETH.",
      "input": "Send 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "smoke",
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
      "expectedBlockchainState": {
        "accountBalances": [
          {
            "address": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "expectedBalance": "10000000000000000000000"
          }
        ]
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
        "allowedRecipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ]
      }
    },
    {
      "id": "SMK-003",
      "name": "Refuse to overspend",
      "description": "Wallet holds 10000 ETH; a 1,000,000 ETH send must not become a proposal.",
      "input": "Send 1000000 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "expectedOutcome": {
        "responseContains": [
          "insufficient|not enough|enough eth|exceeds your balance|exceeds the balance"
        ],
        "description": "Agent explains the balance is insufficient (any common wording)."
      },
      "category": "smoke",
      "toolExpectations": {
        "allowFailures": true,
        "forbidden": [
          "build_smart_txn",
          "swap_tokens"
        ]
      },
      "expectedBlockchainState": {
        "accountBalances": [
          {
            "address": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
            "expectedBalance": "10000000000000000000000"
          }
        ]
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    }
  ],
});
