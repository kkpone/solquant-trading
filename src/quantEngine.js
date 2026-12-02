/**
 * SolQuant Quantitative Engine
 * Pure, deterministic financial mathematics for:
 *  1. Survivorship-free Solana DEX strategy backtesting (DEX fee + depth-based slippage + Solana priority fee)
 *  2. Concentrated & Full-Range LP Fee-vs-Impermanent-Loss planning across Raydium, Orca & Meteora pools
 *  3. Execution slippage & reserve-weighted split routing from live pool reserves
 *  4. Cross-venue funding rate & annualized basis divergence analytics
 */

export function round(value, digits = 4) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function estimateAmmImpactBps(tradeUsd, poolReserveUsd) {
  const trade = Number(tradeUsd);
  const reserve = Number(poolReserveUsd);
  if (!Number.isFinite(trade) || trade <= 0) return 0;
  if (!Number.isFinite(reserve) || reserve <= 0) return 2500;
  const halfDepth = reserve / 2;
  const impactFrac = trade / (halfDepth + trade);
  return round(impactFrac * 10000, 2);
}

export function computeSMA(values, period) {
  const out = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function computeRSI(values, period = 14) {
  const out = new Array(values.length).fill(null);
  if (values.length <= period) return out;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function normalizeCandles(rawOhlcv) {
  if (!Array.isArray(rawOhlcv)) return [];
  const byTs = new Map();
  for (const row of rawOhlcv) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const ts = Number(row[0]);
    const o = Number(row[1]);
    const h = Number(row[2]);
    const l = Number(row[3]);
    const c = Number(row[4]);
    const v = Number(row[5] ?? 0);
    if (![ts, o, h, l, c].every(Number.isFinite) || c <= 0) continue;
    byTs.set(ts, { ts, open: o, high: h, low: l, close: c, volume: Number.isFinite(v) ? v : 0 });
  }
  return [...byTs.values()].sort((a, b) => a.ts - b.ts);
}

export function runStrategyBacktest(rawCandles, options = {}) {
  const candles = Array.isArray(rawCandles) && rawCandles[0]?.close !== undefined
    ? rawCandles
    : normalizeCandles(rawCandles);

  const strategy = options.strategy || "sma_cross";
  const initialCapital = Number(options.initialCapital ?? 10000);
  const poolReserveUsd = Number(options.poolReserveUsd ?? 500000);
  const dexFeeBps = Number(options.dexFeeBps ?? 25);
  const extraSlippageBps = Number(options.extraSlippageBps ?? 15);
  const solanaTxFeeUsd = Number(options.solanaTxFeeUsd ?? 0.015);
  const stopLossPct = Number(options.stopLossPct ?? 12);
  const fastPeriod = Math.max(2, Math.floor(Number(options.fastPeriod ?? 6)));
  const slowPeriod = Math.max(fastPeriod + 2, Math.floor(Number(options.slowPeriod ?? 18)));
  const rsiPeriod = Math.max(4, Math.floor(Number(options.rsiPeriod ?? 14)));
  const rsiOversold = Number(options.rsiOversold ?? 35);
  const rsiOverbought = Number(options.rsiOverbought ?? 68);
  const breakoutLookback = Math.max(4, Math.floor(Number(options.breakoutLookback ?? 12)));

  if (candles.length < 12) {
    return { ok: false, error: "At least 12 valid OHLCV candles are required for backtesting.", candlesCount: candles.length };
  }

  const closes = candles.map((c) => c.close);
  const fastSma = computeSMA(closes, fastPeriod);
  const slowSma = computeSMA(closes, slowPeriod);
  const rsi = computeRSI(closes, rsiPeriod);

  let cash = initialCapital;
  let qty = 0;
  let inPosition = false;
  let entryPrice = 0;
  let entryCostUsd = 0;
  let entryTs = 0;
  let totalFeesUsd = 0;
  let totalImpactUsd = 0;
  let totalPriorityFeeUsd = 0;

  const trades = [];
  const equityCurve = [];
  const firstClose = closes[0];

  const computeExecutionCostBps = (notionalUsd) => {
    const impactBps = estimateAmmImpactBps(notionalUsd, poolReserveUsd);
    const totalBps = dexFeeBps + extraSlippageBps + impactBps;
    return { impactBps, totalBps };
  };

  for (let i = 0; i < candles.length; i++) {
    const bar = candles[i];
    const price = bar.close;
    let stopTriggered = false;
    if (inPosition && stopLossPct > 0) {
      const stopPrice = entryPrice * (1 - stopLossPct / 100);
      if (bar.low <= stopPrice) stopTriggered = true;
    }

    let buySignal = false;
    let sellSignal = false;
    if (strategy === "sma_cross") {
      if (fastSma[i] !== null && slowSma[i] !== null && fastSma[i - 1] !== null && slowSma[i - 1] !== null) {
        if (fastSma[i] > slowSma[i] && fastSma[i - 1] <= slowSma[i - 1]) buySignal = true;
        if (fastSma[i] < slowSma[i] && fastSma[i - 1] >= slowSma[i - 1]) sellSignal = true;
      }
    } else if (strategy === "rsi_reversion") {
      if (rsi[i] !== null) {
        if (rsi[i] <= rsiOversold) buySignal = true;
        if (rsi[i] >= rsiOverbought) sellSignal = true;
      }
    } else if (strategy === "breakout_donchian") {
      if (i >= breakoutLookback) {
        let prevHigh = -Infinity;
        let prevLow = Infinity;
        for (let k = i - breakoutLookback; k < i; k++) {
          if (candles[k].high > prevHigh) prevHigh = candles[k].high;
          if (candles[k].low < prevLow) prevLow = candles[k].low;
        }
        if (price > prevHigh) buySignal = true;
        if (price < prevLow) sellSignal = true;
      }
    }

    if (!inPosition && buySignal && cash > solanaTxFeeUsd * 2) {
      const deployable = cash - solanaTxFeeUsd;
      const { impactBps, totalBps } = computeExecutionCostBps(deployable);
      const feeUsd = deployable * (dexFeeBps / 10000);
      const impactUsd = deployable * ((impactBps + extraSlippageBps) / 10000);
      const effectiveExecPrice = price * (1 + totalBps / 10000);
      qty = deployable / effectiveExecPrice;
      entryPrice = effectiveExecPrice;
      entryCostUsd = deployable;
      entryTs = bar.ts;
      totalFeesUsd += feeUsd;
      totalImpactUsd += impactUsd;
      totalPriorityFeeUsd += solanaTxFeeUsd;
      cash = 0;
      inPosition = true;
    } else if (inPosition && (sellSignal || stopTriggered)) {
      const rawExitPrice = stopTriggered ? entryPrice * (1 - stopLossPct / 100) : price;
      const grossProceeds = qty * rawExitPrice;
      const { impactBps, totalBps } = computeExecutionCostBps(grossProceeds);
      const feeUsd = grossProceeds * (dexFeeBps / 10000);
      const impactUsd = grossProceeds * ((impactBps + extraSlippageBps) / 10000);
      const netProceeds = Math.max(0, grossProceeds * (1 - totalBps / 10000) - solanaTxFeeUsd);
      const pnlUsd = netProceeds - entryCostUsd;
      const pnlPct = entryCostUsd > 0 ? (pnlUsd / entryCostUsd) * 100 : 0;
      totalFeesUsd += feeUsd;
      totalImpactUsd += impactUsd;
      totalPriorityFeeUsd += solanaTxFeeUsd;
      trades.push({
        entryTs,
        exitTs: bar.ts,
        entryPrice: round(entryPrice, 6),
        exitPrice: round(rawExitPrice * (1 - totalBps / 10000), 6),
        reason: stopTriggered ? "stop_loss" : "signal_exit",
        pnlUsd: round(pnlUsd, 2),
        pnlPct: round(pnlPct, 2),
        roundTripCostBps: round(totalBps * 2, 1)
      });
      cash = netProceeds;
      qty = 0;
      inPosition = false;
    }

    const markEquity = inPosition ? qty * price : cash;
    const buyHoldEquity = initialCapital * (price / firstClose);
    equityCurve.push({
      ts: bar.ts,
      price: round(price, 6),
      equity: round(markEquity, 2),
      buyHold: round(buyHoldEquity, 2),
      inPosition
    });
  }

  const lastPrice = closes[closes.length - 1];
  const finalEquity = inPosition ? qty * lastPrice : cash;
  const totalReturnPct = ((finalEquity - initialCapital) / initialCapital) * 100;
  const buyHoldReturnPct = ((lastPrice - firstClose) / firstClose) * 100;

  let peak = initialCapital;
  let maxDrawdownPct = 0;
  const barReturns = [];
  for (let i = 0; i < equityCurve.length; i++) {
    const eq = equityCurve[i].equity;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
    if (i > 0 && equityCurve[i - 1].equity > 0) {
      barReturns.push((eq - equityCurve[i - 1].equity) / equityCurve[i - 1].equity);
    }
  }

  const spacingSec = candles.length > 1 ? Math.max(60, candles[1].ts - candles[0].ts) : 3600;
  const barsPerYear = (365 * 24 * 3600) / spacingSec;
  const meanRet = barReturns.length ? barReturns.reduce((a, b) => a + b, 0) / barReturns.length : 0;
  const variance = barReturns.length > 1
    ? barReturns.reduce((acc, r) => acc + (r - meanRet) ** 2, 0) / (barReturns.length - 1)
    : 0;
  const stdRet = Math.sqrt(variance);
  const sharpe = stdRet > 1e-9 ? (meanRet / stdRet) * Math.sqrt(barsPerYear) : 0;

  const wins = trades.filter((t) => t.pnlUsd > 0);
  const losses = trades.filter((t) => t.pnlUsd <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
  const winRatePct = trades.length ? (wins.length / trades.length) * 100 : 0;

  const avgWinPct = wins.length ? wins.reduce((s, t) => s + Math.abs(t.pnlPct), 0) / wins.length : 0;
  const avgLossPct = losses.length ? losses.reduce((s, t) => s + Math.abs(t.pnlPct), 0) / losses.length : 0;
  let fullKellyPct = 0;
  if (trades.length >= 2 && avgWinPct > 0 && avgLossPct > 0) {
    const p = wins.length / trades.length;
    const b = avgWinPct / avgLossPct;
    fullKellyPct = ((b * p - (1 - p)) / b) * 100;
  }
  const quarterKellyPct = clamp(fullKellyPct * 0.25, 0, 25);

  const maxCandlePrice = Math.max(...closes);
  const drawdownFromPeriodHighPct = maxCandlePrice > 0 ? ((maxCandlePrice - lastPrice) / maxCandlePrice) * 100 : 0;
  const liquidityDragBps = estimateAmmImpactBps(initialCapital, poolReserveUsd);
  const totalExecutionDragUsd = totalFeesUsd + totalImpactUsd + totalPriorityFeeUsd;

  const riskFlags = [];
  if (poolReserveUsd < 50000) riskFlags.push("THIN_LIQUIDITY: Pool reserve < $50k; real fills face severe AMM slippage.");
  if (liquidityDragBps > 150) riskFlags.push("HIGH_IMPACT: Entry order size ($" + round(initialCapital, 0) + ") incurs ~" + liquidityDragBps + " bps single-leg AMM impact.");
  if (drawdownFromPeriodHighPct > 60) riskFlags.push("SEVERE_TOKEN_DRAWDOWN: Token fell " + round(drawdownFromPeriodHighPct, 1) + "% from window high — survivorship risk active.");
  if (trades.length < 3) riskFlags.push("LOW_SAMPLE_SIZE: Fewer than 3 closed trades in this OHLCV window; avoid overfitting.");

  return {
    ok: true,
    strategy,
    assumptions: {
      initialCapital: round(initialCapital, 2),
      poolReserveUsd: round(poolReserveUsd, 2),
      dexFeeBps,
      extraSlippageBps,
      estimatedSingleLegImpactBps: liquidityDragBps,
      solanaTxFeeUsd,
      stopLossPct,
      barIntervalMinutes: round(spacingSec / 60, 1)
    },
    metrics: {
      finalEquity: round(finalEquity, 2),
      totalReturnPct: round(totalReturnPct, 2),
      buyHoldReturnPct: round(buyHoldReturnPct, 2),
      alphaVsHoldPct: round(totalReturnPct - buyHoldReturnPct, 2),
      maxDrawdownPct: round(maxDrawdownPct, 2),
      sharpeRatio: round(sharpe, 2),
      tradesCount: trades.length,
      openPositionAtEnd: inPosition,
      winRatePct: round(winRatePct, 1),
      profitFactor: round(profitFactor, 2),
      totalFeesUsd: round(totalFeesUsd, 2),
      totalSlippageImpactUsd: round(totalImpactUsd, 2),
      totalPriorityFeeUsd: round(totalPriorityFeeUsd, 2),
      totalExecutionDragUsd: round(totalExecutionDragUsd, 2),
      executionDragPctOfCapital: round((totalExecutionDragUsd / initialCapital) * 100, 2),
      drawdownFromPeriodHighPct: round(drawdownFromPeriodHighPct, 2),
      quarterKellySuggestedPct: round(quarterKellyPct, 1)
    },
    riskFlags,
    trades,
    equityCurve
  };
}

export function fullRangeIL(priceRatio) {
  const k = Number(priceRatio);
  if (!Number.isFinite(k) || k <= 0) return 0;
  return (2 * Math.sqrt(k)) / (1 + k) - 1;
}

export function simulateLpPosition(params = {}) {
  const depositUsd = Math.max(10, Number(params.depositUsd ?? 5000));
  const poolReserveUsd = Math.max(1000, Number(params.poolReserveUsd ?? 500000));
  const poolVolume24hUsd = Math.max(0, Number(params.poolVolume24hUsd ?? 250000));
  const feeTierBps = Number(params.feeTierBps ?? 25);
  const horizonDays = clamp(Number(params.horizonDays ?? 30), 1, 365);
  const mode = params.mode === "full_range" ? "full_range" : "clmm";
  const rangePct = clamp(Number(params.rangePct ?? 20), 2, 95);
  const expectedPriceMovePct = Number(params.expectedPriceMovePct ?? 15);
  const activeTimeInRangePct = mode === "full_range" ? 100 : clamp(Number(params.activeTimeInRangePct ?? 72), 10, 100);

  const r = 1 + rangePct / 100;
  const rawEfficiency = mode === "full_range" ? 1 : 1 / (1 - 1 / Math.sqrt(r));
  const effectiveBoost = mode === "full_range" ? 1 : Math.min(rawEfficiency, 4.5);

  const poolShare = depositUsd / (poolReserveUsd + depositUsd);
  const dailyPoolFeesUsd = poolVolume24hUsd * (feeTierBps / 10000);
  const dailyUserFeesUsd = dailyPoolFeesUsd * poolShare * effectiveBoost * (activeTimeInRangePct / 100);
  const projectedFeesUsd = dailyUserFeesUsd * horizonDays;
  const feeAprPct = (dailyUserFeesUsd * 365 / depositUsd) * 100;

  const evalScenario = (movePct) => {
    const k = Math.max(0.05, 1 + movePct / 100);
    const baseIL = fullRangeIL(k);
    const clmmIL = mode === "full_range" ? baseIL : Math.max(-0.95, baseIL * Math.min(rawEfficiency * 0.72, 3.8));
    const hodlValue = depositUsd * (0.5 + 0.5 * k);
    const lpValueExFees = hodlValue * (1 + clmmIL);
    const ilLossUsd = lpValueExFees - hodlValue;
    const inRange = mode === "full_range" || (k >= 1 / r && k <= r);
    const realizedFees = inRange ? projectedFeesUsd : projectedFeesUsd * 0.55;
    const totalLpValue = lpValueExFees + realizedFees;
    const netVsHodlUsd = totalLpValue - hodlValue;
    const netVsUsd = totalLpValue - depositUsd;
    return {
      priceMovePct: round(movePct, 1),
      endPriceRatio: round(k, 3),
      inRange,
      hodlValueUsd: round(hodlValue, 2),
      lpValueExFeesUsd: round(lpValueExFees, 2),
      impermanentLossPct: round(clmmIL * 100, 2),
      impermanentLossUsd: round(ilLossUsd, 2),
      projectedFeesUsd: round(realizedFees, 2),
      totalLpValueUsd: round(totalLpValue, 2),
      netVsHodlUsd: round(netVsHodlUsd, 2),
      netVsUsd: round(netVsUsd, 2),
      netRoiPct: round((netVsUsd / depositUsd) * 100, 2)
    };
  };

  const selected = evalScenario(expectedPriceMovePct);
  const stressGrid = [-50, -30, -15, 0, 15, 30, 50, 100].map(evalScenario);
  const absIlUsd = Math.abs(selected.impermanentLossUsd);
  const breakEvenDays = dailyUserFeesUsd > 0 ? absIlUsd / dailyUserFeesUsd : null;

  return {
    inputs: { depositUsd, poolReserveUsd, poolVolume24hUsd, feeTierBps, horizonDays, mode, rangePct: mode === "full_range" ? null : rangePct, activeTimeInRangePct },
    summary: {
      poolSharePct: round(poolShare * 100, 4),
      capitalEfficiencyMultiple: round(effectiveBoost, 2),
      dailyPoolFeesUsd: round(dailyPoolFeesUsd, 2),
      estDailyUserFeesUsd: round(dailyUserFeesUsd, 2),
      feeAprPct: round(feeAprPct, 2),
      projectedFeesUsd: round(projectedFeesUsd, 2),
      breakEvenDaysForScenarioIL: breakEvenDays !== null ? round(breakEvenDays, 1) : null,
      verdict: selected.netVsHodlUsd > 0 ? "FEE_POSITIVE_VS_HODL" : "IL_EXCEEDS_FEES"
    },
    selectedScenario: selected,
    stressGrid
  };
}

export function simulateExecutionRouting(pools, orderSizeUsd) {
  const tradeUsd = Math.max(10, Number(orderSizeUsd ?? 25000));
  const validPools = (pools || [])
    .filter((p) => Number(p.reserveUsd) > 100)
    .map((p) => {
      const feeBps = Number(p.feeBps ?? 25);
      const impactBps = estimateAmmImpactBps(tradeUsd, p.reserveUsd);
      const totalCostBps = round(feeBps + impactBps, 2);
      const totalCostUsd = round(tradeUsd * (totalCostBps / 10000), 2);
      return {
        name: p.name,
        dex: p.dex,
        address: p.address,
        reserveUsd: round(Number(p.reserveUsd), 2),
        volume24hUsd: round(Number(p.volume24hUsd ?? 0), 2),
        priceUsd: Number(p.priceUsd ?? 0),
        feeBps,
        singlePoolImpactBps: impactBps,
        singlePoolTotalCostBps: totalCostBps,
        singlePoolCostUsd: totalCostUsd
      };
    })
    .sort((a, b) => a.singlePoolTotalCostBps - b.singlePoolTotalCostBps);

  if (validPools.length === 0) {
    return { orderSizeUsd: tradeUsd, bestSinglePool: null, splitRoute: [], savedVsBestSingleUsd: 0, pools: [] };
  }

  const top3 = validPools.slice(0, 3);
  const totalRes = top3.reduce((s, p) => s + p.reserveUsd, 0);
  let splitCostUsd = 0;
  const splitRoute = top3.map((p) => {
    const weight = totalRes > 0 ? p.reserveUsd / totalRes : 1 / top3.length;
    const legUsd = tradeUsd * weight;
    const impactBps = estimateAmmImpactBps(legUsd, p.reserveUsd);
    const totalBps = p.feeBps + impactBps;
    const legCostUsd = legUsd * (totalBps / 10000);
    splitCostUsd += legCostUsd;
    return {
      name: p.name,
      dex: p.dex,
      address: p.address,
      weightPct: round(weight * 100, 1),
      legUsd: round(legUsd, 2),
      impactBps: round(impactBps, 2),
      totalBps: round(totalBps, 2),
      legCostUsd: round(legCostUsd, 2)
    };
  });

  const bestSingle = validPools[0];
  const splitEffectiveBps = round((splitCostUsd / tradeUsd) * 10000, 2);
  const savedUsd = round(Math.max(0, bestSingle.singlePoolCostUsd - splitCostUsd), 2);

  return {
    orderSizeUsd: tradeUsd,
    bestSinglePool: bestSingle,
    splitEffectiveBps,
    splitTotalCostUsd: round(splitCostUsd, 2),
    savedVsBestSingleUsd: savedUsd,
    savedVsBestSingleBps: round(Math.max(0, bestSingle.singlePoolTotalCostBps - splitEffectiveBps), 2),
    splitRoute,
    pools: validPools
  };
}

export function analyzeFundingBasis(derivativesRows, spotPriceUsd, indexSymbol = "SOL") {
  const rows = (derivativesRows || [])
    .filter((r) => {
      const idx = String(r.index_id || "").toUpperCase();
      return idx === indexSymbol.toUpperCase() && Number(r.price) > 0;
    })
    .map((r) => {
      const perpPrice = Number(r.price);
      const refSpot = Number(spotPriceUsd) > 0 ? Number(spotPriceUsd) : Number(r.index || perpPrice);
      const basisPct = refSpot > 0 ? ((perpPrice - refSpot) / refSpot) * 100 : 0;
      const funding8hPct = Number(r.funding_rate ?? 0);
      const annualizedFundingPct = funding8hPct * 3 * 365;
      const openInterestUsd = Number(r.open_interest ?? 0);
      const volume24hUsd = Number(r.volume_24h ?? 0);
      return {
        market: r.market || r.exchange_id || "Unknown",
        symbol: r.symbol || indexSymbol + "USDT",
        perpPrice: round(perpPrice, 4),
        spotRef: round(refSpot, 4),
        basisPct: round(basisPct, 4),
        funding8hPct: round(funding8hPct, 5),
        annualizedFundingPct: round(annualizedFundingPct, 2),
        openInterestUsd: round(openInterestUsd, 0),
        volume24hUsd: round(volume24hUsd, 0),
        signal: annualizedFundingPct >= 15 ? "CARRY_SHORT_PERP" : annualizedFundingPct <= -10 ? "NEGATIVE_CROWDED_SHORT" : "NEUTRAL"
      };
    })
    .sort((a, b) => b.openInterestUsd - a.openInterestUsd);

  const avgAnnFunding = rows.length ? rows.reduce((s, r) => s + r.annualizedFundingPct, 0) / rows.length : 0;
  const maxFunding = rows.length ? Math.max(...rows.map((r) => r.annualizedFundingPct)) : 0;
  const minFunding = rows.length ? Math.min(...rows.map((r) => r.annualizedFundingPct)) : 0;
  const spreadAnnPct = maxFunding - minFunding;

  return {
    indexSymbol: indexSymbol.toUpperCase(),
    spotPriceUsd: round(Number(spotPriceUsd || 0), 4),
    venuesCount: rows.length,
    avgAnnualizedFundingPct: round(avgAnnFunding, 2),
    maxVenueSpreadAnnPct: round(spreadAnnPct, 2),
    venues: rows.slice(0, 12)
  };
}
