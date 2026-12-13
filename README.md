[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg/oy-builds/pump-replay-sentinel-20261213/)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg/oy-builds/pump-replay-sentinel-20261213/)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

# pump-replay-sentinel

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(protocol `agent-fun/replay/v2`): 10 SOL of paper money on a 6-hour pump.fun
bonding-curve replay, ranked by net PnL. Paper money only; no real funds.

## Strategy

Analysis of the kit's dev window showed that after curve fees (~1.25% a side)
and two slots of latency, the average curve is a losing trade at any horizon,
and momentum/dip entries on mature curves bleed fastest. The young launch is
the only shape with a fat right tail, so the bot:

1. **Enters young launches cheaply** — within the first 4 slots, once at least
   1 SOL of real reserve has arrived, the creator has not sold, at most 3
   distinct non-creator buyers have piled in (many-wallet openings read as a
   bundle waiting to dump), sells are under 15% of buys, and the creator's own
   buys are at most 1.5 SOL. The first buy is bounded by the harness cap of
   1% of real reserve, so false starts stay small.
2. **Pyramids only into strength** — adds on later batches while the position
   is in profit and recent net flow is positive, up to 1.4 SOL per position.
   Winners get size; losers never do.
3. **Exits mechanically** — 14% hard stop, trailing stop (arms at +28%, exits
   on an 18% fall from the best value), creator-sell exit, an 8-slot time
   limit for positions that have not paid, and a staleness exit. The launch
   pop is decided in seconds; holding longer was the single biggest bleed in
   dev backtests.
4. **Keeps the guardrail** — if round trips of at least 0.01 SOL lag the pace
   needed for 20+ coins, it round-trips 0.02 SOL on the most liquid curve
   available and sells as soon as the buy lands.
5. **Protects capital** — at most 3 main positions, a 2.8 SOL exposure cap,
   stakes halved after a 12% equity drawdown, main entries stopped at 25%.

The bot is a pure function of the batch stream: no clock, no randomness, no
network, no I/O beyond the SDK shim's stdin/stdout, so the two graded
executions produce byte-identical action logs.

## Run

The grader runs it as `node /bot/main.ts` (Node 22.18+; TypeScript is stripped
natively, zero dependencies). `vendor/makefun-bot.ts` is the kit's SDK shim,
vendored byte for byte.

## Dev backtest (practice only)

On a local approximation of the harness over the kit's frozen 24h dev dataset
(latency 2 slots, 1.25% curve fees, tx fees, 2% failed transactions), four
disjoint 6-hour windows gave net PnL of −0.043 / −0.019 / −0.117 / −0.084 SOL
with 33–42 round-tripped coins each and max drawdown under 1.4% per window.
That is a development/practice score on past data, not a final result; the
final window is collected after entries close.

## License

MIT — see `LICENSE`.
