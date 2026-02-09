// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

contract GasBurner {
    function burn(uint256 seed) external view {
        uint256 buffer = 1000;
        bytes32 h = keccak256(abi.encode(seed));
        while (gasleft() > buffer) {
            h = keccak256(abi.encode(h));
        }
    }
}
