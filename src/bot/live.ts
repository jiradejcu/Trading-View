import { CONTRACT_USD, type BotParams, type LiveSignal } from './bottomBot';

/**
 * Live execution of the bottom bot on Binance COIN-M BTCUSD_PERP.
 *
 * The engine mirrors the backtest: at each 4h close it reads `liveSignal`; when flat and a
 * bottom is confirmed inside an active zone it buys at market and puts a stop-market
 * (close-position) order on the exchange; when long, a new higher bottom raises the stop.
 * The stop lives on Binance, so a crash or outage of this process never leaves the
 * position unprotected. `reconcile` runs every minute and checks that the exchange
 * agrees with the saved state: a position that disappeared was stopped out; a missing
 * stop is re-placed; anything it doesn't understand halts the bot (no new trades) and
 * leaves the account alone for a human.
 */

export const TICK = 0.1; // BTCUSD_PERP price tick

export interface Exchange {
  /** BTC wallet balance of the COIN-M account. */
  equityBtc(): Promise<number>;
  /** Long position in contracts (0 when flat; negative would be a short). */
  position(): Promise<{ contracts: number; entryPrice: number }>;
  lastPrice(): Promise<number>;
  marketBuy(contracts: number): Promise<{ contracts: number; avgPrice: number }>;
  /** Reduce-only market sell. */
  marketSell(contracts: number): Promise<{ avgPrice: number }>;
  /** Stop-market that closes the whole long when the contract price trades at/below `trigger`. */
  placeStop(trigger: number): Promise<string>;
  cancelStop(id: string): Promise<void>;
  openStops(): Promise<{ id: string; trigger: number }[]>;
}

export interface LivePosition {
  contracts: number;
  entryPrice: number;
  entryTime: number;
  bottom: number;
  bottomTime: number;
  initialStop: number;
  stop: number;
  stopId: string;
  /** Every stop order placed for this trade, so leftovers can be cancelled. */
  stopIds: string[];
  equityAtEntry: number;
}

export interface LiveTrade {
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  /** For stop-outs this is the stop level, not the exact fill. */
  exitPrice: number;
  contracts: number;
  initialStop: number;
  reason: 'Stop' | 'Trail stop' | 'Flatten' | 'Stop failed';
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
}

export const emptyState = (): LiveState => ({ lastBarTime: 0, pos: null, halted: null, trades: [], log: [], lastSignal: null });

export interface LiveConfig {
  params: BotParams;
  /** Hard cap on position size, contracts. */
  maxContracts: number;
  /** Fixed position size in BTC notional (replaces risk-% sizing when set). */
  sizeBtc?: number;
}

/** Skip a trade whose loss at the stop would use more than this share of the wallet (liquidation comes first). */
export const MAX_LOSS_OF_EQUITY = 0.85;

export const floorTick = (p: number) => Math.floor(p / TICK + 1e-9) * TICK;
const pnl = (contracts: number, entry: number, exit: number) => contracts * CONTRACT_USD * (1 / entry - 1 / exit);

/** Whole contracts for `riskPct` of equity at the stop, capped by leverage and `maxContracts`. */
export function sizeContracts(equity: number, entry: number, stop: number, p: BotParams, maxContracts: number): number {
  if (!(entry > stop) || !(equity > 0)) return 0;
  const lossPerContract = -pnl(1, entry, stop);
  const byRisk = Math.floor((equity * p.riskPct) / 100 / lossPerContract);
  const byLev = Math.floor((p.maxLeverage * equity * entry) / CONTRACT_USD);
  return Math.max(0, Math.min(byRisk, byLev, maxContracts));
}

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
    const pos = this.state.pos;
    if (!sig.bottom) return;
    const stop = floorTick(sig.bottom.stop);

    if (pos) {
      if (stop > pos.stop && stop < sig.close) await this.moveStop(stop);
      else this.log(`Bottom ${sig.bottom.price} confirmed; stop stays at ${pos.stop}`);
      return;
    }
    if (!sig.inZone) { this.log(`Bottom ${sig.bottom.price} confirmed outside the active zones; no trade`); return; }
    if (this.state.halted) { this.log(`Bottom ${sig.bottom.price} confirmed but the bot is halted; no trade`); return; }
    if (!fresh) { this.log(`Bottom ${sig.bottom.price} confirmed at a bar that closed a while ago; skipped (late)`); return; }
    await this.open(sig, stop);
  }

  private async open(sig: LiveSignal, stop: number) {
    const live = await this.ex.position();
    if (live.contracts !== 0) { this.halt(`wanted to open but the account already holds ${live.contracts} contracts`); return; }
    const [equity, price] = await Promise.all([this.ex.equityBtc(), this.ex.lastPrice()]);
    const estEntry = price * (1 + this.cfg.params.slipPct / 100);
    const contracts = this.cfg.sizeBtc
      ? (estEntry > stop ? Math.min(Math.floor((this.cfg.sizeBtc * estEntry) / CONTRACT_USD), this.cfg.maxContracts) : 0)
      : sizeContracts(equity, estEntry, stop, this.cfg.params, this.cfg.maxContracts);
    if (contracts < 1) { this.halt(`not enough equity: size rounds to 0 contracts on ${equity.toFixed(6)} BTC (signal at ${price}, stop ${stop}); transfer more BTC, then resume`); return; }
    const lossAtStop = -pnl(contracts, estEntry, stop);
    if (lossAtStop > equity * MAX_LOSS_OF_EQUITY) {
      this.halt(`not enough equity: ${contracts} contracts would lose ${lossAtStop.toFixed(6)} BTC at stop ${stop}, more than ${MAX_LOSS_OF_EQUITY * 100}% of the ${equity.toFixed(6)} BTC wallet (liquidation would hit first); transfer more BTC, then resume`);
      return;
    }

    this.log(`BUY ${contracts} contracts at market (~${price}), stop ${stop}, bottom ${sig.bottom!.price}`);
    let fill: { contracts: number; avgPrice: number };
    try {
      fill = await this.ex.marketBuy(contracts);
    } catch (e) {
      // A timeout can hide a fill: check the account and protect whatever is there.
      this.log(`Buy order errored (${(e as Error).message}); checking the account`);
      const after = await this.ex.position();
      if (after.contracts <= 0) { this.log('No position was opened'); return; }
      fill = { contracts: after.contracts, avgPrice: after.entryPrice };
    }
    let stopId: string;
    try {
      stopId = await this.ex.placeStop(stop);
    } catch (e) {
      // Never hold a position without a stop on the exchange.
      this.log(`Stop order failed (${(e as Error).message}); closing the position`);
      const out = await this.ex.marketSell(fill.contracts);
      this.recordTrade({
        entryTime: Math.floor(this.now()), entryPrice: fill.avgPrice, exitTime: Math.floor(this.now()), exitPrice: out.avgPrice,
        contracts: fill.contracts, initialStop: stop, reason: 'Stop failed',
        pnlBtc: pnl(fill.contracts, fill.avgPrice, out.avgPrice), r: 0,
      });
      this.halt('could not place the stop order after entry');
      return;
    }
    this.state.pos = {
      contracts: fill.contracts, entryPrice: fill.avgPrice, entryTime: Math.floor(this.now()),
      bottom: sig.bottom!.price, bottomTime: sig.bottom!.time, initialStop: stop, stop, stopId, stopIds: [stopId], equityAtEntry: equity,
    };
    this.log(`Filled ${fill.contracts} @ ${fill.avgPrice}; stop order ${stopId} at ${stop}`);
  }

  private async moveStop(stop: number) {
    const pos = this.state.pos!;
    // New stop first, then cancel the old one, so the position is never without a stop.
    const id = await this.ex.placeStop(stop);
    pos.stopIds.push(id);
    const old = pos.stopId;
    pos.stopId = id;
    this.log(`Stop raised ${pos.stop} → ${stop} (order ${id})`);
    pos.stop = stop;
    try { await this.ex.cancelStop(old); } catch (e) { this.log(`Couldn't cancel old stop ${old}: ${(e as Error).message}`); }
  }

  private recordTrade(t: LiveTrade) {
    this.state.trades.push(t);
    this.log(`Trade closed (${t.reason}) ${t.entryPrice} → ${t.exitPrice}: ${t.pnlBtc >= 0 ? '+' : ''}${t.pnlBtc.toFixed(6)} BTC, ${t.r.toFixed(2)}R`);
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
    if (live.contracts === 0) {
      const risk = -pnl(pos.contracts, pos.entryPrice, pos.initialStop);
      const g = pnl(pos.contracts, pos.entryPrice, pos.stop);
      this.recordTrade({
        entryTime: pos.entryTime, entryPrice: pos.entryPrice, exitTime: Math.floor(this.now()), exitPrice: pos.stop,
        contracts: pos.contracts, initialStop: pos.initialStop, reason: pos.stop > pos.initialStop ? 'Trail stop' : 'Stop',
        pnlBtc: g, r: risk > 0 ? g / risk : 0,
      });
      this.state.pos = null;
      await this.cancelAll(pos.stopIds);
      return;
    }
    if (live.contracts !== pos.contracts) {
      if (!this.state.halted) this.halt(`position is ${live.contracts} contracts but the bot opened ${pos.contracts}; check the account`);
      return;
    }
    const stops = await this.ex.openStops();
    if (!stops.some((s) => s.id === pos.stopId)) {
      this.log(`Stop order ${pos.stopId} is missing on the exchange; placing it again at ${pos.stop}`);
      try {
        const id = await this.ex.placeStop(pos.stop);
        pos.stopId = id;
        pos.stopIds.push(id);
      } catch (e) {
        this.log(`Re-placing the stop failed (${(e as Error).message}); closing the position`);
        await this.flatten('Stop failed');
        this.halt('stop order could not be re-placed');
      }
    }
  }

  /** Cancel the bot's stops and close its position at market. */
  async flatten(reason: LiveTrade['reason'] = 'Flatten') {
    const pos = this.state.pos;
    const live = await this.ex.position();
    if (pos && live.contracts > 0) {
      const n = Math.min(live.contracts, pos.contracts);
      const out = await this.ex.marketSell(n);
      const risk = -pnl(n, pos.entryPrice, pos.initialStop);
      const g = pnl(n, pos.entryPrice, out.avgPrice);
      this.recordTrade({
        entryTime: pos.entryTime, entryPrice: pos.entryPrice, exitTime: Math.floor(this.now()), exitPrice: out.avgPrice,
        contracts: n, initialStop: pos.initialStop, reason, pnlBtc: g, r: risk > 0 ? g / risk : 0,
      });
    }
    if (pos) await this.cancelAll(pos.stopIds);
    this.state.pos = null;
  }
}
