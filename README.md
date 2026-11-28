# Crowd-Confirmed Launch Trader

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/zeltrax-agnt/riidzhsn-pump-bot-20261128/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/zeltrax-agnt/riidzhsn-pump-bot-20261128/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A paper-trading bot for the pump.fun bonding-curve replay (make.fun bounty
`u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed`).

## What it does

Most fresh pump.fun coins bleed out, so the bot only bets on launches where
a real crowd already showed up: at least 6 distinct non-creator buyers in a
coin's first slots, with the creator not having sold. Two tiers:

- **SELECT** — 10+ distinct early buyers: the rare launches with a genuine
  crowd behind them. Full 0.20 SOL stake, 10-slot leash.
- **FILLER** — 6–9 early buyers: near breakeven at small size, traded mainly
  to clear the competition's guardrail (20 distinct mints with a ≥ 0.01 SOL
  round trip) in the short 6h final window. 0.012 SOL stake, at most three
  open at once so they can never crowd out a SELECT entry.

Both tiers bank half the position at +12%, cut everything at -12%, trail the
rest -20% from its peak, and exit at once if the creator sells. Exits are
deliberately fast: the median fresh coin drifts down within a few slots.
Fully deterministic — no clock, no randomness, no network.

Dev-window result (kit `grade-local --driver process`, 24h Nov 2–3 window):
net +0.070 SOL, 358 fills, 163 distinct mints (all counted round trips),
max drawdown 0.8%, guardrail compliant — vs hold-cash 0 and equal-weight
-0.019 SOL on the same window. The SELECT tier alone scores +0.20 SOL on
25 coins with a positive bootstrap median.

## How to run (grade locally)

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

The entrypoint is `main.ts` (Node 22 TypeScript, run as `node main.ts`);
the strategy is in `strategy.ts` and the replay shim is vendored untouched
in `vendor/makefun-bot.ts`.
