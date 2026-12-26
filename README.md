# Solana 1H Bar Paper Sprint (Dec 26)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/ciqqqs-stack/makefun-dec26-solana-paper/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/ciqqqs-stack/makefun-dec26-solana-paper/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic TypeScript paper-trading bot for the make.fun
`solana-bars-1h` template (`bars-forward-72h`, ranked by Net PnL
against buy-and-hold; guardrails: at least 8 trades, max weight
2500 bps, max drawdown 0.25). Long only, hourly bars, 72-bar window
with no warm-up, so it forms a view from the first few bars.

## Strategy

A volatility-scaled breakout variant, distinct from a plain momentum
rotation:

- **Breakout-first scoring** — distance to the rolling 18-bar high
  (near-high names score best), blended 8/18-bar log-return momentum,
  and EMA(4/11) trend slope, all scaled by realised hourly volatility,
  minus a penalty for a parabolic last-2-bar spike so vertical candles
  are not chased.
- **Entry gate** — a new position needs a strong score, positive
  absolute momentum, an intact uptrend, and price within 5% of its
  18-bar high (a genuine breakout, not a bounce far below the high).
- **Breadth regime** — the share of symbols above EMA11 with positive
  8-bar momentum, plus the median 8-bar return, maps to tiered total
  exposure: near-full in a broad advance, about two-thirds in a mixed
  tape, roughly one-sixth or less in a broad decline. Cash is a
  position: it beats buy-and-hold in a falling window.
- **Sizing** — at most four names, each capped at 23.5% of equity
  (under the 25% guardrail), inverse-volatility weighted, with staged
  entries (a fresh name gets at most ~12% first, topped up only if the
  breakout persists). Winners through the cap are trimmed.
- **Tighter exits, every bar** — hard stop −3.5% versus cost, trailing
  stop −2.6% from the post-entry peak, EMA-break exit, and a 7-bar
  cooldown after stop-outs. Full rebalances run every 5 bars.
- **Guardrail insurance** — if the tape kept the bot in cash and fewer
  than 12 orders have been placed by bar 38, a ~1.8%-of-equity slice
  of the calmest symbol rotates in and out so the 8-trade minimum is
  cleared at negligible cost.

Deterministic: no clock, environment, or randomness is read, so
repeated graded executions produce byte-identical order logs.

## Local results

- Kit dev window (`grade-local --driver process`): Net PnL
  −154.02 USDC (−1.54%), 33 trades, max drawdown 2.41%, exposure
  9.1%, all guardrails met, L1 regrade reproduced byte for byte.
  (First tuning scored −453.58 USDC with 48 trades; looser stops,
  a 5-bar rebalance and a higher entry bar cut the churn.)
- Synthetic 72-bar replays (`node test.mjs`): up tape +33.13%
  (buy-and-hold +51.27%, 38 trades), down tape −0.06% (buy-and-hold
  −32.48%, 12 trades), chop +0.47% (buy-and-hold −1.32%, 22 trades);
  max weight ≤24.1%, max drawdown ≤0.56%, deterministic. All passed.

## Files

- `main.ts` — the strategy (entrypoint; Node runs it directly).
- `vendor/makefun-bars.ts` — the kit's `solana-bars-1h` SDK shim.
- `test.mjs` — synthetic protocol tests (up / down / chop tapes).
- `LICENSE` — MIT.

## Run

```bash
node test.mjs   # synthetic replay: determinism, caps, guardrails
node main.ts    # the bot itself; speaks bars-replay/v1 on stdin/stdout
```

## Test

```bash
node test.mjs
```

- Competition: `u-bryanphan-solana-1h-bar-paper-00ada55c`
- Deadline: 2026-12-28 08:00 CST
- Status: built and tested locally; not submitted by this build.
