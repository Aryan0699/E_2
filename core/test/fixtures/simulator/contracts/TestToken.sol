// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title TestToken (TUSD)
/// @notice Minimal ERC-20-style token for simulator tests on a local Anvil chain.
///         TEST ONLY: anyone can mint. Never deploy on a real network.
/// @dev Scope is transfer-only, so approve / allowance / transferFrom are left out on purpose.
///      `transfer` is virtual and every balance move goes through `_move`, so "bad token"
///      variants (fee-on-transfer, lying event, ...) can extend this contract later (P5).
contract TestToken {
    uint8 public constant decimals = 6; // same as USDC: 1 TUSD = 1_000_000 units

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 value);

    function name() external pure virtual returns (string memory) {
        return "Test USD";
    }

    function symbol() external pure virtual returns (string memory) {
        return "TUSD";
    }

    /// @notice Test faucet: create `value` new units for `to`.
    function mint(address to, uint256 value) external {
        require(to != address(0), "TestToken: mint to zero address");
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    /// @notice Send `value` units from the caller to `to`.
    function transfer(address to, uint256 value) external virtual returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function _move(address from, address to, uint256 value) internal {
        require(to != address(0), "TestToken: transfer to zero address");
        uint256 fromBalance = balanceOf[from];
        require(fromBalance >= value, "TestToken: insufficient balance");
        unchecked {
            balanceOf[from] = fromBalance - value; // safe: checked just above
        }
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

/// @notice A second normal test token with its own symbol, for plans that move two different tokens.
contract TestEuro is TestToken {
    function name() external pure override returns (string memory) {
        return "Test EUR";
    }

    function symbol() external pure override returns (string memory) {
        return "TEUR";
    }
}
