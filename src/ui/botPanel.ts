import { DEFAULT_BOT, type BacktestResult, type BotParams, type Direction, type Trade } from '../bot/bottomBot';
import type { BotInterval } from '../data/binance';
import { C } from './theme';
import type { ChartSpec, SeriesSpec } from './chartView';
import type { Bar } from '../lib/types';
import { fmtDate } from '../lib/time';

export interface BotSettings extends BotParams { interval: BotInterval; years: number; /** Defaults version the settings started from. */ v?: number }

export const BOT_DEFAULTS_VERSION = 4;

/** Longest lookback: back to Aug 2017 (spot BTCUSDT before the contract launched in Aug 2020). */
export const ALL_YEARS = 9.3;
// From 2017, so the backtest covers four bear markets (2018, 2022, 2026 and the 2021 dip).
export const DEFAULT_BOT_SETTINGS: BotSettings = { ...DEFAULT_BOT, interval: '4h', years: ALL_YEARS, v: BOT_DEFAULTS_VERSION };

const YEARS: Record<BotInterval, number[]> = { '1h': [0.5, 1, 2, 3], '4h': [1, 2, 3, 5, 6, ALL_YEARS], '1d': [2, 3, 5, 6, ALL_YEARS] };
const yearLabel = (y: number) => (y === ALL_YEARS ? 'Since 2017' : y < 1 ? `${y * 12} months` : `${y} year${y > 1 ? 's' : ''}`);

type NumKey = 'left' | 'right' | 'slBufferPct' | 'uptrendEma' | 'riskPct' | 'maxLeverage' | 'feePct' | 'slipPct' | 'athDrawdownPct' | 'reentryWindowHours' | 'reentryConfirmPct' | 'maxReentries' | 'downtrendEma' | 'shortNearAthPct';
const NUMS: { key: NumKey; label: string; min: number; max: number; step: number; title: string }[] = [
  { key: 'left', label: 'Bottom: bars left', min: 1, max: 100, step: 1, title: 'The bottom must be lower than this many bars before it' },
  { key: 'right', label: 'Bottom: bars right', min: 1, max: 50, step: 1, title: 'This many bars must close without a lower low. This is also how late the entry is.' },
  { key: 'slBufferPct', label: 'Stop below bottom %', min: 0, max: 20, step: 0.1, title: 'Stop-loss distance under the bottom\'s low' },
  { key: 'riskPct', label: 'Risk per trade %', min: 0.1, max: 20, step: 0.1, title: 'Equity lost if the initial stop is hit' },
  { key: 'maxLeverage', label: 'Max leverage', min: 1, max: 125, step: 1, title: 'Caps position size when the stop is very close' },
  { key: 'feePct', label: 'Fee per side %', min: 0, max: 1, step: 0.01, title: 'Binance COIN-M taker fee is 0.05% (VIP 0)' },
  { key: 'slipPct', label: 'Slippage per fill %', min: 0, max: 2, step: 0.01, title: 'Entries fill this much above the open, stop exits this much below the stop' },
  { key: 'athDrawdownPct', label: 'Active below ATH by %', min: 0, max: 95, step: 5, title: 'Bear-market zone: open trades while price is at least this far under its all-time high. 0 = off.' },
  { key: 'downtrendEma', label: 'Short: below falling EMA (bars)', min: 0, max: 2000, step: 10, title: 'Short zone: open shorts while price closes below a falling EMA of this many bars. 0 = off.' },
  { key: 'shortNearAthPct', label: 'Short: within % of ATH', min: 0, max: 50, step: 1, title: 'Short zone: also open shorts while price is within this % of its all-time high. 0 = off. With both short zones off, shorts are always allowed. (Lost money in every period tested.)' },
  { key: 'reentryWindowHours', label: 'Re-entry window (h)', min: 0, max: 720, step: 1, title: 'Re-enter only on a close within this many hours of the stop-out. 0 = no limit.' },
  { key: 'reentryConfirmPct', label: 'Re-entry close above stop %', min: 0, max: 10, step: 0.1, title: 'The close must be at least this far above the old stop level (a wick back is not enough)' },
  { key: 'maxReentries', label: 'Max re-entries per trade', min: 0, max: 10, step: 1, title: 'After this many re-entries, wait for a fresh bottom' },
  { key: 'uptrendEma', label: 'Also active above EMA (bars)', min: 0, max: 2000, step: 10, title: 'Uptrend zone: also open trades while price closes above a rising EMA of this many bars (200 on 4h ≈ 33 days). 0 = off. With both zones off the bot is always active.' },
];

/** The chart library ignores the alpha byte of #rrggbbaa colours. */
const rgba = (hex: string, a: number) => `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${a})`;
const f2 = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');
const pct = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}%` : '–');
const cls = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '');
const fmtPrice = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 1 });
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** GET /api/bot/status from server/bot.ts. */
interface LiveStatus {
  mode: 'live' | 'dry'; symbol: string; interval: string; equityBtc: number; nextBarAt: number; errors: number;
  halted: string | null; lastBarTime: number;
  pos: { side?: 'long' | 'short'; contracts: number; entryPrice: number; stop: number; reentries?: number } | null;
  direction?: string; flip?: boolean;
  reentry?: boolean;
  rearm?: { level: number; until: number } | null;
  lastSignal: { bear: boolean; up: boolean; bottom: { price: number } | null } | null;
  trades: { side?: string; entryTime: number; entryPrice: number; exitPrice: number; reason: string; pnlBtc: number; r: number }[];
  log: { time: number; msg: string }[];
}
const fmtWhen =(t: number, iv: BotInterval) => (iv === '1d' ? fmtDate(t) : `${fmtDate(t)} ${new Date(t * 1000).toISOString().slice(11, 16)}`);

export class BotPanel {
  private st!: BotSettings;
  onFocusTrade: (t: Trade) => void = () => {};

  constructor(private el: HTMLElement, private onChange: (s: BotSettings) => void) {}

  mount(st: BotSettings) {
    this.st = { ...st };
    const years = YEARS[st.interval].map((y) => `<option value="${y}"${y === st.years ? ' selected' : ''}>${yearLabel(y)}</option>`).join('');
    this.el.innerHTML = `
      <h3>Bottom bot · backtest</h3>
      <p class="sub">Binance COIN-M BTCUSD_PERP (spot BTCUSDT before Aug 2020), long only. Buys when a bottom is confirmed; stop a bit under that bottom, trailed up to each higher low. No take profit. Active while price is deep under its all-time high, or in an uptrend.</p>
      <div class="bp-live" id="b-live"><b>Live bot</b> <span class="muted">checking…</span></div>
      <div class="bp-grid">
        <label>Timeframe<select id="b-interval">${(['1h', '4h', '1d'] as BotInterval[]).map((i) => `<option${i === st.interval ? ' selected' : ''}>${i}</option>`).join('')}</select></label>
        <label>History<select id="b-years">${years}</select></label>
        <label title="Long at confirmed bottoms, short at confirmed tops (mirror rules), or both with one position at a time">Direction<select id="b-direction">${(['long', 'short', 'both'] as Direction[]).map((d) => `<option${d === st.direction ? ' selected' : ''}>${d}</option>`).join('')}</select></label>
        ${NUMS.map((n) => `<label title="${n.title}">${n.label}<input id="b-${n.key}" type="number" min="${n.min}" max="${n.max}" step="${n.step}" value="${st[n.key]}" inputmode="decimal"/></label>`).join('')}
      </div>
      <label class="mp-check" title="After a stop-out, buy again when a bar closes back above the stop level (within the window, by the set %); new stop under the shakeout low"><input id="b-reentry" type="checkbox"${st.reentry ? ' checked' : ''}/> Re-enter if price reclaims the stop</label>
      <label class="mp-check" title="With direction 'both': a confirmed top while long closes it and goes short (and vice versa), instead of being ignored"><input id="b-flip" type="checkbox"${st.flip ? ' checked' : ''}/> Flip on an opposite signal</label>
      <label class="mp-check" title="Uses Binance's actual 8-hourly funding rates"><input id="b-funding" type="checkbox"${st.funding ? ' checked' : ''}/> Include funding payments</label>
      <div class="bp-key">
        <span><i style="background:${C.draw}"></i>bottom taken</span><span><i style="background:${C.muted}"></i>bottom skipped</span>
        <span><b style="color:${C.s1}">▲</b> long</span><span><b style="color:${C.s2}">▼</b> short</span><span><b style="color:${C.s7}">▲</b> re-entry</span>
        <span><b style="color:${C.up}">▼</b>/<b style="color:${C.down}">▼</b> exit, R</span>
        <span><em style="border-color:${C.down}"></em>stop</span><span><i class="sq" style="background:${C.s4}55"></i>bear zone (ATH line)</span><span><i class="sq" style="background:${C.s3}55"></i>uptrend zone (EMA)</span><span><i class="sq" style="background:${C.down}55"></i>short zone</span>
      </div>
      <button id="b-reset" class="mp-btn secondary">Reset to defaults</button>
      <dl class="stats" id="b-stats"><dt>Loading…</dt><dd></dd></dl>
      <div class="bp-trades-head"><b>Trades</b><span class="muted" id="b-count"></span></div>
      <div class="bp-trades" id="b-trades"></div>
      <p class="note"><b>Rules.</b> A bottom is a bar whose low is below the previous <i>left</i> bars and is not undercut by the next <i>right</i> bars.
        The order fills at the next bar's open. New trades (and re-entries) only open inside a zone: the close is at least the set % below the all-time high
        (Binance daily: spot BTCUSDT since 2017 plus the contract, only up to that bar), or the close is above a rising EMA (uptrend). Open trades are still managed normally. No take profit: the trade closes only at the stop, which each new higher bottom raises to just under it.
        After a stop-out, a close back above the stop level re-opens the long, with the stop under the lowest low since the stop-out. Size = risk % ÷ distance to stop, in whole $100 contracts.
        A bar that opens through the stop fills at the open, and every fill pays the set slippage. Equity and PnL are in BTC (COIN-M is BTC-margined); liquidation is not modelled.
        Before the contract launched (Aug 2020) the backtest runs on spot BTCUSDT prices with no funding.
        Past results don't predict future ones.</p>`;

    const $ = <T extends HTMLElement>(id: string) => this.el.querySelector<T>(`#${id}`)!;
    const emit = () => this.onChange({ ...this.st });
    for (const n of NUMS) {
      $<HTMLInputElement>(`b-${n.key}`).addEventListener('change', (e) => {
        const inp = e.target as HTMLInputElement;
        let v = Number(inp.value);
        if (!Number.isFinite(v)) v = DEFAULT_BOT[n.key];
        v = Math.min(n.max, Math.max(n.min, v));
        if (n.step === 1 || n.key === 'uptrendEma' || n.key === 'downtrendEma') v = Math.round(v);
        inp.value = String(v);
        this.st[n.key] = v;
        emit();
      });
    }
    $('b-reentry').addEventListener('change', (e) => { this.st.reentry = (e.target as HTMLInputElement).checked; emit(); });
    $('b-flip').addEventListener('change', (e) => { this.st.flip = (e.target as HTMLInputElement).checked; emit(); });
    $('b-direction').addEventListener('change', (e) => { this.st.direction = (e.target as HTMLSelectElement).value as Direction; emit(); });
    $('b-funding').addEventListener('change', (e) => { this.st.funding = (e.target as HTMLInputElement).checked; emit(); });
    $('b-interval').addEventListener('change', (e) => {
      const iv = (e.target as HTMLSelectElement).value as BotInterval;
      const ys = YEARS[iv];
      this.st.interval = iv;
      if (!ys.includes(this.st.years)) this.st.years = ys.reduce((a, b) => (Math.abs(b - this.st.years) < Math.abs(a - this.st.years) ? b : a));
      this.mount(this.st);
      emit();
    });
    $('b-years').addEventListener('change', (e) => { this.st.years = +(e.target as HTMLSelectElement).value; emit(); });
    $('b-reset').addEventListener('click', () => { this.mount({ ...DEFAULT_BOT_SETTINGS }); emit(); });
    this.renderLive();
    this.liveTimer ??= setInterval(() => { if (this.el.offsetParent) this.pollLive(); }, 30_000);
    this.pollLive();
  }

  private liveTimer: ReturnType<typeof setInterval> | undefined;
  private live: LiveStatus | null | undefined;

  private async pollLive() {
    try {
      const r = await fetch('api/bot/status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      this.live = r.ok ? ((await r.json()) as LiveStatus) : null;
    } catch {
      this.live = null;
    }
    this.renderLive();
  }

  private renderLive() {
    const el = this.el.querySelector<HTMLElement>('#b-live');
    if (!el || this.live === undefined) return;
    const s = this.live;
    if (!s) { el.innerHTML = '<b>Live bot</b> <span class="muted">not running</span>'; return; }
    const t = (sec: number) => (sec ? `${fmtDate(sec)} ${new Date(sec * 1000).toISOString().slice(11, 16)} UTC` : '–');
    const badge = s.mode === 'live' ? '<span class="bp-badge live">LIVE</span>' : '<span class="bp-badge">PAPER</span>';
    const state = s.halted ? `<span class="down">Halted: ${esc(s.halted)}</span>`
      : s.pos ? `<span class="${s.pos.side === 'short' ? 'down' : 'up'}">${s.pos.side === 'short' ? 'Short' : 'Long'} ${s.pos.contracts} contracts @ ${fmtPrice(s.pos.entryPrice)}</span>`
      : `Flat, waiting for a ${s.direction === 'short' ? 'top' : s.direction === 'both' ? 'bottom or top' : 'bottom'}`;
    const sig = s.lastSignal;
    const zone = sig ? (sig.bear ? 'bear zone' : sig.up ? 'uptrend zone' : 'outside zones') : '–';
    const trades = s.trades.slice().reverse().slice(0, 8).map((x) =>
      `<li>${x.side === 'short' ? 'S ' : ''}${t(x.entryTime)} ${fmtPrice(x.entryPrice)} → ${fmtPrice(x.exitPrice)} · ${x.reason} · <span class="${cls(x.pnlBtc)}">${f2(x.r)}R</span></li>`).join('');
    const log = s.log.slice().reverse().slice(0, 12).map((l) => `<li><span class="muted">${t(l.time)}</span> ${esc(l.msg)}</li>`).join('');
    el.innerHTML = `
      <div class="bp-live-head"><b>Live bot</b> ${badge}<span class="muted">${s.symbol} ${s.interval} · ${s.direction ?? 'long'}${s.direction === 'both' && s.flip ? ' + flip' : ''}</span></div>
      <dl class="stats">
        <dt>Status</dt><dd>${state}</dd>
        ${s.pos ? `<dt>Stop</dt><dd>${fmtPrice(s.pos.stop)}${s.pos.reentries ? ' · re-entry' : ''}</dd>` : ''}
        <dt>Re-entry</dt><dd>${!s.reentry ? 'off' : s.rearm ? `armed: close above ${fmtPrice(s.rearm.level)} by ${t(s.rearm.until)}` : 'on'}</dd>
        <dt>Equity</dt><dd>${f2(s.equityBtc, 6)} BTC</dd>
        <dt>Last bar</dt><dd>${t(s.lastBarTime)} · ${zone}${sig?.bottom ? ` · bottom ${fmtPrice(sig.bottom.price)}` : ''}</dd>
        <dt>Next check</dt><dd>${t(s.nextBarAt)}</dd>
        ${s.errors ? `<dt>Errors in a row</dt><dd class="down">${s.errors}</dd>` : ''}
      </dl>
      ${trades ? `<details><summary>Live trades (${s.trades.length})</summary><ul class="bp-live-list">${trades}</ul></details>` : ''}
      <details><summary>Activity log</summary><ul class="bp-live-list">${log}</ul></details>`;
  }

  setStatus(msg: string) {
    this.el.querySelector('#b-stats')!.innerHTML = `<dt>${msg}</dt><dd></dd>`;
    this.el.querySelector('#b-trades')!.innerHTML = '';
    this.el.querySelector('#b-count')!.textContent = '';
  }

  update(r: BacktestResult, bars: Bar[], spotUntil: number | null = null) {
    const s = r.stats;
    const span = bars.length ? `${fmtDate(bars[0].time)} → ${fmtDate(bars[bars.length - 1].time)}` : '';
    this.el.querySelector('#b-stats')!.innerHTML = `
      <dt>Period</dt><dd>${span}</dd>
      ${spotUntil ? `<dt title="The contract launched in Aug 2020">Spot prices until</dt><dd>${fmtDate(spotUntil)}</dd>` : ''}
      <dt>Equity (BTC)</dt><dd>${f2(s.startEquity, 2)} → ${f2(s.endEquity, 4)}</dd>
      <dt>Return in BTC</dt><dd class="${cls(s.returnPct)}">${pct(s.returnPct)}</dd>
      <dt title="Equity valued in USD at the first and last close">Return in USD</dt><dd class="${cls(s.usdReturnPct)}">${pct(s.usdReturnPct)}</dd>
      <dt title="Just holding the starting BTC">Hold BTC, USD</dt><dd class="${cls(s.holdUsdReturnPct)}">${pct(s.holdUsdReturnPct)}</dd>
      <dt>Closed trades</dt><dd>${s.trades}</dd>
      <dt>Win rate</dt><dd>${Number.isFinite(s.winRate) ? `${s.winRate.toFixed(0)}%` : '–'}</dd>
      <dt title="Gross wins ÷ gross losses. Above 1 = profitable.">Profit factor</dt><dd class="${cls(s.profitFactor - 1)}">${s.profitFactor === Infinity ? '∞' : f2(s.profitFactor)}</dd>
      <dt title="Average result in multiples of the risk taken">Avg trade</dt><dd class="${cls(s.avgR)}">${f2(s.avgR)} R</dd>
      <dt>Max drawdown</dt><dd>${f2(s.maxDrawdownPct, 1)}%</dd>
      <dt>Fees</dt><dd>${f2(s.feesBtc, 4)} BTC</dd>
      <dt title="Negative = paid">Funding</dt><dd>${f2(s.fundingBtc, 4)} BTC</dd>
      <dt>Time in market</dt><dd>${f2(s.exposurePct, 0)}%</dd>`;
    this.el.querySelector('#b-count')!.textContent = `${r.trades.length} · newest first · tap to view`;
    const rows = r.trades.slice().reverse().map((t, i) => {
      const idx = r.trades.length - 1 - i;
      return `<button class="bp-trade" data-i="${idx}">
        <span>${fmtWhen(t.entryTime, this.st.interval)}<small>${fmtPrice(t.entryPrice)} → ${fmtPrice(t.exitPrice)}</small></span>
        <span class="muted">${t.side === 'short' ? 'Short · ' : ''}${t.reentry ? 'Re-entry · ' : ''}${t.reason}</span>
        <span class="${cls(t.pnlBtc)}">${t.r >= 0 ? '+' : ''}${f2(t.r)}R<small>${t.pnlBtc >= 0 ? '+' : ''}${t.pnlBtc.toFixed(4)}</small></span></button>`;
    });
    const list = this.el.querySelector<HTMLElement>('#b-trades')!;
    list.innerHTML = rows.join('') || '<p class="note">No trades with these settings.</p>';
    list.onclick = (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('.bp-trade');
      if (b) this.onFocusTrade(r.trades[+b.dataset.i!]);
    };
  }
}

const ws = (p: { time: number; value: number }) => (Number.isFinite(p.value) ? p : { time: p.time });

export function buildBotSpec(bars: Bar[], r: BacktestResult, st: BotSettings, scale: ChartSpec['scaleMode'], spotUntil: number | null = null): ChartSpec {
  type M = NonNullable<SeriesSpec['markers']>[number];
  const markers: M[] = [];
  for (const b of r.bottoms) if (!b.taken) markers.push({ time: b.time, text: '', position: 'belowBar', color: C.muted, shape: 'circle' });
  for (const t of r.tops) if (!t.taken) markers.push({ time: t.time, text: '', position: 'aboveBar', color: C.muted, shape: 'circle' });
  for (const t of r.trades) {
    // Text only on exits; the panel's legend explains the shapes.
    const short = t.side === 'short';
    if (!t.reentry) markers.push({ time: t.bottomTime, text: '', position: short ? 'aboveBar' : 'belowBar', color: C.draw, shape: 'circle' });
    markers.push({ time: t.entryTime, text: '', position: short ? 'aboveBar' : 'belowBar', color: short ? C.s2 : t.reentry ? C.s7 : C.s1, shape: short ? 'arrowDown' : 'arrowUp' });
    if (t.reason !== 'Open') {
      markers.push({
        time: t.exitTime, text: `${t.r >= 0 ? '+' : ''}${t.r.toFixed(1)}R`, position: short ? 'belowBar' : 'aboveBar',
        color: t.pnlBtc >= 0 ? C.up : C.down, shape: short ? 'arrowUp' : 'arrowDown',
      });
    }
  }
  if (spotUntil) markers.push({ time: spotUntil, text: 'Perp from here (spot before)', position: 'aboveBar', color: C.muted, shape: 'square' });
  markers.sort((a, b) => a.time - b.time);

  // Shade the runs of bars where the bot may open trades. The bear zone wins where both apply.
  const bear = rgba(C.s4, 0.14), up = rgba(C.s3, 0.1), dn = rgba(C.down, 0.1);
  const bands: NonNullable<ChartSpec['bands']> = [];
  r.active.forEach((a, i) => {
    const color = a.bear ? bear : a.up ? up : a.down || a.nearAth ? dn : '';
    const to = r.active[i + 1]?.time ?? a.time + (a.time - (r.active[i - 1]?.time ?? a.time));
    const last = bands[bands.length - 1];
    if (!color) return;
    if (last && last.color === color && last.to === a.time) last.to = to;
    else bands.push({ from: a.time, to, color });
  });
  const series: SeriesSpec[] = [
    { id: 'main', kind: 'candle', title: `${spotUntil ? 'BTCUSDT → ' : ''}BTCUSD_PERP ${st.interval}`, data: bars, main: true, precision: 1, markers },
    { id: 'stop', kind: 'line', title: 'Stop', data: r.stops.map(ws), color: C.down, lineWidth: 1, dashed: true, steps: true, precision: 1, lastValueVisible: false },
    ...(r.zone.length ? [{ id: 'zone', kind: 'line' as const, title: `Active below (ATH −${st.athDrawdownPct}%)`, data: r.zone, color: C.s4, lineWidth: 1 as const, dashed: true, steps: true, precision: 0, lastValueVisible: false }] : []),
    ...(r.downtrend.length ? [{ id: 'downtrend', kind: 'line' as const, title: `Downtrend EMA ${st.downtrendEma}`, data: r.downtrend, color: C.down, lineWidth: 1 as const, precision: 0, lastValueVisible: false }] : []),
    ...(r.uptrend.length ? [{ id: 'uptrend', kind: 'line' as const, title: `Uptrend EMA ${st.uptrendEma}`, data: r.uptrend, color: C.s3, lineWidth: 1 as const, precision: 0, lastValueVisible: false }] : []),
    { id: 'equity', kind: 'line', title: 'Equity (BTC)', data: r.equity, color: C.s7, lineWidth: 2, pane: 1, precision: 4 },
  ];
  return {
    key: `BOTTOMBOT|${st.interval}|${st.years}`,
    series,
    scaleMode: scale,
    defaultYears: st.interval === '1h' ? 1 / 12 : st.interval === '4h' ? 0.25 : 1,
    paneStretch: { 1: 0.3 },
    bands,
    horzLines: [{ pane: 1, value: r.stats.startEquity }],
  };
}
