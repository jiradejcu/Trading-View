# Trading View Craft

A TradingView-style charting web app (dark terminal layout, symbol search, watchlist,
candles/bars/line/area, 1D/1W/1M intervals, indicators, compare overlay, log/% scales,
trend-line and horizontal-line drawings) built on TradingView's open-source
[Lightweight Charts](https://github.com/tradingview/lightweight-charts) library.

Its main feature is a **custom asset, `LIQ·MOVE→BTC`**, which compares the inverse of the
MOVE index (bond-market volatility) and global liquidity with the Bitcoin price, with each
indicator shifted forward by an adjustable lead time.

## Run it

```bash
npm install
npm run dev        # http://localhost:5173: live data through the dev proxy
npm test           # unit tests for the math, parsers and the lag model
npm run build      # static build in dist/
```

### Where the data comes from

FRED and Yahoo Finance don't allow cross-origin browser requests, so the app tries these sources in order, **for each series**:

1. **Live**: `npm run dev` / `npm run preview` proxy `/api/fred` → fred.stlouisfed.org, `/api/yahoo` → query1.finance.yahoo.com `/api/binance` → dapi.binance.com and `/api/bnspot` → api.binance.com (see `vite.config.ts`). Binance data loads only when the bot backtest is opened and has no snapshot/demo fallback.
2. **Snapshot**: `public/data/snapshot.json`, written by `npm run fetch-data`. Use this for a static deploy, and re-run it to refresh.
3. **Demo**: deterministic synthetic data generated in the browser. It is **not market data**: the header badge, the watchlist `DEMO` tags and a banner all say so.

The liquidity inputs are loaded as one group, so they never mix live and demo values.

## Deployment

Self-hosted at **https://tradingview.vatanutanon.me**: `vite preview` (with the live data proxy)
runs on `127.0.0.1:4173` as the user service `trading-view-web`, and the Cloudflare tunnel
`trading-view` (`~/.cloudflared/trading-view.yml`, service `trading-view-tunnel`) exposes it.
After code changes: `npm run build && systemctl --user restart trading-view-web`.

## Custom assets

| Symbol | Definition |
|---|---|
| `GLI` | Global liquidity, USD trillions, weekly: **Fed net liquidity** (`WALCL − WTREGEN − RRPONTSYD`) + **ECB** assets (`ECBASSETSW × DEXUSEU`) + **BOJ** assets (`JPNASSETS ÷ DEXJPUS`). The PBoC isn't included because FRED doesn't carry it. |
| `INVMOVE` | `100 / MOVE` (Yahoo `^MOVE`), as OHLC. Rising = calmer Treasury market. |
| `LIQ·MOVE→BTC` | The lag model (below). |
| `BOTTOM BOT` | Backtest of a long-only bottom-buying bot on Binance COIN-M `BTCUSD_PERP` (below). |

### The lag model

1. GLI, inverse MOVE and weekly BTC closes are put into the same z-units, using one of:
   - rolling 2-year z-score of the log level (default; removes the long-run trend)
   - full-sample z-score of the log level
   - z-score of the year-over-year % change
2. GLI is shifted forward by *L₁* weeks and inverse MOVE by *L₂* weeks (sliders, 0–52).
3. **Composite** = *w*·GLI(t − L₁) + (1 − *w*)·invMOVE(t − L₂). It runs past the latest
   BTC week by the lead, which acts as a projection.
4. The side panel shows Pearson *r* of the composite vs BTC, *r* for each input at its lead,
   a cross-correlation curve over leads 0–52w, and **Auto-fit**, which sets each lead to its
   peak correlation. A lower pane shows the 26-week rolling correlation.

All series in the comparison pane share one axis (z-units). BTC's price can be shown in its
own log-scale pane. Correlation between trending series overstates the fit, and
in-sample "best lag" is curve-fitting. Treat this as an exploration tool, not a signal.


### The bottom bot (backtest)

Binance COIN-M `BTCUSD_PERP` klines (1h / 4h / 1d) and funding rates, BTC-margined inverse
contracts. "Since 2017" fills the time before the contract's launch (Aug 2020) with spot `BTCUSDT`
bars (no funding), so the 2018 bear market is included. Contracts are $100 each;
PnL = contracts × 100 × (1/entry − 1/exit), in BTC. Logic in
`src/bot/bottomBot.ts`:

- **Bottom**: a bar whose low is below the previous *left* bars and isn't undercut by the
  next *right* bars. It's known at the close of the *right*-th bar; the long fills at the next open.
- **Stop**: *buffer %* below the bottom's low. Size = *risk %* of equity ÷ distance to the stop,
  in whole contracts, capped by *max leverage*.
- **Exit**: no take profit. The trade closes only at the stop, which trails up to just
  under each new higher bottom.
- **Re-entry** (off by default): after a stop-out, a close at least *confirm %* (0.2%) above the old stop,
  within *window* hours (24) of the stop-out, re-opens the long with the stop under the lowest low since
  the stop-out. At most *max re-entries* (1) per trade; a fresh bottom replaces a pending re-entry.
  On 4h since 2017 it lowered the return (+96.7% → +63.9%) and raised the max drawdown (15.3% → 23.7%);
  the old unlimited rule did worse (+51.7%).
- **Active zones**: new trades and re-entries only open inside either zone. Trades already
  open are still managed and exited.
  - *Bear market*: the close is at least 50% (settable) below the all-time high known at that
    bar: Binance daily highs (spot BTCUSDT since 2017, which covers the 2017 high, plus the contract since 2020).
  - *Uptrend*: the close is above a rising EMA of 200 bars (settable; 0 = off).
- Fees per side, slippage per fill (0.05% default) and real funding payments are charged. A bar
  that opens through the stop fills at its open. Liquidation isn't modelled.

- **Shorts** (direction `short` / `both`, off by default): the mirror rules. A *top* is a bar whose high is
  above the previous *left* highs and isn't exceeded by the next *right*; sell at the next open with the stop
  *buffer %* above the top, lowered to each lower confirmed top. Short zone: close below a falling EMA (200),
  optionally also within *X %* of the all-time high. Shorts receive positive funding.
- **Flip** (with `both`): an opposite signal closes the open position and reverses it; without flip it is
  ignored while a position is open.

Shorts alone are weak (+23% BTC since 2017, PF 1.26; shorting near the ATH lost in every period), and `both`
without flip about matches long-only with a deeper drawdown. **`both` + flip** beat long-only in all three periods
(+32 / +47 / +34% vs +24 / +34 / +23% in BTC; +154% vs +97% since 2017, max DD 14.3% vs 15.3%) and in 33 of 39
neighbouring-setting × period checks; its weak spot is a faster 8-bar confirmation in 2020–2023.

Defaults (4h, left 20, right 12, stop 0.5% under the bottom, no re-entry, ATH −50%, EMA 200)
were checked in three periods: spot 2017–2020 (including the 2018 bear market, never used for
tuning), the contract 2020–2023 and 2024–2026. A 12-bar confirmation (two days on 4h) was the
only delay profitable in all three; a 3-bar one did best on 2020–2026 but lost in 2018, buying
every bounce of the long slide. Neighbouring settings (left 10–20, EMA 100–300, 0.1% slippage)
stayed profitable. The uptrend zone adds return; on its own it about breaks even.

The backtest itself places no orders; the live bot below does.

### The live bot

`server/bot.ts` runs the same rules (backtest defaults, 4h) on Binance COIN-M `BTCUSD_PERP` with real
orders. Signals come from `liveSignal` in `src/bot/bottomBot.ts`, which is checked bar by bar against the backtest;
execution is `src/bot/live.ts`.

- At each 4h close (+15 s) it reads the signal. Flat + fresh bottom in a zone → market buy, then a
  STOP_MARKET close-position order through `/dapi/v1/algoOrder` (COIN-M conditional orders moved there on
  2026-11-27). A higher bottom raises the stop (new stop first, then the old one is cancelled).
- The stop lives on Binance, so the position stays protected if the bot is down.
- Every minute it reconciles with the exchange: a vanished position is recorded as a stop-out, and a
  missing stop is re-placed (if that fails, it closes the position). A position it didn't open, a size
  mismatch, a failed stop, or not enough equity **halts** it: no new trades until `resume`.
- Sizing: 1% risk (default) or a fixed `BOT_SIZE_BTC` notional, capped at `BOT_MAX_CONTRACTS`. A trade whose
  loss at the stop would exceed 85% of the wallet (liquidation first) halts the bot instead.
- Direction: `BOT_DIRECTION=long|short|both` (default long) and `BOT_FLIP=1`. Shorts sell to open with a BUY
  close-position stop above; the reconcile checks the position's sign too.
- Re-entry (the backtest rule above) runs only with `BOT_REENTRY=1` (`BOT_REENTRY_HOURS`,
  `BOT_REENTRY_CONFIRM_PCT` override 24 / 0.2). A re-entry the wallet can't afford is skipped, not halted.
- Needs one-way position mode and **cross** margin on `BTCUSD_PERP`; it raises the leverage setting if needed.

Config is `.env` (chmod 600, git-ignored): `API_KEY_BINANCE`, `API_SECRET_BINANCE`, `BOT_MODE=dry|live`
(dry = paper trading on real prices), `BOT_SIZE_BTC`, `BOT_MAX_CONTRACTS`. The API key needs Futures enabled
and an IP whitelist; withdrawals stay off.

```bash
npm run build:bot && systemctl --user restart trading-view-bot   # service: ~/.config/systemd/user/trading-view-bot.service
journalctl --user -u trading-view-bot -f                          # log
npm run bot status | flatten | halt | resume                      # commands go through a file, not HTTP
```

The bot panel shows its status read-only (`/api/bot` → `127.0.0.1:4174`, GET `/status` only). Note that
the site is public, so the position and wallet balance are visible to anyone with the URL.

## Layout

```
src/lib/          time helpers, resampling, z-scores, correlation, indicators
src/data/         FRED/Yahoo URL builders + parsers, loader with fallbacks, demo generator
src/custom/       GLI construction and the lag model
src/ui/           chart wrapper (legend, drawings), symbol specs, lag-model panel
scripts/          fetch-data.mjs snapshot downloader
tests/            vitest unit tests
```
