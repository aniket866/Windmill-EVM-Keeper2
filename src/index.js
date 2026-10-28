import "dotenv/config";
import { ethers } from "ethers";
import { loadConfig } from "./config.js";
import { KeeperRunner } from "./keeper-runner.js";
import { createLogger } from "./logger.js";
import { createStrategy } from "./strategies/index.js";

/**
 * @param {{
 *   strategy: { requiresContract: boolean; name: string; abi: ethers.Interface | ethers.InterfaceAbi };
 *   config: ReturnType<typeof loadConfig>;
 *   provider: ethers.Provider;
 *   signer: ethers.Signer | null;
 * }} params
 */
async function buildContract({ strategy, config, provider, signer }) {
  if (!strategy.requiresContract) {
    return null;
  }

  if (!config.contractAddress) {
    throw new Error(
      `Strategy "${strategy.name}" requires CONTRACT_ADDRESS to be set.`
    );
  }

  if (!ethers.isAddress(config.contractAddress)) {
    throw new Error(`Invalid CONTRACT_ADDRESS: ${config.contractAddress}`);
  }

  // Verify there is on-chain code at the configured address to avoid ABI decode errors
  const code = await provider.getCode(config.contractAddress);
  if (!code || code === "0x" || code === "0x0") {
    throw new Error(
      `No contract code found at ${config.contractAddress}. Ensure CONTRACT_ADDRESS points to a deployed contract on the configured RPC.`
    );
  }

  const contractRunner = signer ?? provider;
  return new ethers.Contract(config.contractAddress, strategy.abi, contractRunner);
}

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const strategy = createStrategy(config.strategyName);

  logger.info("Loaded keeper config", {
    rpcUrl: config.rpcUrl,
    contractAddress: config.contractAddress,
    strategy: strategy.name,
    dryRun: config.dryRun
  });

  if (strategy.requiresSigner && !config.privateKey) {
    throw new Error(
      `Strategy "${strategy.name}" requires PRIVATE_KEY to be set.`
    );
  }

  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const signer = config.privateKey
    ? new ethers.Wallet(config.privateKey, provider)
    : null;
  let contract = null;
  try {
    contract = await buildContract({ strategy, config, provider, signer });
  } catch (err) {
    logger.error("Contract build failed", { error: err?.message || String(err) });
    if (strategy.requiresContract) {
      throw new Error(
        `Strategy "${strategy.name}" requires a valid contract but build failed: ${err?.message || String(err)}`
      );
    }
    logger.warn("Contract build failed but strategy does not require it — continuing.");
  }

  const runner = new KeeperRunner({
    config,
    provider,
    signer,
    contract,
    strategy,
    logger
  });

  await runner.start();
}

main().catch((error) => {
  const message =
    error?.shortMessage ?? error?.reason ?? error?.message ?? "unknown";
  console.error(`[keeper] fatal -> ${message}`);
  process.exit(1);
});
