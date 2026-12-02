"""Terms the PERSON detector must not redact, for an Ethereum wallet agent.

How to use (presidio_detector.py, PERSON loop only):
    name = text[result.start:result.end]
    if is_non_person(name):
        continue                       # not a person: do not redact

Matching is CASE-INSENSITIVE. is_non_person() normalises ONLY the matched span (casefold, trim
punctuation, collapse spaces) and compares it with the casefolded terms below. Never lowercase the
whole input text: Stage 4 offsets and the EIP-55 address checksum need the original case.
So "wei" and "Wei" are both treated as a unit and are not redacted, and so are "DAI" and "Dai".
Known trade-off: a real person named Wei or Dai is not redacted unless saved as a contact
(contact_aliases are matched before and separately, so saved contacts are still redacted).

Numbers after these prefixes are standard names, not amounts (ERC 20, EIP-7702, BIP-39):
    NUMBER_PREFIX_RE.search(text[max(0, m.start() - 12):m.start()])  -> skip the number
"""
import re

_EDGE_PUNCT = ' \t\r\n.,;:!?()[]{}"\'`'
_VERSION_RE = re.compile(r'v\d+(?:\.\d+)*')            # "Uniswap V3", "Aave v2"

NUMBER_PREFIX_RE = re.compile(r'(?i)(?<![A-Za-z])(?:ERC|EIP|BIP|RFC|SLIP|CAIP|ISO)[\s-]*$')
STANDARD_NAME_RE = re.compile(r'(?:ERC|EIP|BIP|RFC|SLIP|CAIP)-?\d{1,6}')   # ERC20, ERC-4337, EIP1559

STANDARDS_AND_CONCEPTS = {
    # standards families and general protocol terms
    'ERC', 'EIP', 'BIP', 'EVM', 'ABI', 'RPC', 'ENS', 'NFT', 'SBT', 'DeFi', 'DEX', 'AMM', 'CLOB',
    'TVL', 'APY', 'APR', 'LP', 'LST', 'LRT', 'RWA', 'MEV', 'OTC', 'DAO', 'KYC', 'TWAP', 'VWAP',
    'L1', 'L2', 'L3', 'ZK', 'zk', 'PoS', 'PoW', 'TEE', 'MPC', 'HSM', 'CREATE2', 'CREATE3', 'UUPS',
    'Multicall', 'Multicall3', 'Permit', 'Permit2', 'Create2', 'Solidity', 'Vyper', 'Yul', 'Huff',
    'Foundry', 'Hardhat', 'Remix', 'Etherscan', 'Blockscout', 'Tenderly', 'Sourcify',
    'viem', 'wagmi', 'ethers', 'web3',
    # units
    'wei', 'gwei', 'ether', 'finney', 'szabo',
}

SMART_CONTRACTS_AND_ACCOUNTS = {
    'EOA', 'AA', 'SCA', 'SCW', 'UserOp', 'UserOperation', 'UserOperations', 'EntryPoint',
    'Bundler', 'Bundlers', 'Paymaster', 'Paymasters', 'Initcode',
    'Account Abstraction', 'Smart Account', 'Smart Wallet', 'Session Key', 'Session Keys',
    'Smart Sessions', 'Passkey', 'Passkeys', 'WebAuthn', 'Delegation', 'Delegator',
    'Safe', 'Kernel', 'Nexus', 'Simple Account', 'SimpleAccount', 'LightAccount', 'Light Account',
    'Biconomy', 'ZeroDev', 'Pimlico', 'Stackup', 'Candide', 'Alchemy', 'Infura', 'QuickNode',
    'Etherspot', 'Thirdweb', 'Privy', 'Particle', 'Web3Auth', 'Turnkey',
    'Argent', 'Ambire', 'Soul Wallet', 'Coinbase Smart Wallet', 'OpenZeppelin', 'Zodiac',
    'Gnosis Safe', 'Safe{Core}', 'Allowance Module', 'Spending Limit',

}

SWAPS_BRIDGES_DEFI = {
    'Uniswap', 'UniswapX', 'Universal Router', 'SwapRouter', 'Quoter', 'Sushi', 'SushiSwap',
    'PancakeSwap', 'Curve', 'Balancer', 'Maverick', 'DODO', 'Bancor', 'Aerodrome', 'Velodrome',
    'Camelot', 'TraderJoe', 'Trader Joe', 'Ambient', 'Matcha', 'Paraswap', 'Velora',
    'CoW', 'CoW Swap', 'CowSwap', 'KyberSwap', 'Kyber', 'OpenOcean', 'Odos', '1inch', '1INCH',
    'LI.FI', 'Jumper', 'Socket', 'Bungee', 'Across', 'Stargate', 'Synapse', 'Hop Protocol',
    'Wormhole', 'LayerZero', 'Axelar', 'Hyperlane', 'CCTP', 'Connext', 'Orbiter',
    'Aave', 'Compound', 'Morpho', 'Spark', 'Euler', 'Lido', 'Rocket Pool', 'RocketPool',
    'EigenLayer', 'Ethena', 'MakerDAO', 'Frax', 'Pendle', 'Convex', 'Yearn',
    'Gearbox', 'Silo', 'Radiant', 'Seamless', 'Moonwell', 'Chainlink', 'Pyth', 'Redstone',
}

AUTOPAY_AND_AUTOMATION = {
    'Autopay', 'AutoPay', 'Auto-pay', 'Superfluid', 'Sablier', 'Hedgey', 'LlamaPay', 'Drips',
    'Request Network', 'Gelato', 'Chainlink Automation', 'Keep3r', 'Biconomy Automation',
    'Smart Sessions',
}

CHAINS_NETWORKS_WALLETS = {
    'Ethereum', 'Mainnet', 'Sepolia', 'Holesky', 'Hoodi', 'Goerli', 'Base', 'Optimism', 'Arbitrum',
    'Arbitrum One', 'Polygon', 'zkSync', 'Linea', 'Scroll', 'Blast', 'Mantle', 'Zora',
    'Gnosis', 'Avalanche', 'BNB', 'BSC', 'Fantom', 'Sonic', 'Celo', 'Unichain', 'World Chain',
    'Berachain', 'Taiko', 'Starknet', 'Solana', 'Bitcoin', 'Anvil', 'Ganache',
    'MetaMask', 'Rabby', 'Rainbow', 'Coinbase', 'Ledger', 'Trezor', 'WalletConnect',
    'Phantom', 'Zerion',
}

TOKENS = {
    # native and wrapped
    'ETH', 'WETH', 'stETH', 'wstETH', 'rETH', 'cbETH', 'weETH', 'eETH', 'ezETH', 'sfrxETH',
    'BTC', 'WBTC', 'tBTC', 'cbBTC', 'BNB', 'AVAX', 'SOL', 'POL', 'MATIC', 'OP', 'ARB', 'FTM',
    # stablecoins
    'USD', 'USDC', 'USDT', 'DAI', 'USDS', 'USDe', 'sUSDe', 'sDAI', 'PYUSD', 'FRAX', 'LUSD',
    'GHO', 'crvUSD', 'TUSD', 'USDP', 'FDUSD', 'EURC', 'EURS', 'EURe', 'USDC.e', 'USDbC',
    # governance and common
    'LINK', 'UNI', 'AAVE', 'COMP', 'MKR', 'CRV', 'BAL', 'SUSHI', 'SNX', 'LDO', 'RPL', 'ENS',
    'GRT', 'YFI', 'CVX', 'PENDLE', 'EIGEN', 'ENA', 'ONDO', 'PEPE', 'SHIB', 'APE', 'MANA',
}

def normalize_term(value: str) -> str:
    """Casefold, trim edge punctuation and collapse internal whitespace. Used on spans, never on full text."""
    return ' '.join(value.strip(_EDGE_PUNCT).casefold().split())


NFT_COLLECTIONS = {
    'Pudgy Penguin', 'Pudgy Penguins', 'Lil Pudgys', 'Bored Ape', 'Bored Apes', 'BAYC', 'MAYC',
    'Mutant Ape', 'CryptoPunk', 'CryptoPunks', 'Azuki', 'Doodles', 'Milady', 'Moonbirds',
    'Art Blocks', 'Chromie Squiggle', 'Nouns', 'Otherside', 'OpenSea', 'Blur', 'Magic Eden',
}

# Identity-document labels and phone verbs that BERT tags as a name ("PAN ABCDE1234F", "Dial +1 ...").
DOCUMENT_AND_CONTACT_LABELS = {
    'PAN', 'Aadhaar', 'Aadhar', 'UIDAI', 'SSN', 'IBAN', 'IFSC', 'UPI', 'Passport', 'Dial',
}

NON_PERSON_TERMS = frozenset(
    normalize_term(term)
    for group in (STANDARDS_AND_CONCEPTS, SMART_CONTRACTS_AND_ACCOUNTS, SWAPS_BRIDGES_DEFI,
                  AUTOPAY_AND_AUTOMATION, CHAINS_NETWORKS_WALLETS, TOKENS, NFT_COLLECTIONS,
                  DOCUMENT_AND_CONTACT_LABELS)
    for term in group
)


def is_non_person(span_text: str) -> bool:
    """True when a PERSON span is really a protocol, token, unit or standard name."""
    value = normalize_term(span_text)
    if not value:
        return False
    if value in NON_PERSON_TERMS or STANDARD_NAME_RE.fullmatch(value.upper()):
        return True
    # Multi-word spans such as "Uniswap V3" or "USDC and ETH": every word must be a known term or a version.
    parts = value.split()
    return len(parts) > 1 and all(
        part in NON_PERSON_TERMS or _VERSION_RE.fullmatch(part) or STANDARD_NAME_RE.fullmatch(part.upper())
        for part in parts
    )
