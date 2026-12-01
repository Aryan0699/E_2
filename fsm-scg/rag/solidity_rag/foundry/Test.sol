// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Self-contained test base for generated contract tests (no network, no forge install).
/// Exposes the cheatcodes and assertions the template and blind tests may use, with forge-std's names.
interface Vm {
    function prank(address sender) external;
    function startPrank(address sender) external;
    function stopPrank() external;
    function deal(address account, uint256 newBalance) external;
    function warp(uint256 newTimestamp) external;
    function roll(uint256 newHeight) external;
    function expectRevert() external;
    function expectRevert(bytes calldata revertData) external;
    function expectRevert(bytes4 revertData) external;
    function label(address account, string calldata newLabel) external;
}

abstract contract Test {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function makeAddr(string memory name) internal returns (address addr) {
        addr = address(uint160(uint256(keccak256(abi.encodePacked(name)))));
        vm.label(addr, name);
    }

    function bound(uint256 x, uint256 min, uint256 max) internal pure returns (uint256) {
        require(min <= max, "bound: min > max");
        if (max - min == type(uint256).max) return x;
        return min + (x % (max - min + 1));
    }

    function assertTrue(bool c) internal pure { require(c, "assertTrue failed"); }
    function assertTrue(bool c, string memory m) internal pure { require(c, m); }
    function assertFalse(bool c) internal pure { require(!c, "assertFalse failed"); }
    function assertFalse(bool c, string memory m) internal pure { require(!c, m); }
    function assertEq(uint256 a, uint256 b) internal pure { require(a == b, "assertEq(uint) failed"); }
    function assertEq(uint256 a, uint256 b, string memory m) internal pure { require(a == b, m); }
    function assertEq(int256 a, int256 b) internal pure { require(a == b, "assertEq(int) failed"); }
    function assertEq(address a, address b) internal pure { require(a == b, "assertEq(address) failed"); }
    function assertEq(address a, address b, string memory m) internal pure { require(a == b, m); }
    function assertEq(bool a, bool b) internal pure { require(a == b, "assertEq(bool) failed"); }
    function assertEq(bool a, bool b, string memory m) internal pure { require(a == b, m); }
    function assertEq(bytes32 a, bytes32 b) internal pure { require(a == b, "assertEq(bytes32) failed"); }
    function assertEq(string memory a, string memory b) internal pure { require(keccak256(bytes(a)) == keccak256(bytes(b)), "assertEq(string) failed"); }
    function assertNotEq(uint256 a, uint256 b) internal pure { require(a != b, "assertNotEq failed"); }
    function assertNotEq(address a, address b) internal pure { require(a != b, "assertNotEq failed"); }
    function assertGt(uint256 a, uint256 b) internal pure { require(a > b, "assertGt failed"); }
    function assertGt(uint256 a, uint256 b, string memory m) internal pure { require(a > b, m); }
    function assertGe(uint256 a, uint256 b) internal pure { require(a >= b, "assertGe failed"); }
    function assertGe(uint256 a, uint256 b, string memory m) internal pure { require(a >= b, m); }
    function assertLt(uint256 a, uint256 b) internal pure { require(a < b, "assertLt failed"); }
    function assertLt(uint256 a, uint256 b, string memory m) internal pure { require(a < b, m); }
    function assertLe(uint256 a, uint256 b) internal pure { require(a <= b, "assertLe failed"); }
    function assertLe(uint256 a, uint256 b, string memory m) internal pure { require(a <= b, m); }
}
