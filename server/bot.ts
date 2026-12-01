/**
 * Live bottom bot daemon: Binance COIN-M BTCUSD_PERP, 4h, backtest default settings.
 *
 *   node dist-bot/bot.mjs run            start the daemon (systemd: trading-view-bot)
 *   node dist-bot/bot.mjs flatten        ask the running daemon to close the position and halt
 *   node dist-bot/bot.mjs halt           ask it to stop opening new trades
 *   node dist-bot/bot.mjs resume         clear a halt
 *   node dist-bot/bot.mjs status         print the status JSON
 *
 * Env (Trading-View/.env, chmod 600): API_KEY_BINANCE, API_SECRET_BINANCE,
 * BOT_MODE=dry|live (default dry = paper trading on real prices), BOT_MAX_CONTRACTS (default 50),
 * BOT_PAPER_EQUITY_BTC (default: 0.01), BOT_STATE_DIR, BOT_STATUS_PORT (default 4174).
 * The status server listens on 127.0.0.1 and only answers GET /status; there are no
 * controls over HTTP. Commands go through a file in the state directory.
 */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BOT, athSeries, liveSignal, type Direction } from '../src/bot/bottomBot';
import { LiveEngine, emptyState, type Exchange, type LiveState } from '../src/bot/live';
import { COINM_SYMBOL, INTERVAL_SEC, configureBinanceBases, fetchKlines, loadDailyHistory } from '../src/data/binance';
import { BinanceCoinM, PaperExchange, type PaperBook } from './exchange';

const INTERVAL = '4h' as const;
const BAR = INTERVAL_SEC[INTERVAL];
const HISTORY_SEC = 2 * 365 * 86400; // 4h bars loaded for the EMA (converged well before the last bar)
const FRESH_SEC = 30 * 60; // only enter on a bottom confirmed at a close less than 30 min ago
// Re-entry after a stop-out is off unless BOT_REENTRY=1 (it lowered backtest returns; see README).
const params = {
  ...DEFAULT_BOT,
  reentry: process.env.BOT_REENTRY === '1',
  // Shorts at confirmed tops are off unless BOT_DIRECTION=short|both; BOT_FLIP=1 reverses on an opposite signal.
  direction: (['long', 'short', 'both'].includes(process.env.BOT_DIRECTION ?? '') ? process.env.BOT_DIRECTION : 'long') as Direction,
  flip: process.env.BOT_FLIP === '1',
  ...(process.env.BOT_REENTRY_HOURS ? { reentryWindowHours: Number(process.env.BOT_REENTRY_HOURS) } : {}),
  ...(process.env.BOT_REENTRY_CONFIRM_PCT ? { reentryConfirmPct: Number(process.env.BOT_REENTRY_CONFIRM_PCT) } : {}),
};

const mode = (process.env.BOT_MODE ?? 'dry').toLowerCase() === 'live' ? 'live' : 'dry';
const maxContracts = Math.max(1, Math.floor(Number(process.env.BOT_MAX_CONTRACTS ?? 50)));
const sizeBtc = Number(process.env.BOT_SIZE_BTC ?? 0) > 0 ? Number(process.env.BOT_SIZE_BTC) : undefined;
const stateDir =process.env.BOT_STATE_DIR ?? join(homedir(), '.local/state/trading-view-bot');
const port = Number(process.env.BOT_STATUS_PORT ?? 4174);
const STATE_FILE = join(stateDir, `state-${mode}.json`);
const CMD_FILE = join(stateDir, 'command');

configureBinanceBases('https://dapi.binance.com', 'https://api.binance.com');

interface Saved { state: LiveState; paper?: PaperBook }

function load(): Saved {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as Saved; } catch { return { state: emptyState() }; }
}
function save(s: Saved) {
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 1), { mode: 0o600 });
  renameSync(tmp, STATE_FILE);
}

async function main() {
  const cmd = process.argv[2] ?? 'run';
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (['flatten', 'halt', 'resume'].includes(cmd)) {
    writeFileSync(CMD_FILE, cmd, { mode: 0o600 });
    console.log(`Sent "${cmd}" to the daemon; it acts within 10 seconds (see: journalctl --user -u trading-view-bot -f).`);
    return;
  }
  if (cmd === 'status') {
    const r = await fetch(`http://127.0.0.1:${port}/status`).catch(() => null);
    console.log(r ? JSON.stringify(await r.json(), null, 2) : 'Daemon not running.');
    return;
  }
  if (cmd !== 'run') { console.error(`Unknown command ${cmd}`); process.exit(2); }
  await run();
}

async function run() {
  const saved = load();
  let ex: Exchange;
  let paper: PaperExchange | null = null;
  let live: BinanceCoinM | null = null;
  if (mode === 'live') {
    const key = process.env.API_KEY_BINANCE, secret = process.env.API_SECRET_BINANCE;
    if (!key || !secret) throw new Error('BOT_MODE=live needs API_KEY_BINANCE and API_SECRET_BINANCE');
    ex = live = new BinanceCoinM(key, secret);
  } else {
    saved.paper ??= { equity: Number(process.env.BOT_PAPER_EQUITY_BTC ?? 0.01), contracts: 0, entryPrice: 0, stops: [], nextId: 1 };
    ex = paper = new PaperExchange(saved.paper, params.slipPct, params.feePct);
  }
  const engine = new LiveEngine(saved.state, ex, { params, maxContracts, sizeBtc, barSec: BAR });
  const persist = () => save(saved);
  const say = (m: string) => { engine.log(m); console.log(m); };

  // One operation at a time: bar handling, reconcile and commands never interleave.
  let chain: Promise<unknown> = Promise.resolve();
  let errors = 0;
  const serial = (name: string, fn: () => Promise<void>) => {
    chain = chain.then(fn).then(() => { errors = 0; }, (e) => {
      errors++;
      say(`${name} failed: ${(e as Error).message}`);
    }).finally(persist);
    return chain;
  };

  const status = { equityBtc: NaN, price: NaN, nextBarAt: 0, startedAt: Math.floor(Date.now() / 1000) };

  const sizing = sizeBtc ? `fixed ${sizeBtc} BTC per position` : `risk ${params.riskPct}%, max ${params.maxLeverage}x`;
  say(`Starting in ${mode.toUpperCase()} mode: ${COINM_SYMBOL} ${INTERVAL}, left ${params.left}, right ${params.right}, stop ${params.slBufferPct}% under the bottom, ${sizing}, cap ${maxContracts} contracts, direction ${params.direction}${params.direction === 'both' ? `, flip ${params.flip ? 'on' : 'off'}` : ''}, re-entry ${params.reentry ? `on (${params.reentryWindowHours}h, +${params.reentryConfirmPct}%, max ${params.maxReentries})` : 'off'}`);
  if (live) {
    // Leverage setting must allow the position's notional on the wallet's margin (with headroom).
    const eq = await live.equityBtc();
    const need = sizeBtc && eq > 0 ? Math.ceil((1.3 * sizeBtc) / eq) : params.maxLeverage * 2;
    await live.preflight(Math.min(125, Math.max(10, need)), say);
  }

  async function onBarClose() {
    const expected = Math.floor(Date.now() / 1000 / BAR) * BAR - BAR; // open time of the bar that just closed
    let bars = await fetchKlines(INTERVAL, Math.floor(Date.now() / 1000) - HISTORY_SEC);
    for (let n = 0; n < 10 && bars[bars.length - 1]?.time < expected; n++) {
      await new Promise((r) => setTimeout(r, 30_000));
      bars = await fetchKlines(INTERVAL, Math.floor(Date.now() / 1000) - HISTORY_SEC);
    }
    if (bars[bars.length - 1]?.time !== expected) throw new Error(`latest closed bar missing (wanted ${new Date(expected * 1000).toISOString()})`);
    const daily = await loadDailyHistory();
    const sig = liveSignal(bars, params, athSeries(bars, daily));
    const missed = saved.state.lastBarTime ? Math.round((sig.barTime - saved.state.lastBarTime) / BAR) - 1 : 0;
    if (missed > 0) say(`${missed} bar(s) were missed while the bot was down`);
    const fresh = Date.now() / 1000 - (sig.barTime + BAR) < FRESH_SEC;
    await engine.onBar(sig, fresh);
    status.price = sig.close;
    status.equityBtc = await ex.equityBtc();
    const zones = [sig.bear && 'bear', sig.up && 'uptrend', params.direction !== 'long' && sig.down && 'downtrend'].filter(Boolean).join('+') || 'none';
    console.log(`Bar ${new Date(sig.barTime * 1000).toISOString()} close ${sig.close} zone ${zones} bottom ${sig.bottom ? sig.bottom.price : '-'} top ${sig.top ? sig.top.price : '-'}`);
  }

  async function reconcile() {
    if (paper) await paper.tick();
    await engine.reconcile();
  }

  async function command() {
    if (!existsSync(CMD_FILE)) return;
    const c = readFileSync(CMD_FILE, 'utf8').trim();
    unlinkSync(CMD_FILE);
    if (c === 'flatten') { say('Command: flatten'); await engine.flatten(); saved.state.halted = 'flattened by command'; }
    else if (c === 'halt') { saved.state.halted = 'halted by command'; say('Command: halt (no new trades)'); }
    else if (c === 'resume') { saved.state.halted = null; say('Command: resume'); }
  }

  function scheduleBar() {
    const now = Date.now() / 1000;
    const next = (Math.floor(now / BAR) + 1) * BAR + 15;
    status.nextBarAt = next;
    setTimeout(() => { serial('bar', onBarClose); scheduleBar(); }, (next - now) * 1000);
  }

  createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/status') { res.writeHead(404).end(); return; }
    const s = saved.state;
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      mode, symbol: COINM_SYMBOL, interval: INTERVAL, params, maxContracts, ...status, errors,
      halted: s.halted, pos: s.pos && { ...s.pos, stopIds: undefined }, lastSignal: s.lastSignal, lastBarTime: s.lastBarTime, rearm: s.rearm ?? null, reentry: params.reentry, direction: params.direction, flip: params.flip,
      trades: s.trades.slice(-50), log: s.log.slice(-60), updatedAt: Math.floor(Date.now() / 1000),
    }));
  }).listen(port, '127.0.0.1', () => console.log(`Status on http://127.0.0.1:${port}/status`));

  await serial('reconcile', reconcile);
  await serial('bar', onBarClose); // catch up on the latest closed bar (enters only if it just closed)
  status.equityBtc = await ex.equityBtc().catch(() => NaN);
  scheduleBar();
  setInterval(() => serial('reconcile', reconcile), 60_000);
  setInterval(() => serial('command', command), 10_000);
  const stop = () => { console.log('Shutting down; the stop order stays on Binance.'); chain.finally(() => { persist(); process.exit(0); }); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((e) => { console.error(e); process.exit(1); });
