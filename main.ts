// XStock Pulse Trader: a long-only momentum bot for tokenized US stocks.
//
// The bot trades the four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on
// one-minute bars. Its edge is simple: on these pools the big moves arrive as
// multi-hour trends, while one-minute noise is far smaller than the ~42 bps a
// full round trip costs, so it trades rarely, only on a confirmed two-hour
// trend, and lets winners run behind a trailing stop.
//
//   - Entry: a symbol's 120-bar log return freshly crosses above +25 bps while
//     its 240-bar log return is positive (the four-hour trend agrees). The buy
//     is a quarter of equity, scaled in over four consecutive one-minute bars
//     so a single noisy open never takes the whole stake; the remaining
//     tranches are cancelled if the 120-bar return falls back under +25 bps.
//   - Top-up: once per position, when the 120-bar return freshly crosses above
//     +80 bps, the position is topped up toward half of equity.
//   - Exit: the whole position is sold when the close falls 30 bps under its
//     entry close (a hard stop) or 100 bps under the highest close since entry
//     (a trailing stop). After an exit the symbol rests for 120 bars before it
//     may be bought again, so a fading spike cannot be re-bought bar after bar.
//   - No new entries start in the last 60 bars of the window: a trade opened
//     there has no time to develop before everything is flattened.
//
// Every decision is a pure function of the bars seen so far: no clock, no
// environment reads, no randomness — the same bars always produce the same orders.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot; vendor/makefun-bars.ts is a
// byte-identical copy of the kit's sdk/makefun-bars.ts.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** Bars of history behind the entry signal (a two-hour return). */
const LOOKBACK_BARS = 120;
/** Bars of history behind the trend filter (a four-hour return). */
const TREND_BARS = 240;
/** Entry when the 120-bar log return freshly crosses above this, in bps. */
const ENTRY_BPS = 25;
/** Top-up when the 120-bar log return freshly crosses above this, in bps. */
const TOPUP_BPS = 80;
/** Hard stop: sell when the close is this far under the entry close, in bps. */
const HARD_STOP_BPS = 30;
/** Trailing stop: sell when the close is this far under its peak since entry, in bps. */
const TRAIL_BPS = 100;
/** Tranches an entry is scaled in over, one per bar. */
const TRANCHES = 4;
/** Bars a symbol rests after an exit before it may be bought again. */
const COOLDOWN_BARS = 120;
/** The most slippage an order tolerates past the close it was decided on, in bps. */
const MAX_SLIPPAGE_BPS = 100;
/** Bars in a scored window (dev and race windows alike). */
const WINDOW_BARS = 1440;
/** No new entries start in the last this many bars of the window. */
const NO_ENTRY_LAST_BARS = 60;
/** A top-up only fires when the weight room above it is at least this, in quote units ($50). */
const TOPUP_MIN_ROOM = 50_000_000n;

/** One symbol's series and trade state. */
interface Series {
  /** Closes of its fresh bars, oldest first. */
  closes: number[];
  /** Its 120-bar return on the previous fresh bar, in bps (0 before the first). */
  prevRet: number;
  /** Highest close since the current position was opened, or null when flat. */
  peak: number | null;
  /** Close the current position was opened at, or null when flat. */
  entryClose: number | null;
  /** Whether the current position already took its one top-up. */
  toppedUp: boolean;
  /** First seq the symbol may be bought again (after an exit's cooldown). */
  coolUntil: number;
  /** Tranches of the entry still to send: the amount of each and how many remain. */
  scaleIn: { per: bigint; left: number } | null;
}

const series = new Map<string, Series>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], prevRet: 0, peak: null, entryClose: null, toppedUp: false, coolUntil: 0, scaleIn: null };
    series.set(symbol, s);
  }
  return s;
}

/** The log return over `bars` bars ending at the latest close, in bps, or null before enough bars. */
function logReturn(s: Series, bars: number): number | null {
  const n = s.closes.length;
  if (n <= bars) return null;
  const now = s.closes[n - 1]!;
  const then = s.closes[n - 1 - bars]!;
  return 10_000 * Math.log(now / then);
}

await runBars({
  onBatch(state: BarsState, batch): OrderInput[] {
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const maxWeightValue = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    const lastEntrySeq = state.warmupBars + WINDOW_BARS - NO_ENTRY_LAST_BARS;

    // The orders of this reply, and the cash and weight they have already claimed.
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const plannedBySymbol = new Map<string, bigint>();
    let newSymbols = 0;

    /** The most a buy of `symbol` may spend under the weight cap, after the buys already planned. */
    function weightRoom(symbol: string): bigint {
      const held = state.positions.get(symbol);
      const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
      const planned = plannedBySymbol.get(symbol) ?? 0n;
      const room = maxWeightValue - heldValue - planned;
      return room > 0n ? room : 0n;
    }

    /** Queue a buy that the caps allow, or skip it when they do not. */
    function tryBuy(symbol: string, amount: bigint): boolean {
      if (amount < minNotional || amount > cashLeft) return false;
      if (amount > weightRoom(symbol)) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= amount;
      plannedBySymbol.set(symbol, (plannedBySymbol.get(symbol) ?? 0n) + amount);
      return true;
    }

    // Fold this batch's bars into each symbol's series, and refresh the peaks of held positions.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const s = getSeries(bar.symbol);
      fresh.add(bar.symbol);
      const close = Number(bar.c);
      s.closes.push(close);
      const held = state.positions.get(bar.symbol);
      if (held !== undefined && s.peak !== null && close > s.peak) s.peak = close;
    }

    // The scale-in tranches still owed: one per bar while the entry signal holds.
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || s.scaleIn === null || !fresh.has(symbol)) continue;
      const ret = logReturn(s, LOOKBACK_BARS);
      if (ret === null || ret <= ENTRY_BPS) {
        s.scaleIn = null;
        continue;
      }
      if (tryBuy(symbol, s.scaleIn.per)) {
        s.scaleIn.left -= 1;
        if (s.scaleIn.left <= 0) s.scaleIn = null;
      } else {
        // The caps refused this tranche; keep the rest for the next bar.
      }
    }

    // Exits, entries and top-ups, in universe order.
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = getSeries(symbol);
      const ret = logReturn(s, LOOKBACK_BARS);
      if (ret === null) continue;
      const prev = s.prevRet;
      s.prevRet = ret;
      const held = state.positions.get(symbol);
      const close = s.closes[s.closes.length - 1]!;

      if (held !== undefined) {
        const entryClose = s.entryClose;
        const peak = s.peak;
        const stopHit =
          (entryClose !== null && close < entryClose * (1 - HARD_STOP_BPS / 10_000)) ||
          (peak !== null && close < peak * (1 - TRAIL_BPS / 10_000));
        if (stopHit) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
          s.peak = null;
          s.entryClose = null;
          s.toppedUp = false;
          s.scaleIn = null;
          s.coolUntil = batch.seq + COOLDOWN_BARS;
          continue;
        }
        if (!s.toppedUp && prev <= TOPUP_BPS && ret > TOPUP_BPS) {
          const room = weightRoom(symbol);
          if (room > TOPUP_MIN_ROOM) {
            const stake = state.equity / 4n;
            const amount = room < stake ? room : stake;
            if (tryBuy(symbol, amount)) s.toppedUp = true;
          }
        }
        continue;
      }

      // Flat: a fresh cross above the entry line, with the four-hour trend behind it.
      const trend = logReturn(s, TREND_BARS);
      const freshCross = prev <= ENTRY_BPS && ret > ENTRY_BPS;
      if (!freshCross || trend === null || trend <= 0) continue;
      if (batch.seq > lastEntrySeq) continue;
      if (batch.seq < s.coolUntil) continue;
      const heldCount = state.positions.size + newSymbols;
      if (heldCount >= caps.max_open_positions) continue;
      const slice = state.equity / 4n;
      const per = slice / BigInt(TRANCHES);
      if (tryBuy(symbol, per)) {
        newSymbols += 1;
        if (TRANCHES > 1) s.scaleIn = { per, left: TRANCHES - 1 };
        s.peak = close;
        s.entryClose = close;
        s.toppedUp = false;
      }
    }

    return orders.slice(0, caps.max_orders_per_bar);
  },
});
