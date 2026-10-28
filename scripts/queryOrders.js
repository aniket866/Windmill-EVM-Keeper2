import "dotenv/config";
import { ethers } from "ethers";

const ABI = [
  "function getOrdersByPair(address tokenA, address tokenB, uint256 cursor, uint256 limit) view returns (uint256[])",
  "function getOrder(uint256 orderId) view returns (tuple(uint256 id, address maker, bool isBuy, bool active, address tokenIn, address tokenOut, uint256 amountIn, uint256 remainingIn, uint256 startPrice, int256 slope, uint256 minPrice, uint256 maxPrice, uint256 createdAt, uint256 expiry))",
  "function currentPrice(uint256 orderId, uint256 timestamp) view returns (uint256)"
];

const rpc = process.env.RPC_URL || "http://127.0.0.1:8545";
const provider = new ethers.JsonRpcProvider(rpc);
const contract = new ethers.Contract(process.env.CONTRACT_ADDRESS, ABI, provider);

const tokenA = process.env.TOKEN_A; // e.g. USDC
const tokenB = process.env.TOKEN_B; // e.g. WETH

if (!process.env.CONTRACT_ADDRESS) {
  console.error("Please set CONTRACT_ADDRESS in env and retry.");
  process.exit(1);
}

(async () => {
  try {
    const now = Math.floor(Date.now() / 1000);

    if (tokenA && tokenB) {
      const page = await contract.getOrdersByPair(tokenA, tokenB, 0, 500);
      console.log("orderIds:", page.map(id => id.toString()));
      for (const id of page) {
        const order = await contract.getOrder(id);
        console.log("order", id.toString(), {
          maker: order.maker,
          isBuy: order.isBuy,
          active: order.active,
          remainingIn: order.remainingIn.toString(),
          startPrice: order.startPrice.toString(),
          slope: order.slope.toString(),
          expiry: order.expiry.toString()
        });
        const price = await contract.currentPrice(id, now);
        console.log("price", id.toString(), price.toString());
      }
      return;
    }

    // Fallback: list all orders by iterating totalOrders
    const total = await contract.totalOrders();
    console.log(`totalOrders: ${total.toString()}`);
    for (let i = 1n; i <= BigInt(total); i++) {
      try {
        const order = await contract.getOrder(i);
        const price = await contract.currentPrice(i, now);
        console.log('order', i.toString(), {
          maker: order.maker,
          isBuy: order.isBuy,
          active: order.active,
          remainingIn: order.remainingIn.toString(),
          startPrice: order.startPrice.toString(),
          slope: order.slope.toString(),
          expiry: order.expiry.toString(),
          price: price.toString()
        });
      } catch (err) {
        console.debug(`Failed to read order ${i.toString()}:`, err?.message || err);
      }
    }
  } catch (err) {
    console.error("Query failed:", err?.message || err);
    process.exit(1);
  }
})();
