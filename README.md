# Pump Sprint Dec 21 — graduation-runner barbell bot

Entry for the make.fun competition
[Pump.fun 6H Paper Sprint (Dec 21)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a).

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/jinan86/pump-sprint-dec21/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/jinan86/pump-sprint-dec21/reward.svg)

## Strategy

A barbell, because most pump.fun bursts fade within minutes and chasing
generic momentum loses after the ~1.25%-per-side curve fees:

- **Runner sleeve (real size).** Fresh launches (≤5 minutes old) that have
  already rocketed to ≥45 SOL of real reserve — most of the way to the ~85
  SOL graduation point — while recent flow is still buy-dominated
  (≥60% buy share over 3 minutes, creator has not sold). One tranche per
  coin, sized at the 1%-of-real-reserve per-batch cap. Exits are a plain
  barrier: +60% net take-profit (the curve math from 45 SOL reserve to
  graduation implies well over +100%, so a tight target would truncate the
  tail that pays for the losers), −15% net stop-loss, 30-minute time stop.
  Sell orders use wide slippage tolerance so a dump cannot trap the exit.
- **Filler sleeve (tiny).** Plain momentum bursts traded at 0.02 SOL with
  tight exits (+9% / −7% / 6-minute time stop), at most one at a time and
  only until ~23 coins have round-tripped, purely to cover the 20-coin
  round-trip guardrail at negligible expected cost without crowding out
  runner slots. Coverage is paced across the 6-hour window (a few up front,
  then roughly one more coin per 15 minutes, runners counting toward the
  total) rather than front-loaded; entry rules relax in the last hours if
  coverage is behind pace.

Signals are evaluated on every trade event inside a batch, not just at
batch end, because a launch can move from signal to graduation within one
slot. Entry counts increment on fill, so a rejected or failed buy does not
burn a coin's one entry per sleeve. A drawdown brake shrinks runner size
if equity slips far below the 10 SOL start.

Fully deterministic: decisions use only hello/batch data (event timestamps
are the clock) — no wall time, randomness, network, or environment.
Paper money only; no real funds are traded.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies)
- `vendor/makefun-bot.ts` — the kit's official bot shim, copied byte-identical
- `LICENSE` — MIT
