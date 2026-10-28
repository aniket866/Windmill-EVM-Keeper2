import { ethers } from "ethers";

const WINDMILL_EXCHANGE_ABI = [
  "function paused() view returns (bool)",
  "function totalOrders() view returns (uint256)",
  "function getOrdersByPair(address tokenA, address tokenB, uint256 cursor, uint256 limit) view returns (uint256[])",
  "function getOrder(uint256 orderId) view returns (tuple(uint256 id, address maker, bool isBuy, bool active, address tokenIn, address tokenOut, uint256 amountIn, uint256 remainingIn, uint256 startPrice, int256 slope, uint256 minPrice, uint256 maxPrice, uint256 createdAt, uint256 expiry))",
  "function currentPrice(uint256 orderId, uint256 timestamp) view returns (uint256)",
  "function matchOrders(uint256 buyOrderId, uint256 sellOrderId, uint256 deadline)",
  "function matchOrdersBatch(uint256 orderId, uint256[] counterOrderIds, uint256 deadline)",
  "event OrderCreated(uint256 indexed orderId, address indexed maker, address indexed tokenIn, address tokenOut, uint256 amountIn, bool isBuy)"
];

/**
 * @param {string} tokenA
 * @param {string} tokenB
 * @returns {string}
 */
function getPairKey(tokenA, tokenB) {
  const [t0, t1] = tokenA.toLowerCase() < tokenB.toLowerCase() ? [tokenA, tokenB] : [tokenB, tokenA];
  return `${t0.toLowerCase()}-${t1.toLowerCase()}`;
}

/**
 * Compare two BigInt values for Array.prototype.sort().
 * Returns -1, 0, or 1 (must never return a BigInt to sort()).
 * @param {bigint} a
 * @param {bigint} b
 * @returns {number}
 */
function bigintCmp(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function createWindmillStrategy() {
  /** @type {number | null} */
  let lastScannedBlock = null;

  /** @type {Map<string, { token0: string; token1: string }>} */
  const pairsMap = new Map();

  return {
    name: "windmill",
    requiresSigner: true,
    requiresContract: true,
    abi: WINDMILL_EXCHANGE_ABI,

    /**
     * @param {{
     *   now: number;
     *   provider: any;
     *   contract: any;
     *   logger: any;
     *   config: any;
     * }} params
     */
    async getWorkItems({ now, provider, contract, logger, config }) {
      // Guard: if contract is null the strategy cannot operate
      if (!contract) {
        logger.error("Windmill strategy requires a valid contract instance. Skipping cycle.");
        return [];
      }

      const allMatches = [];
      const nowBig = BigInt(now);

      // Check if exchange is paused
      try {
        if (await contract.paused()) {
          logger.warn("Exchange is paused. Skipping cycle.");
          return [];
        }
      } catch (err) {
        logger.error(`Failed to check paused state: ${err?.message || err}`);
        return [];
      }

      // ── Discover pairs from events safely ──────────────────────────────
      try {
        let deployBlock = 0;
        if (process.env.DEPLOY_BLOCK !== undefined && process.env.DEPLOY_BLOCK !== "") {
          const deployBlockStr = process.env.DEPLOY_BLOCK.trim();
          if (/^\d+$/.test(deployBlockStr)) {
            deployBlock = parseInt(deployBlockStr, 10);
          }
        }

        const currentBlock = await provider.getBlockNumber();
        const startBlock = lastScannedBlock !== null ? lastScannedBlock + 1 : deployBlock;

        if (startBlock <= currentBlock) {
          const maxChunk = 2000;
          const toBlock = Math.min(currentBlock, startBlock + maxChunk);
          const logs = await contract.queryFilter(contract.filters.OrderCreated(), startBlock, toBlock);
          for (const log of logs) {
            const { tokenIn, tokenOut } = log.args || {};
            if (tokenIn && tokenOut) {
              const key = getPairKey(tokenIn, tokenOut);
              if (!pairsMap.has(key)) {
                pairsMap.set(key, {
                  token0: tokenIn.toLowerCase() < tokenOut.toLowerCase() ? tokenIn : tokenOut,
                  token1: tokenIn.toLowerCase() < tokenOut.toLowerCase() ? tokenOut : tokenIn
                });
                logger.info(`Discovered new pair from event: ${key}`);
              }
            }
          }
          lastScannedBlock = toBlock;
          if (logs.length > 0) {
            logger.info(`Scanned blocks ${startBlock}-${toBlock}: found ${logs.length} OrderCreated event(s)`);
          }
        }

        // If event scanning didn't seed any pairs, attempt a direct on-chain scan of stored orders
        if (pairsMap.size === 0) {
          try {
            const total = await contract.totalOrders();
            const totalBig = typeof total === "bigint" ? total : BigInt(total.toString());
            if (totalBig > 0n) {
              logger.info(`Fallback discovery: scanning ${totalBig.toString()} on-chain order(s)...`);
              for (let i = 1n; i <= totalBig; i++) {
                try {
                  const order = await contract.getOrder(i);
                  if (order && order.tokenIn && order.tokenOut) {
                    const key = getPairKey(order.tokenIn, order.tokenOut);
                    if (!pairsMap.has(key)) {
                      pairsMap.set(key, {
                        token0: order.tokenIn.toLowerCase() < order.tokenOut.toLowerCase() ? order.tokenIn : order.tokenOut,
                        token1: order.tokenIn.toLowerCase() < order.tokenOut.toLowerCase() ? order.tokenOut : order.tokenIn
                      });
                    }
                  }
                } catch {
                  // ignore individual order read errors
                }
              }
              if (pairsMap.size > 0) {
                logger.info(`Fallback discovery: populated ${pairsMap.size} pair(s) from on-chain orders`);
              }
            } else {
              logger.debug("No orders exist on-chain yet.");
            }
          } catch (err) {
            logger.debug(`Fallback pair discovery failed: ${err?.message || err}`);
          }
        }
      } catch (err) {
        logger.warn(`Event scanning warning: ${err?.message || err}`);
      }

      if (pairsMap.size === 0) {
        logger.info("No trading pairs discovered yet. Waiting for orders...");
        return [];
      }

      logger.info(`Scanning ${pairsMap.size} trading pair(s) for matchable orders...`);

      // ── Scan each pair for matchable orders ────────────────────────────
      const matchedBuyIds = new Set();
      const matchedSellIds = new Set();

      for (const [key, pair] of pairsMap.entries()) {
        try {
          // Fetch active order IDs (paginated)
          const orderIds = [];
          let cursor = 0n;
          const limit = 500n;
          while (true) {
            const page = await contract.getOrdersByPair(pair.token0, pair.token1, cursor, limit);
            orderIds.push(...page);
            if (BigInt(page.length) < limit) break;
            cursor += limit;
          }

          if (orderIds.length > 0) {
            logger.info(`Pair ${key}: ${orderIds.length} order(s) found [${orderIds.map(id => id.toString()).join(", ")}]`);
          } else {
            logger.debug(`Pair ${key}: no active orders`);
            continue;
          }

          // Fetch full order data and filter eligible orders
          const eligibleOrders = [];
          for (const id of orderIds) {
            try {
              const order = await contract.getOrder(id);
              if (!order.active) {
                logger.debug(`Order ${id.toString()} is inactive`);
                continue;
              }
              if (order.expiry !== 0n && nowBig > order.expiry) {
                logger.debug(`Order ${id.toString()} is expired`);
                continue;
              }
              eligibleOrders.push(order);
            } catch (err) {
              logger.debug(`Failed to fetch order ${id.toString()}: ${err?.message || err}`);
            }
          }

          if (eligibleOrders.length === 0) {
            logger.debug(`Pair ${key}: no eligible (active + unexpired) orders`);
            continue;
          }

          // Fetch current on-chain prices
          const pricedOrders = [];
          for (const order of eligibleOrders) {
            try {
              const price = await contract.currentPrice(order.id, nowBig);
              pricedOrders.push({
                id: order.id,
                maker: order.maker,
                isBuy: Boolean(order.isBuy),
                active: Boolean(order.active),
                tokenIn: order.tokenIn,
                tokenOut: order.tokenOut,
                amountIn: order.amountIn,
                remainingIn: order.remainingIn,
                startPrice: order.startPrice,
                slope: order.slope,
                minPrice: order.minPrice,
                maxPrice: order.maxPrice,
                createdAt: order.createdAt,
                expiry: order.expiry,
                price
              });
            } catch (err) {
              logger.error(`Failed to fetch current price for order ${order.id.toString()}`, { error: err?.message || err });
            }
          }

          // Sort: buys descending by price, sells ascending by price
          const buys = pricedOrders.filter(o => o.isBuy).sort((a, b) => bigintCmp(b.price, a.price));
          const sells = pricedOrders.filter(o => !o.isBuy).sort((a, b) => bigintCmp(a.price, b.price));

          if (buys.length > 0 || sells.length > 0) {
            logger.info(`Pair ${key}: ${buys.length} buy(s), ${sells.length} sell(s)`);
            if (buys.length > 0) {
              logger.debug(`  Buy prices: [${buys.map(b => b.price.toString()).join(", ")}]`);
            }
            if (sells.length > 0) {
              logger.debug(`  Sell prices: [${sells.map(s => s.price.toString()).join(", ")}]`);
            }
          }

          // Orderbook matching sweep: match highest buy with lowest sell
          for (const buy of buys) {
            if (matchedBuyIds.has(buy.id.toString())) continue;
            for (const sell of sells) {
              if (matchedSellIds.has(sell.id.toString())) continue;
              if (buy.price >= sell.price) {
                if (
                  buy.tokenOut.toLowerCase() === sell.tokenIn.toLowerCase() &&
                  buy.tokenIn.toLowerCase() === sell.tokenOut.toLowerCase()
                ) {
                  if (buy.maker.toLowerCase() === sell.maker.toLowerCase()) {
                    logger.info(`Skipping self-match: Buy #${buy.id.toString()} ↔ Sell #${sell.id.toString()} (same maker)`);
                  } else {
                    logger.info(`Match found! Buy #${buy.id.toString()} (${buy.price.toString()}) ↔ Sell #${sell.id.toString()} (${sell.price.toString()})`);
                    allMatches.push({ buy, sell });
                    matchedBuyIds.add(buy.id.toString());
                    matchedSellIds.add(sell.id.toString());
                    break;
                  }
                } else {
                  logger.warn(
                    `Pair token mismatch: Buy #${buy.id.toString()} (in: ${buy.tokenIn.slice(0, 6)}... out: ${buy.tokenOut.slice(0, 6)}...) ↔ ` +
                    `Sell #${sell.id.toString()} (in: ${sell.tokenIn.slice(0, 6)}... out: ${sell.tokenOut.slice(0, 6)}...)`
                  );
                }
              } else {
                // Since sells are sorted ascending, no more matches possible for this buy
                break;
              }
            }
          }
        } catch (err) {
          logger.error(`Error processing pair ${key}: ${err?.message || err}`);
        }
      }

      if (allMatches.length > 0) {
        logger.info(`Found ${allMatches.length} matchable order pair(s) this cycle`);
      }

      return allMatches;
    },

    /**
     * @param {{
     *   item: any;
     *   contract: any;
     *   logger: any;
     * }} params
     */
    async executeWorkItem({ item, contract, logger }) {
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 300); // 5 min deadline
      logger.info(`Executing match: Buy #${item.buy.id.toString()} ↔ Sell #${item.sell.id.toString()}`);
      try {
        let tx;
        try {
          tx = await contract.matchOrders(item.buy.id, item.sell.id, deadline);
        } catch (estErr) {
          logger.warn(`Gas estimation failed for matchOrders, trying with fallback gasLimit: ${estErr?.message || estErr}`);
          tx = await contract.matchOrders(item.buy.id, item.sell.id, deadline, { gasLimit: 800000n });
        }
        const receipt = await tx.wait();

        // Pretty terminal output
        try {
          const chalkModule = await import("chalk");
          const chalk = chalkModule.default ?? chalkModule;
          const figletModule = await import("figlet");
          const figlet = figletModule.default ?? figletModule;
          const cliTable3 = await import("cli-table3");
          const Table = cliTable3.default ?? cliTable3;

          const title = figlet.textSync("MATCHED!", { horizontalLayout: "full" });
          console.log(chalk.green(title));

          const table = new Table({ head: [chalk.cyan("Field"), chalk.cyan("Value")], colWidths: [30, 80] });
          table.push(["Tx Hash", receipt?.hash || tx?.hash]);
          table.push(["Buy Order", `#${item.buy.id.toString()} by ${item.buy.maker}`]);
          table.push(["Sell Order", `#${item.sell.id.toString()} by ${item.sell.maker}`]);
          table.push(["Buy Price (ray)", item.buy.price.toString()]);
          table.push(["Sell Price (ray)", item.sell.price.toString()]);
          table.push(["Status", receipt?.status === 1 ? "✅ Success" : "❌ Failed"]);
          console.log(table.toString());
          console.log(chalk.magenta("🎉 Confetti! 🎉".padStart(30)));
        } catch {
          console.log("Match executed:", receipt?.hash || tx?.hash);
        }

        return tx;
      } catch (err) {
        logger.error(`Failed to execute match Buy #${item.buy.id.toString()} ↔ Sell #${item.sell.id.toString()}: ${err?.message || err}`);
        throw err;
      }
    },

    /**
     * @param {any} item
     */
    describeWorkItem(item) {
      return `Buy #${item.buy.id.toString()} ↔ Sell #${item.sell.id.toString()}`;
    }
  };
}
