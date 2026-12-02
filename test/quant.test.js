import test from "node:test";
import assert from "node:assert/strict";
import {
  estimateAmmImpactBps,
  computeSMA,
  computeRSI,
  runStrategyBacktest,
  fullRangeIL,
  simulateLpPosition,
  simulateExecutionRouting,
  analyzeFundingBasis
} from "../src/quantEngine.js";

test("estimateAmmImpactBps scales monotonically with trade size vs reserve", () => {
  const small = estimateAmmImpactBps(1000, 1_000_000);
  const medium = estimateAmmImpactBps(50_000, 1_000_000);
  const huge = estimateAmmImpactBps(500_000, 1_000_000);
  assert.ok(small > 0 && small < medium && medium < huge);
  assert.equal(estimateAmmImpactBps(500_000, 1_000_000), 5000); // halfReserve == 500k => 50% impact
});

test("runStrategyBacktest accounts for DEX fees, AMM slippage, and stop-loss", () => {
  // Construct deterministic oscillating + trending candles
  const candles = [];
  let price = 100;
  const pattern = [
    100, 99, 98, 97, 96, 95, 97, 100, 104, 109, 115, 120, 124, 127, 129,
    126, 121, 114, 108, 103, 98, 95, 94, 96, 101, 107, 113, 119, 125, 128,
    123, 116, 109, 104, 102, 105, 110, 116
  ];
  for (let i = 0; i < pattern.length; i++) {
    price = pattern[i];
    candles.push([1700000000 + i * 3600, price * 0.995, price * 1.01, price * 0.985, price, 15000]);
  }
  const res = runStrategyBacktest(candles, {
    strategy: "sma_cross",
    initialCapital: 10000,
    poolReserveUsd: 400000,
    dexFeeBps: 25,
    extraSlippageBps: 15,
    fastPeriod: 3,
    slowPeriod: 7,
    stopLossPct: 12
  });
  assert.equal(res.ok, true);
  assert.ok(res.metrics.tradesCount >= 1);
  assert.ok(res.metrics.totalExecutionDragUsd > 0);
  assert.equal(res.equityCurve.length, pattern.length);

  // Verify thin pool causes much higher execution drag than deep pool
  const thinRes = runStrategyBacktest(candles, {
    strategy: "sma_cross",
    initialCapital: 10000,
    poolReserveUsd: 25000,
    dexFeeBps: 25,
    extraSlippageBps: 15,
    fastPeriod: 3,
    slowPeriod: 7
  });
  assert.ok(thinRes.metrics.totalSlippageImpactUsd > res.metrics.totalSlippageImpactUsd);
  assert.ok(thinRes.riskFlags.some((f) => f.includes("THIN_LIQUIDITY")));
});

test("fullRangeIL matches textbook -5.72% at 2x price move", () => {
  const il2x = fullRangeIL(2.0);
  assert.ok(Math.abs(il2x - (-0.0571909584)) < 1e-6);
  assert.equal(fullRangeIL(1.0), 0);
});

test("simulateLpPosition computes fee APR, break-even days, and stress grid", () => {
  const sim = simulateLpPosition({
    depositUsd: 10000,
    poolReserveUsd: 1_000_000,
    poolVolume24hUsd: 2_000_000,
    feeTierBps: 25,
    horizonDays: 30,
    mode: "clmm",
    rangePct: 20,
    expectedPriceMovePct: 15
  });
  assert.ok(sim.summary.feeAprPct > 0);
  assert.ok(sim.summary.capitalEfficiencyMultiple > 1);
  assert.equal(sim.stressGrid.length, 8);
  assert.ok(sim.selectedScenario.impermanentLossUsd < 0);
});

test("simulateExecutionRouting reduces cost via reserve-weighted multi-pool split", () => {
  const pools = [
    { name: "SOL / USDC", dex: "Raydium CLMM", address: "p1", reserveUsd: 200000, feeBps: 25 },
    { name: "SOL / USDC", dex: "Orca Whirlpool", address: "p2", reserveUsd: 180000, feeBps: 25 },
    { name: "SOL / USDC", dex: "Meteora DLMM", address: "p3", reserveUsd: 160000, feeBps: 20 }
  ];
  const routing = simulateExecutionRouting(pools, 50000);
  assert.equal(routing.splitRoute.length, 3);
  assert.ok(routing.savedVsBestSingleUsd > 0);
  assert.ok(routing.splitEffectiveBps < routing.bestSinglePool.singlePoolTotalCostBps);
});

test("analyzeFundingBasis computes annualized funding and basis spread", () => {
  const rows = [
    { market: "Binance Futures", symbol: "SOLUSDT", index_id: "SOL", price: "72.45", funding_rate: 0.015, open_interest: 450000000, volume_24h: 1200000000 },
    { market: "Bybit Perp", symbol: "SOLUSDT", index_id: "SOL", price: "72.10", funding_rate: -0.012, open_interest: 220000000, volume_24h: 600000000 }
  ];
  const out = analyzeFundingBasis(rows, 72.20, "SOL");
  assert.equal(out.venuesCount, 2);
  assert.equal(out.venues[0].signal, "CARRY_SHORT_PERP");
  assert.equal(out.venues[1].signal, "NEGATIVE_CROWDED_SHORT");
  assert.ok(out.maxVenueSpreadAnnPct > 25);
});

test("computeSMA and computeRSI handle boundaries cleanly", () => {
  const sma = computeSMA([10, 20, 30, 40], 2);
  assert.deepEqual(sma, [null, 15, 25, 35]);
  const rsi = computeRSI([10, 11, 12, 13, 14, 15, 16], 4);
  assert.equal(rsi[4], 100);
});
