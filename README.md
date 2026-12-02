# SolQuant — Solana DEX Strategy Backtester, CLMM LP Planner & Execution Risk Desk

Built for the **CoinGecko × Superteam Long Tail Solana Hackathon (Trading & Financial Markets Track)**.

**Live App (GitHub Pages):** https://kkpone.github.io/solquant-trading/  
**Repository:** https://github.com/kkpone/solquant-trading  
**Data Attribution:** Powered by [CoinGecko API](https://www.coingecko.com/en/api) + Solana Mainnet RPC

## What SolQuant Solves

Solana traders, LPs, and treasuries routinely lose edge to hidden execution costs: thin AMM pools, survivorship-biased backtests, concentrated-liquidity impermanent loss, and unmonitored perp funding spreads. SolQuant brings four quantitative trading modules into a single zero-dependency terminal covering both Solana crypto tokens (SOL, JUP, RAY, BONK, WIF, RENDER) and tokenized equities/ETFs (NVDAx, TSLAx, SPYx, MSTRx):

1. **DEX Strategy Backtester (Zero Survivorship Bias):** Run SMA Crossover, RSI Mean Reversion, or Donchian Breakout rules directly on live CoinGecko Onchain OHLCV (1H, 4H, 1D) for any Solana pool — including custom/inactive pool addresses. Every entry and exit deducts explicit pool fees, depth-aware constant-product AMM price impact, slippage buffer, and Solana priority fees, and computes Max Drawdown, annualized Sharpe ratio, Quarter-Kelly sizing, and liquidity risk flags.
2. **CLMM & Full-Range LP Fee-vs-IL Planner:** Model Raydium CLMM, Orca Whirlpool, and Meteora DLMM liquidity positions against 50/50 HODL across a full -50% to +100% price stress grid, showing estimated Fee APR, break-even days to offset IL, and in-range vs. out-of-range fee capture.
3. **Multi-Pool Execution Cost & Slippage Splitter:** Compare single-pool execution impact across Solana DEX venues against a reserve-weighted 3-pool split route, displaying exact basis-point and USD savings for any notional trade size.
4. **Perpetual Funding & Spot Basis Monitor:** Compare live unexpired perpetual swap funding rates, open interest, and basis against Solana onchain spot across major exchanges to flag cash-and-carry (CARRY_SHORT_PERP) or crowded-short regimes.

## Live Screenshots

| DEX Strategy Backtester | CLMM LP Fee-vs-IL Planner |
|---|---|
| ![SolQuant Backtester](./docs/assets/01-backtester.png) | ![SolQuant LP Planner](./docs/assets/02-lp-planner.png) |

| Multi-Pool Execution Router | Perp Funding & Basis Desk |
|---|---|
| ![SolQuant Execution Router](./docs/assets/03-execution-router.png) | ![SolQuant Funding & Basis](./docs/assets/04-funding-basis.png) |

## How CoinGecko API Is Used

CoinGecko API drives every market, pool, OHLCV, and derivatives dataset in SolQuant:

- GET /networks/solana/tokens/multi/{addresses}?include=top_pools — Batched live spot prices, 24h DEX volume, and total liquidity across Solana core tokens, DeFi, DePIN, memecoins, and tokenized equities (NVDAx, TSLAx, SPYx, MSTRx).
- GET /networks/solana/tokens/{address}/pools?include=dex — Full pool discovery across Orca, Raydium, Meteora, and PumpSwap with automated spoof-reserve filtering and fee-tier extraction for LP planning and multi-pool routing.
- GET /networks/solana/pools/{pool_address}/ohlcv/{timeframe} — Live historical OHLCV candles powering deterministic strategy backtests with explicit fee and slippage accounting.
- GET /derivatives?include_tickers=unexpired — Live perpetual exchange funding rates, contract prices, and open interest for basis divergence monitoring.

Supports CoinGecko Analyst/Pro (x-cg-pro-api-key), Demo (x-cg-demo-api-key), and zero-key public mode with built-in TTL caching and 429 retry pacing. No API keys are ever committed.

## How Solana Is Used

- **Live Solana Mainnet JSON-RPC:** Queries getRecentPerformanceSamples and getRecentPrioritizationFees from Solana Mainnet to stream live non-vote TPS, latest slot, and priority fee benchmarks directly into the trading desk.
- **Solana Wallet Connect & Balance Auto-Sizing:** Connects directly to Phantom/Solana browser wallets (or any pasted Solana public key via getBalance + getTokenAccountsByOwner) to auto-size backtest capital and LP deposit simulations from real Mainnet SOL balances.
- **Native Solana DEX & xStocks Markets:** Analyzes live SPL pools across Orca Whirlpool, Raydium CLMM/AMM, Meteora DLMM, and PumpSwap, including Solana tokenized U.S. equities (xStocks).

## Quick Start (Zero Dependencies, Node 20+)

    git clone https://github.com/kkpone/solquant-trading.git
    cd solquant-trading
    cp .env.example .env   # Optional: add COINGECKO_API_KEY

    # Run unit tests (7 deterministic quantitative tests)
    npm test

    # Run a live CLI backtest + LP + split-routing audit on Solana Mainnet
    npm run backtest

    # Start local full-stack trading terminal on http://localhost:4200
    npm start

## Attribution

All onchain pool, OHLCV, token, and derivatives market data is **Powered by [CoinGecko API](https://www.coingecko.com/en/api)**.
