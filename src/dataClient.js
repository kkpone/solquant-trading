/**
 * CoinGecko API + Solana Mainnet RPC Client for SolQuant
 * Supports Pro/Analyst key, Demo key, and zero-key public fallback with TTL caching & pacing.
 */

export const TRACKED_SOLANA_ASSETS = [
  { symbol: "SOL", name: "Solana", category: "L1 Core", mint: "So11111111111111111111111111111111111111112", primaryPool: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", primaryDex: "Orca Whirlpool", coingeckoId: "solana", perpIndex: "SOL" },
  { symbol: "JUP", name: "Jupiter", category: "DeFi", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", primaryPool: null, coingeckoId: "jupiter-exchange-solana", perpIndex: "JUP" },
  { symbol: "RAY", name: "Raydium", category: "DeFi", mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", primaryPool: null, coingeckoId: "raydium", perpIndex: "RAY" },
  { symbol: "BONK", name: "Bonk", category: "Memecoin", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", primaryPool: null, coingeckoId: "bonk", perpIndex: "BONK" },
  { symbol: "WIF", name: "dogwifhat", category: "Memecoin", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", primaryPool: null, coingeckoId: "dogwifcoin", perpIndex: "WIF" },
  { symbol: "NVDAx", name: "NVIDIA xStock", category: "Tokenized Equity", mint: "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh", primaryPool: null, coingeckoId: null, perpIndex: null },
  { symbol: "TSLAx", name: "Tesla xStock", category: "Tokenized Equity", mint: "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB", primaryPool: null, coingeckoId: null, perpIndex: null },
  { symbol: "SPYx", name: "S&P 500 xStock", category: "Tokenized ETF", mint: "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W", primaryPool: null, coingeckoId: null, perpIndex: null },
  { symbol: "MSTRx", name: "MicroStrategy xStock", category: "Tokenized Equity", mint: "XsP7xzNPvEHS1m6qfanPUGjNmdnmsLKEoNAnHjdxxyZ", primaryPool: null, coingeckoId: null, perpIndex: null },
  { symbol: "RENDER", name: "Render", category: "DePIN", mint: "rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof", primaryPool: null, coingeckoId: "render-token", perpIndex: "RENDER" }
];

const cache = new Map();
const CACHE_TTL_MS = 60_000;

function getConfig() {
  const apiKey = (process.env.COINGECKO_API_KEY || "").trim();
  const tier = (process.env.COINGECKO_API_TIER || (apiKey ? "pro" : "public")).trim().toLowerCase();
  const solanaRpc = (process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com").trim();
  return { apiKey, tier, solanaRpc };
}

function getOnchainBase() {
  const { apiKey, tier } = getConfig();
  if (apiKey && tier === "pro") {
    return {
      base: "https://pro-api.coingecko.com/api/v3/onchain",
      headers: { "x-cg-pro-api-key": apiKey, accept: "application/json" }
    };
  }
  if (apiKey && tier === "demo") {
    return {
      base: "https://api.coingecko.com/api/v3/onchain",
      headers: { "x-cg-demo-api-key": apiKey, accept: "application/json" }
    };
  }
  return {
    base: "https://api.geckoterminal.com/api/v2",
    headers: { accept: "application/json" }
  };
}

function getMarketBase() {
  const { apiKey, tier } = getConfig();
  if (apiKey && tier === "pro") {
    return {
      base: "https://pro-api.coingecko.com/api/v3",
      headers: { "x-cg-pro-api-key": apiKey, accept: "application/json" }
    };
  }
  if (apiKey && tier === "demo") {
    return {
      base: "https://api.coingecko.com/api/v3",
      headers: { "x-cg-demo-api-key": apiKey, accept: "application/json" }
    };
  }
  return {
    base: "https://api.coingecko.com/api/v3",
    headers: { accept: "application/json" }
  };
}

async function fetchJsonCached(key, url, headers = {}, ttlMs = CACHE_TTL_MS) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.ts < ttlMs) {
    return { data: hit.data, cached: true, url };
  }
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1800 * attempt));
    const res = await fetch(url, { headers: { "user-agent": "SolQuant/1.0", ...headers } });
    if (res.status === 429 && attempt < 2) {
      lastErr = new Error("HTTP 429 rate limited from " + url);
      continue;
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error("HTTP " + res.status + " from " + url + ": " + txt.slice(0, 160));
    }
    const data = await res.json();
    cache.set(key, { ts: now, data });
    return { data, cached: false, url };
  }
  throw lastErr || new Error("Fetch failed for " + url);
}

function inferFeeBps(poolName, dexId) {
  const m = String(poolName || "").match(/(d+(?:.d+)?)s*%/);
  if (m) return Math.round(parseFloat(m[1]) * 100);
  const dex = String(dexId || "").toLowerCase();
  if (dex.includes("meteora")) return 20;
  if (dex.includes("orca") || dex.includes("whirlpool")) return 25;
  if (dex.includes("raydium")) return 25;
  if (dex.includes("pumpswap")) return 25;
  return 30;
}

function parsePoolRecord(pool, includedMap, tokenSymbolHint = "") {
  const attr = pool.attributes || {};
  const dexId = pool.relationships?.dex?.data?.id || "solana-dex";
  const dexObj = includedMap.get("dex:" + dexId);
  const dexName = dexObj?.attributes?.name || dexId;
  const reserveUsd = Number(attr.reserve_in_usd || 0);
  const volume24hUsd = Number(attr.volume_usd?.h24 || 0);
  const priceUsd = Number(attr.base_token_price_usd || 0);
  const priceChange24h = Number(attr.price_change_percentage?.h24 || 0);
  const buys24h = Number(attr.transactions?.h24?.buys || 0);
  const sells24h = Number(attr.transactions?.h24?.sells || 0);
  const name = attr.name || "Unknown Pool";
  const isSpoofReserve = reserveUsd > 250_000_000 && (volume24hUsd / Math.max(1, reserveUsd)) < 0.01;
  return {
    address: attr.address || String(pool.id || "").replace(/^solana_/, ""),
    name,
    dexId,
    dex: dexName,
    priceUsd,
    priceChange24h,
    reserveUsd,
    volume24hUsd,
    volToReserve: reserveUsd > 0 ? Number((volume24hUsd / reserveUsd).toFixed(3)) : 0,
    feeBps: inferFeeBps(name, dexId),
    buys24h,
    sells24h,
    poolCreatedAt: attr.pool_created_at || null,
    isSpoofReserve
  };
}

export function rankPoolsClean(pools, tokenSymbol = "") {
  const sym = String(tokenSymbol || "").toUpperCase();
  return (pools || [])
    .filter((p) => !p.isSpoofReserve && p.reserveUsd > 0)
    .sort((a, b) => {
      const aName = a.name.toUpperCase();
      const bName = b.name.toUpperCase();
      const aBase = sym && (aName.startsWith(sym + " /") || aName.startsWith("W" + sym + " /")) ? 1 : 0;
      const bBase = sym && (bName.startsWith(sym + " /") || bName.startsWith("W" + sym + " /")) ? 1 : 0;
      if (aBase !== bBase) return bBase - aBase;
      const aActive = a.volume24hUsd >= 5000 ? 1 : 0;
      const bActive = b.volume24hUsd >= 5000 ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.volume24hUsd - a.volume24hUsd;
    });
}

function buildIncludedMap(included) {
  const m = new Map();
  for (const item of included || []) {
    m.set(item.type + ":" + item.id, item);
  }
  return m;
}

export async function fetchTrackedTokensSnapshot() {
  const { base, headers } = getOnchainBase();
  const mints = TRACKED_SOLANA_ASSETS.map((a) => a.mint).join(",");
  const url = base + "/networks/solana/tokens/multi/" + mints + "?include=top_pools";
  const { data, cached } = await fetchJsonCached("multi:" + mints, url, headers, 90_000);
  const includedMap = buildIncludedMap(data.included);
  const poolById = new Map();
  for (const item of data.included || []) {
    if (item.type === "pool") poolById.set(item.id, parsePoolRecord(item, includedMap));
  }

  const byMint = new Map();
  for (const t of data.data || []) {
    const attr = t.attributes || {};
    const topPoolsRefs = t.relationships?.top_pools?.data || [];
    const topPools = rankPoolsClean(
      topPoolsRefs.map((ref) => poolById.get(ref.id)).filter(Boolean),
      attr.symbol
    );
    byMint.set(attr.address, {
      address: attr.address,
      symbol: attr.symbol,
      name: attr.name,
      priceUsd: Number(attr.price_usd || 0),
      fdvUsd: Number(attr.fdv_usd || 0),
      volume24hUsd: Number(attr.volume_usd?.h24 || 0),
      totalReserveUsd: Number(attr.total_reserve_in_usd || 0),
      topPools
    });
  }

  const assets = TRACKED_SOLANA_ASSETS.map((meta) => {
    const live = byMint.get(meta.mint) || {};
    return {
      ...meta,
      priceUsd: live.priceUsd || 0,
      fdvUsd: live.fdvUsd || 0,
      volume24hUsd: live.volume24hUsd || 0,
      totalReserveUsd: live.totalReserveUsd || 0,
      topPools: live.topPools || []
    };
  });

  return { assets, cached, sourceUrl: url, attribution: "CoinGecko API (Onchain Solana)" };
}

export async function fetchTokenPools(mintAddress) {
  const { base, headers } = getOnchainBase();
  const assetMeta = TRACKED_SOLANA_ASSETS.find((a) => a.mint === mintAddress);
  const url = base + "/networks/solana/tokens/" + encodeURIComponent(mintAddress) + "/pools?page=1&include=dex";
  const { data, cached } = await fetchJsonCached("pools:" + mintAddress, url, headers, 90_000);
  const includedMap = buildIncludedMap(data.included);
  const pools = rankPoolsClean((data.data || []).map((p) => parsePoolRecord(p, includedMap)), assetMeta?.symbol || "");
  return { pools, cached, sourceUrl: url };
}

export async function fetchPoolOhlcv(poolAddress, timeframe = "hour", aggregate = 1, limit = 168) {
  const { base, headers } = getOnchainBase();
  const tf = ["minute", "hour", "day"].includes(timeframe) ? timeframe : "hour";
  const agg = Number(aggregate) || 1;
  const lim = Math.min(1000, Math.max(24, Number(limit) || 168));
  const url = base + "/networks/solana/pools/" + encodeURIComponent(poolAddress) + "/ohlcv/" + tf + "?aggregate=" + agg + "&limit=" + lim + "&currency=usd";
  const { data, cached } = await fetchJsonCached("ohlcv:" + poolAddress + ":" + tf + ":" + agg + ":" + lim, url, headers, 90_000);
  const rows = data?.data?.attributes?.ohlcv_list || [];
  return { ohlcv: rows, cached, sourceUrl: url };
}

export async function fetchTrendingPools() {
  const { base, headers } = getOnchainBase();
  const url = base + "/networks/solana/trending_pools?include=dex&page=1";
  const { data, cached } = await fetchJsonCached("trending_pools", url, headers, 90_000);
  const includedMap = buildIncludedMap(data.included);
  const pools = (data.data || []).map((p) => parsePoolRecord(p, includedMap));
  return { pools, cached, sourceUrl: url };
}

export async function fetchDerivativesTickers() {
  const { base, headers } = getMarketBase();
  const url = base + "/derivatives?include_tickers=unexpired";
  const { data, cached } = await fetchJsonCached("derivatives", url, headers, 120_000);
  return { rows: Array.isArray(data) ? data : [], cached, sourceUrl: url };
}

export async function fetchSolanaNetworkTelemetry() {
  const { solanaRpc } = getConfig();
  const now = Date.now();
  const hit = cache.get("sol_rpc");
  if (hit && now - hit.ts < 30_000) return hit.data;

  const rpcCall = async (method, params = []) => {
    const res = await fetch(solanaRpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    if (!res.ok) throw new Error("Solana RPC HTTP " + res.status);
    const json = await res.json();
    if (json.error) throw new Error(json.error.message || "Solana RPC error");
    return json.result;
  };

  const [samples, fees] = await Promise.all([
    rpcCall("getRecentPerformanceSamples", [4]),
    rpcCall("getRecentPrioritizationFees", []).catch(() => [])
  ]);

  const latest = Array.isArray(samples) && samples[0] ? samples[0] : null;
  const nonVoteTps = latest && latest.samplePeriodSecs > 0
    ? Math.round((latest.numNonVoteTransactions ?? latest.numTransactions) / latest.samplePeriodSecs)
    : null;
  const avgSlotMs = latest && latest.numSlots > 0
    ? Math.round((latest.samplePeriodSecs * 1000) / latest.numSlots)
    : null;

  const feeValues = (Array.isArray(fees) ? fees : [])
    .map((f) => Number(f.prioritizationFee || 0))
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  const medianMicroLamports = feeValues.length ? feeValues[Math.floor(feeValues.length / 2)] : 5000;
  const p75MicroLamports = feeValues.length ? feeValues[Math.floor(feeValues.length * 0.75)] : 20000;

  const result = {
    rpcUrl: solanaRpc,
    latestSlot: latest?.slot ?? null,
    nonVoteTps,
    avgSlotMs,
    medianPriorityFeeMicroLamports: medianMicroLamports,
    p75PriorityFeeMicroLamports: p75MicroLamports,
    fetchedAt: new Date().toISOString()
  };
  cache.set("sol_rpc", { ts: now, data: result });
  return result;
}

export async function fetchSolanaWalletBalances(walletAddress) {
  const { solanaRpc } = getConfig();
  const rpcCall = async (method, params = []) => {
    const res = await fetch(solanaRpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    if (!res.ok) throw new Error("Solana RPC HTTP " + res.status);
    const json = await res.json();
    if (json.error) throw new Error(json.error.message || "Solana RPC error");
    return json.result;
  };

  const [balRes, tokenRes] = await Promise.all([
    rpcCall("getBalance", [walletAddress]),
    rpcCall("getTokenAccountsByOwner", [
      walletAddress,
      { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
      { encoding: "jsonParsed" }
    ]).catch(() => ({ value: [] }))
  ]);

  const solBalance = Number(balRes?.value || 0) / 1e9;
  const splTokens = (tokenRes?.value || [])
    .map((acc) => {
      const info = acc?.account?.data?.parsed?.info;
      const amt = Number(info?.tokenAmount?.uiAmount || 0);
      return { mint: info?.mint, amount: amt };
    })
    .filter((t) => t.mint && t.amount > 0);

  return { walletAddress, solBalance, splTokens };
}
