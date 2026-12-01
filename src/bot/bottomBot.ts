import type { Bar } from '../lib/types';

/**
 * "Bottom bot": go long on Binance COIN-M BTCUSD_PERP when a swing low (bottom) is
 * confirmed, with the stop a little below that bottom.
 *
 * A bar is a bottom when its low is lower than the `left` bars before it and no lower
 * than the `right` bars after it. It can only be known `right` bars later, so the
 * signal fires at the close of bar p+right and the order fills at the next bar's open.
 * Nothing here looks at a bar before it has closed.
 *
 * There is no take profit: the only exit is the stop, which trails up to just under
 * each new, higher confirmed bottom.
 *
 * COIN-M contracts are inverse: each contract is worth $100, margin and PnL are in BTC.
 *   PnL (BTC) = contracts × 100 × (1/entry − 1/exit)
 */

export const CONTRACT_USD = 100;

export interface BotParams {
  /** Bars that must be higher on the left of the bottom. */
  left: number;
  /** Bars that must not undercut the bottom on its right (= confirmation delay). */
  right: number;
  /** Stop goes this % below the bottom's low. */
  slBufferPct: number;
  /** Bear-market zone: open trades while price is at least this % below its all-time high; 0 = off. */
  athDrawdownPct: number;
  /**
   * Uptrend zone: also open trades while the close is above the EMA of this many bars
   * and that EMA is rising; 0 = off. Either zone is enough.
   */
  uptrendEma: number;
  /** % of equity lost if the stop is hit (before fees and slippage). */
  riskPct: number;
  /** Position notional is capped at this multiple of equity. */
  maxLeverage: number;
  /** Taker fee per side, %. Binance COIN-M default taker is 0.05%. */
  feePct: number;
  /** Slippage per fill, %: entries fill this much above the open, stop exits this much below. */
  slipPct: number;
  /** Apply real funding payments (longs pay positive rates). */
  funding: boolean;
  /**
   * After a stop-out, buy again once a bar closes back above the level where the stop
   * was hit. The new stop goes under the lowest low made since the stop-out.
   */
  reentry: boolean;
  /** Re-entry only on a close within this many hours of the stop-out; 0 = no limit. */
  reentryWindowHours: number;
  /** Re-entry needs a close at least this % above the old stop level (a wick back isn't enough). */
  reentryConfirmPct: number;
  /** Re-entries allowed per original trade; after that, wait for a fresh bottom. */
  maxReentries: number;
  /** Which side to trade: long at confirmed bottoms, short at confirmed tops, or both (one position at a time). */
  direction: Direction;
  /** Short zone: close below a falling EMA of this many bars; 0 = off. */
  downtrendEma: number;
  /** Short zone: close within this % of the all-time high; 0 = off. With both short zones off, shorts are always allowed. */
  shortNearAthPct: number;
  /** With direction 'both': an opposite signal closes the open trade and reverses (instead of being ignored). */
  flip: boolean;
}

export type Direction = 'long' | 'short' | 'both';
export type Side = 'long' | 'short';

/**
 * Checked on Binance 4h data in three periods: spot 2017–2020 (incl. the 2018 bear market,
 * never used for tuning), the contract 2020–2023 and 2024–2026. right 12 (two days to confirm)
 * was the only confirmation delay profitable in all three; right 3 did best on 2020–2026 but
 * lost in 2018, buying every bounce of the long slide. Neighbours (left 10–20, EMA 100–300,
 * 0.1% slippage) stayed profitable too. The uptrend zone adds return; alone it about breaks even.
 */
export const DEFAULT_BOT: BotParams = {
  left: 20,
  right: 12,
  slBufferPct: 0.5,
  athDrawdownPct: 50,
  uptrendEma: 200,
  riskPct: 1,
  maxLeverage: 5,
  feePct: 0.05,
  slipPct: 0.05,
  funding: true,
  reentry: false,
  reentryWindowHours: 24,
  reentryConfirmPct: 0.2,
  maxReentries: 1,
  direction: 'long',
  downtrendEma: 200,
  shortNearAthPct: 0,
  flip: false,
};

export interface FundingEvent { time: number; rate: number; markPrice: number }

export type ExitReason = 'Stop' | 'Trail stop' | 'Flip' | 'Open';

export interface Trade {
  side: Side;
  /** Opened by the re-entry rule rather than a fresh bottom. */
  reentry: boolean;
  /** The pivot the trade was taken at: the bottom for longs, the top for shorts. */
  bottomTime: number;
  bottomPrice: number;
  entryTime: number;
  entryPrice: number;
  initialStop: number;
  contracts: number;
  exitTime: number;
  exitPrice: number;
  reason: ExitReason;
  /** Net of fees and funding, BTC. */
  pnlBtc: number;
  /** pnl / risk at entry. */
  r: number;
  feesBtc: number;
  fundingBtc: number;
  equityAfter: number;
}

export interface BacktestResult {
  trades: Trade[];
  /** Mark-to-market equity at each bar close, BTC. */
  equity: { time: number; value: number }[];
  /** Active stop per bar while in a trade (NaN when flat). */
  stops: { time: number; value: number }[];
  bottoms: { time: number; price: number; taken: boolean }[];
  /** Confirmed tops (only when shorts are enabled). */
  tops: { time: number; price: number; taken: boolean }[];
  /** The bear-market trigger level (ATH × (1 − drawdown)) at each bar; empty when off. */
  zone: { time: number; value: number }[];
  /** Which zones each bar's close was in (aligned with bars). */
  active: { time: number; bear: boolean; up: boolean; down: boolean; nearAth: boolean }[];
  /** Uptrend EMA (empty when off). */
  uptrend: { time: number; value: number }[];
  /** Downtrend EMA, when it differs from the uptrend EMA (empty otherwise). */
  downtrend: { time: number; value: number }[];
  stats: BacktestStats;
}

export interface BacktestStats {
  startEquity: number;
  endEquity: number;
  returnPct: number;
  /** Same equity valued in USD at the first and last close. */
  usdStart: number;
  usdEnd: number;
  usdReturnPct: number;
  /** Holding the starting BTC unchanged, USD return. */
  holdUsdReturnPct: number;
  trades: number;
  wins: number;
  winRate: number;
  profitFactor: number;
  avgR: number;
  maxDrawdownPct: number;
  feesBtc: number;
  fundingBtc: number;
  exposurePct: number;
}

export function ema(values: number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (n <= 0) return out;
  const k = 2 / (n + 1);
  let e = NaN;
  for (let i = 0; i < values.length; i++) {
    e = Number.isNaN(e) ? values[i] : values[i] * k + e * (1 - k);
    if (i >= n - 1) out[i] = e;
  }
  return out;
}

/** Index of the top confirmed at the close of bar `i` (mirror of confirmedBottom), or -1. */
export function confirmedTop(bars: Bar[], i: number, left: number, right: number): number {
  const p = i - right;
  if (p - left < 0) return -1;
  const hi = bars[p].high;
  for (let j = p - left; j < p; j++) if (bars[j].high >= hi) return -1;
  for (let j = p + 1; j <= i; j++) if (bars[j].high > hi) return -1;
  return p;
}

/** Index of the bottom confirmed at the close of bar `i`, or -1. */
export function confirmedBottom(bars: Bar[], i: number, left: number, right: number): number {
  const p = i - right;
  if (p - left < 0) return -1;
  const lo = bars[p].low;
  for (let j = p - left; j < p; j++) if (bars[j].low <= lo) return -1;
  for (let j = p + 1; j <= i; j++) if (bars[j].low < lo) return -1;
  return p;
}

const pnl = (contracts: number, entry: number, exit: number) => contracts * CONTRACT_USD * (1 / entry - 1 / exit);
const notionalBtc = (contracts: number, price: number) => (contracts * CONTRACT_USD) / price;
/** PnL in BTC of `contracts` inverse contracts on either side. */
export const sidePnl = (side: Side, contracts: number, entry: number, exit: number) =>
  side === 'long' ? pnl(contracts, entry, exit) : pnl(contracts, exit, entry);

/**
 * All-time high known at the close of each bar: the highest high of `history` (daily bars)
 * from days that ended by this bar's open, and of `bars` up to and including this one.
 */
export function athSeries(bars: Bar[], history: Bar[] = []): number[] {
  const out: number[] = [];
  const hist = history.slice().sort((a, b) => a.time - b.time);
  let h = 0, histMax = 0, runMax = 0;
  for (const b of bars) {
    while (h < hist.length && hist[h].time + 86400 <= b.time) histMax = Math.max(histMax, hist[h++].high);
    runMax = Math.max(runMax, b.high);
    out.push(Math.max(histMax, runMax));
  }
  return out;
}

/** The active-zone tests per bar index (shared by the backtest and the live bot). */
export function zoneTests(bars: Bar[], p: BotParams, ath?: number[]) {
  const trend = p.uptrendEma > 0 ? ema(bars.map((b) => b.close), p.uptrendEma) : null;
  const athAt = ath ?? athSeries(bars);
  const zoneLevel = (i: number) => athAt[i] * (1 - p.athDrawdownPct / 100);
  const inBear = (i: number) => p.athDrawdownPct > 0 && bars[i].close <= zoneLevel(i);
  const inUptrend = (i: number) => !!trend && i > 0 && Number.isFinite(trend[i - 1]) && bars[i].close > trend[i] && trend[i] > trend[i - 1];
  const inZone = (i: number) => (p.athDrawdownPct <= 0 && !trend) || inBear(i) || inUptrend(i);
  const dTrend = p.downtrendEma > 0 ? (p.downtrendEma === p.uptrendEma && trend ? trend : ema(bars.map((b) => b.close), p.downtrendEma)) : null;
  const inDowntrend = (i: number) => !!dTrend && i > 0 && Number.isFinite(dTrend[i - 1]) && bars[i].close < dTrend[i] && dTrend[i] < dTrend[i - 1];
  const inNearAth = (i: number) => p.shortNearAthPct > 0 && bars[i].close >= athAt[i] * (1 - p.shortNearAthPct / 100);
  const inShortZone = (i: number) => (p.shortNearAthPct <= 0 && !dTrend) || inDowntrend(i) || inNearAth(i);
  return { trend, dTrend, zoneLevel, inBear, inUptrend, inZone, inDowntrend, inNearAth, inShortZone };
}

export interface LiveSignal {
  /** Open time of the (closed) bar the signal was computed at. */
  barTime: number;
  close: number;
  /** Low of that bar (re-entry tracks the lowest low since the stop-out). */
  low?: number;
  /** High of that bar. */
  high?: number;
  bear: boolean;
  up: boolean;
  inZone: boolean;
  /** Bottom confirmed at this bar's close, with its stop level. */
  bottom: { time: number; price: number; stop: number } | null;
  /** Short side: zones and a top confirmed at this bar's close (stop above it). */
  down?: boolean;
  nearAth?: boolean;
  inShortZone?: boolean;
  top?: { time: number; price: number; stop: number } | null;
}

/** What the backtest sees at the close of the last bar: a newly confirmed bottom and the zones. */
export function liveSignal(bars: Bar[], p: BotParams, ath?: number[]): LiveSignal {
  const i = bars.length - 1;
  const z = zoneTests(bars, p, ath);
  const k = confirmedBottom(bars, i, p.left, p.right);
  const t = confirmedTop(bars, i, p.left, p.right);
  return {
    barTime: bars[i].time,
    close: bars[i].close,
    low: bars[i].low,
    high: bars[i].high,
    bear: z.inBear(i),
    up: z.inUptrend(i),
    inZone: z.inZone(i),
    bottom: k >= 0 ? { time: bars[k].time, price: bars[k].low, stop: bars[k].low * (1 - p.slBufferPct / 100) } : null,
    down: z.inDowntrend(i),
    nearAth: z.inNearAth(i),
    inShortZone: z.inShortZone(i),
    top: t >= 0 ? { time: bars[t].time, price: bars[t].high, stop: bars[t].high * (1 + p.slBufferPct / 100) } : null,
  };
}

/**
 * @param ath all-time high known at each bar's close (see athSeries). Defaults to the
 *            running high of `bars` alone, which understates it if the data starts late.
 */
export function backtest(bars: Bar[], p: BotParams, funding: FundingEvent[] = [], startEquity = 1, ath?: number[]): BacktestResult {
  const trades: Trade[] = [];
  const equityCurve: BacktestResult['equity'] = [];
  const stops: BacktestResult['stops'] = [];
  const bottoms: BacktestResult['bottoms'] = [];
  const tops: BacktestResult['tops'] = [];
  const { trend, dTrend, zoneLevel, inBear, inUptrend, inZone, inDowntrend, inNearAth, inShortZone } = zoneTests(bars, p, ath);
  const longs = p.direction !== 'short', shorts = p.direction !== 'long';
  const zone: BacktestResult['zone'] = p.athDrawdownPct > 0 ? bars.map((b, i) => ({ time: b.time, value: zoneLevel(i) })) : [];
  const buf = 1 - p.slBufferPct / 100;
  const bufUp = 1 + p.slBufferPct / 100;
  const fee = p.feePct / 100;
  const slip = p.slipPct / 100;
  const barSec = bars.length > 1 ? bars[1].time - bars[0].time : 86400;

  let equity = startEquity;
  let pending: { side: Side; stop: number; bottom: number; bottomTime: number; reentry: boolean; reentries: number } | null = null;
  /** Armed after a stop-out: re-enter if price closes back above `level`. */
  let rearm: { level: number; low: number; lowTime: number; until: number; reentries: number } | null = null;
  let pos: {
    side: Side; entryTime: number; entry: number; stop: number; initialStop: number; contracts: number;
    bottom: number; bottomTime: number; risk: number; fees: number; funding: number; reentry: boolean; reentries: number;
  } | null = null;
  let fi = 0;
  let barsIn = 0;

  const close = (time: number, price: number, reason: ExitReason) => {
    const c = pos!;
    const exitFee = notionalBtc(c.contracts, price) * fee;
    const gross = sidePnl(c.side, c.contracts, c.entry, price);
    equity += gross - exitFee; // entry fee and funding were already booked
    const net = gross - c.fees - exitFee + c.funding;
    trades.push({
      side: c.side, reentry: c.reentry, bottomTime: c.bottomTime, bottomPrice: c.bottom, entryTime: c.entryTime, entryPrice: c.entry,
      initialStop: c.initialStop, contracts: c.contracts, exitTime: time, exitPrice: price, reason,
      pnlBtc: net, r: net / c.risk, feesBtc: c.fees + exitFee, fundingBtc: c.funding, equityAfter: equity,
    });
    pos = null;
  };

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];

    // 1) Fill a signal from the previous close at this bar's open (closing the opposite side first on a flip).
    if (pending && pos && pending.side !== pos.side) {
      close(b.time, pos.side === 'long' ? b.open * (1 - slip) : b.open * (1 + slip), 'Flip');
    }
    if (pending && !pos) {
      const side: Side = pending.side;
      const entry: number = side === 'long' ? b.open * (1 + slip) : b.open * (1 - slip);
      const stop: number = pending.stop;
      if (side === 'long' ? entry > stop : entry < stop) {
        const lossPerContract: number = -sidePnl(side, 1, entry, stop); // BTC lost per contract at the stop
        const byRisk = Math.floor((equity * p.riskPct / 100) / lossPerContract);
        const byLev = Math.floor((p.maxLeverage * equity * entry) / CONTRACT_USD);
        const contracts = Math.min(byRisk, byLev);
        if (contracts >= 1) {
          const entryFee = notionalBtc(contracts, entry) * fee;
          equity -= entryFee;
          pos = {
            side, entryTime: b.time, entry, stop, initialStop: stop,
            contracts, bottom: pending.bottom, bottomTime: pending.bottomTime,
            risk: contracts * lossPerContract, fees: entryFee, funding: 0, reentry: pending.reentry, reentries: pending.reentries,
          };
        }
      }
      pending = null;
    }

    // 2) Funding settlements that fall inside this bar.
    const barEnd = b.time + barSec;
    while (fi < funding.length && funding[fi].time < b.time) fi++;
    while (fi < funding.length && funding[fi].time < barEnd) {
      if (pos && p.funding) {
        const f = funding[fi];
        // Longs pay positive funding, shorts receive it.
        const pay = (pos.side === 'long' ? -1 : 1) * f.rate * notionalBtc(pos.contracts, f.markPrice || b.close);
        pos.funding += pay;
        equity += pay;
      }
      fi++;
    }

    // 3) Stop inside the bar (the only exit).
    if (pos) {
      barsIn++;
      if (pos.side === 'short' && b.high >= pos.stop) {
        const level: number = pos.stop;
        close(b.time, Math.max(b.open, level) * (1 + slip), level < pos.initialStop ? 'Trail stop' : 'Stop');
      } else if (pos.side === 'long' && b.low <= pos.stop) {
        const level: number = pos.stop;
        const done: number = pos.reentries;
        close(b.time, Math.min(b.open, level) * (1 - slip), level > pos.initialStop ? 'Trail stop' : 'Stop');
        // Re-entry is long-only.
        if (p.reentry && done < p.maxReentries) {
          const until = p.reentryWindowHours > 0 ? b.time + p.reentryWindowHours * 3600 : Infinity;
          rearm = { level, low: b.low, lowTime: b.time, until, reentries: done + 1 };
        }
      }
    }

    // 4) At the close: look for a newly confirmed bottom.
    const k = confirmedBottom(bars, i, p.left, p.right);
    if (k >= 0) {
      const bottom = bars[k].low;
      const stop = bottom * buf;
      let taken = false;
      if (pos && pos.side === 'long') {
        if (stop > pos.stop && stop < b.close) pos.stop = stop; // trail up to the higher low
      } else if (pos && !(p.flip && longs && inZone(i) && i < bars.length - 1)) {
        // short open, no flip: ignore the bottom
      } else if (longs && inZone(i) && i < bars.length - 1) {
        pending = { side: 'long', stop, bottom, bottomTime: bars[k].time, reentry: false, reentries: 0 };
        rearm = null; // a fresh bottom replaces the re-entry setup
        taken = true;
      }
      bottoms.push({ time: bars[k].time, price: bottom, taken });
    }

    // 4b) Mirror for shorts: a newly confirmed top.
    const kt = confirmedTop(bars, i, p.left, p.right);
    if (kt >= 0) {
      const top = bars[kt].high;
      const stop = top * bufUp;
      let taken = false;
      if (pos && pos.side === 'short') {
        if (stop < pos.stop && stop > b.close) pos.stop = stop; // trail down to the lower high
      } else if (pos && !(p.flip && shorts && !pending && inShortZone(i) && i < bars.length - 1)) {
        // long open, no flip: ignore the top
      } else if (shorts && !pending && inShortZone(i) && i < bars.length - 1) {
        pending = { side: 'short', stop, bottom: top, bottomTime: bars[kt].time, reentry: false, reentries: 0 };
        rearm = null;
        taken = true;
      }
      if (shorts) tops.push({ time: bars[kt].time, price: top, taken });
    }

    // 5) Re-entry: price reclaimed the level where we were stopped out.
    // Only within the window, on a close clearly above the old stop, at most maxReentries per trade.
    if (rearm && !pos && !pending && longs) {
      if (b.low < rearm.low) { rearm.low = b.low; rearm.lowTime = b.time; }
      if (b.time + barSec > rearm.until) rearm = null;
      else if (b.close > rearm.level * (1 + p.reentryConfirmPct / 100) && inZone(i) && i < bars.length - 1) {
        pending = { side: 'long', stop: rearm.low * buf, bottom: rearm.low, bottomTime: rearm.lowTime, reentry: true, reentries: rearm.reentries };
        rearm = null;
      }
    }

    const mtm = pos ? equity + sidePnl(pos.side, pos.contracts, pos.entry, b.close) : equity;
    equityCurve.push({ time: b.time, value: mtm });
    stops.push({ time: b.time, value: pos ? pos.stop : NaN });
  }

  if (pos) {
    const last = bars[bars.length - 1];
    const c = pos as NonNullable<typeof pos>;
    const net = sidePnl(c.side, c.contracts, c.entry, last.close) - c.fees + c.funding;
    trades.push({
      side: c.side, reentry: c.reentry, bottomTime: c.bottomTime, bottomPrice: c.bottom, entryTime: c.entryTime, entryPrice: c.entry,
      initialStop: c.initialStop, contracts: c.contracts, exitTime: last.time, exitPrice: last.close,
      reason: 'Open', pnlBtc: net, r: net / c.risk, feesBtc: c.fees, fundingBtc: c.funding,
      equityAfter: equityCurve[equityCurve.length - 1]?.value ?? equity,
    });
  }

  const uptrend = trend ? bars.flatMap((b, i) => (Number.isFinite(trend[i]) ? [{ time: b.time, value: trend[i] }] : [])) : [];
  const downtrend = shorts && dTrend && dTrend !== trend ? bars.flatMap((b, i) => (Number.isFinite(dTrend[i]) ? [{ time: b.time, value: dTrend[i] }] : [])) : [];
  const active = bars.map((b, i) => ({
    time: b.time, bear: longs && inBear(i), up: longs && inUptrend(i), down: shorts && inDowntrend(i), nearAth: shorts && inNearAth(i),
  }));
  return { trades, equity: equityCurve, stops, bottoms, tops, zone, active, uptrend, downtrend, stats: stats(bars, trades, equityCurve, startEquity, barsIn) };
}

function stats(bars: Bar[], trades: Trade[], eq: { value: number }[], start: number, barsIn: number): BacktestStats {
  const end = eq.length ? eq[eq.length - 1].value : start;
  const closed = trades.filter((t) => t.reason !== 'Open');
  const wins = closed.filter((t) => t.pnlBtc > 0);
  const gw = wins.reduce((s, t) => s + t.pnlBtc, 0);
  const gl = closed.filter((t) => t.pnlBtc <= 0).reduce((s, t) => s - t.pnlBtc, 0);
  let peak = -Infinity, mdd = 0;
  for (const e of eq) { peak = Math.max(peak, e.value); mdd = Math.max(mdd, 1 - e.value / peak); }
  const p0 = bars[0]?.close ?? NaN, p1 = bars[bars.length - 1]?.close ?? NaN;
  return {
    startEquity: start,
    endEquity: end,
    returnPct: (end / start - 1) * 100,
    usdStart: start * p0,
    usdEnd: end * p1,
    usdReturnPct: ((end * p1) / (start * p0) - 1) * 100,
    holdUsdReturnPct: (p1 / p0 - 1) * 100,
    trades: closed.length,
    wins: wins.length,
    winRate: closed.length ? (wins.length / closed.length) * 100 : NaN,
    profitFactor: gl > 0 ? gw / gl : gw > 0 ? Infinity : NaN,
    avgR: closed.length ? closed.reduce((s, t) => s + t.r, 0) / closed.length : NaN,
    maxDrawdownPct: mdd * 100,
    feesBtc: trades.reduce((s, t) => s + t.feesBtc, 0),
    fundingBtc: trades.reduce((s, t) => s + t.fundingBtc, 0),
    exposurePct: bars.length ? (barsIn / bars.length) * 100 : 0,
  };
}
