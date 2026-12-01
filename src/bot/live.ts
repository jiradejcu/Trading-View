import { CONTRACT_USD, sidePnl, type BotParams, type LiveSignal, type Side } from './bottomBot';

/**
 * Live execution of the bottom bot on Binance COIN-M BTCUSD_PERP.
 *
 * The engine mirrors the backtest: at each 4h close it reads `liveSignal`. Long: when a bottom
 * is confirmed inside a long zone it buys at market with a stop under the bottom, raised to each
 * higher bottom. Short (when enabled): the mirror at confirmed tops inside a short zone, with the
 * stop above the top, lowered to each lower top. With `flip`, an opposite signal closes the open
 * position and reverses it. Stops are close-position stop-market orders on the exchange, so a
 * crash or outage of this process never leaves the position unprotected. `reconcile` runs every
 * minute and checks that the exchange agrees with the saved state: a position that disappeared
 * was stopped out; a missing stop is re-placed; anything it doesn't understand halts the bot
 * (no new trades) and leaves the account alone for a human.
 */

export const TICK = 0.1; // BTCUSD_PERP price tick

export type OrderSide = 'BUY' | 'SELL';

export interface Exchange {
  /** BTC wallet balance of the COIN-M account. */
  equityBtc(): Promise<number>;
  /** Position in contracts: positive long, negative short, 0 flat. */
  position(): Promise<{ contracts: number; entryPrice: number }>;
  lastPrice(): Promise<number>;
  /** Market order; reduceOnly for closing. */
  market(side: OrderSide, contracts: number, reduceOnly: boolean): Promise<{ contracts: number; avgPrice: number }>;
  /** Stop-market that closes the whole position of `side` when the contract price trades through `trigger`. */
  placeStop(trigger: number, side: Side): Promise<string>;
  cancelStop(id: string): Promise<void>;
  openStops(): Promise<{ id: string; trigger: number }[]>;
}

export interface LivePosition {
  /** Missing in state saved before shorts existed: long. */
  side?: Side;
  contracts: number;
  entryPrice: number;
  entryTime: number;
  /** Pivot the trade was taken at (bottom for longs, top for shorts). */
  bottom: number;
  bottomTime: number;
  initialStop: number;
  stop: number;
  stopId: string;
  /** Every stop order placed for this trade, so leftovers can be cancelled. */
  stopIds: string[];
  equityAtEntry: number;
  /** 0 for a fresh-bottom trade; n for the n-th re-entry after stop-outs. */
  reentries?: number;
}

/** Armed after a (long) stop-out: re-enter if a close reclaims the old stop level in time. */
export interface Rearm {
  level: number;
  /** Lowest low since the stop-out (the re-entry stop goes under it). */
  low: number;
  lowTime: number;
  stopTime: number;
  /** Last bar-close time (seconds) that may trigger the re-entry. */
  until: number;
  /** Re-entry count the new trade would have. */
  reentries: number;
}

export interface LiveTrade {
  side?: Side;
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  /** For stop-outs this is the stop level, not the exact fill. */
  exitPrice: number;
  contracts: number;
  initialStop: number;
  reason: 'Stop' | 'Trail stop' | 'Flatten' | 'Stop failed' | 'Flip';
  reentry?: boolean;
  /** Gross PnL from the prices above (BTC, before fees and funding). */
  pnlBtc: number;
  r: number;
}

export interface LiveState {
  /** Open time of the last 4h bar acted on. */
  lastBarTime: number;
  pos: LivePosition | null;
  /** Set when something needs a human: no new trades until cleared. */
  halted: string | null;
  trades: LiveTrade[];
  log: { time: number; msg: string }[];
  lastSignal: LiveSignal | null;
  rearm?: Rearm | null;
}

export const emptyState = (): LiveState => ({ lastBarTime: 0, pos: null, halted: null, trades: [], log: [], lastSignal: null, rearm: null });

export interface LiveConfig {
  params: BotParams;
  /** Hard cap on position size, contracts. */
  maxContracts: number;
  /** Fixed position size in BTC notional (replaces risk-% sizing when set). */
  sizeBtc?: number;
  /** Bar length in seconds (default 4h). */
  barSec?: number;
}

/** Skip a trade whose loss at the stop would use more than this share of the wallet (liquidation comes first). */
export const MAX_LOSS_OF_EQUITY = 0.85;

export const floorTick = (p: number) => Math.round(Math.floor(p / TICK + 1e-9) * TICK * 10) / 10;
export const ceilTick = (p: number) => Math.round(Math.ceil(p / TICK - 1e-9) * TICK * 10) / 10;
const sideOf = (pos: LivePosition): Side => pos.side ?? 'long';
const sgn = (side: Side) => (side === 'long' ? 1 : -1);
const opening = (side: Side): OrderSide => (side === 'long' ? 'BUY' : 'SELL');
const closing = (side: Side): OrderSide => (side === 'long' ? 'SELL' : 'BUY');
const name = (side: Side) => (side === 'long' ? 'LONG' : 'SHORT');

/** Whole contracts for `riskPct` of equity at the stop, capped by leverage and `maxContracts`. */
export function sizeContracts(equity: number, entry: number, stop: number, p: BotParams, maxContracts: number, side: Side = 'long'): number {
  if (!(side === 'long' ? entry > stop : entry < stop) || !(equity > 0)) return 0;
  const lossPerContract = -sidePnl(side, 1, entry, stop);
  const byRisk = Math.floor((equity * p.riskPct) / 100 / lossPerContract);
  const byLev = Math.floor((p.maxLeverage * equity * entry) / CONTRACT_USD);
  return Math.max(0, Math.min(byRisk, byLev, maxContracts));
}

interface Want { side: Side; stop: number; pivot: number; pivotTime: number }

export class LiveEngine {
  constructor(public state: LiveState, private ex: Exchange, private cfg: LiveConfig, private now = () => Date.now() / 1000) {}

  log(msg: string) {
    this.state.log.push({ time: Math.floor(this.now()), msg });
    if (this.state.log.length > 300) this.state.log.splice(0, this.state.log.length - 300);
  }

  private halt(reason: string) {
    this.state.halted = reason;
    this.log(`HALTED: ${reason}`);
  }

  /** Act on the signal computed at a bar close. `fresh` = the close just happened (not a catch-up). */
  async onBar(sig: LiveSignal, fresh: boolean) {
    if (sig.barTime <= this.state.lastBarTime) return;
    this.state.lastBarTime = sig.barTime;
    this.state.lastSignal = sig;
    const p = this.cfg.params;
    const longs = p.direction !== 'short', shorts = p.direction !== 'long';
    const pos = this.state.pos;
    const b = sig.bottom, t = shorts ? sig.top ?? null : null;

    // 1) Trail the open position's stop to the new pivot on its side.
    if (pos && sideOf(pos) === 'long' && b) {
      const stop = floorTick(b.stop);
      if (stop > pos.stop && stop < sig.close) await this.moveStop(stop);
      else this.log(`Bottom ${b.price} confirmed; stop stays at ${pos.stop}`);
    }
    if (pos && sideOf(pos) === 'short' && t) {
      const stop = ceilTick(t.stop);
      if (stop < pos.stop && stop > sig.close) await this.moveStop(stop);
      else this.log(`Top ${t.price} confirmed; stop stays at ${pos.stop}`);
    }

    // 2) New entry (or flip): long has priority when both pivots confirm on the same bar.
    const canLong = longs && !!b && (!pos || (sideOf(pos) === 'short' && p.flip));
    const canShort = shorts && !!t && (!pos || (sideOf(pos) === 'long' && p.flip));
    let want: Want | null = null;
    if (canLong && sig.inZone) want = { side: 'long', stop: floorTick(b!.stop), pivot: b!.price, pivotTime: b!.time };
    else if (canShort && sig.inShortZone) want = { side: 'short', stop: ceilTick(t!.stop), pivot: t!.price, pivotTime: t!.time };
    else {
      if (canLong) this.log(`Bottom ${b!.price} confirmed outside the long zones; no trade`);
      if (canShort) this.log(`Top ${t!.price} confirmed outside the short zones; no trade`);
    }

    if (!want) { if (!pos) await this.checkReentry(sig, fresh); return; }
    const what = `${want.side === 'long' ? 'Bottom' : 'Top'} ${want.pivot}`;
    if (this.state.halted) { this.log(`${what} confirmed but the bot is halted; no trade`); return; }
    if (!fresh) { this.log(`${what} confirmed at a bar that closed a while ago; skipped (late)`); return; }
    if (this.state.rearm) { this.log('A fresh signal replaces the pending re-entry'); this.state.rearm = null; }
    if (pos) {
      this.log(`${what} confirmed while ${name(sideOf(pos))}: flipping to ${name(want.side)}`);
      if (!(await this.closePosition('Flip'))) return;
    }
    await this.open(want.side, want.stop, want.pivot, want.pivotTime, 0);
  }

  /** Re-entry after a long stop-out: a close ≥ confirm % above the old stop, within the window, in a zone. */
  private async checkReentry(sig: LiveSignal, fresh: boolean) {
    const ra = this.state.rearm;
    if (!ra) return;
    const p = this.cfg.params;
    const barSec = this.cfg.barSec ?? 14400;
    const closeTime = sig.barTime + barSec;
    if (closeTime <= ra.stopTime) return; // bar ended before the stop-out
    if (sig.low !== undefined && sig.low < ra.low) { ra.low = sig.low; ra.lowTime = sig.barTime; }
    if (closeTime > ra.until) { this.log(`Re-entry window closed (no reclaim of ${ra.level} within ${p.reentryWindowHours}h)`); this.state.rearm = null; return; }
    const need = ra.level * (1 + p.reentryConfirmPct / 100);
    if (!(sig.close > need)) return;
    if (!sig.inZone || this.state.halted || !fresh) {
      this.log(`Close ${sig.close} reclaimed ${ra.level}, but ${!sig.inZone ? 'outside the zones' : this.state.halted ? 'the bot is halted' : 'the bar is stale'}; no re-entry`);
      this.state.rearm = null;
      return;
    }
    this.state.rearm = null;
    const stop = floorTick(ra.low * (1 - p.slBufferPct / 100));
    this.log(`Re-entry: close ${sig.close} ≥ ${need.toFixed(1)} within the window; new stop ${stop} under the low ${ra.low}`);
    await this.open('long', stop, ra.low, ra.lowTime, ra.reentries);
  }

  private async open(side: Side, stop: number, pivot: number, pivotTime: number, reentries: number) {
    const isRe = reentries > 0;
    // A fresh signal the wallet can't afford halts the bot; a re-entry it can't afford is just skipped.
    const refuse = (msg: string) => (isRe ? this.log(`Re-entry skipped: ${msg}`) : this.halt(`${msg}; transfer more BTC, then resume`));
    const live = await this.ex.position();
    if (live.contracts !== 0) { this.halt(`wanted to open but the account already holds ${live.contracts} contracts`); return; }
    const [equity, price] = await Promise.all([this.ex.equityBtc(), this.ex.lastPrice()]);
    const slip = this.cfg.params.slipPct / 100;
    const estEntry = side === 'long' ? price * (1 + slip) : price * (1 - slip);
    const valid = side === 'long' ? estEntry > stop : estEntry < stop;
    const contracts = this.cfg.sizeBtc
      ? (valid ? Math.min(Math.floor((this.cfg.sizeBtc * estEntry) / CONTRACT_USD), this.cfg.maxContracts) : 0)
      : sizeContracts(equity, estEntry, stop, this.cfg.params, this.cfg.maxContracts, side);
    if (!valid) { this.log(`${name(side)} signal at ${price} but the price is already past the stop ${stop}; no trade`); return; }
    if (contracts < 1) { refuse(`not enough equity: size rounds to 0 contracts on ${equity.toFixed(6)} BTC (signal at ${price}, stop ${stop})`); return; }
    const lossAtStop = -sidePnl(side, contracts, estEntry, stop);
    if (lossAtStop > equity * MAX_LOSS_OF_EQUITY) {
      refuse(`not enough equity: ${contracts} contracts would lose ${lossAtStop.toFixed(6)} BTC at stop ${stop}, more than ${MAX_LOSS_OF_EQUITY * 100}% of the ${equity.toFixed(6)} BTC wallet (liquidation would hit first)`);
      return;
    }

    this.log(`${opening(side)} ${contracts} contracts at market (~${price}) to open ${name(side)}, stop ${stop}, ${isRe ? `re-entry #${reentries}, low` : side === 'long' ? 'bottom' : 'top'} ${pivot}`);
    let fill: { contracts: number; avgPrice: number };
    try {
      fill = await this.ex.market(opening(side), contracts, false);
    } catch (e) {
      // A timeout can hide a fill: check the account and protect whatever is there.
      this.log(`Order errored (${(e as Error).message}); checking the account`);
      const after = await this.ex.position();
      if (after.contracts * sgn(side) <= 0) { this.log('No position was opened'); return; }
      fill = { contracts: Math.abs(after.contracts), avgPrice: after.entryPrice };
    }
    let stopId: string;
    try {
      stopId = await this.ex.placeStop(stop, side);
    } catch (e) {
      // Never hold a position without a stop on the exchange.
      this.log(`Stop order failed (${(e as Error).message}); closing the position`);
      const out = await this.ex.market(closing(side), fill.contracts, true);
      this.recordTrade({
        side, entryTime: Math.floor(this.now()), entryPrice: fill.avgPrice, exitTime: Math.floor(this.now()), exitPrice: out.avgPrice,
        contracts: fill.contracts, initialStop: stop, reason: 'Stop failed', reentry: isRe,
        pnlBtc: sidePnl(side, fill.contracts, fill.avgPrice, out.avgPrice), r: 0,
      });
      this.halt('could not place the stop order after entry');
      return;
    }
    this.state.pos = {
      side, contracts: fill.contracts, entryPrice: fill.avgPrice, entryTime: Math.floor(this.now()),
      bottom: pivot, bottomTime: pivotTime, initialStop: stop, stop, stopId, stopIds: [stopId], equityAtEntry: equity, reentries,
    };
    this.log(`Filled ${name(side)} ${fill.contracts} @ ${fill.avgPrice}; stop order ${stopId} at ${stop}`);
  }

  private async moveStop(stop: number) {
    const pos = this.state.pos!;
    // New stop first, then cancel the old one, so the position is never without a stop.
    const id = await this.ex.placeStop(stop, sideOf(pos));
    pos.stopIds.push(id);
    const old = pos.stopId;
    pos.stopId = id;
    this.log(`Stop ${sideOf(pos) === 'long' ? 'raised' : 'lowered'} ${pos.stop} → ${stop} (order ${id})`);
    pos.stop = stop;
    try { await this.ex.cancelStop(old); } catch (e) { this.log(`Couldn't cancel old stop ${old}: ${(e as Error).message}`); }
  }

  private recordTrade(t: LiveTrade) {
    this.state.trades.push(t);
    this.log(`${name(t.side ?? 'long')} closed (${t.reason}) ${t.entryPrice} → ${t.exitPrice}: ${t.pnlBtc >= 0 ? '+' : ''}${t.pnlBtc.toFixed(6)} BTC, ${t.r.toFixed(2)}R`);
  }

  private async cancelAll(ids: string[]) {
    const open = new Set((await this.ex.openStops()).map((o) => o.id));
    for (const id of ids) if (open.has(id)) { try { await this.ex.cancelStop(id); } catch { /* already gone */ } }
  }

  /** Compare the saved state with the exchange (every minute). */
  async reconcile() {
    const live = await this.ex.position();
    const pos = this.state.pos;
    if (!pos) {
      if (live.contracts !== 0 && !this.state.halted) this.halt(`the account holds ${live.contracts} contracts the bot didn't open; leaving them alone`);
      return;
    }
    const side = sideOf(pos);
    if (live.contracts === 0) {
      const risk = -sidePnl(side, pos.contracts, pos.entryPrice, pos.initialStop);
      const g = sidePnl(side, pos.contracts, pos.entryPrice, pos.stop);
      const trailed = side === 'long' ? pos.stop > pos.initialStop : pos.stop < pos.initialStop;
      this.recordTrade({
        side, entryTime: pos.entryTime, entryPrice: pos.entryPrice, exitTime: Math.floor(this.now()), exitPrice: pos.stop,
        contracts: pos.contracts, initialStop: pos.initialStop, reason: trailed ? 'Trail stop' : 'Stop',
        pnlBtc: g, r: risk > 0 ? g / risk : 0, reentry: (pos.reentries ?? 0) > 0,
      });
      this.state.pos = null;
      await this.cancelAll(pos.stopIds);
      const p = this.cfg.params, done = pos.reentries ?? 0;
      if (side === 'long' && p.reentry && done < p.maxReentries) {
        const t = Math.floor(this.now());
        this.state.rearm = {
          level: pos.stop, low: pos.stop, lowTime: t, stopTime: t,
          until: p.reentryWindowHours > 0 ? t + p.reentryWindowHours * 3600 : Number.MAX_SAFE_INTEGER, reentries: done + 1, // JSON has no Infinity
        };
        this.log(`Re-entry armed: a 4h close above ${(pos.stop * (1 + p.reentryConfirmPct / 100)).toFixed(1)} within ${p.reentryWindowHours}h re-opens (re-entry #${done + 1})`);
      }
      return;
    }
    if (live.contracts !== sgn(side) * pos.contracts) {
      if (!this.state.halted) this.halt(`position is ${live.contracts} contracts but the bot opened ${sgn(side) * pos.contracts}; check the account`);
      return;
    }
    const stops = await this.ex.openStops();
    if (!stops.some((s) => s.id === pos.stopId)) {
      this.log(`Stop order ${pos.stopId} is missing on the exchange; placing it again at ${pos.stop}`);
      try {
        const id = await this.ex.placeStop(pos.stop, side);
        pos.stopId = id;
        pos.stopIds.push(id);
      } catch (e) {
        this.log(`Re-placing the stop failed (${(e as Error).message}); closing the position`);
        await this.flatten('Stop failed');
        this.halt('stop order could not be re-placed');
      }
    }
  }

  /** Close the bot's position at market and cancel its stops. Returns false if the account didn't match. */
  private async closePosition(reason: LiveTrade['reason']): Promise<boolean> {
    const pos = this.state.pos;
    if (!pos) return true;
    const side = sideOf(pos);
    const live = await this.ex.position();
    const held = live.contracts * sgn(side);
    if (held > 0) {
      const n = Math.min(held, pos.contracts);
      const out = await this.ex.market(closing(side), n, true);
      const risk = -sidePnl(side, n, pos.entryPrice, pos.initialStop);
      const g = sidePnl(side, n, pos.entryPrice, out.avgPrice);
      this.recordTrade({
        side, entryTime: pos.entryTime, entryPrice: pos.entryPrice, exitTime: Math.floor(this.now()), exitPrice: out.avgPrice,
        contracts: n, initialStop: pos.initialStop, reason, pnlBtc: g, r: risk > 0 ? g / risk : 0, reentry: (pos.reentries ?? 0) > 0,
      });
    }
    await this.cancelAll(pos.stopIds);
    this.state.pos = null;
    const after = await this.ex.position();
    if (after.contracts !== 0) { this.halt(`after closing, the account still holds ${after.contracts} contracts`); return false; }
    return true;
  }

  /** Cancel the bot's stops and close its position at market. */
  async flatten(reason: LiveTrade['reason'] = 'Flatten') {
    if (this.state.pos) await this.closePosition(reason);
    this.state.pos = null;
  }
}
