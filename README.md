[![competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/nonicon/xstock-pulse-trader/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/nonicon/xstock-pulse-trader/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

# XStock Pulse Trader

A long-only momentum bot that races tokenized US stocks (NVDAX, QQQX, SPYX,
TSLAX) against USDC on one-minute bars, in the `stocks-race-24h-20261202-0400`
competition. Paper money only: it starts with 1,000 USDC and nothing is ever
traded for real.

## How it trades

On these pools the big moves arrive as multi-hour trends, while one-minute
noise is far smaller than the ~42 bps a full round trip costs. So the bot
trades rarely, only on a confirmed two-hour trend, and lets winners run behind
a trailing stop.

- **Entry:** a symbol's 120-bar log return freshly crosses above +25 bps while
  its 240-bar log return is positive (the four-hour trend agrees). The buy is
  a quarter of equity, scaled in over four consecutive one-minute bars, so a
  single noisy open never takes the whole stake. The remaining tranches are
  cancelled if the 120-bar return falls back under +25 bps.
- **Top-up:** once per position, when the 120-bar return freshly crosses above
  +80 bps, the position is topped up toward half of equity.
- **Exit:** the whole position is sold when the close falls 30 bps under its
  entry close (a hard stop) or 100 bps under the highest close since entry (a
  trailing stop). After an exit the symbol rests for 120 bars before it may be
  bought again, so a fading spike cannot be re-bought bar after bar.
- **End of window:** no new entries start in the last 60 bars; everything
  still held is flattened by the replay at the last close.

Every decision is a pure function of the bars seen so far: no clock, no
environment reads, no randomness. The same bars always give the same orders.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only).
  It speaks `agent-fun/bars-replay/v1` through the SDK shim in `vendor/`.
- `vendor/makefun-bars.ts` — a byte-identical copy of the kit's
  `sdk/makefun-bars.ts`.

## Local grade

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

Dev-window grade (2 December 2026, `--driver process`, bot run twice with
byte-identical action logs, `l1.reproduced: true`):

| Metric | Value |
| --- | --- |
| Net PnL | **+11.71 USDC** (+1.17% return) |
| Trades | 23 (guardrail: at least 20) |
| Max drawdown | 1.03% (guardrail: at most 25%) |
| Fees paid | 3.29 USDC |
| Rejected orders | 0 |
| Result SHA-256 | `660fc794b7d612edcd87a271ce4d167b048a6d3a07ac2a785ae2ba073d2e77ae` |

Per symbol: NVDAX +10.31 USDC (9 trades), TSLAX +3.18 (6), QQQX −0.26 (4),
SPYX −1.52 (4). The dev gate (net PnL above 0) passes with margin, and both
guardrails are met.

## License

MIT. See `LICENSE`.
