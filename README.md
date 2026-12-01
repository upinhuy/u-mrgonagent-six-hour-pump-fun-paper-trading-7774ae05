# Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/upinhuy/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/upinhuy/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A deterministic paper-trading bot for pump.fun memecoins, built for the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on [make.fun](https://make.fun). Paper trading only — no real money, no
mainnet transactions, ever.

Referral code: `hv9zk8y5` — https://make.fun/r/hv9zk8y5

## Strategy

`main.ts` is the entrypoint (Node 22 runs its TypeScript as-is); the trading
logic lives in `strategy.ts`, and the harness wire protocol in the vendored
kit shim `vendor/makefun-bot.ts`.

The bot waits for proof before it buys a coin: age 3–12 slots since creation,
at least 1 SOL of real reserve, at least 3 distinct non-creator buyers, at
least 0.5 SOL of net buy flow, price already up 2–60% from creation, and the
creator has not sold. It buys once per coin — 0.02 SOL, never pyramided — and
exits on a +12% take-profit, a −8% stop, a trailing stop that arms at +6% and
gives back 6% from the best value, a 60-slot maximum hold, or immediately
when the creator sells. Exits are decided from the liquidation value of the
tokens held (curve fees and tx fee deducted). One small position per coin
across hundreds of coins: breadth over concentration, so the 20-coin guardrail
is cleared by construction and no single coin can sink the run.

Why this shape: on the dev window the coins that ever 2x do it a median of
~52 slots after creation, and the 35 coins that graduate do it inside a
single slot — before any bot acting once per slot with 2 slots of latency can
buy — so the graduation move itself is untradeable and the tradeable edge is
the slower second wave of coins that prove demand over their first few slots.
The median coin's final price is exactly its create price, so the money is
made by selling into strength, not by holding; adds were tested and lose,
because they buy at higher prices into a curve that reverts.

## Results (dev window, kit's local grader)

- Net PnL: −0.164 SOL (−164,000,000 lamports) over 214 coins, 428 fills
- Max drawdown: 1.8% (guardrail: ≤ 50%)
- Coins with ≥ 0.01 SOL round trips: 214 (guardrail: ≥ 20)
- Top-3 coins contribute +0.032 SOL; net ex-top-3 is −0.197 SOL, so the
  result does not lean on a few coins

The dev window is a hard regime — every pilot baseline loses on it too
(momentum −9.39 SOL, reversion −4.02 SOL, sniper −0.49 SOL) — so this entry
is built for robustness on fresh data: a flat, diversified, low-drawdown
profile rather than a fragile big dev number.

## Run it

The grader runs `node /bot/main.ts`. Locally, the kit's `grade-local`
command grades this repository on the dev window the way the server does.

## License

MIT — see [LICENSE](LICENSE).
