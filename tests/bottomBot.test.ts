import { describe, expect, it } from 'vitest';
import { CONTRACT_USD, DEFAULT_BOT, athSeries, backtest, confirmedBottom, confirmedTop, type BotParams } from '../src/bot/bottomBot';
import type { Bar } from '../src/lib/types';

const H = 3600;
/** Bars from a list of lows; highs sit 1% above, open/close in between. */
function barsFromLows(lows: number[], highs?: number[]): Bar[] {
  // Prices scaled to BTC levels so whole $100 contracts can be sized.
  return lows.map((l, i) => {
    const lo = l * 1000, hi = (highs?.[i] ?? l * 1.01) * 1000;
    return { time: i * H, open: (lo + hi) / 2, high: hi, low: lo, close: (lo + hi) / 2 };
  });
}

const P: BotParams = { ...DEFAULT_BOT, left: 3, right: 2, slBufferPct: 1, funding: false, feePct: 0, riskPct: 1, maxLeverage: 100, athDrawdownPct: 0, uptrendEma: 0, slipPct: 0 };

describe('confirmedBottom', () => {
  const lows = [105, 104, 103, 100, 101, 102, 103];
  const bars = barsFromLows(lows);
  it('fires only once `right` bars have closed after the low', () => {
    expect(confirmedBottom(bars, 4, 3, 2)).toBe(-1); // only one bar after the low
    expect(confirmedBottom(bars, 5, 3, 2)).toBe(3);
  });
  it('rejects a low that is undercut afterwards', () => {
    const b2 = barsFromLows([105, 104, 103, 100, 99, 102, 103]);
    expect(confirmedBottom(b2, 5, 3, 2)).toBe(-1);
  });
});

describe('backtest', () => {
  it('enters at the next open after confirmation with the stop under the bottom', () => {
    const lows = [105, 104, 103, 100, 101, 102, 103, 104, 105, 106];
    const bars = barsFromLows(lows);
    const r = backtest(bars, P);
    const t = r.trades[0];
    expect(t.entryTime).toBe(bars[6].time); // bottom at 3, confirmed at close of 5
    expect(t.entryPrice).toBe(bars[6].open);
    expect(t.initialStop).toBeCloseTo(100_000 * 0.99);
    expect(t.bottomPrice).toBe(100_000);
  });

  it('loses about riskPct when stopped out (inverse contract maths)', () => {
    const lows = [105, 104, 103, 100, 101, 102, 103, 95, 95, 95];
    const highs = lows.map((l, i) => (i === 7 ? 104 : l * 1.01)); // opens above the stop, then falls through it
    const r = backtest(barsFromLows(lows, highs), P);
    const t = r.trades[0];
    expect(t.reason).toBe('Stop');
    expect(t.exitPrice).toBeCloseTo(99_000);
    // Whole contracts round the size down, so the loss is at most 1%.
    expect(t.pnlBtc).toBeLessThan(0);
    expect(-t.pnlBtc).toBeLessThanOrEqual(0.01 + 1e-12);
    expect(t.pnlBtc).toBeCloseTo(t.contracts * CONTRACT_USD * (1 / t.entryPrice - 1 / t.exitPrice));
  });

  it('slippage worsens both the entry and the stop exit', () => {
    const lows = [105, 104, 103, 100, 101, 102, 103, 95, 95, 95];
    const highs = lows.map((l, i) => (i === 7 ? 104 : l * 1.01));
    const bars = barsFromLows(lows, highs);
    const t = backtest(bars, { ...P, slipPct: 0.1 }).trades[0];
    expect(t.entryPrice).toBeCloseTo(bars[6].open * 1.001);
    expect(t.exitPrice).toBeCloseTo(99_000 * 0.999);
  });

  it('fills at the open when a bar gaps through the stop', () => {
    const lows = [105, 104, 103, 100, 101, 102, 103, 95, 95, 95];
    const bars = barsFromLows(lows);
    const t = backtest(bars, P).trades[0];
    expect(t.exitPrice).toBe(bars[7].open);
  });

  it('has no take profit: a big rally does not close the trade', () => {
    const lows = [105, 104, 103, 100, 101, 102, 103, 104, 110, 120, 140, 160];
    const t = backtest(barsFromLows(lows), P).trades[0];
    expect(t.reason).toBe('Open');
    expect(t.r).toBeGreaterThan(5);
  });

  it('never uses a bar it has not seen: truncating the data does not change earlier trades', () => {
    const lows = Array.from({ length: 300 }, (_, i) => 100 + 10 * Math.sin(i / 7) + 3 * Math.sin(i / 2.3));
    const full = backtest(barsFromLows(lows), P);
    const part = backtest(barsFromLows(lows.slice(0, 200)), P);
    const done = part.trades.filter((t) => t.reason !== 'Open');
    expect(done.length).toBeGreaterThan(2);
    expect(full.trades.slice(0, done.length)).toEqual(done);
  });
});

describe('stop management', () => {
  it('raises the stop under a new higher low', () => {
    // bottom 100 → rally → higher low 104 (confirmed) → keeps going
    const lows = [105, 104, 103, 100, 101, 102, 106, 108, 109, 104, 106, 107, 108, 110, 111, 112];
    const r = backtest(barsFromLows(lows), P);
    const i = 12; // after the higher low at index 9 is confirmed (close of 11)
    expect(r.stops[i].value).toBeCloseTo(104_000 * 0.99);
  });

  it('re-enters when price closes back above the level that stopped it out', () => {
    // bottom 100, stop 99k; a wick to 97 stops it out, next bars close back above 99k
    const lows = [105, 104, 103, 100, 101, 102, 103, 97, 100, 101, 102, 103];
    const highs = lows.map((l, i) => (i === 7 ? 104 : l * 1.01));
    const on = backtest(barsFromLows(lows, highs), { ...P, reentry: true });
    expect(on.trades[0].reason).toBe('Stop');
    const re = on.trades[1];
    expect(re.reentry).toBe(true);
    expect(re.initialStop).toBeCloseTo(97_000 * 0.99); // under the shakeout low
    expect(re.entryTime).toBe(8 * H * 1); // the stop-out bar closed back above 99k → fill at the next open
    // Without the rule it waits for the shakeout low to confirm as a normal bottom (2 bars later).
    const off = backtest(barsFromLows(lows, highs), { ...P, reentry: false });
    expect(off.trades[1].reentry).toBe(false);
    expect(off.trades[1].entryTime).toBe(10 * H);
  });

  // Stop-out at bar 7 (stop 99k), lower lows to 96.7k, then bar 11 closes at ~100k.
  const slide = [105, 104, 103, 100, 101, 102, 103, 97, 96.9, 96.8, 96.7, 99.5, 100, 101, 102, 103];
  it('re-enters only within the window after the stop-out', () => {
    const inWin = backtest(barsFromLows(slide), { ...P, reentry: true, reentryWindowHours: 24 });
    expect(inWin.trades[1].reentry).toBe(true);
    expect(inWin.trades[1].entryTime).toBe(12 * H);
    expect(inWin.trades[1].initialStop).toBeCloseTo(96_700 * 0.99);
    const late = backtest(barsFromLows(slide), { ...P, reentry: true, reentryWindowHours: 3 });
    expect(late.trades[1].reentry).toBe(false); // waited for the 96.7k low to confirm as a bottom instead
  });

  it('needs a close clearly above the old stop', () => {
    const strict = backtest(barsFromLows(slide), { ...P, reentry: true, reentryConfirmPct: 2 }); // needs 100.98k
    expect(strict.trades[1].reentry).toBe(false);
  });

  it('stops re-entering after maxReentries', () => {
    const none = backtest(barsFromLows(slide), { ...P, reentry: true, maxReentries: 0 });
    expect(none.trades.some((t) => t.reentry)).toBe(false);
  });
});

describe('bear-market filter', () => {
  const lows = [105, 104, 103, 100, 101, 102, 103, 104, 105, 106];
  it('ATH only uses history from days that have ended', () => {
    const bars = barsFromLows(lows); // hourly, starting at t=0
    const hist = [{ time: -86400, open: 1, high: 300_000, low: 1, close: 1 }, { time: 0, open: 1, high: 900_000, low: 1, close: 1 }];
    const ath = athSeries(bars, hist);
    expect(ath[0]).toBe(300_000); // today's daily bar (high 900k) isn't finished yet
  });
  it('blocks entries above the zone and allows them inside it', () => {
    const bars = barsFromLows(lows);
    const high = athSeries(bars, [{ time: -86400, open: 1, high: 150_000, low: 1, close: 1 }]); // ~32% down
    expect(backtest(bars, { ...P, athDrawdownPct: 50 }, [], 1, high).trades.length).toBe(0);
    const higher = athSeries(bars, [{ time: -86400, open: 1, high: 250_000, low: 1, close: 1 }]); // ~59% down
    expect(backtest(bars, { ...P, athDrawdownPct: 50 }, [], 1, higher).trades.length).toBe(1);
  });

  it('the uptrend zone also allows entries above a rising EMA', () => {
    // steady climb with one dip: the bottom forms above a rising EMA, far from any bear market
    const up = [90, 92, 94, 96, 98, 100, 102, 104, 106, 108, 107, 106, 105, 103, 106, 108, 110, 112, 114];
    const bars = barsFromLows(up);
    const high = athSeries(bars, [{ time: -86400, open: 1, high: 120_000, low: 1, close: 1 }]); // only ~10% down
    expect(backtest(bars, { ...P, athDrawdownPct: 50 }, [], 1, high).trades.length).toBe(0);
    const r = backtest(bars, { ...P, athDrawdownPct: 50, uptrendEma: 5 }, [], 1, high);
    expect(r.trades.length).toBe(1);
    expect(r.uptrend.length).toBeGreaterThan(0);
    // a falling market under the same EMA stays blocked
    const down = barsFromLows([120, 118, 116, 114, 112, 110, 108, 106, 104, 102, 103, 104, 103, 101, 99, 97]);
    const downAth = athSeries(down, [{ time: -86400, open: 1, high: 130_000, low: 1, close: 1 }]);
    expect(backtest(down, { ...P, athDrawdownPct: 0, uptrendEma: 0 }, [], 1, downAth).trades.length).toBe(1); // a bottom exists
    expect(backtest(down, { ...P, athDrawdownPct: 50, uptrendEma: 5 }, [], 1, downAth).trades.length).toBe(0);
  });
});

describe('shorts', () => {
  /** Bars from a list of highs; lows sit 1% below. */
  const barsFromHighs = (highs: number[]): Bar[] => highs.map((h, i) => {
    const hi = h * 1000, lo = h * 990;
    return { time: i * H, open: (lo + hi) / 2, high: hi, low: lo, close: (lo + hi) / 2 };
  });
  const S: BotParams = { ...P, direction: 'short', downtrendEma: 0, shortNearAthPct: 0 };

  it('confirmedTop mirrors confirmedBottom', () => {
    const bars = barsFromHighs([95, 96, 97, 100, 99, 98, 97]);
    expect(confirmedTop(bars, 4, 3, 2)).toBe(-1);
    expect(confirmedTop(bars, 5, 3, 2)).toBe(3);
    expect(confirmedTop(barsFromHighs([95, 96, 97, 100, 101, 98, 97]), 5, 3, 2)).toBe(-1);
  });

  it('sells at the next open after a confirmed top with the stop above it, and profits on the way down', () => {
    const bars = barsFromHighs([95, 96, 97, 100, 99, 98, 97, 96, 95, 94]);
    const r = backtest(bars, S);
    const t = r.trades[0];
    expect(t.side).toBe('short');
    expect(t.entryTime).toBe(bars[6].time);
    expect(t.initialStop).toBeCloseTo(100_000 * 1.01);
    expect(t.pnlBtc).toBeGreaterThan(0);
  });

  it('a short is stopped out when the high reaches the stop', () => {
    const bars = barsFromHighs([95, 96, 97, 100, 99, 98, 97, 103, 104]);
    const t = backtest(bars, S).trades[0];
    expect(t.reason).toBe('Stop');
    expect(t.r).toBeLessThan(-0.9);
  });

  it('receives positive funding while short', () => {
    const bars = barsFromHighs([95, 96, 97, 100, 99, 98, 97, 96, 95, 94]);
    const funding = [{ time: 8 * H, rate: 0.001, markPrice: 96_000 }];
    const t = backtest(bars, { ...S, funding: true }, funding).trades[0];
    expect(t.fundingBtc).toBeGreaterThan(0);
  });

  it('flip: a confirmed top while long closes the long and goes short', () => {
    // bottom at 3 → long; rally; top at 9 confirmed at 11 → flip short at 12
    const highs = [105, 104, 103, 100, 102, 104, 106, 108, 110, 112, 109, 108, 107, 106, 105];
    const bars = barsFromHighs(highs);
    const both: BotParams = { ...P, direction: 'both', flip: true, downtrendEma: 0, shortNearAthPct: 0 };
    const r = backtest(bars, both);
    expect(r.trades[0]).toMatchObject({ side: 'long', reason: 'Flip' });
    expect(r.trades[1].side).toBe('short');
    expect(r.trades[1].entryTime).toBe(bars[12].time);
    const noFlip = backtest(bars, { ...both, flip: false });
    expect(noFlip.trades.every((t) => t.side === 'long')).toBe(true);
  });
});
