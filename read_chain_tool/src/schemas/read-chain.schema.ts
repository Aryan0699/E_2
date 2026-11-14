import { z } from "zod";

// --------------------------------------------------
// Common validation primitives
// --------------------------------------------------

const AddressSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid EVM address")
  .describe("20-byte EVM address");

const HashSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{64}$/, "Invalid 32-byte hash");

const QuantitySchema = z
  .string()
  .regex(/^(0x[0-9a-fA-F]+|[0-9]+)$/);

const BlockReferenceSchema = z.union([
  z.enum(["latest", "pending", "safe", "finalized", "earliest"]),
  z.number().int().nonnegative(),
  z.object({
  block_hash: HashSchema,
  require_canonical: z.boolean().optional() // If true, the block must be part of the canonical chain. If false or omitted, any block (including uncle blocks) is accepted.
})
]);

const Base = {
  chain_id: z.number().int().positive()
    .describe("EVM chain ID"),

  block_reference: BlockReferenceSchema.optional()
    .describe("Blockchain state to read")
};

// --------------------------------------------------
// A. Account / EOA operations
// --------------------------------------------------

const AccountBalance = z.object({
  ...Base,
  operation: z.literal("account_balance"),
  address: AddressSchema
});

const AccountNonce = z.object({
  ...Base,
  operation: z.literal("account_nonce"),
  address: AddressSchema,
});

const AccountCode = z.object({
  ...Base,
  operation: z.literal("account_code"),
  address: AddressSchema
});

const AccountOverview = z.object({
  ...Base,
  operation: z.literal("account_overview"),
  address: AddressSchema
});


// --------------------------------------------------
// B. Smart contract operations
// --------------------------------------------------

const ContractCode = z.object({
  ...Base,
  operation: z.literal("contract_code"),
  contract_address: AddressSchema
});

const ContractRead = z.object({
  ...Base,
  operation: z.literal("contract_read"),
  contract_address: AddressSchema,
  abi: z.array(z.unknown()),
  function_name: z.string().min(1),
  arguments: z.array(z.unknown()).default([])
});

// --------------------------------------------------
// C. Contract storage operations
// --------------------------------------------------

const StorageRead = z.object({
  ...Base,
  operation: z.literal("storage_read"),
  contract_address: AddressSchema,
  slot: HashSchema
});

const MappingRead = z.object({
  ...Base,
  operation: z.literal("mapping_read"),
  contract_address: AddressSchema,
  mapping_slot: QuantitySchema,
  key: z.string().min(1),
  key_type: z.enum([
    "address",
    "uint256",
    "bytes32",
    "bool"
  ]),
  value_type: z.enum([
    "uint256",
    "address",
    "bool",
    "bytes32"
  ])
});

const NestedMappingRead = z.object({
  ...Base,
  operation: z.literal("nested_mapping_read"),
  contract_address: AddressSchema,
  mapping_slot: QuantitySchema,
  keys: z.array(z.object({
    value: z.string().min(1),
    type: z.enum([
      "address",
      "uint256",
      "bytes32",
      "bool"
    ])
  })).min(2).max(5),
  value_type: z.enum([
    "uint256",
    "address",
    "bool",
    "bytes32"
  ])
});

// --------------------------------------------------
// D. ERC-20 operations
// --------------------------------------------------

const TokenMetadata = z.object({
  ...Base,
  operation: z.literal("token_metadata"),
  token_address: AddressSchema
});

const TokenBalance = z.object({
  ...Base,
  operation: z.literal("token_balance"),
  token_address: AddressSchema.optional(),
  wallet_address: AddressSchema
});

const TokenAllowance = z.object({
  ...Base,
  operation: z.literal("token_allowance"),
  token_address: AddressSchema,
  owner: AddressSchema,
  spender: AddressSchema
});

const TokenTotalSupply = z.object({
  ...Base,
  operation: z.literal("token_total_supply"),
  token_address: AddressSchema
});

// --------------------------------------------------
// E. Transaction operations
// --------------------------------------------------

const TransactionDetails = z.object({
  ...Base,
  operation: z.literal("transaction_details"),
  transaction_hash: HashSchema
});

const TransactionReceipt = z.object({
  ...Base,
  operation: z.literal("transaction_receipt"),
  transaction_hash: HashSchema
});

const TransactionStatus = z.object({
  ...Base,
  operation: z.literal("transaction_status"),
  transaction_hash: HashSchema
});

const TransactionConfirmations = z.object({
  ...Base,
  operation: z.literal("transaction_confirmations"),
  transaction_hash: HashSchema
});


// --------------------------------------------------
// F. Event operations
// --------------------------------------------------

const EventTopicSchema = z.union([
  HashSchema,
  z.array(HashSchema).min(1)
]).nullable();

const EventLogs = z.object({
  ...Base,
  operation: z.literal("event_logs"),
  contract_address: AddressSchema,
  from_block: z.number().int().nonnegative(),
  to_block: z.union([
    z.number().int().nonnegative(),
    z.literal("latest")
  ]),
  topics: z.array(EventTopicSchema).max(4).optional()
}).refine(
  data =>
    data.to_block === "latest" ||
    data.to_block >= data.from_block,
  { message: "to_block must be >= from_block" }
);

// --------------------------------------------------
// G. Block operations
// --------------------------------------------------

const LatestBlock = z.object({
  ...Base,
  operation: z.literal("latest_block")
});

const BlockDetails = z.object({
  ...Base,
  operation: z.literal("block_details"),
  block_identifier: z.union([
    z.number().int().nonnegative(),
    HashSchema
  ])
});


// --------------------------------------------------
// E. NFT operations — ERC-721 / ERC-1155
// --------------------------------------------------

const NftStandardSchema = z.enum(["erc721", "erc1155"]);

const TokenIdSchema = z
  .string()
  .regex(/^(0x[0-9a-fA-F]+|[0-9]+)$/, "Invalid NFT token ID");

// ERC-721: identify the owner of one unique NFT.
const NftOwnerOf = z.object({
  ...Base,
  operation: z.literal("nft_owner_of"),
  contract_address: AddressSchema,
  token_id: TokenIdSchema
});

// ERC-721: balanceOf(owner)
// ERC-1155: balanceOf(owner, id)
const NftBalance = z.object({
  ...Base,
  operation: z.literal("nft_balance"),
  standard: NftStandardSchema,
  contract_address: AddressSchema,
  wallet_address: AddressSchema,
  token_id: TokenIdSchema.optional()
}).refine(
  data =>
    data.standard !== "erc1155" || data.token_id !== undefined,
  {
    message: "token_id is required for ERC-1155 balance",
    path: ["token_id"]
  }
).refine(
  data =>
    data.standard !== "erc721" || data.token_id === undefined,
  {
    message: "token_id must not be provided for ERC-721 balance",
    path: ["token_id"]
  }
);

// ERC-721: tokenURI(tokenId)
// ERC-1155: uri(tokenId)
const NftMetadataUri = z.object({
  ...Base,
  operation: z.literal("nft_metadata_uri"),
  standard: NftStandardSchema,
  contract_address: AddressSchema,
  token_id: TokenIdSchema
});

// Transfer history for one NFT token ID.
// ERC-1155 TransferBatch events must be decoded and filtered by ID.
const NftTransferHistory = z.object({
  ...Base,
  operation: z.literal("nft_transfer_history"),
  standard: NftStandardSchema,
  contract_address: AddressSchema,
  token_id: TokenIdSchema,
  from_block: z.number().int().nonnegative(),
  to_block: z.union([
    z.number().int().nonnegative(),
    z.literal("latest")
  ]),
  wallet_address: AddressSchema.optional()
}).refine(
  data =>
    data.to_block === "latest" ||
    data.to_block >= data.from_block,
  {
    message: "to_block must be >= from_block"
  }
);

// ERC-721: getApproved(tokenId)
const NftApproval = z.object({
  ...Base,
  operation: z.literal("nft_approval"),
  contract_address: AddressSchema,
  token_id: TokenIdSchema
});

// ERC-721 / ERC-1155: isApprovedForAll(owner, operator)
const NftOperatorApproval = z.object({
  ...Base,
  operation: z.literal("nft_operator_approval"),
  standard: NftStandardSchema,
  contract_address: AddressSchema,
  owner: AddressSchema,
  operator: AddressSchema
});


// --------------------------------------------------
// Single discriminated input schema
// --------------------------------------------------

export const ReadChainInputSchema = z.discriminatedUnion(
  "operation",
  [
    AccountBalance,
    AccountNonce,
    AccountCode,
    AccountOverview,

    ContractCode,
    ContractRead,

    StorageRead,
    MappingRead,
    NestedMappingRead,

    TokenMetadata,
    TokenBalance,
    TokenAllowance,
    TokenTotalSupply,

    TransactionDetails,
    TransactionReceipt,
    TransactionStatus,
    TransactionConfirmations,

    EventLogs,
    LatestBlock,
    BlockDetails,

    NftOwnerOf,
    NftBalance,
    NftMetadataUri,
    NftTransferHistory,
    NftApproval,
    NftOperatorApproval,
  ]
);

export type ReadChainInput = z.infer<
  typeof ReadChainInputSchema
>;

