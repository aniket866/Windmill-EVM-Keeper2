import test from "node:test";
import assert from "node:assert/strict";
import { createWindmillStrategy } from "../src/strategies/windmill.strategy.js";

function createMockLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {}
  };
}

/**
 * Create a minimal mock contract that the strategy can call without errors.
 * Override specific methods in individual tests as needed.
 */
function createMockContract(overrides = {}) {
  return {
    async paused() { return false; },
    filters: {
      OrderCreated() { return "OrderCreatedFilter"; }
    },
    async queryFilter() { return []; },
    async getOrdersByPair() { return []; },
    async totalOrders() { return 0n; },
    async getOrder() { return null; },
    ...overrides
  };
}

test("Windmill Strategy - returns empty when contract is null", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  const result = await strategy.getWorkItems({
    now: 1000,
    provider: { async getBlockNumber() { return 100; } },
    contract: null,
    logger
  });
  assert.deepEqual(result, []);
});

test("Windmill Strategy - returns empty when paused", async () => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  const contract = createMockContract({ async paused() { return true; } });
  const result = await strategy.getWorkItems({
    now: 1000,
    provider: { async getBlockNumber() { return 100; } },
    contract,
    logger
  });
  assert.deepEqual(result, []);
});

test("Windmill Strategy - DEPLOY_BLOCK env handling", async (t) => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();
  const contract = createMockContract();
  const provider = { async getBlockNumber() { return 100; } };

  const originalDeployBlock = process.env.DEPLOY_BLOCK;

  t.afterEach(() => {
    if (originalDeployBlock !== undefined) {
      process.env.DEPLOY_BLOCK = originalDeployBlock;
    } else {
      delete process.env.DEPLOY_BLOCK;
    }
  });

  // Valid values should not throw
  const validValues = ["123", "0", ""];
  for (const val of validValues) {
    process.env.DEPLOY_BLOCK = val;
    await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  }

  // Non-numeric values are silently treated as 0 (no strict validation)
  process.env.DEPLOY_BLOCK = "abc";
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
});

test("Windmill Strategy - Rolling event scan window tracking", async (t) => {
  const strategy = createWindmillStrategy();
  const logger = createMockLogger();

  const originalDeployBlock = process.env.DEPLOY_BLOCK;
  process.env.DEPLOY_BLOCK = "100";

  t.afterEach(() => {
    if (originalDeployBlock !== undefined) {
      process.env.DEPLOY_BLOCK = originalDeployBlock;
    } else {
      delete process.env.DEPLOY_BLOCK;
    }
  });

  const queryFilterCalls = [];
  const contract = createMockContract({
    async queryFilter(filter, start, end) {
      queryFilterCalls.push({ start, end });
      return [];
    }
  });

  let currentTip = 500;
  const provider = {
    async getBlockNumber() { return currentTip; }
  };

  // First run: starts from DEPLOY_BLOCK (100) to current tip (500)
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(queryFilterCalls.length, 1);
  assert.deepEqual(queryFilterCalls[0], { start: 100, end: 500 });

  // Second run: tip moves to 550, scan window should be 501 to 550
  currentTip = 550;
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(queryFilterCalls.length, 2);
  assert.deepEqual(queryFilterCalls[1], { start: 501, end: 550 });

  // Third run: tip is still 550, no new queryFilter call expected
  await strategy.getWorkItems({ now: 1000, provider, contract, logger });
  assert.equal(queryFilterCalls.length, 2);
});

test("Windmill Strategy - describeWorkItem", () => {
  const strategy = createWindmillStrategy();
  const desc = strategy.describeWorkItem({
    buy: { id: 1n },
    sell: { id: 2n }
  });
  assert.equal(desc, "Buy #1 ↔ Sell #2");
});

test("Windmill Strategy - ABI includes totalOrders and matchOrdersBatch", () => {
  const strategy = createWindmillStrategy();
  const abiStr = JSON.stringify(strategy.abi);
  assert.ok(abiStr.includes("totalOrders"), "ABI should include totalOrders");
  assert.ok(abiStr.includes("matchOrdersBatch"), "ABI should include matchOrdersBatch");
});
