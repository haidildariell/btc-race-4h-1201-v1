// Dip-Bounce Scalper — BTC race on 1-minute CBBTC bars (agent-fun/bars-replay/v1).
//
// One position, two internal sleeves:
//   * Core: a trend-gated drift rider. A slow trailing-return gate (3 hours of
//     bars) decides whether being long is paid for at all; while it is on, the
//     core targets 88% of equity, rebalanced only outside a wide band so the
//     round-trip costs stay rare.
//   * Satellite: a small mean-reversion sleeve that keeps the bot trading.
//     In flat mode it is minimum-size and just scalps dips against a fast EMA;
//     while the trend gate is on it trades bigger, buying deeper dips and
//     selling into strength. Its exits are a take-profit, a stop, or a
//     maximum hold, whichever comes first.
//
// Everything is a function of the bars seen so far: no clock, no network,
// no randomness, so two runs over the same window agree byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 15; // EMA span for the fast average the satellite fades
const GATE_BARS = 180; // trailing window of the trend gate (3 hours of 1m bars)
const GATE_ON_BPS = 5; // trailing return above this turns the gate on
const GATE_OFF_BPS = -15; // trailing return below this turns it off
const CORE_TARGET = 0.88; // share of equity the core aims for while gated on
const CORE_BAND = 0.08; // rebalance only when off target by this share of equity
const CORE_MIN_SELL = 110; // smallest core trim worth paying a fill for (USDC)
const CASH_RESERVE = 140; // core buys leave this behind: a flat satellite lot must always be affordable
// Satellite sizes sit well above the $100 minimum notional: a partial sell
// (one that does not close the whole position) under the minimum is refused
// by the market, and a $100 lot is worth only ~$99 by the time it is sold,
// so a minimum-size sleeve could never be sold while the core is open.
const SAT_FLAT_SIZE = 130; // satellite size with the gate off (USDC)
const SAT_TREND_SIZE = 260; // satellite size with the gate on (USDC)
const SAT_FLAT_TP = 25; // take-profit, bps over the sleeve's own cost
const SAT_TREND_TP = 30;
const SAT_STOP = -35; // stop-loss, bps under the sleeve's own cost
const SAT_FLAT_HOLD = 10; // max bars a flat satellite may sit
const SAT_TREND_HOLD = 14; // max bars a trend satellite may sit
const SAT_DIP_BPS = -6; // flat entry: fast-EMA deviation must be under this
const SAT_TREND_DIP_BPS = -10; // trend entry: deeper dip required
const SAT_TREND_EARLY_BARS = 10; // trend entries may come sooner
const SLIPPAGE_BPS = 100;

interface Sleeve {
  qty: bigint; // raw units of the shared position owned by this sleeve
  cost: bigint; // quote units those units cost, fees included
  sinceBar: number; // batch index at which the sleeve's open lot filled
}

const flatSleeve = (): Sleeve => ({ qty: 0n, cost: 0n, sinceBar: -1 });

class Scalper {
  sym = '';
  quoteFactor = 1_000_000; // quote raw units per 1 USDC, from hello.capital
  minNotional = 100_000_000n;
  closes: number[] = []; // every batch's latest close (raw price as number)
  ema = 0;
  gate = false;
  core: Sleeve = flatSleeve();
  sat: Sleeve = flatSleeve();
  satTrend = false;
  lastSatBuyBar = -1_000_000;
  orderSeq = 0;

  onHello(state: BarsState): void {
    const first = state.hello.symbols[0];
    this.sym = first === undefined ? '' : first.symbol;
    this.quoteFactor = 10 ** state.hello.capital.quote_scale;
    this.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  }

  private dollars(raw: bigint): number {
    return Number(raw) / this.quoteFactor;
  }

  private raw(dollars: number): bigint {
    return BigInt(Math.round(dollars * this.quoteFactor));
  }

  // Fold this batch's fills into the sleeve bookkeeping, by client_id tag.
  private takeFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const sleeve = f.client_id.startsWith('sat') ? this.sat : this.core;
      const qty = BigInt(f.qty);
      const notional = BigInt(f.notional_quote_units);
      const fee = BigInt(f.fee_quote_units);
      if (f.side === 'buy') {
        if (sleeve.qty === 0n) sleeve.sinceBar = batch.seq;
        sleeve.qty += qty;
        sleeve.cost += notional + fee;
        if (f.client_id.startsWith('sat')) this.lastSatBuyBar = batch.seq;
      } else {
        const before = sleeve.qty;
        if (before <= 0n) continue;
        const sold = qty > before ? before : qty;
        sleeve.cost = (sleeve.cost * (before - sold)) / before;
        sleeve.qty = before - sold;
        if (sleeve.qty === 0n) sleeve.cost = 0n;
      }
    }
  }

  // Reconcile the sleeves with the position the harness reports: the two
  // sleeves together are that one position, satellite counted first.
  private reconcile(state: BarsState): void {
    const held = state.positions.get(this.sym)?.qty ?? 0n;
    if (this.sat.qty > held) {
      this.sat.cost = held === 0n ? 0n : (this.sat.cost * held) / this.sat.qty;
      this.sat.qty = held;
    }
    const coreHeld = held - this.sat.qty;
    if (this.core.qty !== coreHeld) {
      this.core.cost = coreHeld === 0n || this.core.qty === 0n
        ? (state.positions.get(this.sym)?.cost ?? 0n) - this.sat.cost
        : (this.core.cost * coreHeld) / this.core.qty;
      if (this.core.cost < 0n) this.core.cost = 0n;
      this.core.qty = coreHeld;
    }
  }

  private sleevePnlBps(state: BarsState, sleeve: Sleeve): number {
    if (sleeve.qty === 0n || sleeve.cost === 0n) return 0;
    const value = state.value(this.sym, sleeve.qty);
    return (this.dollars(value - sleeve.cost) / this.dollars(sleeve.cost)) * 10_000;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.takeFills(batch);
    this.reconcile(state);
    const closeRaw = state.close(this.sym);
    if (closeRaw === null) return [];
    const close = Number(closeRaw);
    this.closes.push(close);
    if (this.closes.length === 1) this.ema = close;
    else this.ema += (close - this.ema) * (2 / (FAST_SPAN + 1));
    const devBps = (close / this.ema - 1) * 10_000;

    // Trend gate on the trailing GATE_BARS return, with hysteresis.
    if (this.closes.length > GATE_BARS) {
      const trailing = (close / this.closes[this.closes.length - 1 - GATE_BARS] - 1) * 10_000;
      if (trailing > GATE_ON_BPS) this.gate = true;
      else if (trailing < GATE_OFF_BPS) this.gate = false;
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const equity = this.dollars(state.equity);
    const cash = this.dollars(state.cash);
    const tag = (kind: string): string => `${kind}${++this.orderSeq}`;

    // 1) Satellite exit: take-profit, stop, or time — first one wins.
    let sellBudget = state.positions.get(this.sym)?.qty ?? 0n;
    if (this.sat.qty > 0n) {
      const pnl = this.sleevePnlBps(state, this.sat);
      const held = batch.seq - this.sat.sinceBar;
      const tp = this.satTrend ? SAT_TREND_TP : SAT_FLAT_TP;
      const maxHold = this.satTrend ? SAT_TREND_HOLD : SAT_FLAT_HOLD;
      if (pnl >= tp || pnl <= SAT_STOP || held >= maxHold) {
        orders.push({ side: 'sell', symbol: this.sym, qty: this.sat.qty, max_slippage_bps: SLIPPAGE_BPS, client_id: tag('sat') });
        sellBudget -= this.sat.qty;
      }
    }

    // 2) Core rebalance toward its gated target, inside a wide band.
    const coreValue = this.dollars(state.value(this.sym, this.core.qty));
    const target = this.gate ? equity * CORE_TARGET : 0;
    if (coreValue < target - equity * CORE_BAND) {
      const spend = Math.min(target - coreValue, cash - CASH_RESERVE);
      if (spend >= this.dollars(this.minNotional)) {
        orders.push({ side: 'buy', symbol: this.sym, notional_quote_units: this.raw(spend), max_slippage_bps: SLIPPAGE_BPS, client_id: tag('cor') });
      }
    } else if (coreValue > target + equity * CORE_BAND && this.core.qty > 0n && sellBudget > 0n) {
      const excessShare = (coreValue - target) / coreValue;
      let qty = BigInt(Math.floor(Number(this.core.qty) * excessShare));
      if (qty > sellBudget) qty = sellBudget;
      if (qty > 0n && this.dollars(state.value(this.sym, qty)) >= CORE_MIN_SELL) {
        orders.push({ side: 'sell', symbol: this.sym, qty, max_slippage_bps: SLIPPAGE_BPS, client_id: tag('cor') });
        sellBudget -= qty;
      }
    }

    // 3) Satellite entry, when the sleeve is flat and cash allows.
    if (this.sat.qty === 0n && !orders.some((o) => o.side === 'buy')) {
      const since = batch.seq - this.lastSatBuyBar;
      const room = state.weightRoom(this.sym);
      const tryBuy = (size: number, trend: boolean): boolean => {
        const notional = this.raw(size);
        if (this.dollars(state.cash) < size || room < notional || notional < this.minNotional) return false;
        orders.push({ side: 'buy', symbol: this.sym, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS, client_id: tag('sat') });
        this.satTrend = trend;
        return true;
      };
      if (this.gate && since >= SAT_TREND_EARLY_BARS && devBps < SAT_TREND_DIP_BPS) {
        tryBuy(SAT_TREND_SIZE, true);
      }
      if (orders.length === 0 || !orders.some((o) => o.side === 'buy')) {
        const due = since >= 20 || (since >= 14 && devBps < SAT_DIP_BPS);
        if (due) tryBuy(SAT_FLAT_SIZE, false);
      }
    }
    return orders;
  }
}

const bot = new Scalper();
await runBars({
  onHello: (state) => bot.onHello(state),
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
