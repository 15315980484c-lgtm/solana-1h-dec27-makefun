// Pure, deterministic dip-buying mean-reversion logic for hourly bars.
// No clock, no randomness, no I/O: the same bar history always yields the
// same orders, and every decision uses only bars already seen (no lookahead).

export interface SymbolView {
  symbol: string;
  /** Close prices in quote units per asset unit, oldest first, latest last. */
  closes: number[];
  /** Held quantity in raw qty units (0n when flat). */
  qty: bigint;
  /** Current position value in quote units at the latest close. */
  valueQuote: bigint;
  /** Average entry price (quote per unit, fees included), 0 when flat. */
  avgEntry: number;
  /** Room left under the per-symbol weight cap, in quote units. */
  weightRoomQuote: bigint;
}

export interface BookView {
  cashQuote: bigint;
  equityQuote: bigint;
  minNotionalQuote: bigint;
  /** True on the first tradable batch (after any warm-up). */
  firstTradable: boolean;
  symbols: SymbolView[];
}

export type Intent =
  | { side: 'buy'; symbol: string; notionalQuote: bigint }
  | { side: 'sell'; symbol: string; qty: bigint };

export const PARAMS = {
  smaWindow: 24,
  fastWindow: 6,
  minHistory: 8,
  // A dip must sit at least this far below the slow mean (bps), scaled up
  // when hourly volatility is high so noise alone never triggers a buy.
  dipFloorBps: 150,
  dipVolMultiple: 1.4,
  // Volatility filter: skip dead markets and disorderly ones.
  volMinBps: 12,
  volMaxBps: 380,
  // Do not catch a knife: skip if the last 6 hours already fell this much.
  crashGuardBps: -650,
  // Position sizing caps, as bps of equity.
  starterBps: 800,
  dipBaseBps: 1100,
  dipMaxBps: 2200,
  cashReserveBps: 400,
  // Exits.
  stopLossBps: -260,
  takeProfitBps: 280,
  overextendedBps: 320,
  maxHoldBars: 48,
  cooldownBars: 8,
} as const;

export function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return xs.length === 0 ? 0 : s / xs.length;
}

export function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return Math.sqrt(s / (xs.length - 1));
}

/** Hourly log-return volatility of the recent window, in bps. */
export function volatilityBps(closes: number[], window: number): number {
  const tail = closes.slice(-(window + 1));
  const rets: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    const prev = tail[i - 1]!;
    const cur = tail[i]!;
    if (prev > 0 && cur > 0) rets.push(Math.log(cur / prev));
  }
  return stdev(rets) * 10_000;
}

export interface Signal {
  deviationBps: number;
  volBps: number;
  fastReturnBps: number;
  dipThresholdBps: number;
  isDip: boolean;
  volOk: boolean;
}

export function signalFor(closes: number[]): Signal | null {
  if (closes.length < PARAMS.minHistory) return null;
  const price = closes[closes.length - 1]!;
  if (!(price > 0)) return null;
  const slow = mean(closes.slice(-PARAMS.smaWindow));
  const deviationBps = ((price - slow) / slow) * 10_000;
  const volBps = volatilityBps(closes, PARAMS.smaWindow);
  const back = closes[Math.max(0, closes.length - 1 - PARAMS.fastWindow)]!;
  const fastReturnBps = back > 0 ? ((price - back) / back) * 10_000 : 0;
  const dipThresholdBps = Math.max(PARAMS.dipFloorBps, PARAMS.dipVolMultiple * volBps);
  return {
    deviationBps,
    volBps,
    fastReturnBps,
    dipThresholdBps,
    isDip: deviationBps <= -dipThresholdBps,
    volOk: volBps >= PARAMS.volMinBps && volBps <= PARAMS.volMaxBps,
  };
}

/** Dip size in bps of equity: deeper dips (vs threshold) buy more, capped. */
export function dipSizeBps(sig: Signal): number {
  const depth = Math.abs(sig.deviationBps) / Math.max(1, sig.dipThresholdBps);
  const scaled = PARAMS.dipBaseBps * Math.min(2, Math.max(0.75, depth));
  return Math.min(PARAMS.dipMaxBps, Math.round(scaled));
}

export class Strategy {
  #holdBars = new Map<string, number>();
  #cooldownUntil = new Map<string, number>();
  #bar = 0;

  decide(book: BookView): Intent[] {
    this.#bar += 1;
    const intents: Intent[] = [];
    let spendable = book.cashQuote - (book.equityQuote * BigInt(PARAMS.cashReserveBps)) / 10_000n;
    if (spendable < 0n) spendable = 0n;

    for (const view of book.symbols) {
      const sig = signalFor(view.closes);
      if (sig === null) continue;
      const price = view.closes[view.closes.length - 1]!;

      if (view.qty > 0n) {
        const held = (this.#holdBars.get(view.symbol) ?? 0) + 1;
        this.#holdBars.set(view.symbol, held);
        const pnlBps = view.avgEntry > 0 ? ((price - view.avgEntry) / view.avgEntry) * 10_000 : 0;
        const exit =
          pnlBps <= PARAMS.stopLossBps ||
          (pnlBps >= PARAMS.takeProfitBps && sig.deviationBps > 40) ||
          sig.deviationBps >= PARAMS.overextendedBps ||
          (held >= PARAMS.maxHoldBars && sig.deviationBps > -20);
        if (exit) {
          intents.push({ side: 'sell', symbol: view.symbol, qty: view.qty });
          this.#holdBars.set(view.symbol, 0);
          this.#cooldownUntil.set(view.symbol, this.#bar + PARAMS.cooldownBars);
          continue;
        }
        // Add only on a fresh, deeper dip while well under the size cap.
        const weightBps =
          book.equityQuote > 0n ? Number((view.valueQuote * 10_000n) / book.equityQuote) : 0;
        if (!sig.isDip || !sig.volOk || weightBps >= PARAMS.dipMaxBps - 300) continue;
        const add = this.#buyAmount(book, view, Math.round(dipSizeBps(sig) / 2), spendable);
        if (add !== null) {
          intents.push(add);
          spendable -= add.notionalQuote;
        }
        continue;
      }

      this.#holdBars.set(view.symbol, 0);
      if (this.#bar < (this.#cooldownUntil.get(view.symbol) ?? 0)) continue;
      if (!sig.volOk || sig.fastReturnBps <= PARAMS.crashGuardBps) continue;

      if (sig.isDip) {
        const buy = this.#buyAmount(book, view, dipSizeBps(sig), spendable);
        if (buy !== null) {
          intents.push(buy);
          spendable -= buy.notionalQuote;
        }
      } else if (book.firstTradable && sig.deviationBps > -30 && sig.fastReturnBps > -150) {
        // Starter tranche only when price is not already rolling over, so
        // the book carries some exposure while waiting for dips.
        const buy = this.#buyAmount(book, view, PARAMS.starterBps, spendable);
        if (buy !== null) {
          intents.push(buy);
          spendable -= buy.notionalQuote;
        }
      }
    }
    return intents;
  }

  #buyAmount(
    book: BookView,
    view: SymbolView,
    sizeBps: number,
    spendable: bigint,
  ): { side: 'buy'; symbol: string; notionalQuote: bigint } | null {
    let amount = (book.equityQuote * BigInt(sizeBps)) / 10_000n;
    if (amount > view.weightRoomQuote) amount = view.weightRoomQuote;
    if (amount > spendable) amount = spendable;
    if (amount < book.minNotionalQuote || amount <= 0n) return null;
    return { side: 'buy', symbol: view.symbol, notionalQuote: amount };
  }
}
