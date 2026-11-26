# EVM Read Chain Tools

**Framework-independent, read-only EVM blockchain access using TypeScript, Viem, and Zod.**

## 1. Project Overview

EVM Read Chain Tools is a collection of six reusable TypeScript functions for retrieving information from Ethereum and other configured EVM-compatible blockchains.

The project provides a generic interface for reading:

1. Smart contract functions and bytecode
2. Account information
3. Transaction details and receipts
4. Block information
5. Smart contract event logs
6. Contract storage

The implementation uses:

- **TypeScript** for the application logic.
- **Viem** for blockchain RPC communication.
- **Zod** for runtime input validation.
- **dotenv** for environment-based RPC configuration.

The functions are independent of MCP and AI agent frameworks. They can be used directly by any TypeScript application or exposed through an MCP server using a separate adapter.

### Design goals

- Generic blockchain access without protocol-specific reader implementations.
- Runtime input validation using Zod.
- Read-only blockchain operations.
- Reusable functions with consistent response structures.
- Separation between blockchain logic and external tool frameworks.

---

## 2. Architecture

```text
              TypeScript Application
                       |
                       v
              Six Reader Functions
                       |
             +---------+---------+
             |         |         |
             v         v         v
          Zod       Handler    Common
         Schema                Utilities
             |         |
             +---------+
                       |
                       v
                  Viem Client
                       |
                       v
                   EVM RPC
                       |
                       v
                EVM Blockchain
```

### Project structure

```text
read_chain_tool/
│
├── src/
│   ├── clients/
│   │   └── viem-client.ts
│   │
│   ├── readers/
│   │   ├── account-read.ts
│   │   ├── block-read.ts
│   │   ├── common.ts
│   │   ├── contract-read.ts
│   │   ├── event-logs.ts
│   │   ├── storage-read.ts
│   │   └── transaction-read.ts
│   │
│   └── tests/
│       ├── account-read.smoke.ts
│       ├── block-read.smoke.ts
│       ├── contract-read.smoke.ts
│       ├── event-logs.smoke.ts
│       ├── storage-read.smoke.ts
│       └── transaction-read.smoke.ts
│
├── .env.example
├── README.md
├── package.json
└── tsconfig.json
```

### Common implementation components

| Component | Responsibility |
|---|---|
| `viem-client.ts` | Creates and provides configured Viem public clients |
| `common.ts` | Shared Zod primitives, block resolution, JSON serialization, success and error handling |
| Reader files | Validate input and perform the requested blockchain read |
| Test files | Exercise individual readers against a configured RPC endpoint |

---

# 3. The Six Reader Functions

## 3.1 `contract_read`

**File:** `src/readers/contract-read.ts`

**Schema:** `ContractReadSchema`

**Function:** `contractRead()`

### Purpose

Reads smart contract functions or retrieves contract bytecode.

It provides a generic way to interact with different smart contracts without implementing separate readers for individual protocols.

It supports two actions:

| Action | Description |
|---|---|
| `read_function` | Executes a contract function using its supplied ABI |
| `get_bytecode` | Retrieves bytecode deployed at a contract address |

### Input parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| `chain_id` | number | Yes | EVM network chain ID |
| `contract_address` | address | Yes | Smart contract address |
| `action` | string | Yes | `read_function` or `get_bytecode` |
| `abi` | array | For function reads | ABI describing the contract function |
| `function_name` | string | For function reads | Name of the function to execute |
| `args` | array | No | Arguments passed to the function; defaults to `[]` |
| `block_reference` | block reference | No | Blockchain state at which to execute the read |

### Example: Read an ERC-20 symbol

```typescript
import { contractRead } from "./readers/contract-read.js";

const result = await contractRead({
  chain_id: 11155111,
  contract_address: "0xYourContractAddress",
  action: "read_function",

  abi: [
    {
      type: "function",
      name: "symbol",
      stateMutability: "view",
      inputs: [],
      outputs: [
        { type: "string", name: "" }
      ]
    }
  ],

  function_name: "symbol",
  args: [],
  block_reference: "latest"
});

console.log(result);
```

### Example: Read a function with arguments

```typescript
const result = await contractRead({
  chain_id: 11155111,
  contract_address: "0xYourContractAddress",
  action: "read_function",

  abi: [
    {
      type: "function",
      name: "balanceOf",
      stateMutability: "view",
      inputs: [
        { name: "account", type: "address" }
      ],
      outputs: [
        { name: "", type: "uint256" }
      ]
    }
  ],

  function_name: "balanceOf",
  args: ["0xYourWalletAddress"]
});
```

### Example: Retrieve bytecode

```typescript
const result = await contractRead({
  chain_id: 11155111,
  contract_address: "0xYourContractAddress",
  action: "get_bytecode"
});
```

### Output

For a function read, the response contains:

- Operation status
- Chain ID
- Contract address
- Action
- Function name
- Arguments
- Returned function result
- Block provenance, where available

Example:

```json
{
  "success": true,
  "operation": "contract_read",
  "chain_id": 11155111,
  "data": {
    "action": "read_function",
    "contract_address": "0xYourContractAddress",
    "function_name": "symbol",
    "args": [],
    "result": "WETH"
  },
  "provenance": {
    "block_number": "123456",
    "block_hash": "0x...",
    "state_pinned": true
  }
}
```

The block values above are illustrative.

For bytecode retrieval, `data` contains:

- `bytecode`
- `has_code`
- `code_size_bytes`
- `contract_address`
- `action`

### Supported use cases

| Contract type | Example functions |
|---|---|
| ERC-20 | `symbol()`, `decimals()`, `balanceOf()`, `totalSupply()` |
| ERC-721 | `ownerOf()`, `tokenURI()` |
| ERC-1155 | `balanceOf()`, `uri()` |
| Uniswap | `token0()`, `token1()`, `getReserves()` |
| Custom contracts | ABI-compatible read functions |

**Important limitation:** The current implementation accepts arbitrary ABI entries and does not yet verify that the selected function is declared `view` or `pure`. This validation should be added before treating the interface as strictly read-only. A supplied ABI also cannot prove the actual behavior of deployed bytecode.

---

## 3.2 `account_read`

**File:** `src/readers/account-read.ts`

**Schema:** `AccountReadSchema`

**Function:** `accountRead()`

### Purpose

Retrieves information associated with an EVM account address.

It does not require a contract ABI.

The function supports retrieving:

- Native currency balance
- Account transaction nonce
- Account bytecode
- Basic code classification
- EIP-7702 delegation information

### Input parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| `chain_id` | number | Yes | EVM network chain ID |
| `address` | address | Yes | Account address |
| `include` | array | No | Selects which account information to retrieve |
| `block_reference` | block reference | No | State reference |

The `include` parameter accepts:

| Value | Information retrieved |
|---|---|
| `balance` | Native currency balance |
| `nonce` | Account transaction nonce |
| `code` | Account bytecode |
| `code_classification` | Code and EIP-7702 classification |

If `include` is omitted, all four values are requested.

### Example

```typescript
import { accountRead } from "./readers/account-read.js";

const result = await accountRead({
  chain_id: 11155111,
  address: "0xYourAccountAddress",
  include: [
    "balance",
    "nonce",
    "code",
    "code_classification"
  ],
  block_reference: "latest"
});

console.log(result);
```

### Output

Depending on the requested fields, the response contains:

- Account address
- Native balance
- Nonce
- Bytecode
- Code classification

Example:

```json
{
  "success": true,
  "operation": "account_read",
  "chain_id": 11155111,
  "data": {
    "address": "0xYourAccountAddress",
    "balance": {
      "raw": "1000000000000000000",
      "formatted_wei": "1000000000000000000"
    },
    "nonce": "5",
    "code": "0x",
    "classification": {
      "type": "no_code",
      "is_contract_code_present": false,
      "is_eip7702_delegated": false,
      "delegation_target": null
    }
  }
}
```

### Code classification

The current implementation uses three classifications:

| Classification | Meaning |
|---|---|
| `no_code` | No bytecode returned |
| `code_present` | Bytecode exists |
| `eip7702_delegated_account` | Code matches the recognized EIP-7702 delegation designator pattern |

The EIP-7702 delegation target is extracted when the expected code pattern is detected.

**Important limitations:**

- `formatted_wei` currently contains the same raw integer string as `raw`; it is not converted into ETH.
- Code presence does not identify a specific smart wallet such as Safe.
- An account with no code is not necessarily a conventional EOA.
- The classification is a basic code-based classification, not complete wallet identification.

---

## 3.3 `transaction_read`

**File:** `src/readers/transaction-read.ts`

**Schema:** `TransactionReadSchema`

**Function:** `transactionRead()`

### Purpose

Retrieves information about a blockchain transaction using its transaction hash.

It can retrieve:

- Transaction object
- Transaction receipt
- Confirmation information

The transaction and receipt are requested concurrently using `Promise.allSettled()`.

### Input parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| `chain_id` | number | Yes | EVM network chain ID |
| `transaction_hash` | hash | Yes | 32-byte transaction hash |
| `include` | array | No | Selects the information to retrieve |

The `include` parameter accepts:

| Value | Information retrieved |
|---|---|
| `transaction` | Transaction object |
| `receipt` | Transaction receipt |
| `confirmations` | Block inclusion and confirmation information |

If omitted, all three are requested.

### Example

```typescript
import { transactionRead } from "./readers/transaction-read.js";

const result = await transactionRead({
  chain_id: 11155111,
  transaction_hash: "0xYourTransactionHash",
  include: [
    "transaction",
    "receipt",
    "confirmations"
  ]
});

console.log(result);
```

### Output

The response may contain:

**Transaction information**

- Hash
- Sender
- Recipient
- Value
- Input/calldata
- Nonce
- Gas information
- Fee information

**Receipt information**

- Execution status
- Block number
- Block hash
- Gas used
- Logs
- Transaction index

**Confirmation information**

- Inclusion block number
- Inclusion block hash
- Transaction index
- Current head block
- Confirmation count

The confirmation count is calculated as:

```text
confirmations = current_head - inclusion_block + 1
```

### Transaction state

The current implementation returns one of the following state values:

| State | Meaning |
|---|---|
| `success` | Receipt reports successful execution |
| `reverted` | Receipt reports failed execution |
| `mined_receipt_unavailable` | Transaction object exists with a block number, but receipt is unavailable |
| `pending_or_unconfirmed` | Transaction exists without a confirmed block number, or receipt is unavailable |

If neither the transaction nor receipt can be retrieved, the function returns an error.

**Important limitations:**

- `pending_or_unconfirmed` does not prove that the transaction is pending.
- A missing transaction does not prove it was never submitted.
- Revert-reason extraction is not implemented.
- Confirmation counts can change during reorganizations.
- Transaction traces and internal calls are not retrieved.

---

## 3.4 `block_read`

**File:** `src/readers/block-read.ts`

**Schema:** `BlockReadSchema`

**Function:** `blockRead()`

### Purpose

Retrieves information about a specified block.

It supports retrieving a block using a block number or a supported block tag.

It can return transaction hashes or full transaction objects.

### Input parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| `chain_id` | number | Yes | EVM network chain ID |
| `block_identifier` | block reference | Yes | Block number or supported block tag |
| `include_transactions` | boolean | No | Whether to return full transaction objects; defaults to `false` |

### Example

```typescript
import { blockRead } from "./readers/block-read.js";

const result = await blockRead({
  chain_id: 11155111,
  block_identifier: "latest",
  include_transactions: false
});

console.log(result);
```

### Read a specific block

```typescript
const result = await blockRead({
  chain_id: 11155111,
  block_identifier: 5000000,
  include_transactions: true
});
```

### Output

The returned block information can include:

| Field | Description |
|---|---|
| `number` | Block number |
| `hash` | Block hash |
| `parent_hash` | Parent block hash |
| `timestamp` | Block timestamp |
| `miner` | Block miner/producer field |
| `fee_recipient` | Currently populated from the miner field |
| `gas_limit` | Block gas limit |
| `gas_used` | Gas consumed |
| `base_fee_per_gas` | Base fee, if available |
| `state_root` | State trie root |
| `transactions_root` | Transaction trie root |
| `receipts_root` | Receipt trie root |
| `logs_bloom` | Block logs bloom |
| `transactions` | Transaction hashes or full objects |
| `transaction_count` | Number of transactions |
| `withdrawals` | Withdrawals, if available |
| `withdrawals_root` | Withdrawals root, if available |
| `blob_gas_used` | Blob gas usage, if available |
| `excess_blob_gas` | Excess blob gas, if available |
| `size_bytes` | Block size, if available |
| `extra_data` | Block extra data |
| `nonce` | Block nonce |
| `difficulty` | Block difficulty |
| `mix_hash` | Mix hash |

Optional fields may be `null` or unavailable depending on the chain and block format.

**Important limitation:** `include_transactions: true` can produce a large response for blocks containing many transactions.

---

## 3.5 `event_logs`

**File:** `src/readers/event-logs.ts`

**Schema:** `EventLogsSchema`

**Function:** `eventLogs()`

### Purpose

Retrieves smart contract event logs from a specified block range.

It uses the `eth_getLogs` JSON-RPC method.

Logs can be filtered using:

- Contract address
- Starting block
- Ending block
- Event topics

### Input parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| `chain_id` | number | Yes | EVM network chain ID |
| `contract_address` | address | Yes | Contract emitting events |
| `from_block` | number | Yes | Starting block |
| `to_block` | number or `latest` | Yes | Ending block |
| `topics` | array | No | Positional event topic filters |
| `max_logs` | number | No | Maximum returned logs; defaults to 500 and is capped at 2000 |

### Example

```typescript
import { eventLogs } from "./readers/event-logs.js";

const result = await eventLogs({
  chain_id: 11155111,
  contract_address: "0xYourContractAddress",
  from_block: 1000000,
  to_block: "latest",
  max_logs: 500
});

console.log(result);
```

### Example: Filter by event topic

```typescript
const result = await eventLogs({
  chain_id: 11155111,
  contract_address: "0xYourContractAddress",
  from_block: 1000000,
  to_block: "latest",
  topics: [
    "0xddf252ad..."
  ]
});
```

The full 32-byte event topic hash must be supplied.

### Output

The response contains:

- Contract address
- Starting block
- Ending block
- Returned log count
- Truncation indicator
- `history_complete` indicator
- Raw event logs

Each log can include:

- Address
- Topics
- Data
- Block number
- Block hash
- Transaction hash
- Transaction index
- Log index
- Removed status

The current implementation sets:

```json
{
  "history_complete": false
}
```

This is intentional: a returned set of event logs should not be interpreted as complete wallet transaction history.

**Important limitations:**

- ABI-based event decoding is not implemented.
- `max_logs` truncates the result after the RPC response has been received; it does not limit the provider's query workload.
- Large ranges may exceed provider limits.
- Internal transactions and native currency transfers are not necessarily represented by contract event logs.
- A contract operation that emits no event will not appear in the results.

---

## 3.6 `storage_read`

**File:** `src/readers/storage-read.ts`

**Schema:** `StorageReadSchema`

**Function:** `storageRead()`

### Purpose

Reads raw EVM storage slots and derives storage locations for supported Solidity mapping layouts.

It supports four actions:

| Action | Description |
|---|---|
| `raw_slot` | Reads a specified storage slot |
| `mapping_slot` | Derives and reads a mapping storage slot |
| `nested_mapping_slot` | Derives and reads a nested mapping storage slot |
| `account_proof` | Requests an account proof using `eth_getProof` |

### Input parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| `chain_id` | number | Yes | EVM network chain ID |
| `contract_address` | address | Yes | Contract address |
| `action` | string | Yes | Storage operation |
| `slot` | string | For `raw_slot` | Raw storage slot |
| `mapping_base_slot` | string | For mapping operations | Mapping's declared base slot |
| `mapping_keys` | array | For mapping operations | Mapping keys and their types |
| `block_reference` | block reference | No | State reference for supported storage operations |

### Supported mapping key types

- `address`
- `uint256`
- `bytes32`
- `bool`

Each mapping key is represented as:

```typescript
{
  key: "0xYourAddress",
  key_type: "address"
}
```

### Example: Raw storage read

```typescript
import { storageRead } from "./readers/storage-read.js";

const result = await storageRead({
  chain_id: 11155111,
  contract_address: "0xYourContractAddress",
  action: "raw_slot",
  slot: "0x0000000000000000000000000000000000000000000000000000000000000000"
});

console.log(result);
```

### Example: Mapping storage read

```typescript
const result = await storageRead({
  chain_id: 11155111,
  contract_address: "0xYourContractAddress",
  action: "mapping_slot",
  mapping_base_slot: "0",
  mapping_keys: [
    {
      key: "0xYourWalletAddress",
      key_type: "address"
    }
  ]
});
```

### Example: Nested mapping

```typescript
const result = await storageRead({
  chain_id: 11155111,
  contract_address: "0xYourContractAddress",
  action: "nested_mapping_slot",
  mapping_base_slot: "0",
  mapping_keys: [
    {
      key: "0xYourWalletAddress",
      key_type: "address"
    },
    {
      key: "0x0000000000000000000000000000000000000001",
      key_type: "address"
    }
  ]
});
```

### Mapping slot derivation

For a Solidity mapping, the storage location is derived using:

```text
keccak256(abi.encode(key, mapping_base_slot))
```

For nested mappings, the derivation is repeated for each key.

The implementation uses Viem's `encodeAbiParameters()` and `keccak256()`.

### Output

For storage reads, the response contains:

- Contract address
- Action
- Derived or requested slot
- Raw 32-byte storage value

For account proof requests, it returns the address and the RPC proof response.

**Important limitations:**

- Mapping reads require the correct storage layout and base slot.
- Automatic storage-layout discovery is not implemented.
- Raw values are not automatically decoded into Solidity variables.
- Packed storage variables need additional layout information.
- `account_proof` currently requests the proof at `latest`, even if a `block_reference` is supplied.
- The proof is returned by the RPC provider but is not independently verified against a trusted state root.
- Mapping key validation should be strengthened before accepting untrusted inputs; in particular, boolean values currently interpret anything other than `"true"` as `false`.

---

# 4. Common Utilities

**File:** `src/readers/common.ts`

This file provides shared functionality used by multiple readers.

### Validation primitives

| Schema | Purpose |
|---|---|
| `AddressSchema` | Validates a 20-byte hexadecimal EVM address |
| `HashSchema` | Validates a 32-byte hexadecimal hash |
| `BlockRefSchema` | Validates supported block references |

### Supported block references

The current schema supports:

| Reference | Meaning |
|---|---|
| `latest` | Latest block |
| `pending` | Pending state, where supported |
| `safe` | Safe block |
| `finalized` | Finalized block |
| `earliest` | Earliest block |
| Number | Specific block number |

The current `BlockRefSchema` does not accept a block-hash reference object.

### `resolveBlock()`

Resolves the requested block reference and retrieves block provenance for readers that use it.

For non-pending references, it attempts to retrieve the corresponding block number and hash.

For `pending`, it returns a pending block tag without a fixed block number or hash.

### `jsonSafe()`

Converts BigInt values into strings so that results can be serialized as JSON.

This is important because JavaScript's standard `JSON.stringify()` does not directly support BigInt values.

### `success()`

Creates a consistent successful response structure.

### `failure()`

Creates a structured RPC error response.

### `safeRead()`

Wraps reader execution in error handling and returns a structured failure instead of allowing ordinary RPC errors to escape unhandled.

---

# 5. Response Format

Successful reads generally follow this structure:

```json
{
  "success": true,
  "operation": "contract_read",
  "chain_id": 11155111,
  "data": {},
  "provenance": {}
}
```

The `provenance` field is included when the reader supplies it.

Failed RPC reads generally follow:

```json
{
  "success": false,
  "operation": "contract_read",
  "chain_id": 11155111,
  "data": null,
  "error": {
    "code": "RPC_READ_FAILED",
    "message": "Error description"
  }
}
```

Invalid input is rejected by the corresponding Zod schema before RPC execution and returns an `INVALID_INPUT` error.

Not every reader currently includes block provenance. In particular, event logs, transaction reads, block reads, and storage reads have different output structures.

Consumers should check the actual response rather than assuming that every operation returns identical metadata.

---

# 6. Requirements and Setup

### Software requirements

- Node.js
- npm
- TypeScript
- A valid EVM RPC endpoint
- Internet connectivity to the configured provider

### Dependencies

The implementation uses:

```text
viem
zod
dotenv
typescript
tsx
@types/node
```

MCP and OpenAI Agents SDK packages are not required to run the reader functions.

### Install dependencies

From the project root:

```bash
npm install
```

### Configure RPC endpoints

Create a `.env` file in the location expected by the Viem client.

Example:

```env
SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com

MAINNET_RPC_URL=https://your-mainnet-rpc-provider
```

The actual chain support and environment variable lookup rules are defined in:

```text
src/clients/viem-client.ts
```

Use an RPC endpoint for every chain you intend to query.

For production use, choose providers with appropriate rate limits, reliability, historical-state availability, and security guarantees.

**Never commit `.env` files or private RPC credentials to Git.**

---

# 7. Using the Functions Without MCP

These functions can be imported and called directly from a TypeScript application.

Example:

```typescript
import { contractRead } from "./readers/contract-read.js";
import { accountRead } from "./readers/account-read.js";

const contractResult = await contractRead({
  chain_id: 11155111,
  contract_address: "0xYourContractAddress",
  action: "get_bytecode"
});

const accountResult = await accountRead({
  chain_id: 11155111,
  address: "0xYourAccountAddress",
  include: ["balance", "nonce"]
});

console.log(contractResult);
console.log(accountResult);
```

No MCP server or AI agent is necessary.

Any TypeScript backend can call these functions and consume their returned objects.

---

# 8. Future MCP Integration: `read_chain`

The six functions are designed to be reusable through a future MCP adapter.

The intended architecture is:

```text
                 AI Agent / MCP Client
                           |
                           v
                      read_chain
                           |
                           v
                     MCP Server
                           |
                           v
                    Operation Router
                           |
          +----------------+----------------+
          |                |                |
          v                v                v
     contract_read    account_read    transaction_read
          |                |                |
          +----------------+----------------+
                           |
          +----------------+----------------+
          |                |                |
          v                v                v
       block_read       event_logs       storage_read
                           |
                           v
                       Viem Client
                           |
                           v
                        EVM RPC
```

### Tool design

Each framework-independent tool should expose:

1. Its Zod input schema.
2. Its handler function.

Conceptually:

```typescript
export const contractReadTool = {
  schema: ContractReadSchema,
  handler: contractRead
};
```

The same approach applies to all six tools.

### MCP adapter responsibilities

The MCP server should:

1. Import the six existing tool definitions.
2. Register their names and descriptions.
3. Expose their validated input schemas.
4. Invoke the corresponding handler when a client calls a tool.
5. Return the result to the MCP client.

Illustrative registration concept:

```typescript
registerTool({
  name: "contract_read",
  description: "Read a smart contract function or retrieve its bytecode.",
  inputSchema: ContractReadSchema,
  handler: contractRead
});
```

This is illustrative pseudocode. The actual registration API depends on the MCP SDK version.

### Why keep the MCP adapter thin?

The MCP server should not duplicate the blockchain-reading logic.

The same functions should remain reusable by:

- MCP servers
- AI agents
- Backend applications
- CLI tools
- Other TypeScript projects

The reader implementation should not import MCP or agent-framework code.

### Important integration consideration

The current project exports six reader functions with individual Zod schemas. These can be reused when creating a single MCP-facing `read_chain` interface.

The future router can validate the operation and dispatch to the matching reader.

Avoid maintaining duplicate validation rules between the MCP adapter and the readers.

---

# 9. Testing

Each reader has an individual smoke test.

### TypeScript compilation

```bash
npx tsc --noEmit
```

### Run the six tests

```bash
npx tsx src/tests/contract-read.smoke.ts

npx tsx src/tests/account-read.smoke.ts

npx tsx src/tests/transaction-read.smoke.ts

npx tsx src/tests/block-read.smoke.ts

npx tsx src/tests/event-logs.smoke.ts

npx tsx src/tests/storage-read.smoke.ts
```

The transaction smoke test requires a valid transaction hash through the configured environment.

### Logging

To retain test output:

```bash
mkdir -p logs
set -o pipefail

npx tsx src/tests/contract-read.smoke.ts 2>&1 | tee logs/contract-read.log
```

Repeat for each test.

Smoke tests demonstrate successful execution for the tested inputs and RPC provider. They do not establish universal compatibility with every EVM network or contract.

---

# 10. Limitations and Security Considerations

## General limitations

- Only configured EVM-compatible networks are supported.
- RPC providers can impose rate limits and request-size restrictions.
- Historical reads may require archive-node support.
- Provider responses are not independently verified unless a separate verification mechanism is implemented.
- Network and provider failures can prevent reads.

## Read-only guarantees

The project is designed for read-only blockchain operations.

It does not implement:

- Private-key handling
- Wallet signing
- `writeContract`
- Transaction submission
- Token transfers
- Contract state-changing transactions

The `contract_read` function validates that the requested function is declared `view` or `pure` in the supplied ABI.

**Security limitation:** This validation checks the caller-provided ABI declaration. It does not independently verify the actual behavior of the deployed contract. `eth_call` does not persist state changes, but it should not be considered a guarantee that arbitrary contract execution is harmless.

## Data interpretation

- Token balances returned as integers may require decimals to be interpreted in human-readable units.
- Raw storage values require storage-layout knowledge.
- Event logs are not complete wallet history.
- Transaction receipts do not provide full execution traces.
- Bytecode presence does not identify a particular smart wallet.
- RPC proof responses must be independently verified before being treated as cryptographic proof.

## Production improvements to consider

Before using these functions in a security-sensitive production environment:

1. Add stricter validation for mapping key values and ABI arguments.
2. Apply RPC query limits before fetching large event-log ranges.
3. Make `account_proof` respect the requested block reference and distinguish proof retrieval from proof verification.
4. Improve transaction-state classification.
5. Add stronger tests for reorganizations, provider errors, historical reads, and malformed inputs.
6. Consider response-size limits for block and transaction results.

---

# 11. Project Scope

### Included

- Six generic EVM read functions.
- Six individual Zod schemas.
- Viem public-client integration.
- Shared validation and response utilities.
- Six individual smoke tests.
- Direct TypeScript usage.
- Framework-independent design for future integration with a thin MCP adapter.

### Not included

- MCP server implementation.
- AI agent or planner implementation.
- Wallet connection.
- Transaction signing.
- Transaction submission.
- Automatic ABI discovery.
- Automatic storage-layout discovery.
- Complete wallet transaction indexing.
- Independent cryptographic proof verification.

---

# 12. Summary

| Function | Main responsibility |
|---|---|
| `contract_read` | Read contract functions and retrieve bytecode |
| `account_read` | Retrieve account balance, nonce, code, and classification |
| `transaction_read` | Retrieve transaction, receipt, and confirmation information |
| `block_read` | Retrieve block metadata and transactions |
| `event_logs` | Retrieve filtered contract event logs |
| `storage_read` | Retrieve raw storage, mapping values, and account proofs |

**The objective of this project is to provide a reusable, validated, framework-independent EVM read layer.**

These six functions form the blockchain access layer that can later be exposed through a single MCP interface named `read_chain`, without moving blockchain-reading logic into the MCP server.