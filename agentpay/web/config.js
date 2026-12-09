// AgentPay deployment config. Point these at YOUR deployment before serving.
// Aevum testnet values are pre-filled for the token; contract addresses and the
// deploy block must be set after running script/Deploy.s.sol (see README).
window.AGENTPAY_CONFIG = {
  chainId: 44005,
  chainName: "Aevum Testnet",
  rpcUrl: "https://rpc-test.qday.info",
  explorerUrl: "https://explorer-test.qday.info",
  decimals: 6,
  token: "0x456569838f1d43009A91ebA4263147Afd7233483", // tUSD8 on Aevum testnet
  registry: "0x49CeaB89f42000De4A4Ca47eAcFed4A862C2873B", // deployed 2026-11-28
  checkout: "0x2B669e3EA29cf2f9e7D30723E95a033eD0CFA1DA", // deployed 2026-11-28
  vault: "0x103a6945b079636b7EC00a0172341Ff2C1E8d3bB", // deployed 2026-11-28
  deployBlock: 4328295n,
};
