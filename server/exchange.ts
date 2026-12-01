import { createHmac } from 'node:crypto';
import { COINM_SYMBOL } from '../src/data/binance';
import { CONTRACT_USD, sidePnl, type Side } from '../src/bot/bottomBot';
import { type Exchange, type OrderSide } from '../src/bot/live';

export const COINM_BASE = 'https://dapi.binance.com';
const TIMEOUT_MS = 15_000;

async function http(method: string, url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const b = body as { code?: number; msg?: string };
    throw new Error(`Binance ${res.status}${b?.code !== undefined ? ` ${b.code}` : ''} ${b?.msg ?? String(text).slice(0, 200)} [${method} ${new URL(url).pathname}]`);
  }
  return body;
}

export async function publicLastPrice(base = COINM_BASE): Promise<number> {
  const r = (await http('GET', `${base}/dapi/v1/ticker/price?symbol=${COINM_SYMBOL}`)) as { price: string }[] | { price: string };
  const p = Number(Array.isArray(r) ? r[0]?.price : r.price);
  if (!(p > 0)) throw new Error('No price in ticker response');
  return p;
}

/** Signed REST client for Binance COIN-M futures (one-way position mode). */
export class BinanceCoinM implements Exchange {
  private offsetMs = 0;
  private offsetAt = 0;

  constructor(private key: string, private secret: string, private base = COINM_BASE) {}

  private async syncTime() {
    if (Date.now() - this.offsetAt < 3600_000) return;
    const r = (await http('GET', `${this.base}/dapi/v1/time`)) as { serverTime: number };
    this.offsetMs = r.serverTime - Date.now();
    this.offsetAt = Date.now();
  }

  private async signed(method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, string | number | boolean> = {}) {
    await this.syncTime();
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) q.set(k, String(v));
    q.set('recvWindow', '5000');
    q.set('timestamp', String(Date.now() + this.offsetMs - 500));
    const qs = q.toString();
    const sig = createHmac('sha256', this.secret).update(qs).digest('hex');
    return http(method, `${this.base}${path}?${qs}&signature=${sig}`, { 'X-MBX-APIKEY': this.key });
  }

  async equityBtc() {
    const r = (await this.signed('GET', '/dapi/v1/balance')) as { asset: string; balance: string }[];
    const btc = r.find((b) => b.asset === 'BTC');
    return btc ? Number(btc.balance) : 0;
  }

  private async positionRow() {
    const r = (await this.signed('GET', '/dapi/v1/account')) as {
      positions: { symbol: string; positionAmt: string; entryPrice: string; positionSide: string; leverage: string; isolated: boolean }[];
    };
    return r.positions.find((p) => p.symbol === COINM_SYMBOL && (p.positionSide === 'BOTH' || !p.positionSide));
  }

  async position() {
    const p = await this.positionRow();
    return { contracts: p ? Number(p.positionAmt) : 0, entryPrice: p ? Number(p.entryPrice) : 0 };
  }

  lastPrice() { return publicLastPrice(this.base); }

  async market(side: OrderSide, contracts: number, reduceOnly: boolean) {
    const r = (await this.signed('POST', '/dapi/v1/order', {
      symbol: COINM_SYMBOL, side, type: 'MARKET', quantity: contracts, newOrderRespType: 'RESULT',
      ...(reduceOnly ? { reduceOnly: true } : {}),
    })) as { avgPrice?: string; executedQty?: string; status?: string };
    let avgPrice = Number(r.avgPrice);
    const filled = Number(r.executedQty) || contracts;
    if (!(avgPrice > 0)) avgPrice = (!reduceOnly && (await this.position()).entryPrice) || (await this.lastPrice());
    return { contracts: filled, avgPrice };
  }

  /**
   * Close-position stop for a `side` position: SELL below a long, BUY above a short.
   * Conditional orders go through the algo endpoint since the 2026-11-27 COIN-M migration.
   */
  async placeStop(trigger: number, side: Side) {
    const r = (await this.signed('POST', '/dapi/v1/algoOrder', {
      algoType: 'CONDITIONAL', symbol: COINM_SYMBOL, side: side === 'long' ? 'SELL' : 'BUY', type: 'STOP_MARKET',
      triggerPrice: trigger.toFixed(1), closePosition: true, workingType: 'CONTRACT_PRICE',
    })) as { algoId?: number | string };
    if (r.algoId === undefined) throw new Error(`No algoId in response: ${JSON.stringify(r).slice(0, 200)}`);
    return String(r.algoId);
  }

  async cancelStop(id: string) {
    await this.signed('DELETE', '/dapi/v1/algoOrder', { algoId: id });
  }

  async openStops() {
    const r = (await this.signed('GET', '/dapi/v1/openAlgoOrders', { symbol: COINM_SYMBOL })) as unknown;
    const rows = Array.isArray(r) ? r : (r as { orders?: unknown[] })?.orders;
    if (!Array.isArray(rows)) throw new Error(`Unexpected openAlgoOrders response: ${JSON.stringify(r).slice(0, 200)}`);
    return (rows as { algoId: number | string; triggerPrice: string }[]).map((o) => ({ id: String(o.algoId), trigger: Number(o.triggerPrice) }));
  }

  /** Startup checks: one-way mode and cross margin; raise leverage so 5x-notional entries have margin. */
  async preflight(minLeverage: number, log: (m: string) => void) {
    const dual = (await this.signed('GET', '/dapi/v1/positionSide/dual')) as { dualSidePosition: boolean };
    if (dual.dualSidePosition) throw new Error('Account is in Hedge Mode; switch COIN-M to One-way Mode');
    const p = await this.positionRow();
    if (p?.isolated) throw new Error(`${COINM_SYMBOL} is on isolated margin; switch it to cross`);
    const lev = Number(p?.leverage ?? 0);
    if (lev < minLeverage) {
      await this.signed('POST', '/dapi/v1/leverage', { symbol: COINM_SYMBOL, leverage: minLeverage });
      log(`Leverage setting raised ${lev}x → ${minLeverage}x (position size is still limited by the risk rules)`);
    }
    const eq = await this.equityBtc();
    log(`Connected to Binance COIN-M: wallet ${eq.toFixed(6)} BTC, ${COINM_SYMBOL} cross ${Math.max(lev, minLeverage)}x`);
  }
}

export interface PaperBook {
  equity: number;
  /** Signed: positive long, negative short. */
  contracts: number;
  entryPrice: number;
  stops: { id: string; trigger: number; side?: Side }[];
  nextId: number;
}

/** Dry run: real Binance prices, simulated fills (slippage and taker fee), no orders sent. */
export class PaperExchange implements Exchange {
  constructor(public book: PaperBook, private slipPct: number, private feePct: number, private base = COINM_BASE) {}

  async equityBtc() { return this.book.equity; }
  async position() { return { contracts: this.book.contracts, entryPrice: this.book.entryPrice }; }
  lastPrice() { return publicLastPrice(this.base); }
  private fee(contracts: number, price: number) { return ((contracts * CONTRACT_USD) / price) * (this.feePct / 100); }

  private fill(side: OrderSide, contracts: number, px: number, reduceOnly: boolean) {
    const b = this.book;
    const dir = side === 'BUY' ? 1 : -1;
    if (b.contracts !== 0 && Math.sign(b.contracts) !== dir) {
      // Closing (part of) the open position.
      const n = Math.min(contracts, Math.abs(b.contracts));
      const held: Side = b.contracts > 0 ? 'long' : 'short';
      b.equity += sidePnl(held, n, b.entryPrice, px) - this.fee(n, px);
      b.contracts += dir * n;
      if (b.contracts === 0) b.entryPrice = 0;
      return n;
    }
    if (reduceOnly) return 0;
    b.equity -= this.fee(contracts, px);
    b.entryPrice = b.contracts === 0 ? px : (b.entryPrice * Math.abs(b.contracts) + px * contracts) / (Math.abs(b.contracts) + contracts);
    b.contracts += dir * contracts;
    return contracts;
  }

  async market(side: OrderSide, contracts: number, reduceOnly: boolean) {
    const px = (await this.lastPrice()) * (side === 'BUY' ? 1 + this.slipPct / 100 : 1 - this.slipPct / 100);
    return { contracts: this.fill(side, contracts, px, reduceOnly), avgPrice: px };
  }

  async placeStop(trigger: number, side: Side) {
    const id = `paper-${this.book.nextId++}`;
    this.book.stops.push({ id, trigger, side });
    return id;
  }
  async cancelStop(id: string) { this.book.stops = this.book.stops.filter((s) => s.id !== id); }
  async openStops() { return this.book.stops.map(({ id, trigger }) => ({ id, trigger })); }

  /** Trigger simulated stops against the current price (called before each reconcile). */
  async tick() {
    const b = this.book;
    if (!b.contracts || !b.stops.length) return;
    const px = await this.lastPrice();
    const long = b.contracts > 0;
    const hit = b.stops
      .filter((s) => (s.side ?? 'long') === (long ? 'long' : 'short') && (long ? px <= s.trigger : px >= s.trigger))
      .sort((x, y) => (long ? y.trigger - x.trigger : x.trigger - y.trigger))[0];
    if (!hit) return;
    const exit = long ? Math.min(px, hit.trigger) * (1 - this.slipPct / 100) : Math.max(px, hit.trigger) * (1 + this.slipPct / 100);
    this.fill(long ? 'SELL' : 'BUY', Math.abs(b.contracts), exit, true);
    b.stops = b.stops.filter((s) => s.id !== hit.id);
  }
}
