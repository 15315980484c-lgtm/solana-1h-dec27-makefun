// agent-fun/bars-replay/v1 bot: newline-delimited JSON on stdin/stdout.
// Harness sends hello, then one batch per hourly bar, then done. The bot
// answers every batch with exactly one reply echoing its seq; orders in a
// reply fill at the next bar's open. Implemented directly from
// protocol.schema.json, no vendored SDK. Deterministic: no clock, no
// environment, no randomness, so two runs produce identical replies.

import { createInterface } from 'node:readline';
import { Strategy } from './strategy.ts';
import type { BookView, SymbolView } from './strategy.ts';

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}
interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}
interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

const MAX_SLIPPAGE_BPS = 300;
const HISTORY_CAP = 96;

let hello: Hello | null = null;
let orderCounter = 0;
const closes = new Map<string, number[]>();
const strategy = new Strategy();

function priceOf(bar: Bar, scale: number): number {
  return Number(BigInt(bar.c)) / 10 ** scale;
}

function buildBook(batch: Batch): BookView {
  const h = hello!;
  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const positions = new Map(batch.account.positions.map((p) => [p.symbol, p]));
  const symbols: SymbolView[] = [];
  for (const meta of h.symbols) {
    const history = closes.get(meta.symbol) ?? [];
    const pos = positions.get(meta.symbol);
    const qty = pos ? BigInt(pos.qty) : 0n;
    const price = history.length > 0 ? history[history.length - 1]! : 0;
    // value = qty / 10^qty_scale * price, expressed in quote units.
    const valueQuote =
      qty === 0n || price === 0
        ? 0n
        : BigInt(Math.floor((Number(qty) / 10 ** meta.qty_scale) * price * 10 ** h.capital.quote_scale));
    const costQuote = pos ? BigInt(pos.cost_quote_units) : 0n;
    const avgEntry =
      qty === 0n
        ? 0
        : Number(costQuote) / 10 ** h.capital.quote_scale / (Number(qty) / 10 ** meta.qty_scale);
    const weightCap = (equity * BigInt(h.caps.max_weight_bps)) / 10_000n;
    const weightRoomQuote = weightCap > valueQuote ? weightCap - valueQuote : 0n;
    symbols.push({
      symbol: meta.symbol,
      closes: history,
      qty,
      valueQuote,
      avgEntry,
      weightRoomQuote,
    });
  }
  return {
    cashQuote: cash,
    equityQuote: equity,
    minNotionalQuote: BigInt(h.fees.min_notional_quote_units),
    firstTradable: batch.seq === (h.warmup_bars ?? 0),
    symbols,
  };
}

function handleBatch(batch: Batch): void {
  const h = hello!;
  const scales = new Map(h.symbols.map((s) => [s.symbol, s.price_scale]));
  for (const bar of batch.bars) {
    const scale = scales.get(bar.symbol);
    if (scale === undefined) continue;
    const history = closes.get(bar.symbol) ?? [];
    history.push(priceOf(bar, scale));
    if (history.length > HISTORY_CAP) history.splice(0, history.length - HISTORY_CAP);
    closes.set(bar.symbol, history);
  }

  const warmingUp = batch.seq < (h.warmup_bars ?? 0);
  const intents = warmingUp ? [] : strategy.decide(buildBook(batch));
  const orders = intents.slice(0, h.caps.max_orders_per_bar).map((intent) => {
    orderCounter += 1;
    const client_id = `o${orderCounter}`;
    return intent.side === 'buy'
      ? {
          side: 'buy',
          client_id,
          symbol: intent.symbol,
          notional_quote_units: intent.notionalQuote.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }
      : {
          side: 'sell',
          client_id,
          symbol: intent.symbol,
          qty: intent.qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
  });
  process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type?: string };
  if (msg.type === 'hello') {
    hello = msg as Hello;
    if (hello.protocol !== 'agent-fun/bars-replay/v1') {
      throw new Error(`unsupported protocol ${hello.protocol}`);
    }
  } else if (msg.type === 'batch') {
    if (hello === null) throw new Error('batch before hello');
    handleBatch(msg as Batch);
  } else if (msg.type === 'done') {
    break;
  } else {
    throw new Error(`unknown message type ${String(msg.type)}`);
  }
}
lines.close();
process.stdin.destroy();
