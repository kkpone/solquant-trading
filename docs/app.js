import {
  runStrategyBacktest,
  simulateLpPosition,
  simulateExecutionRouting,
  analyzeFundingBasis
} from "./quant-browser.js";

const ASSETS = [
  { symbol: "SOL", name: "Solana", category: "L1 Core", mint: "So11111111111111111111111111111111111111112", perpIndex: "SOL" },
  { symbol: "JUP", name: "Jupiter", category: "DeFi", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", perpIndex: "JUP" },
  { symbol: "RAY", name: "Raydium", category: "DeFi", mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", perpIndex: "RAY" },
  { symbol: "BONK", name: "Bonk", category: "Memecoin", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", perpIndex: "BONK" },
  { symbol: "WIF", name: "dogwifhat", category: "Memecoin", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", perpIndex: "WIF" },
  { symbol: "NVDAx", name: "NVIDIA xStock", category: "xStock RWA", mint: "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh", perpIndex: null },
  { symbol: "TSLAx", name: "Tesla xStock", category: "xStock RWA", mint: "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB", perpIndex: null },
  { symbol: "SPYx", name: "S&P 500 xStock", category: "xStock ETF", mint: "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W", perpIndex: null },
  { symbol: "MSTRx", name: "MicroStrategy xStock", category: "xStock RWA", mint: "XsP7xzNPvEHS1m6qfanPUGjNmdnmsLKEoNAnHjdxxyZ", perpIndex: null },
  { symbol: "RENDER", name: "Render", category: "DePIN", mint: "rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof", perpIndex: "RENDER" }
];

const state = {
  useBackend: false,
  selectedSymbol: "SOL",
  assetsBySymbol: {},
  poolsByMint: {},
  ohlcvCache: {},
  derivativesRows: null,
  lastBacktest: null,
  solPrice: 0,
  walletAddress: null,
  walletSol: null
};

const $ = (id) => document.getElementById(id);

function fmtUsd(v, digits = 2) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e9) return sign + "$" + (abs / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return sign + "$" + (abs / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return sign + "$" + (abs / 1e3).toFixed(1) + "K";
  if (abs > 0 && abs < 0.01) return sign + "$" + abs.toFixed(6);
  return sign + "$" + abs.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtPct(v, digits = 2) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  return (n >= 0 ? "+" : "") + n.toFixed(digits) + "%";
}

function fmtTs(sec) {
  const d = new Date(sec * 1000);
  return d.toISOString().slice(5, 16).replace("T", " ");
}

function inferFeeBps(poolName, dexId) {
  const m = String(poolName || "").match(/(d+(?:.d+)?)s*%/);
  if (m) return Math.round(parseFloat(m[1]) * 100);
  const dex = String(dexId || "").toLowerCase();
  if (dex.includes("meteora")) return 20;
  if (dex.includes("orca") || dex.includes("whirlpool") || dex.includes("raydium")) return 25;
  return 30;
}

function parseDirectPools(json, symHint = "") {
  const inc = new Map();
  for (const item of json.included || []) inc.set(item.type + ":" + item.id, item);
  const sym = symHint.toUpperCase();
  return (json.data || [])
    .map((p) => {
      const attr = p.attributes || {};
      const dexId = p.relationships?.dex?.data?.id || "solana-dex";
      const dexName = inc.get("dex:" + dexId)?.attributes?.name || dexId;
      const reserveUsd = Number(attr.reserve_in_usd || 0);
      const volume24hUsd = Number(attr.volume_usd?.h24 || 0);
      const name = attr.name || "Pool";
      const isSpoof = reserveUsd > 250_000_000 && (volume24hUsd / Math.max(1, reserveUsd)) < 0.01;
      return {
        address: attr.address || String(p.id || "").replace(/^solana_/, ""),
        name,
        dexId,
        dex: dexName,
        priceUsd: Number(attr.base_token_price_usd || 0),
        priceChange24h: Number(attr.price_change_percentage?.h24 || 0),
        reserveUsd,
        volume24hUsd,
        feeBps: inferFeeBps(name, dexId),
        isSpoof
      };
    })
    .filter((p) => !p.isSpoof && p.reserveUsd > 0)
    .sort((a, b) => {
      const aBase = sym && (a.name.toUpperCase().startsWith(sym + " /") || a.name.toUpperCase().startsWith("W" + sym + " /")) ? 1 : 0;
      const bBase = sym && (b.name.toUpperCase().startsWith(sym + " /") || b.name.toUpperCase().startsWith("W" + sym + " /")) ? 1 : 0;
      if (aBase !== bBase) return bBase - aBase;
      return b.volume24hUsd - a.volume24hUsd;
    });
}

async function detectBackend() {
  try {
    const res = await fetch("./api/health", { signal: AbortSignal.timeout(1200) });
    if (res.ok) {
      const j = await res.json();
      state.useBackend = Boolean(j.ok);
    }
  } catch {
    state.useBackend = false;
  }
}

async function fetchSolanaRpcDirect() {
  const rpc = "https://api.mainnet-beta.solana.com";
  const res = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getRecentPerformanceSamples", params: [2] })
  });
  const json = await res.json();
  const latest = json?.result?.[0];
  if (!latest) return null;
  return {
    latestSlot: latest.slot,
    nonVoteTps: Math.round((latest.numNonVoteTransactions ?? latest.numTransactions) / latest.samplePeriodSecs)
  };
}

async function loadOverview() {
  if (state.useBackend) {
    const res = await fetch("./api/overview");
    const json = await res.json();
    for (const a of json.tokens?.assets || []) state.assetsBySymbol[a.symbol] = a;
    const sol = state.assetsBySymbol["SOL"];
    state.solPrice = sol?.priceUsd || 0;
    $("tkSolPrice").textContent = state.solPrice ? fmtUsd(state.solPrice) : "—";
    $("tkSolTps").textContent = json.solana?.nonVoteTps ? json.solana.nonVoteTps.toLocaleString() + " TPS" : "Live";
    $("tkSolSlot").textContent = json.solana?.latestSlot ? "#" + json.solana.latestSlot.toLocaleString() : "Mainnet";
    return;
  }

  // Direct browser mode (GitHub Pages)
  const mints = ASSETS.map((a) => a.mint).join(",");
  const [tokRes, rpcRes] = await Promise.allSettled([
    fetch("https://api.geckoterminal.com/api/v2/networks/solana/tokens/multi/" + mints + "?include=top_pools"),
    fetchSolanaRpcDirect()
  ]);

  if (tokRes.status === "fulfilled" && tokRes.value.ok) {
    const json = await tokRes.value.json();
    for (const t of json.data || []) {
      const attr = t.attributes || {};
      const meta = ASSETS.find((a) => a.mint === attr.address);
      if (meta) {
        state.assetsBySymbol[meta.symbol] = {
          ...meta,
          priceUsd: Number(attr.price_usd || 0),
          volume24hUsd: Number(attr.volume_usd?.h24 || 0),
          totalReserveUsd: Number(attr.total_reserve_in_usd || 0)
        };
      }
    }
  }
  const sol = state.assetsBySymbol["SOL"];
  state.solPrice = sol?.priceUsd || 0;
  $("tkSolPrice").textContent = state.solPrice ? fmtUsd(state.solPrice) : "Live";
  if (rpcRes.status === "fulfilled" && rpcRes.value) {
    $("tkSolTps").textContent = rpcRes.value.nonVoteTps.toLocaleString() + " TPS";
    $("tkSolSlot").textContent = "#" + rpcRes.value.latestSlot.toLocaleString();
  } else {
    $("tkSolTps").textContent = "Mainnet RPC";
    $("tkSolSlot").textContent = "Live";
  }
}

async function loadPoolsForAsset(symbol) {
  const meta = ASSETS.find((a) => a.symbol === symbol) || ASSETS[0];
  if (state.poolsByMint[meta.mint]) return state.poolsByMint[meta.mint];
  if (state.useBackend) {
    const res = await fetch("./api/pools?mint=" + encodeURIComponent(meta.mint));
    const json = await res.json();
    state.poolsByMint[meta.mint] = json.pools || [];
    return state.poolsByMint[meta.mint];
  }
  const res = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + encodeURIComponent(meta.mint) + "/pools?page=1&include=dex");
  const json = await res.json();
  const pools = parseDirectPools(json, meta.symbol);
  state.poolsByMint[meta.mint] = pools;
  return pools;
}

async function loadOhlcv(poolAddress, tf, agg, limit) {
  const key = [poolAddress, tf, agg, limit].join(":");
  if (state.ohlcvCache[key]) return state.ohlcvCache[key];
  const url = "https://api.geckoterminal.com/api/v2/networks/solana/pools/" + encodeURIComponent(poolAddress) + "/ohlcv/" + tf + "?aggregate=" + agg + "&limit=" + limit + "&currency=usd";
  const res = await fetch(url);
  if (!res.ok) throw new Error("CoinGecko OHLCV HTTP " + res.status);
  const json = await res.json();
  const rows = json?.data?.attributes?.ohlcv_list || [];
  state.ohlcvCache[key] = rows;
  return rows;
}

function renderAssetStrip() {
  const wrap = $("assetStrip");
  wrap.innerHTML = "";
  for (const a of ASSETS) {
    const live = state.assetsBySymbol[a.symbol];
    const btn = document.createElement("button");
    btn.className = "asset-pill" + (a.symbol === state.selectedSymbol ? " active" : "");
    const priceStr = live?.priceUsd ? " " + fmtUsd(live.priceUsd) : "";
    btn.innerHTML = "<span>" + a.symbol + "</span><span style='color:var(--muted);font-family:var(--font-mono)'>" + priceStr + "</span><span class='tag'>" + a.category + "</span>";
    btn.onclick = () => selectAsset(a.symbol);
    wrap.appendChild(btn);
  }
}

function populatePoolDropdowns(pools) {
  const opts = pools.map((p, idx) => {
    const label = p.name + " · " + p.dex + " (Res " + fmtUsd(p.reserveUsd, 0) + " · 24h " + fmtUsd(p.volume24hUsd, 0) + ")";
    return "<option value='" + p.address + "' data-idx='" + idx + "'>" + label + "</option>";
  }).join("");
  $("btPoolSelect").innerHTML = opts || "<option value=''>No pools found</option>";
  $("lpPoolSelect").innerHTML = opts || "<option value=''>No pools found</option>";
  if (pools[0]) {
    $("btDexFee").value = pools[0].feeBps;
    $("lpFeeBps").value = pools[0].feeBps;
    $("tkActivePool").textContent = pools[0].name + " (" + pools[0].dex + ")";
  }
}

function drawEquityChart(curve) {
  const canvas = $("btChart");
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#0e1623";
  ctx.fillRect(0, 0, W, H);
  if (!curve || curve.length < 2) return;

  const pad = { top: 24, right: 20, bottom: 28, left: 66 };
  const vals = curve.flatMap((c) => [c.equity, c.buyHold]);
  const minV = Math.min(...vals) * 0.985;
  const maxV = Math.max(...vals) * 1.015;
  const span = Math.max(1, maxV - minV);

  const xOf = (i) => pad.left + (i / (curve.length - 1)) * (W - pad.left - pad.right);
  const yOf = (v) => H - pad.bottom - ((v - minV) / span) * (H - pad.top - pad.bottom);

  // Grid lines
  ctx.strokeStyle = "#1c2d44";
  ctx.lineWidth = 1;
  ctx.fillStyle = "#8ea4be";
  ctx.font = "11px JetBrains Mono, monospace";
  for (let g = 0; g <= 4; g++) {
    const v = minV + (span * g) / 4;
    const y = yOf(v);
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(W - pad.right, y);
    ctx.stroke();
    ctx.fillText(fmtUsd(v, 0), 8, y + 4);
  }

  // Buy & Hold line (dashed muted cyan)
  ctx.strokeStyle = "#64748b";
  ctx.lineWidth = 1.7;
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  curve.forEach((pt, i) => {
    const x = xOf(i), y = yOf(pt.buyHold);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.setLineDash([]);

  // Strategy Equity line (bright emerald/cyan)
  const last = curve[curve.length - 1];
  ctx.strokeStyle = last.equity >= curve[0].equity ? "#10b981" : "#22d3ee";
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  curve.forEach((pt, i) => {
    const x = xOf(i), y = yOf(pt.equity);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // Legend
  ctx.fillStyle = "#10b981";
  ctx.fillRect(pad.left + 8, 8, 12, 3);
  ctx.fillStyle = "#e8f1fb";
  ctx.fillText("Strategy Equity (Net of Fees & AMM Impact)", pad.left + 26, 13);
  ctx.fillStyle = "#64748b";
  ctx.fillRect(pad.left + 325, 8, 12, 3);
  ctx.fillStyle = "#94a3b8";
  ctx.fillText("Buy & Hold Benchmark", pad.left + 343, 13);

  // Timestamps
  ctx.fillStyle = "#8ea4be";
  ctx.fillText(fmtTs(curve[0].ts), pad.left, H - 8);
  ctx.fillText(fmtTs(curve[Math.floor(curve.length / 2)].ts), W / 2 - 36, H - 8);
  ctx.fillText(fmtTs(curve[curve.length - 1].ts), W - pad.right - 84, H - 8);
}

async function runBacktestUi() {
  const btn = $("runBacktestBtn");
  btn.disabled = true;
  btn.textContent = "Fetching OHLCV & Running…";
  try {
    const meta = ASSETS.find((a) => a.symbol === state.selectedSymbol) || ASSETS[0];
    const pools = state.poolsByMint[meta.mint] || [];
    const customAddr = $("btCustomPool").value.trim();
    const selectedAddr = customAddr || $("btPoolSelect").value;
    const poolObj = pools.find((p) => p.address === selectedAddr) || pools[0] || { address: selectedAddr, name: selectedAddr.slice(0, 10), dex: "Solana DEX", reserveUsd: 250000, feeBps: 25 };
    const [tf, aggStr, limitStr] = $("btTimeframe").value.split(":");
    const strategy = $("btStrategy").value;
    const params = {
      poolAddress: selectedAddr,
      timeframe: tf,
      aggregate: Number(aggStr),
      limit: Number(limitStr),
      strategy,
      initialCapital: Number($("btCapital").value || 10000),
      poolReserveUsd: poolObj.reserveUsd || 250000,
      dexFeeBps: Number($("btDexFee").value || poolObj.feeBps || 25),
      extraSlippageBps: Number($("btSlippage").value || 15),
      stopLossPct: Number($("btStopLoss").value || 12),
      fastPeriod: Number($("btParamA").value || 6),
      slowPeriod: Number($("btParamB").value || 18),
      rsiPeriod: 14,
      rsiOversold: Number($("btParamA").value || 35),
      rsiOverbought: Number($("btParamB").value || 68),
      breakoutLookback: Number($("btParamA").value || 12)
    };

    let result;
    if (state.useBackend) {
      const res = await fetch("./api/backtest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params)
      });
      result = await res.json();
    } else {
      const ohlcv = await loadOhlcv(params.poolAddress, params.timeframe, params.aggregate, params.limit);
      result = runStrategyBacktest(ohlcv, params);
    }
    if (!result.ok) throw new Error(result.error || "Backtest failed");
    state.lastBacktest = { pool: poolObj, result };

    const m = result.metrics;
    $("btHeadline").textContent = poolObj.name + " (" + poolObj.dex + ") — " + strategy.replace("_", " ").toUpperCase();
    $("btSubline").textContent = "Pool Reserve: " + fmtUsd(poolObj.reserveUsd, 0) + " · DEX Fee " + params.dexFeeBps + " bps · Est. AMM Impact " + result.assumptions.estimatedSingleLegImpactBps + " bps/leg · Live CoinGecko OHLCV";

    const kpis = [
      { label: "Final Equity", val: fmtUsd(m.finalEquity), cls: m.totalReturnPct >= 0 ? "pos" : "neg" },
      { label: "Strategy Return", val: fmtPct(m.totalReturnPct), cls: m.totalReturnPct >= 0 ? "pos" : "neg" },
      { label: "Buy & Hold", val: fmtPct(m.buyHoldReturnPct), cls: m.buyHoldReturnPct >= 0 ? "pos" : "neg" },
      { label: "Max Drawdown", val: "-" + m.maxDrawdownPct.toFixed(2) + "%", cls: m.maxDrawdownPct > 15 ? "neg" : "warn" },
      { label: "Total Exec Drag", val: fmtUsd(m.totalExecutionDragUsd), cls: "warn" },
      { label: "Closed Trades / Win%", val: m.tradesCount + " (" + m.winRatePct + "%)", cls: "" },
      { label: "Sharpe (Ann.)", val: m.sharpeRatio.toFixed(2), cls: m.sharpeRatio >= 1 ? "pos" : "" },
      { label: "1/4 Kelly Size", val: m.quarterKellySuggestedPct + "%", cls: "pos" }
    ];
    $("btKpis").innerHTML = kpis.map((k) => "<div class='kpi'><div class='k-label'>" + k.label + "</div><div class='k-val " + k.cls + "'>" + k.val + "</div></div>").join("");

    const flagsWrap = $("btFlags");
    if (result.riskFlags.length) {
      flagsWrap.innerHTML = result.riskFlags.map((f) => "<div class='flag'>⚠ " + f + "</div>").join("");
    } else {
      flagsWrap.innerHTML = "<div class='flag ok'>✓ Liquidity depth, execution drag, and trade sample checks passed without critical warnings.</div>";
    }

    drawEquityChart(result.equityCurve);

    const tbody = $("btTradesBody");
    if (!result.trades.length) {
      tbody.innerHTML = "<tr><td colspan='7' style='color:var(--muted)'>No closed round-trip trades triggered in this window under current thresholds. Try 4H (30D) or adjust lookback parameters.</td></tr>";
    } else {
      tbody.innerHTML = result.trades.map((t) => {
        const cls = t.pnlUsd >= 0 ? "pos" : "neg";
        const badge = t.reason === "stop_loss" ? "<span class='pill pill-red'>STOP LOSS</span>" : "<span class='pill pill-cyan'>SIGNAL</span>";
        return "<tr><td>" + fmtTs(t.entryTs) + "</td><td>" + fmtTs(t.exitTs) + "</td><td class='num'>" + fmtUsd(t.entryPrice, 4) + "</td><td class='num'>" + fmtUsd(t.exitPrice, 4) + "</td><td>" + badge + "</td><td class='num'>" + t.roundTripCostBps + "</td><td class='num " + cls + "'>" + fmtUsd(t.pnlUsd) + " (" + fmtPct(t.pnlPct) + ")</td></tr>";
      }).join("");
    }
  } catch (err) {
    $("btFlags").innerHTML = "<div class='flag'>⚠ " + err.message + "</div>";
  } finally {
    btn.disabled = false;
    btn.textContent = "Run Backtest on Live OHLCV";
  }
}

function runLpUi() {
  const meta = ASSETS.find((a) => a.symbol === state.selectedSymbol) || ASSETS[0];
  const pools = state.poolsByMint[meta.mint] || [];
  const selectedAddr = $("lpPoolSelect").value;
  const poolObj = pools.find((p) => p.address === selectedAddr) || pools[0];
  if (!poolObj) return;

  const sim = simulateLpPosition({
    depositUsd: Number($("lpDeposit").value || 10000),
    poolReserveUsd: poolObj.reserveUsd,
    poolVolume24hUsd: poolObj.volume24hUsd,
    feeTierBps: Number($("lpFeeBps").value || poolObj.feeBps || 25),
    horizonDays: Number($("lpDays").value || 30),
    mode: $("lpMode").value,
    rangePct: Number($("lpRangePct").value || 20),
    expectedPriceMovePct: Number($("lpMovePct").value || 15)
  });

  $("lpPoolMeta").textContent = poolObj.name + " on " + poolObj.dex + " · Live Reserve " + fmtUsd(poolObj.reserveUsd, 0) + " · 24h Volume " + fmtUsd(poolObj.volume24hUsd, 0) + " · Pool Fee Tier " + sim.inputs.feeTierBps + " bps";

  const s = sim.summary;
  const sc = sim.selectedScenario;
  const kpis = [
    { label: "Est. Fee APR", val: s.feeAprPct.toFixed(1) + "%", cls: "pos" },
    { label: "Est. Horizon Fees", val: fmtUsd(s.projectedFeesUsd), cls: "pos" },
    { label: "Scenario IL ($)", val: fmtUsd(sc.impermanentLossUsd), cls: "neg" },
    { label: "Net vs. 50/50 HODL", val: fmtUsd(sc.netVsHodlUsd), cls: sc.netVsHodlUsd >= 0 ? "pos" : "neg" },
    { label: "IL Break-Even", val: s.breakEvenDaysForScenarioIL !== null ? s.breakEvenDaysForScenarioIL + " days" : "N/A", cls: "" },
    { label: "CLMM Boost", val: s.capitalEfficiencyMultiple + "x", cls: "" }
  ];
  $("lpKpis").innerHTML = kpis.map((k) => "<div class='kpi'><div class='k-label'>" + k.label + "</div><div class='k-val " + k.cls + "'>" + k.val + "</div></div>").join("");

  $("lpStressBody").innerHTML = sim.stressGrid.map((row) => {
    const cls = row.netVsHodlUsd >= 0 ? "pos" : "neg";
    const inR = row.inRange ? "<span class='pill pill-green'>IN RANGE</span>" : "<span class='pill pill-amber'>OUT OF RANGE</span>";
    return "<tr><td class='num'>" + fmtPct(row.priceMovePct, 0) + "</td><td>" + inR + "</td><td class='num'>" + fmtUsd(row.hodlValueUsd) + "</td><td class='num neg'>" + row.impermanentLossPct.toFixed(2) + "%</td><td class='num neg'>" + fmtUsd(row.impermanentLossUsd) + "</td><td class='num pos'>" + fmtUsd(row.projectedFeesUsd) + "</td><td class='num'>" + fmtUsd(row.totalLpValueUsd) + "</td><td class='num " + cls + "'>" + fmtUsd(row.netVsHodlUsd) + "</td></tr>";
  }).join("");
}

function runRoutingUi() {
  const meta = ASSETS.find((a) => a.symbol === state.selectedSymbol) || ASSETS[0];
  const pools = state.poolsByMint[meta.mint] || [];
  const orderSize = Number($("rtOrderSize").value || 50000);
  const sim = simulateExecutionRouting(pools, orderSize);
  if (!sim.bestSinglePool) return;

  const kpis = [
    { label: "Order Notional", val: fmtUsd(sim.orderSizeUsd, 0), cls: "" },
    { label: "Best Single Pool", val: sim.bestSinglePool.singlePoolTotalCostBps + " bps", cls: "warn" },
    { label: "3-Pool Split Route", val: sim.splitEffectiveBps + " bps", cls: "pos" },
    { label: "Slippage Saved", val: fmtUsd(sim.savedVsBestSingleUsd) + " (" + sim.savedVsBestSingleBps + " bps)", cls: "pos" }
  ];
  $("rtKpis").innerHTML = kpis.map((k) => "<div class='kpi'><div class='k-label'>" + k.label + "</div><div class='k-val " + k.cls + "'>" + k.val + "</div></div>").join("");

  $("rtSplitBody").innerHTML = sim.splitRoute.map((leg) =>
    "<tr><td><strong>" + leg.name + "</strong><div style='font-size:11px;color:var(--muted)'>" + leg.dex + "</div></td><td class='num'>" + leg.weightPct + "%</td><td class='num'>" + fmtUsd(leg.legUsd, 0) + "</td><td class='num'>" + leg.impactBps + "</td><td class='num'>" + leg.totalBps + "</td><td class='num warn'>" + fmtUsd(leg.legCostUsd) + "</td></tr>"
  ).join("");

  $("rtPoolsBody").innerHTML = sim.pools.slice(0, 8).map((p) =>
    "<tr><td><strong>" + p.name + "</strong><div style='font-size:11px;color:var(--muted)'>" + p.dex + "</div></td><td class='num'>" + fmtUsd(p.reserveUsd, 0) + "</td><td class='num'>" + fmtUsd(p.volume24hUsd, 0) + "</td><td class='num'>" + p.feeBps + " bps</td><td class='num'>" + p.singlePoolImpactBps + " bps</td><td class='num'>" + fmtUsd(p.singlePoolCostUsd) + "</td></tr>"
  ).join("");
}

async function runBasisUi() {
  const sym = $("basisSymbolSelect").value;
  const btn = $("runBasisBtn");
  btn.disabled = true;
  btn.textContent = "Loading…";
  try {
    const spot = state.assetsBySymbol[sym]?.priceUsd || 0;
    let report;
    if (state.useBackend) {
      const res = await fetch("./api/funding?symbol=" + encodeURIComponent(sym) + "&spotPrice=" + spot);
      report = await res.json();
    } else {
      if (!state.derivativesRows) {
        const res = await fetch("https://api.coingecko.com/api/v3/derivatives?include_tickers=unexpired");
        if (!res.ok) throw new Error("CoinGecko Derivatives HTTP " + res.status + " (public rate limit — retry in a few seconds)");
        state.derivativesRows = await res.json();
      }
      report = analyzeFundingBasis(state.derivativesRows, spot, sym);
    }
    const kpis = [
      { label: "Index Asset", val: report.indexSymbol, cls: "" },
      { label: "Spot Reference", val: report.spotPriceUsd ? fmtUsd(report.spotPriceUsd) : "Index Ref", cls: "" },
      { label: "Tracked Perp Venues", val: String(report.venuesCount), cls: "" },
      { label: "Avg Ann. Funding", val: fmtPct(report.avgAnnualizedFundingPct), cls: report.avgAnnualizedFundingPct >= 0 ? "pos" : "neg" },
      { label: "Max Cross-Venue Spread", val: report.maxVenueSpreadAnnPct.toFixed(2) + "%", cls: "warn" }
    ];
    $("basisKpis").innerHTML = kpis.map((k) => "<div class='kpi'><div class='k-label'>" + k.label + "</div><div class='k-val " + k.cls + "'>" + k.val + "</div></div>").join("");

    if (!report.venues.length) {
      $("basisBody").innerHTML = "<tr><td colspan='8' style='color:var(--muted)'>No unexpired perpetual contracts matched " + sym + ".</td></tr>";
    } else {
      $("basisBody").innerHTML = report.venues.map((v) => {
        const pill = v.signal === "CARRY_SHORT_PERP"
          ? "<span class='pill pill-green'>CARRY SHORT PERP</span>"
          : v.signal === "NEGATIVE_CROWDED_SHORT"
            ? "<span class='pill pill-red'>CROWDED SHORT</span>"
            : "<span class='pill pill-cyan'>NEUTRAL</span>";
        return "<tr><td>" + v.market + "</td><td style='font-family:var(--font-mono)'>" + v.symbol + "</td><td class='num'>" + fmtUsd(v.perpPrice, 4) + "</td><td class='num'>" + fmtPct(v.basisPct, 3) + "</td><td class='num'>" + fmtPct(v.funding8hPct, 4) + "</td><td class='num " + (v.annualizedFundingPct >= 0 ? "pos" : "neg") + "'>" + fmtPct(v.annualizedFundingPct, 2) + "</td><td class='num'>" + fmtUsd(v.openInterestUsd, 0) + "</td><td>" + pill + "</td></tr>";
      }).join("");
    }
  } catch (err) {
    $("basisBody").innerHTML = "<tr><td colspan='8' style='color:#fcd34d'>⚠ " + err.message + "</td></tr>";
  } finally {
    btn.disabled = false;
    btn.textContent = "Load Live Perps";
  }
}

async function connectSolanaWallet() {
  const provider = window.phantom?.solana || window.solana;
  if (!provider) {
    const demoAddr = prompt("No Phantom/Solana extension detected in this browser. Paste any Solana public address to inspect live Mainnet SOL balance & auto-size capital:", "vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36ZGPTpk");
    if (!demoAddr) return;
    await inspectWalletAddress(demoAddr.trim());
    return;
  }
  try {
    const resp = await provider.connect();
    const pubkey = resp.publicKey.toString();
    await inspectWalletAddress(pubkey);
  } catch (err) {
    $("tkWallet").textContent = "Cancelled";
  }
}

async function inspectWalletAddress(address) {
  $("tkWallet").textContent = "Reading Mainnet…";
  try {
    let solBalance = 0;
    if (state.useBackend) {
      const res = await fetch("./api/wallet?address=" + encodeURIComponent(address));
      const j = await res.json();
      solBalance = j.solBalance || 0;
    } else {
      const res = await fetch("https://api.mainnet-beta.solana.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [address] })
      });
      const j = await res.json();
      solBalance = Number(j?.result?.value || 0) / 1e9;
    }
    state.walletAddress = address;
    state.walletSol = solBalance;
    const usdVal = Math.round(solBalance * (state.solPrice || 72));
    $("tkWallet").textContent = address.slice(0, 4) + "…" + address.slice(-4) + " · " + solBalance.toFixed(2) + " SOL (" + fmtUsd(usdVal, 0) + ")";
    if (usdVal >= 100) {
      $("btCapital").value = Math.min(usdVal, 250000);
      $("lpDeposit").value = Math.min(usdVal, 250000);
    }
  } catch (err) {
    $("tkWallet").textContent = "RPC error";
  }
}

async function selectAsset(symbol) {
  state.selectedSymbol = symbol;
  renderAssetStrip();
  const pools = await loadPoolsForAsset(symbol);
  populatePoolDropdowns(pools);
  runLpUi();
  runRoutingUi();
  await runBacktestUi();
}

function setupEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $("panel-" + btn.dataset.tab).classList.add("active");
      if (btn.dataset.tab === "basis" && !$("basisBody").children.length) {
        runBasisUi();
      }
    };
  });
  $("runBacktestBtn").onclick = runBacktestUi;
  $("runLpBtn").onclick = runLpUi;
  $("lpPoolSelect").onchange = () => {
    const meta = ASSETS.find((a) => a.symbol === state.selectedSymbol) || ASSETS[0];
    const p = (state.poolsByMint[meta.mint] || []).find((x) => x.address === $("lpPoolSelect").value);
    if (p) $("lpFeeBps").value = p.feeBps;
    runLpUi();
  };
  $("btPoolSelect").onchange = () => {
    const meta = ASSETS.find((a) => a.symbol === state.selectedSymbol) || ASSETS[0];
    const p = (state.poolsByMint[meta.mint] || []).find((x) => x.address === $("btPoolSelect").value);
    if (p) $("btDexFee").value = p.feeBps;
  };
  $("runRoutingBtn").onclick = runRoutingUi;
  $("runBasisBtn").onclick = runBasisUi;
  $("connectWalletBtn").onclick = connectSolanaWallet;
  $("refreshAllBtn").onclick = async () => {
    state.poolsByMint = {};
    state.ohlcvCache = {};
    await loadOverview();
    await selectAsset(state.selectedSymbol);
  };
  $("exportBtJsonBtn").onclick = () => {
    if (!state.lastBacktest) return;
    const blob = new Blob([JSON.stringify(state.lastBacktest, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "solquant-backtest-" + state.selectedSymbol.toLowerCase() + ".json";
    a.click();
  };
}

async function boot() {
  setupEvents();
  renderAssetStrip();
  await detectBackend();
  await loadOverview();
  renderAssetStrip();
  await selectAsset("SOL");
}

boot();
