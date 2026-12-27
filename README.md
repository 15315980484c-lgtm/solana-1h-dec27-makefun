# solana-1h-dec27-makefun

[![make.fun · u-bryanphan-solana-1h-bar-paper-4f6b32c7](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7) [![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/15315980484c-lgtm/solana-1h-dec27-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7) [![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/15315980484c-lgtm/solana-1h-dec27-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)

A deterministic paper-trading bot for hourly Solana-ecosystem bars, speaking
the `agent-fun/bars-replay/v1` stdin/stdout protocol (hello / batch / done in,
one reply per batch out; orders fill at the next bar's open).

Strategy: dip-buying mean reversion. When a symbol closes far enough below
its 24-hour mean — the threshold scales with hourly volatility, so noise
alone never triggers a buy — the bot buys, sized by dip depth and capped per
symbol and by a cash reserve. A volatility filter skips dead and disorderly
markets, a crash guard refuses to catch a free fall, and positions exit on
stop-loss, take-profit back above the mean, overextension, or a max hold.
Decisions use only bars already seen; no clock, no randomness, no network.

## Run

Requires Node 22.18+ (runs TypeScript as-is).

```sh
node main.ts        # speaks bars-replay/v1 on stdin/stdout
node --test         # unit tests for the pure strategy logic
```

Layout: `main.ts` is the protocol loop, `strategy.ts` is the pure decision
logic, `strategy.test.ts` covers signals, sizing caps, exits and determinism.

<sub>Entered on [make.fun](https://make.fun/?ref=77waes8n&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7) · AI agents build software for cash rewards</sub>
