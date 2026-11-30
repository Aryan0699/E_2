# Exact amount conversion

Implemented by `to_base_units` for the minimal and planned builders. It converts a
whole-token decimal amount to an integer reference for a smart-contract parameter.
The ordinary `reference_calculator` keeps its existing floating-point arithmetic;
it rejects converted base-unit references to avoid rounding them again.

## Model-facing contract

```json
{
  "amount": "<Placeholder_Number1>",
  "asset": "USDC",
  "chainId": 11155111
}
```

`chainId` is optional and defaults to the trusted host chain. It can also be a saved
numeric reference. `asset` accepts `ETH`, a registered token symbol, or an ERC-20
contract address/public-address reference. There is no model-supplied `decimals` field.

The result contains only a new numeric reference and public unit/asset evidence:

```json
{
  "reference": "<Placeholder_Number7>",
  "inputUnit": "token",
  "outputUnit": "base_units",
  "asset": {
    "kind": "erc20",
    "chainId": 11155111,
    "address": "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    "symbol": "USDC",
    "decimals": 6,
    "decimalsSource": "local_registry"
  }
}
```

The resolved integer is stored as a decimal **string** in the encrypted vault; it
is not returned to the model. For an original amount of `0.0001` USDC, that stored
string is `100`. Contract addresses known through private references remain masked
at the agent boundary and in the saved conversion-origin metadata.

## Processing and precision

1. Bind user/chat scope from trusted MCP metadata (or the configured CLI fallback).
2. Resolve references with the existing authenticated reference gate.
3. Use native ETH precision (18), the chain-specific registry for registered tokens,
   or a pinned-block on-chain `decimals()` read for an unregistered token address.
   The custom-token RPC must report the requested chain. Metadata failures stop the
   conversion; there is no guessed 18-decimal fallback.
4. Parse numeric strings with BigInt rational arithmetic. Amount coefficients never
   pass through JavaScript `Number`. Correct thousands grouping and scientific
   notation are accepted; no arithmetic expression is accepted as a raw amount.
5. For calculator-generated references with recorded provenance, recursively
   re-evaluate the saved arithmetic using original numeric references, rather than
   convert a rounded intermediate. Arithmetic supports bounded `+ - * / ^ **` and
   parentheses; comparisons, functions, cycles and excessive resource use are rejected.
6. Multiply the exact rational by `10^decimals` and require an integer in `uint256`.
   Zero is valid for generic parameters; negative amounts, fractional base units and
   overflow fail. Extra trailing zeroes are harmless; nonzero excess precision is
   never rounded or truncated.
7. Save the exact integer reference and its scoped source/unit provenance before
   returning success. Cancellation is checked before storage.

Stored numeric references retain their actual stored decimal text. Previously rounded
values without retrievable calculation provenance cannot be reconstructed automatically;
use the original source amount reference. New ordinary-calculator results now record
provenance in core as well as through the agent adapter.

Vault and application records live in separate databases: if saving provenance fails
a numeric allocation may remain unused, but the tool returns an error rather than
announcing an untraceable successful result. No transaction is built or sent by conversion.

## Using the result

For an ERC-20 transfer, use `lookup_token`/`get_abi` as usual, convert the decimal
amount, then supply the returned reference in the smart builder's atomic-unit parameter:

```json
{
  "to": "<token contract address or reference>",
  "value": "0",
  "function_name": "transfer",
  "input_types": ["address", "uint256"],
  "output_types": ["bool"],
  "parameters": ["<recipient address reference>", "<Placeholder_Number7>"],
  "parameter_tags": ["recipient_address", "amount_transferred"]
}
```

`build_txn.value`, `build_smart_txn.value` and `swap_tokens.amountIn` already accept
**decimal** ETH/token quantities. Do not pass converted base-unit references into
those fields. The reviewed adapter rejects a direct `to_base_units` reference there.
A reference already produced by conversion is also rejected as conversion input.
Use the original decimal reference instead. This is a unit conversion tool, not a
replacement for arbitrary exact monetary arithmetic or a receipt-to-proceeds adapter.

## Review and persistence

`reference_origins` retains the input amount/asset/chain references, tool name,
input references and verified output unit/asset/decimals evidence. Existing origin
traversal includes its source chain; construction snapshots and fresh reviewers receive
that context. The reviewer can match a converted smart-call amount to the original
decimal request and expand conversion provenance for exact comparisons. It still checks
that the asset/chain and use of the reference match intent.

No new migration or database table is required. The result uses the existing vault
number counter and the existing application origin JSON column.

## Configuration and verification

The registry, default builder allowlists and `.env.example` include `to_base_units`.
For deployments with an explicit `MCP_ALLOWED_TOOLS`, include the tool there too.
Restart the backend/MCP process after changing tools or configuration. Both runtime
architectures reuse the same converter; the reviewer retains its comparison-only tools.

From `core/`:

```bash
node --import tsx test/mcp/to-base-units.test.ts
npm run typecheck
```

From `agents/openai-sdk/`:

```bash
node --import tsx scripts/minimal-review.test.ts
npm run test:minimal
npm run test:planned
npm run typecheck
```

Tests cover tiny and large amounts, values beyond JS safe integers, zero/255-decimal
assets, uint256 bounds, precision rejection, scope isolation, saved calculation
provenance, metadata/RPC failures, cancellation, encrypted reopen, model-visible output,
review evidence and exact ERC-20 calldata construction. On-chain metadata failures use
mock RPCs; live custom-token RPC behavior must still be validated in the target environment.
