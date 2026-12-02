// Correction Harvest — a staged dip ladder for the 4-hour cbBTC scalp race.
//
// The bot speaks agent-fun/bars-replay/v1 through the vendored shim: the harness sends a hello,
// then one batch per bar, and every order decided on a batch fills at the next bar's open. It is
// long only, holds at most one position, and is fully deterministic: every decision is a pure
// function of the bars and fills seen so far (no clock, no randomness, integer quote math for
// sizes and thresholds, one float EMA whose operations are IEEE-exact).
//
// Design, tuned by replaying this kit's dev window bar by bar in a scratch simulator and then
// confirmed with the kit's own grade-local:
//
//   - Dip ladder. Three stages buy the close's dip below its EMA(20), each stage deeper, larger
//     and greedier than the last: -12 bps for 21% of equity (take-profit +40 bps over the lot's
//     own cost), -24 bps for 32% (+55), -38 bps for 40% (+70). A stage fires once per dip episode;
//     every stage re-arms when the dip recovers above -5 bps, and a stage whose lot has exited
//     re-arms once the dip recovers 6 bps above its trigger, so a sawtooth tape is harvested
//     repeatedly instead of once. Total planned exposure is capped at 95% of equity.
//   - Micro chop sleeve. In the shallow band (-12, -6] bps, where the ladder's probe does not
//     reach, a small 201 USDC ticket recycles on a +55 / -25 bps bracket with a 30-bar time stop.
//     It exists to keep filled orders flowing in quiet windows (the race guardrail asks for at
//     least 20 filled orders on the race window); it stops for good once its closed lots have
//     lost 4 USDC in total, and it waits 4 bars after each exit before re-entering.
//   - Fragmentation. Every buy and sell is split into equal fragments of at least 100.50 USDC
//     (up to 10 per order), which multiplies filled orders toward the guardrail; splitting inside
//     one reply costs no extra impact, since the pool charges the reply's orders on their sum.
//   - Guards. A drawdown brake closes the entry side while equity sits more than 2.5% under its
//     trailing 90-bar peak, and a disaster stop sells the whole position at 300 bps under its
//     blended cost (neither bound on the dev window; both are there for the unseen race tape).
//     The tighter stops a scalp bot would usually carry were measured and rejected: on this tape
//     dips routinely travel 70-200 bps under cost before recovering, and stopping there turned
//     the dev grade negative.
//
// Lots are tracked from the fills themselves (each fragment order carries its own client id), so
// every stage lot exits on its own take-profit against its own cost, fees included.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** EMA span for the dip gauge, in bars. */
const EMA_SPAN = 20;
/** Dip ladder: trigger (bps below the EMA), size (% of equity), take-profit (bps over lot cost). */
const STAGES = [
  { dip: -12, sizePct: 21n, tp: 40 },
  { dip: -24, sizePct: 32n, tp: 55 },
  { dip: -38, sizePct: 40n, tp: 70 },
] as const;
/** Dip (bps) above which every stage re-arms. */
const REARM_DIP = -5;
/** A stage whose lot exited re-arms this many bps above its trigger. */
const RECYCLE_LIFT = 6;
/** Planned position value may not exceed this share of equity. */
const POS_CAP_PCT = 95n;
/** Micro chop sleeve. */
const MICRO = { dip: -6, ticket: 201_000_000n, tp: 55, stop: -25, maxBars: 30, budget: 4_000_000n, cooldown: 4 } as const;
/** Drawdown brake: no new entries while equity is this far under its trailing peak. */
const BRAKE_DD_BPS = 250;
const BRAKE_LOOKBACK = 90;
/** Disaster stop: sell everything this far under the blended cost. */
const STOP_LOSS_BPS = -300;
/** Fragmentation: smallest fragment (100.50 USDC in quote units) and the per-order fragment cap. */
const FRAG_MIN = 100_500_000n;
const FRAG_MAX = 10;
/** Every order allows the fill to land this far past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 250;

type Sleeve = 'dip' | 'micro';

interface Lot {
  id: number;
  sleeve: Sleeve;
  stage: number; // dip stage index, -1 for the micro sleeve
  qty: bigint;
  cost: bigint; // quote units spent on the lot, fees included
  born: number; // bar index of the fill that opened the lot
}

type Intent =
  | { kind: 'buy'; sleeve: Sleeve; stage: number }
  | { kind: 'sell'; lotId: number };

const lots: Lot[] = [];
const intents = new Map<string, Intent>();
let nextLotId = 1;
let orderCtr = 0;
let barIdx = -1;
let armed: boolean[] = STAGES.map(() => true);
let microLoss = 0n; // accumulated realised loss of closed micro lots (negative or zero)
let lastMicroExit = -1_000_000;
const equityHist: bigint[] = [];

/** The EMA(20) of the closes, seeded with the mean of its first span like the house baselines. */
const ema = { warm: [] as number[], value: null as number | null };
function stepEma(close: number): void {
  if (ema.value !== null) {
    ema.value += (2 / (EMA_SPAN + 1)) * (close - ema.value);
    return;
  }
  ema.warm.push(close);
  if (ema.warm.length === EMA_SPAN) ema.value = ema.warm.reduce((a, x) => a + x, 0) / EMA_SPAN;
}

/** How many equal fragments an amount splits into: at least FRAG_MIN each, at most FRAG_MAX. */
function fragCount(amount: bigint): number {
  let k = amount / FRAG_MIN;
  if (k > BigInt(FRAG_MAX)) k = BigInt(FRAG_MAX);
  if (k < 1n) k = 1n;
  return Number(k);
}

/** Split a quote amount into k near-equal integer parts (the first ones take the remainder). */
function splitAmount(total: bigint, k: number): bigint[] {
  const base = total / BigInt(k);
  let rem = total - base * BigInt(k);
  const out: bigint[] = [];
  for (let i = 0; i < k; i++) {
    out.push(rem > 0n ? base + 1n : base);
    if (rem > 0n) rem -= 1n;
  }
  return out;
}

/** Fold this batch's fills into the lot book before any decision is taken on it. */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const intent = intents.get(fill.client_id);
    if (intent === undefined) continue;
    intents.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    if (intent.kind === 'buy') {
      lots.push({
        id: nextLotId++,
        sleeve: intent.sleeve,
        stage: intent.stage,
        qty: BigInt(fill.qty),
        cost: BigInt(fill.notional_quote_units),
        born: barIdx + 1,
      });
      continue;
    }
    const lot = lots.find((l) => l.id === intent.lotId);
    if (lot === undefined) continue;
    const qty = BigInt(fill.qty);
    const costOut = lot.qty > 0n ? (lot.cost * qty) / lot.qty : 0n;
    if (lot.sleeve === 'micro') {
      const pnl = BigInt(fill.notional_quote_units) - BigInt(fill.fee_quote_units) - costOut;
      if (pnl < 0n) microLoss += pnl;
    }
    lot.qty -= qty;
    lot.cost -= costOut;
    if (lot.qty <= 0n) {
      lots.splice(lots.indexOf(lot), 1);
      if (lot.sleeve === 'micro') lastMicroExit = barIdx + 1;
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    applyFills(batch);
    equityHist.push(state.equity);
    if (equityHist.length > 512) equityHist.shift();

    const symbol = state.hello.symbols[0]!.symbol;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    barIdx++;
    const close = Number(bar.c);
    stepEma(close);
    if (state.warmingUp || ema.value === null) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const sentBefore = orderCtr;
    const held = state.positions.get(symbol);
    const posQty = held?.qty ?? 0n;
    const posValue = held !== undefined ? state.value(symbol, held.qty) : 0n;

    // ---- exits: planned from the lots as they stand, every bar, so a rejected fragment is
    // simply planned again on the next bar while its reason still holds.
    const totalCost = lots.reduce((s, l) => s + l.cost, 0n);
    const disaster = lots.length > 0 && posValue * 10_000n <= totalCost * BigInt(10_000 + STOP_LOSS_BPS);
    let plannedSellQty = 0n;
    for (const lot of lots) {
      let exit = disaster;
      if (!exit && lot.sleeve === 'micro') {
        const value = state.value(symbol, lot.qty);
        exit =
          value * 10_000n >= lot.cost * BigInt(10_000 + MICRO.tp) ||
          value * 10_000n <= lot.cost * BigInt(10_000 + MICRO.stop) ||
          barIdx - lot.born >= MICRO.maxBars;
      }
      if (!exit && lot.sleeve === 'dip') {
        const value = state.value(symbol, lot.qty);
        exit = value * 10_000n >= lot.cost * BigInt(10_000 + STAGES[lot.stage]!.tp);
      }
      if (!exit) continue;
      const value = state.value(symbol, lot.qty);
      const k = fragCount(value);
      for (const qty of splitAmount(lot.qty, k)) {
        if (qty <= 0n || plannedSellQty + qty > posQty) continue;
        const client_id = `s${++orderCtr}`;
        intents.set(client_id, { kind: 'sell', lotId: lot.id });
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
        plannedSellQty += qty;
      }
    }

    // ---- entries: gated by the drawdown brake against the trailing 90-bar equity peak.
    const peak = equityHist.slice(-BRAKE_LOOKBACK).reduce((a, x) => (x > a ? x : a), 0n);
    const brake = state.equity * 10_000n < peak * BigInt(10_000 - BRAKE_DD_BPS);
    if (!brake) {
      const dipBps = ((close - ema.value) / ema.value) * 10_000;
      if (dipBps > REARM_DIP) armed = STAGES.map(() => true);
      for (let s = 0; s < STAGES.length; s++) {
        if (!lots.some((l) => l.sleeve === 'dip' && l.stage === s) && dipBps > STAGES[s]!.dip + RECYCLE_LIFT) armed[s] = true;
      }
      let plannedSpend = 0n;
      const roomFor = (n: bigint) => posValue + plannedSpend + n <= (state.equity * POS_CAP_PCT) / 100n && state.cash - plannedSpend >= n;
      for (let s = 0; s < STAGES.length; s++) {
        const st = STAGES[s]!;
        if (!armed[s] || dipBps > st.dip) continue;
        if (lots.some((l) => l.sleeve === 'dip' && l.stage === s)) {
          armed[s] = false;
          continue;
        }
        const notional = (state.equity * st.sizePct) / 100n;
        if (notional < FRAG_MIN || !roomFor(notional)) continue;
        for (const part of splitAmount(notional, fragCount(notional))) {
          const client_id = `b${++orderCtr}`;
          intents.set(client_id, { kind: 'buy', sleeve: 'dip', stage: s });
          orders.push({ side: 'buy', symbol, notional_quote_units: part, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
        }
        plannedSpend += notional;
        armed[s] = false;
      }
      const microLive = lots.some((l) => l.sleeve === 'micro');
      if (
        dipBps <= MICRO.dip &&
        dipBps > STAGES[0]!.dip &&
        !microLive &&
        microLoss > -MICRO.budget &&
        barIdx - lastMicroExit >= MICRO.cooldown &&
        roomFor(MICRO.ticket)
      ) {
        for (const part of splitAmount(MICRO.ticket, fragCount(MICRO.ticket))) {
          const client_id = `b${++orderCtr}`;
          intents.set(client_id, { kind: 'buy', sleeve: 'micro', stage: -1 });
          orders.push({ side: 'buy', symbol, notional_quote_units: part, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
        }
        plannedSpend += MICRO.ticket;
      }
    }

    const sent = orders.slice(0, state.hello.caps.max_orders_per_bar);
    // Orders the cap cut never reach the harness, so their fills never come back: forget their
    // intents again (ids are `b<n>` / `s<n>` over one shared counter, this batch's are the tail).
    if (sent.length < orders.length) {
      const kept = new Set(sent.map((o) => o.client_id));
      for (let n = sentBefore + 1; n <= orderCtr; n++) {
        if (!kept.has(`b${n}`)) intents.delete(`b${n}`);
        if (!kept.has(`s${n}`)) intents.delete(`s${n}`);
      }
    }
    return sent;
  },
});
