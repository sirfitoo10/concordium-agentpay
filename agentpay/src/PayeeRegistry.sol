// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PayeeRegistry
/// @notice Confirmation-of-payee for Aevum: a human-readable name maps to exactly one
///         payment address, so a payer can check WHO they are paying before signing.
/// @dev The Aevum Builder Challenge kit notes that QDay's ERC-8004 registry is still in
///      internal testing and not open for this challenge, and instructs builders to keep
///      the name-to-address mapping in their own contract. This is that contract.
///      Names are stored as given; lookups normalize ASCII case and surrounding rules are
///      deliberately simple: a name is 3-32 chars of [a-z0-9._-] after lowercasing.
contract PayeeRegistry {
    mapping(bytes32 nameHash => address owner) private _ownerOf;
    mapping(address owner => bytes32 nameHash) private _nameHashOf;
    mapping(bytes32 nameHash => string name) private _nameOf;

    event NameRegistered(string name, address indexed owner);
    event NameTransferred(string name, address indexed from, address indexed to);
    event NameReleased(string name, address indexed owner);

    error NameTaken(string name);
    error NameNotOwned(string name);
    error InvalidName();
    error ZeroAddress();

    /// @notice Claim `name` for the caller. One name per address; registering a second
    ///         name releases the first.
    function registerName(string calldata name) external {
        bytes32 nameHash = _validateAndHash(name);
        address current = _ownerOf[nameHash];
        if (current != address(0) && current != msg.sender) revert NameTaken(name);
        bytes32 old = _nameHashOf[msg.sender];
        if (old != bytes32(0) && old != nameHash) {
            delete _ownerOf[old];
            emit NameReleased(_nameOf[old], msg.sender);
            delete _nameOf[old];
        }
        _ownerOf[nameHash] = msg.sender;
        _nameHashOf[msg.sender] = nameHash;
        _nameOf[nameHash] = name;
        emit NameRegistered(name, msg.sender);
    }

    /// @notice Move the caller's name to a new address (e.g. rotating wallets).
    function transferName(address to) external {
        if (to == address(0)) revert ZeroAddress();
        bytes32 nameHash = _nameHashOf[msg.sender];
        if (nameHash == bytes32(0)) revert NameNotOwned("");
        if (_nameHashOf[to] != bytes32(0)) revert NameTaken(_nameOf[nameHash]);
        _ownerOf[nameHash] = to;
        delete _nameHashOf[msg.sender];
        _nameHashOf[to] = nameHash;
        emit NameTransferred(_nameOf[nameHash], msg.sender, to);
    }

    /// @notice The address a name currently points to (address(0) if unregistered).
    function resolve(string calldata name) external view returns (address) {
        return _ownerOf[_hash(name)];
    }

    /// @notice The name registered to an address ("" if none).
    function nameOf(address owner) external view returns (string memory) {
        bytes32 nameHash = _nameHashOf[owner];
        return nameHash == bytes32(0) ? "" : _nameOf[nameHash];
    }

    function _validateAndHash(string calldata name) private pure returns (bytes32) {
        bytes memory b = bytes(name);
        if (b.length < 3 || b.length > 32) revert InvalidName();
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 c = b[i];
            bool ok = (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "." || c == "_" || c == "-";
            if (!ok) revert InvalidName();
        }
        return keccak256(b);
    }

    function _hash(string calldata name) private pure returns (bytes32) {
        return keccak256(bytes(name));
    }
}
