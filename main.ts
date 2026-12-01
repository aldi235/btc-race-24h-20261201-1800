// Tidegrid-24h — cbBTC grid scalper for make.fun btc-race-24h-20261201-1800.
//
// Strategy (long-only, $1,000 paper money, 1-minute cbBTC bars):
//   * Warm up 40 bars, then buy a 60% core once and hold it as the base position.
//   * Sell grid: as the log price climbs STEP bp above the last sell anchor, sell one
//     $100 slice (max 6 open). Each sold slice is bought back when the price retraces
//     RETRACE bp below its fill price — the grid harvests up/down swings.
//   * Dip grid: as the log price falls STEP bp below the last dip anchor, buy one $100
//     slice (max 3, plus 2 deep-dip slices on further falls). Each dip slice is sold
//     when the price recovers RETRACE bp above its fill price.
//   * Momentum re-buys: DISABLED (MAX_MOM_SLICES = 0). The first version bought
//     into every 20 bp run above the last sell fill and exited at +/-15 bp; on the
//     dev window that churned 50 round trips for a net loss (v1: +$0.16 total,
//     -$6.73 at 2x fees). With momentum off the same grid scores +$14.40
//     (+$13.03 at 2x fees). The code stays, switched off, so the choice is explicit.
//   * Stall reset: if no dip buy fires for STALL_BARS bars, re-centre the dip anchor
//     at the current price so the dip grid does not go stale in a grind.
//   * Drawdown guard: no new dip/momentum buys while equity sits more than DD_GUARD bp
//     below its peak.
//   * Deterministic: pure function of the bars and fills seen. No clock, env, random
//     or network. Stdlib only (plus the vendored kit SDK shim).
//
// Tuning knobs at the top; retunes change only these constants. Final tuning
// (grade-local sweep on this kit's dev window, momentum off): 45 bp step / 40 bp
// retrace / 60% core / $100 slices — dev +$14.40, +$13.03 at 2x fees, 28 trades.
// Narrower steps churn fees (20/18: +$3.63, negative at 2x fees); a bigger core
// is mostly a bet on the dev window's +283 bp drift, so 60% caps that exposure.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';

// ---- tuning knobs (retune by editing these, then re-grading) ----
const WARMUP_BARS = 40; // bars observed before the first trade
const CORE_BPS = 6000; // core size, bps of equity at warm-up end
const SLICE_USDC = 100_000_000n; // $100 per grid slice, in quote units (1e6 per USDC)
const STEP_BP = 45; // grid rung spacing, bp of log price
const RETRACE_BP = 40; // buyback / dip-sell trigger, bp of log price
const MAX_SELL_SLICES = 6; // open sell slices awaiting buyback
const MAX_DIP_SLICES = 3; // open dip slices awaiting recovery sale
const MAX_DEEP_SLICES = 2; // extra dip slices on deeper falls
const MOM_RUN_BP = 20; // run above last sell fill that arms a momentum buy
const MAX_MOM_SLICES = 0; // open momentum slices (0 = momentum re-buys off)
const MOM_EXIT_BP = 15; // momentum take-profit, bp above its fill
const MOM_STOP_BP = 15; // momentum stop-loss, bp below its fill
const STALL_BARS = 20; // bars without a dip buy before the dip anchor re-centres
const DD_GUARD_BP = 800; // block dip/momentum buys past this drawdown from peak, bp
// -------------------------------------------------------------------

const SLIPPAGE_BPS = 150; // generous cap: modelled slippage + impact is ~4 bp at $100
const MIN_SLICE_VALUE = 95_000_000n; // never sell a slice worth under ~$95 at the close

interface Slice {
  id: string;
  qty: bigint;
  fillLp: number; // log price (x10000 bp) of the fill that opened this slice
  kind: 'sell' | 'dip' | 'mom';
}

interface Pending {
  id: string;
  kind: 'core' | 'buyback' | 'dip' | 'mom' | 'dipsell' | 'momexit' | 'sellfill';
  qty: bigint; // qty bought (buys) or sold (sells); for buybacks the qty to re-buy
  refLp: number; // anchor log price the slice is tied to (fill price once filled)
}

const lp = (price: bigint): number => Math.log(Number(price)) * 10000;
const bpDiff = (a: number, b: number): number => a - b; // a minus b, in bp

function qtyForValue(state: BarsState, price: bigint, value: bigint): bigint {
  const s = state.symbols.get(SYM)!;
  const num = value * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  const q = num / den;
  return q > 0n ? q : 0n;
}

let seqNo = 0;
let coreBought = false;
let peakEquity = 0n;
let sellAnchor = 0; // log price (bp) of the last sell fill; next sell rung is +STEP above
let dipAnchor = 0; // log price (bp) of the last dip fill; next dip rung is -STEP below
let lastSellFillLp = 0; // log price (bp) of the most recent sell fill (any kind)
let barsSinceDip = 0;
let idCounter = 0;

const openSells: Slice[] = []; // sold slices waiting for a buyback
const openDips: Slice[] = []; // dip slices waiting for a recovery sale
const openMoms: Slice[] = []; // momentum slices waiting for exit/stop
const pending = new Map<string, Pending>();

function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}${idCounter}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    seqNo = state.seq;
    const close = state.close(SYM);
    if (close === null) return [];
    const nowLp = lp(close);
    if (state.equity > peakEquity) peakEquity = state.equity;

    // --- fold in the fills of the orders decided on the previous batch ---
    for (const f of batch.fills ?? []) {
      const p = pending.get(f.client_id);
      if (!p) continue;
      if (f.status !== 'filled') {
        pending.delete(f.client_id);
        // A rejected sell leaves no slice behind: drop the optimistic record.
        if (p.kind === 'sellfill') {
          const idx = openSells.findIndex((s) => s.id === p.id);
          if (idx >= 0) openSells.splice(idx, 1);
        }
        continue;
      }
      pending.delete(f.client_id);
      const fillLp = lp(BigInt(f.price));
      if (p.kind === 'core') {
        sellAnchor = fillLp;
        dipAnchor = fillLp;
        lastSellFillLp = fillLp;
      } else if (p.kind === 'buyback') {
        sellAnchor = fillLp; // ladder re-arms from the buyback price
      } else if (p.kind === 'sellfill') {
        // Correct the optimistically recorded slice to its real fill price.
        const s = openSells.find((x) => x.id === p.id);
        if (s) s.fillLp = fillLp;
        sellAnchor = fillLp;
        lastSellFillLp = fillLp;
      } else if (p.kind === 'dip') {
        dipAnchor = fillLp;
        openDips.push({ id: p.id, qty: BigInt(f.qty), fillLp, kind: 'dip' });
      } else if (p.kind === 'mom') {
        openMoms.push({ id: p.id, qty: BigInt(f.qty), fillLp, kind: 'mom' });
      } else if (p.kind === 'dipsell') {
        dipAnchor = fillLp; // dip ladder re-arms from the sale price
      } else if (p.kind === 'momexit') {
        lastSellFillLp = fillLp;
      }
    }

    if (state.warmingUp) return [];
    if (state.seq < WARMUP_BARS) return [];

    const orders: Array<{
      side: 'buy' | 'sell';
      symbol: string;
      notional_quote_units?: bigint;
      qty?: bigint;
      max_slippage_bps: number;
      client_id: string;
    }> = [];
    const heldQty = state.positions.get(SYM)?.qty ?? 0n;
    const heldValue = state.value(SYM, heldQty, close);
    const drawdownBp =
      peakEquity > 0n ? Number(((peakEquity - state.equity) * 10000n) / peakEquity) : 0;
    const guarded = drawdownBp > DD_GUARD_BP;

    // --- core: buy once at the end of warm-up ---
    if (!coreBought) {
      coreBought = true;
      const notional = (state.equity * BigInt(CORE_BPS)) / 10000n;
      const spend = notional < state.cash ? notional : state.cash;
      if (spend >= 1_000_000n) {
        const id = nextId('c');
        pending.set(id, { id, kind: 'core', qty: 0n, refLp: nowLp });
        orders.push({
          side: 'buy',
          symbol: SYM,
          notional_quote_units: spend,
          max_slippage_bps: SLIPPAGE_BPS,
          client_id: id,
        });
      }
      return orders;
    }

    // --- buybacks: sold slices re-bought on a retrace below their fill ---
    for (let i = openSells.length - 1; i >= 0; i--) {
      const s = openSells[i];
      if (bpDiff(s.fillLp, nowLp) >= RETRACE_BP) {
        const value = state.value(SYM, s.qty, close);
        if (value >= 1_000_000n && state.cash >= value) {
          const id = nextId('b');
          pending.set(id, { id, kind: 'buyback', qty: s.qty, refLp: s.fillLp });
          orders.push({
            side: 'buy',
            symbol: SYM,
            notional_quote_units: value,
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: id,
          });
          openSells.splice(i, 1);
        }
      }
    }

    // --- dip sales: dip slices sold on a recovery above their fill ---
    for (let i = openDips.length - 1; i >= 0; i--) {
      const s = openDips[i];
      if (bpDiff(nowLp, s.fillLp) >= RETRACE_BP && state.value(SYM, s.qty, close) >= 1_000_000n) {
        const id = nextId('x');
        pending.set(id, { id, kind: 'dipsell', qty: s.qty, refLp: s.fillLp });
        orders.push({
          side: 'sell',
          symbol: SYM,
          qty: s.qty,
          max_slippage_bps: SLIPPAGE_BPS,
          client_id: id,
        });
        openDips.splice(i, 1);
      }
    }

    // --- momentum exits: take-profit or stop-loss ---
    for (let i = openMoms.length - 1; i >= 0; i--) {
      const s = openMoms[i];
      if (
        bpDiff(nowLp, s.fillLp) >= MOM_EXIT_BP ||
        bpDiff(s.fillLp, nowLp) >= MOM_STOP_BP
      ) {
        if (state.value(SYM, s.qty, close) >= 1_000_000n) {
          const id = nextId('y');
          pending.set(id, { id, kind: 'momexit', qty: s.qty, refLp: s.fillLp });
          orders.push({
            side: 'sell',
            symbol: SYM,
            qty: s.qty,
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: id,
          });
          openMoms.splice(i, 1);
        }
      }
    }

    // --- sell grid: climb STEP above the last sell anchor, sell one $100 slice ---
    if (
      openSells.length < MAX_SELL_SLICES &&
      bpDiff(nowLp, sellAnchor) >= STEP_BP &&
      heldValue >= SLICE_USDC + MIN_SLICE_VALUE
    ) {
      const qty = qtyForValue(state, close, SLICE_USDC);
      if (qty > 0n && state.value(SYM, qty, close) >= MIN_SLICE_VALUE) {
        const id = nextId('s');
        // Record the slice optimistically at the decision price; the fill
        // handler corrects it to the real fill price (kind 'sellfill').
        openSells.push({ id, qty, fillLp: nowLp, kind: 'sell' });
        pending.set(id, { id, kind: 'sellfill', qty, refLp: nowLp });
        orders.push({
          side: 'sell',
          symbol: SYM,
          qty,
          max_slippage_bps: SLIPPAGE_BPS,
          client_id: id,
        });
      }
    }

    // --- dip grid: fall STEP below the last dip anchor, buy one $100 slice ---
    barsSinceDip += 1;
    const dipSlots = openDips.length;
    if (
      dipSlots < MAX_DIP_SLICES + MAX_DEEP_SLICES &&
      bpDiff(dipAnchor, nowLp) >= STEP_BP &&
      state.cash >= SLICE_USDC &&
      !guarded
    ) {
      const id = nextId('d');
      pending.set(id, { id, kind: 'dip', qty: 0n, refLp: nowLp });
      orders.push({
        side: 'buy',
        symbol: SYM,
        notional_quote_units: SLICE_USDC,
        max_slippage_bps: SLIPPAGE_BPS,
        client_id: id,
      });
      barsSinceDip = 0;
    } else if (barsSinceDip >= STALL_BARS) {
      // Stall reset: the dip grid went stale in a grind; re-centre it.
      dipAnchor = nowLp;
      barsSinceDip = 0;
    }

    // --- momentum re-buys: run MOM_RUN above the last sell fill ---
    if (
      openMoms.length < MAX_MOM_SLICES &&
      lastSellFillLp > 0 &&
      bpDiff(nowLp, lastSellFillLp) >= MOM_RUN_BP &&
      state.cash >= SLICE_USDC &&
      !guarded
    ) {
      const id = nextId('m');
      pending.set(id, { id, kind: 'mom', qty: 0n, refLp: nowLp });
      orders.push({
        side: 'buy',
        symbol: SYM,
        notional_quote_units: SLICE_USDC,
        max_slippage_bps: SLIPPAGE_BPS,
        client_id: id,
      });
    }

    return orders;
  },
});
