// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {InvoiceCheckout} from "../src/InvoiceCheckout.sol";
import {AgentVault} from "../src/AgentVault.sol";
import {MockUSD8} from "../src/MockUSD8.sol";

/// @notice Deploys the AgentPay stack. Env:
///         TOKEN_ADDRESS — existing ERC-20 (tUSD8 on Aevum). If unset, a MockUSD8 is
///         deployed instead (local rehearsal only; anyone can mint it).
///         Run on Aevum with: forge script script/Deploy.s.sol --rpc-url aevum --broadcast --legacy
contract Deploy is Script {
    function run()
        external
        returns (PayeeRegistry registry, InvoiceCheckout checkout, AgentVault vault, address token)
    {
        token = vm.envOr("TOKEN_ADDRESS", address(0));
        vm.startBroadcast();
        if (token == address(0)) {
            token = address(new MockUSD8());
        }
        registry = new PayeeRegistry();
        checkout = new InvoiceCheckout(IERC20(token));
        vault = new AgentVault(IERC20(token), checkout);
        vm.stopBroadcast();
    }
}
