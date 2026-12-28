// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

contract MobileCreate2Factory {
    error DeploymentFailed();
    error UnexpectedState();

    /// @dev A caller cannot consume another wallet's salt.
    function deploy(bytes32 salt, bytes memory initCode, bytes calldata probe, bytes calldata expected)
        external returns (address deployed)
    {
        bytes32 effectiveSalt = keccak256(abi.encode(msg.sender, salt));
        assembly ("memory-safe") {
            deployed := create2(0, add(initCode, 32), mload(initCode), effectiveSalt)
        }
        if (deployed.code.length == 0) revert DeploymentFailed();
        if (probe.length != 0) {
            (bool success, bytes memory output) = deployed.staticcall(probe);
            if (!success || keccak256(output) != keccak256(expected)) revert UnexpectedState();
        }
    }

    function assertState(address target, bytes calldata probe, bytes calldata expected) external view {
        if (target.code.length == 0) revert UnexpectedState();
        (bool success, bytes memory output) = target.staticcall(probe);
        if (!success || keccak256(output) != keccak256(expected)) revert UnexpectedState();
    }

    function inspect(address target, bytes calldata probe) external view returns (bool success, bytes memory output) {
        if (target.code.length == 0) return (false, bytes(""));
        return target.staticcall(probe);
    }
}
