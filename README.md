# Sharpest Six — Pump.fun Paper Sprint bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=bounty)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Ahmadmukafi/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-r1/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=bounty)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Ahmadmukafi/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-r1/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=bounty)

A selective momentum-breakout bot for the
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=bounty)
replay on [make.fun](https://make.fun).

## Strategy

- Only buys curves with broad, real inflow on the recent tape: several distinct buyers,
  buy volume dominating, net SOL flowing in, price rising but not yet parabolic, and no
  single wallet dominating the buying. Brand-new and illiquid curves are ignored.
- Small, rare, selective buys (0.04 SOL, always inside the 1%-of-real-reserve cap), at most
  two momentum positions at once and a long global pause between entries, so fees and churn
  cannot bleed the bankroll. Dev grading showed frequent momentum entries and pyramiding
  into strength both lose after fees; selectivity is the edge that survives.
- Mechanical exits: stop-loss, trailing stop after a run, one partial take-profit, fade exit
  when inflow reverses, and time stops for stagnant positions.
- Guardrail pacing: tracks completed ≥0.01 SOL round trips against elapsed time and fires
  small probes into liquid curves when behind pace, targeting 26 distinct coins.
- Drawdown brake: stakes halve after a 12% equity pullback from peak and new momentum
  entries stop past 20%, far inside the 50% max-drawdown guardrail.
- Fully deterministic: no clock, no randomness, no network.

## Layout

- `main.ts` — entrypoint run by the grader (`node /bot/main.ts`).
- `strategy.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte.

## License

MIT — see [LICENSE](LICENSE).
