import { describe, expect, it } from 'vitest';
import { DEFAULT_BOT, backtest, liveSignal, type BotParams, type LiveSignal, type Side } from '../src/bot/bottomBot';
import { LiveEngine, ceilTick, emptyState, floorTick, sizeContracts, type Exchange, type OrderSide } from '../src/bot/live';
import type { Bar } from '../src/lib/types';

const P: BotParams = { ...DEFAULT_BOT, left: 3, right: 2, athDrawdownPct: 0, uptrendEma: 0 };

class FakeExchange implements Exchange {
  equity = 0.1; contracts = 0; entry = 0; price = 60_000;
  stops: { id: string; trigger: number; side: Side }[] = [];
  n = 0;
  failStop = false; failBuyAfterFill = false;
  calls: string[] = [];
  async equityBtc() { return this.equity; }
  async position() { return { contracts: this.contracts, entryPrice: this.entry }; }
  async lastPrice() { return this.price; }
  async market(side: OrderSide, c: number, reduceOnly: boolean) {
    this.calls.push(`${side === 'BUY' ? 'buy' : 'sell'} ${c}${reduceOnly ? ' reduce' : ''}`);
    this.contracts += side === 'BUY' ? c : -c;
    if (!reduceOnly) this.entry = this.price;
    if (this.failBuyAfterFill && !reduceOnly) throw new Error('timeout');
    return { contracts: c, avgPrice: this.price };
  }
  async placeStop(t: number, side: Side) {
    if (this.failStop) throw new Error('rejected');
    const id = `s${++this.n}`; this.stops.push({ id, trigger: t, side }); this.calls.push(`stop ${t}${side === 'short' ? ' short' : ''}`); return id;
  }
  async cancelStop(id: string) { this.calls.push(`cancel ${id}`); this.stops = this.stops.filter((s) => s.id !== id); }
  async openStops() { return this.stops.slice(); }
}

const T0 = 1_800_000_000;
const sig = (o: Partial<LiveSignal> = {}): LiveSignal => ({
  barTime: T0, close: 60_000, bear: true, up: false, inZone: true,
  bottom: { time: T0 - 3 * 14400, price: 57_000, stop: 57_000 * 0.995 }, ...o,
});

describe('liveSignal', () => {
  it('matches the backtest bottoms and zones bar by bar', () => {
    let x = 100;
    const bars: Bar[] = Array.from({ length: 400 }, (_, i) => {
      x *= 1 + Math.sin(i * 0.37) * 0.02 + Math.cos(i * 0.11) * 0.01;
      return { time: i * 14400, open: x * 1000, high: x * 1010, low: x * 990, close: x * 1000 };
    });
    const p = { ...DEFAULT_BOT, left: 5, right: 3, athDrawdownPct: 20, uptrendEma: 30 };
    const r = backtest(bars, p);
    for (let i = 50; i < bars.length; i++) {
      const s = liveSignal(bars.slice(0, i + 1), p);
      expect(s.bear).toBe(r.active[i].bear);
      const b = r.bottoms.find((q) => q.time === bars[i - p.right].time);
      expect(s.bottom?.time).toBe(b?.time);
    }
  });
});

describe('sizeContracts', () => {
  it('risks riskPct of equity and respects the contract cap', () => {
    // 0.1 BTC, 1% risk = 0.001 BTC; loss per contract 60k→57k ≈ 0.0000877 BTC → 11 contracts
    expect(sizeContracts(0.1, 60_000, 57_000, P, 50)).toBe(11);
    expect(sizeContracts(0.1, 60_000, 57_000, P, 5)).toBe(5);
    expect(sizeContracts(0.0033, 60_000, 57_000, P, 50)).toBe(0); // engine halts on this
    expect(sizeContracts(0.1, 57_000, 57_000, P, 50)).toBe(0);
  });
});

describe('LiveEngine', () => {
  it('buys on a fresh in-zone bottom and puts a stop on the exchange', async () => {
    const ex = new FakeExchange();
    const e = new LiveEngine(emptyState(), ex, { params: P, maxContracts: 50 });
    await e.onBar(sig(), true);
    expect(ex.contracts).toBeGreaterThan(0);
    expect(ex.stops).toHaveLength(1);
    expect(ex.stops[0].trigger).toBe(floorTick(57_000 * 0.995));
    expect(e.state.pos?.stopId).toBe(ex.stops[0].id);
  });

  it('does not trade outside the zones, when halted, or on a late bar', async () => {
    for (const [s, fresh, halted] of [[sig({ inZone: false }), true, null], [sig(), false, null], [sig(), true, 'x']] as const) {
      const ex = new FakeExchange();
      const e = new LiveEngine({ ...emptyState(), halted }, ex, { params: P, maxContracts: 50 });
      await e.onBar(s, fresh);
      expect(ex.calls).toEqual([]);
    }
  });

  it('fixed BTC size buys that notional, and skips stops beyond the liquidation distance', async () => {
    const ex = new FakeExchange();
    ex.equity = 0.0033;
    const e = new LiveEngine(emptyState(), ex, { params: { ...P, slipPct: 0 }, maxContracts: 50, sizeBtc: 0.05 });
    // Stop 2% under: 30 contracts lose ~0.001 BTC → allowed.
    await e.onBar(sig({ bottom: { time: T0, price: 58_800, stop: 58_800 } }), true);
    expect(ex.calls[0]).toBe('buy 30');
    // Stop 8% under: the loss would exceed the wallet → skipped.
    const ex2 = new FakeExchange();
    ex2.equity = 0.0033;
    const e2 = new LiveEngine(emptyState(), ex2, { params: { ...P, slipPct: 0 }, maxContracts: 50, sizeBtc: 0.05 });
    await e2.onBar(sig({ bottom: { time: T0, price: 55_200, stop: 55_200 } }), true);
    expect(ex2.calls).toEqual([]);
    expect(e2.state.halted).toMatch(/not enough equity/);
  });

  it('acts on each bar once', async () => {
    const ex = new FakeExchange();
    const e = new LiveEngine(emptyState(), ex, { params: P, maxContracts: 50 });
    await e.onBar(sig(), true);
    const n = ex.calls.length;
    await e.onBar(sig(), true);
    expect(ex.calls.length).toBe(n);
  });

  it('closes the position and halts if the stop cannot be placed', async () => {
    const ex = new FakeExchange();
    ex.failStop = true;
    const e = new LiveEngine(emptyState(), ex, { params: P, maxContracts: 50 });
    await e.onBar(sig(), true);
    expect(ex.contracts).toBe(0);
    expect(e.state.pos).toBeNull();
    expect(e.state.halted).toMatch(/stop/);
  });

  it('protects a fill hidden behind a buy error', async () => {
    const ex = new FakeExchange();
    ex.failBuyAfterFill = true;
    const e = new LiveEngine(emptyState(), ex, { params: P, maxContracts: 50 });
    await e.onBar(sig(), true);
    expect(ex.contracts).toBeGreaterThan(0);
    expect(ex.stops).toHaveLength(1);
    expect(e.state.pos?.contracts).toBe(ex.contracts);
  });

  it('raises the stop on a higher bottom: new stop first, then cancels the old one', async () => {
    const ex = new FakeExchange();
    const e = new LiveEngine(emptyState(), ex, { params: P, maxContracts: 50 });
    await e.onBar(sig(), true);
    ex.calls = [];
    await e.onBar(sig({ barTime: T0 + 14400, close: 63_000, bottom: { time: T0, price: 60_000, stop: 59_700 } }), true);
    expect(ex.calls).toEqual(['stop 59700', 'cancel s1']);
    expect(e.state.pos?.stop).toBe(59_700);
    // A lower bottom never lowers the stop.
    ex.calls = [];
    await e.onBar(sig({ barTime: T0 + 2 * 14400, close: 63_000, bottom: { time: T0, price: 58_000, stop: 57_710 } }), true);
    expect(ex.calls).toEqual([]);
  });

  it('records a stop-out when the exchange position disappears', async () => {
    const ex = new FakeExchange();
    const e = new LiveEngine(emptyState(), ex, { params: P, maxContracts: 50 });
    await e.onBar(sig(), true);
    ex.contracts = 0; // stop triggered on Binance
    ex.stops = [];
    await e.reconcile();
    expect(e.state.pos).toBeNull();
    expect(e.state.trades).toHaveLength(1);
    expect(e.state.trades[0].reason).toBe('Stop');
    expect(e.state.trades[0].r).toBeCloseTo(-1);
  });

  it('re-places a missing stop', async () => {
    const ex = new FakeExchange();
    const e = new LiveEngine(emptyState(), ex, { params: P, maxContracts: 50 });
    await e.onBar(sig(), true);
    ex.stops = [];
    await e.reconcile();
    expect(ex.stops).toHaveLength(1);
    expect(e.state.pos?.stopId).toBe(ex.stops[0].id);
  });

  it('halts on a position it did not open and leaves it alone', async () => {
    const ex = new FakeExchange();
    ex.contracts = 3;
    const e = new LiveEngine(emptyState(), ex, { params: P, maxContracts: 50 });
    await e.reconcile();
    expect(e.state.halted).toMatch(/didn't open/);
    expect(ex.calls).toEqual([]);
  });

  describe('re-entry', () => {
    const RE: BotParams = { ...P, reentry: true, reentryWindowHours: 24, reentryConfirmPct: 0.2, maxReentries: 1 };
    const BAR = 14400;
    /** Open a trade at T0, get stopped out at `stopAt`; returns the engine. */
    async function stoppedOut(params = RE, stopAt = T0 + BAR + 600) {
      const ex = new FakeExchange();
      let now = T0 + BAR;
      const e = new LiveEngine(emptyState(), ex, { params, maxContracts: 50, barSec: BAR }, () => now);
      await e.onBar(sig(), true);
      const stop = e.state.pos!.stop;
      now = stopAt;
      ex.contracts = 0; ex.stops = [];
      await e.reconcile();
      const at = (t: number) => { now = t; };
      return { ex, e, stop, at };
    }
    const bar = (k: number, close: number, low: number): LiveSignal => sig({ barTime: T0 + k * BAR, close, low, bottom: null });

    it('arms after a stop-out and re-enters on a close ≥ 0.2% above the old stop within 24h', async () => {
      const { ex, e, stop, at } = await stoppedOut();
      expect(e.state.rearm?.level).toBe(stop);
      at(T0 + 3 * BAR + 10);
      await e.onBar(bar(2, stop * 0.99, stop * 0.97), true); // still below: tracks the low
      at(T0 + 4 * BAR + 10);
      await e.onBar(bar(3, stop * 1.003, stop * 0.995), true);
      expect(e.state.pos?.reentries).toBe(1);
      expect(e.state.pos?.initialStop).toBe(floorTick(stop * 0.97 * 0.995));
      expect(ex.contracts).toBeGreaterThan(0);
      expect(e.state.rearm).toBeNull();
    });

    it('ignores a close that only just gets back to the stop', async () => {
      const { e, stop, at } = await stoppedOut();
      at(T0 + 3 * BAR + 10);
      await e.onBar(bar(2, stop * 1.001, stop * 0.99), true);
      expect(e.state.pos).toBeNull();
      expect(e.state.rearm).not.toBeNull();
    });

    it('expires after the window', async () => {
      const { e, stop, at } = await stoppedOut();
      at(T0 + 9 * BAR + 10);
      await e.onBar(bar(8, stop * 1.01, stop * 0.99), true); // closes ~31h after the stop-out
      expect(e.state.pos).toBeNull();
      expect(e.state.rearm).toBeNull();
    });

    it('re-enters at most once per trade', async () => {
      const { ex, e, stop, at } = await stoppedOut();
      at(T0 + 3 * BAR + 10);
      await e.onBar(bar(2, stop * 1.01, stop * 0.99), true);
      expect(e.state.pos?.reentries).toBe(1);
      at(T0 + 3 * BAR + 900);
      ex.contracts = 0; ex.stops = [];
      await e.reconcile(); // the re-entry is stopped out too
      expect(e.state.trades.at(-1)?.reentry).toBe(true);
      expect(e.state.rearm).toBeNull();
    });

    it('is off unless enabled', async () => {
      const { e } = await stoppedOut({ ...RE, reentry: false });
      expect(e.state.rearm).toBeNull();
    });

    it('skips (does not halt) a re-entry the wallet cannot afford', async () => {
      const { ex, e, stop, at } = await stoppedOut();
      ex.equity = 0.0001;
      at(T0 + 3 * BAR + 10);
      await e.onBar(bar(2, stop * 1.01, stop * 0.99), true);
      expect(e.state.pos).toBeNull();
      expect(e.state.halted).toBeNull();
      expect(e.state.log.at(-1)?.msg).toMatch(/Re-entry skipped/);
    });
  });

  describe('shorts and flip', () => {
    const S: BotParams = { ...P, direction: 'short' };
    const top = (o: Partial<LiveSignal> = {}): LiveSignal => sig({
      bottom: null, inShortZone: true, down: true, top: { time: T0 - 3 * 14400, price: 63_000, stop: 63_000 * 1.005 }, ...o,
    });

    it('sells to open a short on a top in a short zone, with a BUY stop above the top', async () => {
      const ex = new FakeExchange();
      const e = new LiveEngine(emptyState(), ex, { params: S, maxContracts: 50 });
      await e.onBar(top(), true);
      expect(ex.contracts).toBeLessThan(0);
      expect(ex.calls[0]).toMatch(/^sell \d+$/);
      expect(ex.stops[0]).toMatchObject({ trigger: ceilTick(63_000 * 1.005), side: 'short' });
      expect(e.state.pos?.side).toBe('short');
    });

    it('ignores tops outside the short zones, and tops entirely in long-only mode', async () => {
      for (const [params, s] of [[S, top({ inShortZone: false })], [P, top()]] as const) {
        const ex = new FakeExchange();
        const e = new LiveEngine(emptyState(), ex, { params, maxContracts: 50 });
        await e.onBar(s, true);
        expect(ex.calls).toEqual([]);
      }
    });

    it('lowers the short stop to a lower top, never raises it', async () => {
      const ex = new FakeExchange();
      const e = new LiveEngine(emptyState(), ex, { params: S, maxContracts: 50 });
      await e.onBar(top(), true);
      ex.calls = [];
      await e.onBar(top({ barTime: T0 + 14400, close: 58_000, top: { time: T0, price: 61_000, stop: 61_305 } }), true);
      expect(ex.calls).toEqual(['stop 61305 short', 'cancel s1']);
      ex.calls = [];
      await e.onBar(top({ barTime: T0 + 2 * 14400, close: 58_000, top: { time: T0, price: 62_000, stop: 62_310 } }), true);
      expect(ex.calls).toEqual([]);
    });

    it('records a short stop-out with the right sign', async () => {
      const ex = new FakeExchange();
      const e = new LiveEngine(emptyState(), ex, { params: S, maxContracts: 50 });
      await e.onBar(top(), true);
      ex.contracts = 0; ex.stops = [];
      await e.reconcile();
      expect(e.state.trades[0]).toMatchObject({ side: 'short', reason: 'Stop' });
      expect(e.state.trades[0].pnlBtc).toBeLessThan(0);
      expect(e.state.trades[0].r).toBeCloseTo(-1);
    });

    it('halts if the exchange holds the wrong side', async () => {
      const ex = new FakeExchange();
      const e = new LiveEngine(emptyState(), ex, { params: S, maxContracts: 50 });
      await e.onBar(top(), true);
      ex.contracts = -ex.contracts;
      await e.reconcile();
      expect(e.state.halted).toMatch(/check the account/);
    });

    it('flip: a top while long closes the long and opens a short', async () => {
      const ex = new FakeExchange();
      const e = new LiveEngine(emptyState(), ex, { params: { ...P, direction: 'both', flip: true }, maxContracts: 50 });
      await e.onBar(sig(), true);
      const n = ex.contracts;
      expect(n).toBeGreaterThan(0);
      ex.calls = [];
      await e.onBar(top({ barTime: T0 + 14400 }), true);
      expect(ex.calls[0]).toBe(`sell ${n} reduce`);
      expect(ex.calls).toContain('cancel s1');
      expect(ex.contracts).toBeLessThan(0);
      expect(e.state.trades[0]).toMatchObject({ side: 'long', reason: 'Flip' });
      expect(e.state.pos?.side).toBe('short');
    });

    it('without flip, a top while long is ignored', async () => {
      const ex = new FakeExchange();
      const e = new LiveEngine(emptyState(), ex, { params: { ...P, direction: 'both', flip: false }, maxContracts: 50 });
      await e.onBar(sig(), true);
      ex.calls = [];
      await e.onBar(top({ barTime: T0 + 14400 }), true);
      expect(ex.calls).toEqual([]);
      expect(e.state.pos?.side).toBe('long');
    });

    it('a short the wallet cannot afford halts (liquidation guard works for shorts)', async () => {
      const ex = new FakeExchange();
      ex.equity = 0.0033;
      const e = new LiveEngine(emptyState(), ex, { params: { ...S, slipPct: 0 }, maxContracts: 50, sizeBtc: 0.05 });
      await e.onBar(top({ top: { time: T0, price: 65_000, stop: 65_000 } }), true); // stop 8% above
      expect(ex.calls).toEqual([]);
      expect(e.state.halted).toMatch(/not enough equity/);
    });
  });

  it('flatten sells the position and cancels its stops', async () => {
    const ex = new FakeExchange();
    const e = new LiveEngine(emptyState(), ex, { params: P, maxContracts: 50 });
    await e.onBar(sig(), true);
    await e.flatten();
    expect(ex.contracts).toBe(0);
    expect(ex.stops).toHaveLength(0);
    expect(e.state.trades[0].reason).toBe('Flatten');
  });
});
