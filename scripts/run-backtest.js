import { fetchTrackedTokensSnapshot, fetchTokenPools, fetchPoolOhlcv, fetchSolanaNetworkTelemetry } from "../src/dataClient.js";
import { runStrategyBacktest, simulateLpPosition, simulateExecutionRouting } from "../src/quantEngine.js";

async function main() {
  const symbolArg = (process.argv[2] || "SOL").toUpperCase();
  const strategyArg = process.argv[3] || "sma_cross";
  console.log("SolQuant CLI — Fetching live CoinGecko Solana Onchain + Mainnet RPC telemetry...");
  const [snap, solNet] = await Promise.all([
    fetchTrackedTokensSnapshot(),
    fetchSolanaNetworkTelemetry().catch(() => null)
  ]);
  const asset = snap.assets.find((a) => a.symbol.toUpperCase() === symbolArg) || snap.assets[0];
  if (!asset) throw new Error("Unknown asset " + symbolArg);
  const { pools } = await fetchTokenPools(asset.mint);
  const pool = pools[0] || asset.topPools[0];
  if (!pool) throw new Error("No active Solana pool found for " + symbolArg);
  console.log("Asset:", asset.symbol, "| Price: $" + asset.priceUsd, "| Pool:", pool.name, "(" + pool.dex + ")", "| Reserve: $" + Math.round(pool.reserveUsd).toLocaleString());
  if (solNet) {
    console.log("Solana Mainnet Slot:", solNet.latestSlot, "| Non-Vote TPS:", solNet.nonVoteTps, "| Median Priority Fee:", solNet.medianPriorityFeeMicroLamports, "microLamports");
  }

  const { ohlcv } = await fetchPoolOhlcv(pool.address, "hour", 1, 168);
  const bt = runStrategyBacktest(ohlcv, {
    strategy: strategyArg,
    initialCapital: 10000,
    poolReserveUsd: pool.reserveUsd,
    dexFeeBps: pool.feeBps
  });
  console.log("--- 7-Day Hourly Backtest (" + strategyArg + ") ---");
  console.log(JSON.stringify(bt.metrics, null, 2));
  if (bt.riskFlags && bt.riskFlags.length) {
    console.log("Risk Flags:", bt.riskFlags);
  }

  const lp = simulateLpPosition({
    depositUsd: 10000,
    poolReserveUsd: pool.reserveUsd,
    poolVolume24hUsd: pool.volume24hUsd,
    feeTierBps: pool.feeBps,
    horizonDays: 30,
    mode: "clmm",
    rangePct: 20,
    expectedPriceMovePct: 15
  });
  console.log("--- 30-Day CLMM LP Simulation (+/-20% Range) ---");
  console.log(JSON.stringify(lp.summary, null, 2));

  const route = simulateExecutionRouting(pools, 25000);
  console.log("--- $25,000 Split Execution Estimate ---");
  console.log({
    bestSingleBps: route.bestSinglePool?.singlePoolTotalCostBps,
    splitEffectiveBps: route.splitEffectiveBps,
    savedUsd: route.savedVsBestSingleUsd
  });
  console.log("Attribution: Market & onchain pool data powered by CoinGecko API (https://www.coingecko.com/en/api)");
}

main().catch((err) => {
  console.error("SolQuant CLI error:", err.message);
  process.exit(1);
});
