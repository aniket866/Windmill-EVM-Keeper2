import { ethers } from "ethers";
import "dotenv/config";

const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8545";
const EXCHANGE_ADDR = "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0";
const WETH_ADDR = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const USDC_ADDR = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";

// Anvil default private keys
const ALICE_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // Account #0
const BOB_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";   // Account #1

const WINDMILL_ABI = [
  "function createOrder(address tokenIn, address tokenOut, uint256 amountIn, uint256 startPrice, int256 slope, uint256 minPrice, uint256 maxPrice, uint256 expiry, bool isBuy) external payable returns (uint256)",
  "function totalOrders() view returns (uint256)"
];

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount) external",
  "function deposit() payable",
  "function balanceOf(address) view returns (uint256)"
];

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const aliceSigner = new ethers.Wallet(ALICE_PK, provider);
  const bobSigner = new ethers.Wallet(BOB_PK, provider);

  console.log(`Alice: ${aliceSigner.address}`);
  console.log(`Bob:   ${bobSigner.address}`);

  const exchangeAlice = new ethers.Contract(EXCHANGE_ADDR, WINDMILL_ABI, aliceSigner);
  const exchangeBob = new ethers.Contract(EXCHANGE_ADDR, WINDMILL_ABI, bobSigner);

  const usdcAlice = new ethers.Contract(USDC_ADDR, ERC20_ABI, aliceSigner);
  const wethBob = new ethers.Contract(WETH_ADDR, ERC20_ABI, bobSigner);

  const amountUsdc = ethers.parseUnits("3000", 6); // 3000 USDC
  const amountWeth = ethers.parseEther("1.0");     // 1 WETH
  const priceRay = BigInt("3000000000000000000000000000000"); // 3000 RAY (3000 * 1e27)

  // 1. Mint & Approve for Alice (USDC)
  try {
    await (await usdcAlice.mint(aliceSigner.address, amountUsdc)).wait();
    await (await usdcAlice.approve(EXCHANGE_ADDR, ethers.MaxUint256)).wait();
  } catch {}

  // 2. Deposit native ETH into WETH & Approve for Bob
  try {
    await (await wethBob.deposit({ value: amountWeth })).wait();
    await (await wethBob.approve(EXCHANGE_ADDR, ethers.MaxUint256)).wait();
  } catch {}

  // 3. Alice creates Buy Order (depositing USDC to get WETH)
  console.log("\n1️⃣ Creating Alice's BUY Order (Depositing 3000 USDC -> Desiring 1 WETH)...");
  const tx1 = await exchangeAlice.createOrder(
    USDC_ADDR,
    WETH_ADDR,
    amountUsdc,
    priceRay,
    0n,
    0n,
    0n,
    0n,
    true // isBuy = true
  );
  await tx1.wait();
  const total1 = await exchangeAlice.totalOrders();
  console.log(`✅ Buy Order created with ID #${total1.toString()}`);

  // 4. Bob creates Sell Order (depositing WETH to get USDC)
  console.log("\n2️⃣ Creating Bob's SELL Order (Depositing 1 WETH -> Desiring 3000 USDC)...");
  const tx2 = await exchangeBob.createOrder(
    WETH_ADDR,
    USDC_ADDR,
    amountWeth,
    priceRay,
    0n,
    0n,
    0n,
    0n,
    false // isBuy = false
  );
  await tx2.wait();
  const total2 = await exchangeBob.totalOrders();
  console.log(`✅ Sell Order created with ID #${total2.toString()}`);

  console.log("\n🎉 Both Buy and Sell orders deployed successfully to local Anvil node!");
}

main().catch((err) => {
  console.error("Error creating test orders:", err);
  process.exit(1);
});
