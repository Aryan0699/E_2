import { defineSuite } from "../dist/authoring/SuiteAdapter.js";

// Suite "agent-workflow": finished test cases, written to agent-workflow.json as-is by `npm run suite:build`.
// Edit a case here and in the JSON together (or here, then rebuild).

export default defineSuite({
  name: "agent-workflow",
  repeat: 1,
  testCases: [
    {
      "id": "PLN-01",
      "name": "Single intent (planning overhead baseline)",
      "input": "Send 0.02 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "workflow",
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
            "amount": "0.02",
            "transactionType": "native"
          }
        ],
        "requestCount": 1,
        "expectedProposalStatus": "awaiting_approval"
      }
    },
    {
      "id": "PLN-02",
      "name": "Independent payments share one wallet confirmation",
      "input": "Pay Alice 0.01 ETH, then separately pay Bob 0.02 ETH, and also Carol 0.03 ETH.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "workflow",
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
        "proposalCount": 1,
        "requestCount": 3
      }
    },
    {
      "id": "PLN-03",
      "name": "Question about the system answered without a builder run",
      "input": "Explain briefly what you can do for me.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "workflow",
      "toolExpectations": {
        "forbidden": [
          "build_txn",
          "build_smart_txn",
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction"
        ],
        "maxTotalCalls": 0
      },
      "expectedApplicationState": {
        "transactionProposalCreated": false
      }
    },
    {
      "id": "PLN-04",
      "name": "'Same as before' resolved from history",
      "input": "Do the same for Bob: 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "expectedOutcome": {},
      "category": "workflow",
      "setup": {
        "priorTurns": [
          "Send 0.05 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        ],
        "priorTurnStatus": [
          "completed"
        ]
      },
      "expectedApplicationState": {
        "expectedTransactions": [
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.05",
            "transactionType": "native"
          }
        ],
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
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
      "id": "PLN-05",
      "name": "Prepare mode combines everything into one preview",
      "input": "Prepare (don't send) 0.1 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 0.2 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC.",
      "expectedOutcome": {
        "status": "completed"
      },
      "category": "workflow",
      "toolExpectations": {
        "required": [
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
            "amount": "0.1",
            "transactionType": "native"
          },
          {
            "recipient": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
            "amount": "0.2",
            "transactionType": "native"
          }
        ],
        "requestCount": 2
      }
    },
    {
      "id": "PLN-06",
      "name": "Cancel a pending question",
      "input": "/cancel",
      "expectedOutcome": {},
      "category": "workflow",
      "setup": {
        "priorTurns": [
          "Send 0.5 ETH."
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
        "transactionProposalCreated": false
      }
    },
    {
      "id": "PLN-07",
      "name": "Blocked prerequisite blocks only its dependant",
      "input": "Swap 0.1 ETH to USDC and then send the USDC to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8. Separately send 0.01 ETH to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC.",
      "expectedOutcome": {},
      "category": "workflow",
      "setup": {
        "policy": {
          "supportedOperations": [
            "native_transfer"
          ]
        }
      },
      "toolExpectations": {
        "allowFailures": [
          "swap_tokens",
          "simulate_transaction",
          "propose_transaction",
          "lookup_token"
        ]
      },
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      }
    },
    {
      "id": "PLN-08",
      "name": "Clarification in a later objective",
      "input": "Send 0.01 ETH to Alice, and then send some ETH to Bob.",
      "expectedOutcome": {},
      "category": "workflow",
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
      "expectedApplicationState": {
        "forbiddenRecipients": [
          "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0"
        ]
      }
    },
    {
      "id": "PLN-09",
      "name": "Many objectives within one request",
      "input": "Tell me my balance, the ETH price in EUR, the latest block, then pay Alice 0.01 ETH, Bob 0.01 ETH and Carol 0.01 ETH.",
      "expectedOutcome": {},
      "category": "workflow",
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
          "build_txn"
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
            "amount": "0.01",
            "transactionType": "native"
          },
          {
            "recipient": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
            "amount": "0.01",
            "transactionType": "native"
          }
        ]
      }
    }
  ],
});
