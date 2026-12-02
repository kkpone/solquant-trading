import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchTrackedTokensSnapshot,
  fetchTokenPools,
  fetchPoolOhlcv,
  fetchTrendingPools,
  fetchDerivativesTickers,
  fetchSolanaNetworkTelemetry,
  fetchSolanaWalletBalances
} from "./dataClient.js";
import {
  runStrategyBacktest,
  simulateLpPosition,
  simulateExecutionRouting,
  analyzeFundingBasis
} from "./quantEngine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");
const PORT = Number(process.env.PORT || 4200);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png"
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store"
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  return JSON.parse(raw);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost:" + PORT);
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "content-type"
      });
      res.end();
      return;
    }

    if (pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, service: "SolQuant", timestamp: new Date().toISOString() });
    }

    if (pathname === "/api/overview") {
      const [tokensRes, solRes] = await Promise.allSettled([
        fetchTrackedTokensSnapshot(),
        fetchSolanaNetworkTelemetry()
      ]);
      const tokens = tokensRes.status === "fulfilled" ? tokensRes.value : { assets: [], error: tokensRes.reason?.message };
      const solana = solRes.status === "fulfilled" ? solRes.value : { error: solRes.reason?.message };
      return sendJson(res, 200, {
        ok: true,
        attribution: "Data powered by CoinGecko API + Solana Mainnet RPC",
        tokens,
        solana
      });
    }

    if (pathname === "/api/trending-pools") {
      const data = await fetchTrendingPools();
      return sendJson(res, 200, { ok: true, ...data });
    }

    if (pathname === "/api/pools") {
      const mint = url.searchParams.get("mint");
      if (!mint) return sendJson(res, 400, { ok: false, error: "mint query parameter required" });
      const data = await fetchTokenPools(mint);
      return sendJson(res, 200, { ok: true, ...data });
    }

    if (pathname === "/api/backtest") {
      const body = req.method === "POST" ? await readJsonBody(req) : Object.fromEntries(url.searchParams.entries());
      const poolAddress = body.poolAddress;
      if (!poolAddress) return sendJson(res, 400, { ok: false, error: "poolAddress is required" });
      const timeframe = body.timeframe || "hour";
      const aggregate = Number(body.aggregate || 1);
      const limit = Number(body.limit || 168);
      const { ohlcv, cached, sourceUrl } = await fetchPoolOhlcv(poolAddress, timeframe, aggregate, limit);
      const result = runStrategyBacktest(ohlcv, {
        strategy: body.strategy || "sma_cross",
        initialCapital: Number(body.initialCapital ?? 10000),
        poolReserveUsd: Number(body.poolReserveUsd ?? 500000),
        dexFeeBps: Number(body.dexFeeBps ?? 25),
        extraSlippageBps: Number(body.extraSlippageBps ?? 15),
        solanaTxFeeUsd: Number(body.solanaTxFeeUsd ?? 0.015),
        stopLossPct: Number(body.stopLossPct ?? 12),
        fastPeriod: Number(body.fastPeriod ?? 6),
        slowPeriod: Number(body.slowPeriod ?? 18),
        rsiPeriod: Number(body.rsiPeriod ?? 14),
        rsiOversold: Number(body.rsiOversold ?? 35),
        rsiOverbought: Number(body.rsiOverbought ?? 68),
        breakoutLookback: Number(body.breakoutLookback ?? 12)
      });
      return sendJson(res, 200, { ok: true, cached, sourceUrl, ...result });
    }

    if (pathname === "/api/lp-plan" && req.method === "POST") {
      const body = await readJsonBody(req);
      const plan = simulateLpPosition(body);
      return sendJson(res, 200, { ok: true, ...plan });
    }

    if (pathname === "/api/routing" && req.method === "POST") {
      const body = await readJsonBody(req);
      let pools = body.pools;
      if (!Array.isArray(pools) && body.mint) {
        const fetched = await fetchTokenPools(body.mint);
        pools = fetched.pools;
      }
      const sim = simulateExecutionRouting(pools || [], Number(body.orderSizeUsd ?? 25000));
      return sendJson(res, 200, { ok: true, ...sim });
    }

    if (pathname === "/api/funding") {
      const symbol = (url.searchParams.get("symbol") || "SOL").toUpperCase();
      const spotPrice = Number(url.searchParams.get("spotPrice") || 0);
      const { rows, cached, sourceUrl } = await fetchDerivativesTickers();
      const report = analyzeFundingBasis(rows, spotPrice, symbol);
      return sendJson(res, 200, { ok: true, cached, sourceUrl, ...report });
    }

    if (pathname === "/api/wallet") {
      const address = url.searchParams.get("address");
      if (!address) return sendJson(res, 400, { ok: false, error: "address query parameter required" });
      const bal = await fetchSolanaWalletBalances(address);
      return sendJson(res, 200, { ok: true, ...bal });
    }

    // Serve static files from public/
    const cleanPath = pathname === "/" ? "/index.html" : pathname;
    const targetFile = path.resolve(PUBLIC_DIR, "." + cleanPath);
    if (!targetFile.startsWith(PUBLIC_DIR) || !fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found");
      return;
    }
    const ext = path.extname(targetFile);
    res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(targetFile).pipe(res);
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || "Internal server error" });
  }
});

server.listen(PORT, () => {
  console.log("SolQuant server running at http://localhost:" + PORT);
});
