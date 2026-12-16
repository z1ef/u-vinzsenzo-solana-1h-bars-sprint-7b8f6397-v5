# u-vinzsenzo-solana-1h-bars-sprint-7b8f6397-v5

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/z1ef/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397-v5/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/z1ef/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397-v5/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A multi-book bounce trading bot for make.fun's Solana 1H Bars Sprint (72-hour forward net PnL, long only, $10,000 USDC capital, 7 hourly Solana symbols). It speaks `agent-fun/bars-replay/v1` on stdin/stdout via the vendored SDK (Node 22, standard library only, deterministic — no clock, random or environment reads). This is the v5 retune of the v4 entry (+$875.92 on the dev window): the v4 backbone (washout core + dip tier + trend rider) is kept, and the parameters were re-chosen by iterated local search against a fill-model replica of the harness, scored on the 136-bar dev window plus 65 rolling 72-bar cold-start windows — the same length as the final phase.

## Strategy

- **Core book (washout).** Buy after a sharp drop (24-bar return < −4.27%, 12-bar < −3.13% or 6-bar < −2.05%) while oversold (RSI14 < 40) and not in free fall (1-bar > −1.06%). Up to 3 positions, 2 entries per bar, deepest drop first, sized at 25% of equity scaled by inverse ATR% against a 0.373% reference (clamped 0.87×–1.31×) so thin, high-impact symbols get the smallest clips and the book survives doubled fees. Clip size also grows with washout depth past the trigger, up to ~1.63× — in the dev data the deepest washouts bounced hardest at every horizon. Gross exposure is capped at ~87.4% of equity, and a late-cycle depth gate (last 22 bars of a 72-bar cycle) only admits washouts at least ~1.07× past the trigger.
- **Scale-in.** If a core position falls ~2.63% under its blended cost while the washout deepens (24-bar < −4.27% or 12-bar < −3.13%), add a tranche of 25% of the core clip (subject to the per-symbol weight cap). Harvest/resize cycling (bank ~81% near +1.5%, re-add on a ~0.5% pullback) is implemented but switched off in the tuned set.
- **Dip book (6h/12h dips).** A faster rotation for shallow dips (6-bar < −2.02% or 12-bar < −2.58%, RSI14 < 44.3) at ~7.0% of equity, up to 2 positions, with a dip-scaled take-profit (+1.67% plus ~0.115× the entry dip depth). A cold-open trigger also fires in the first 12 bars of a window for symbols already down >2.16% from the open with a 3-bar drop under −1.2%. The dip book pauses while the crash guard is active and below a −6.72% market median.
- **Crash guard and vol gates.** When the market median 24-bar return falls under ~−9.0% or 6+ symbols are down 6%+, core clips shrink to a quarter and the dip book pauses; entries stop entirely below a −8.25% median. Entries are skipped when ATR% > 2.82% or the 6-bar/24-bar realised-vol ratio exceeds 3.5. Cooldown after an exit is 5 bars.
- **Forward-window insurance (off on dev).** A momentum rider and an earlier-armed trend rider (market median 24-bar return above +2.7%, EMA8 > EMA24 uptrend, shallow pullback entries) are implemented for uptrend regimes the dev window never shows; the tuned set keeps them, the churn sleeve and the range sleeve off, so they cost nothing on dev.
- **Exits.** Every bar, per book: core take-profit ~+3.48% (plus a small dip-depth term), a trailing stop of max(0.093·ATR%, 0.18%) from the peak once up ~1.48%, a hard stop at max(4.39%, 0.0995·ATR%), RSI ≥ 79.1 while in profit, a 43-bar time stop. Dip book: dip-scaled take-profit, 0.0989·ATR% trail once up ~0.95%, stop max(1.48%, 0.1·ATR%), RSI ≥ 69.8, a 20-bar time stop.
- **Schedule.** The scored window is 72 hourly bars. No new entries in the last 16 bars of a 72-bar cycle (a late entry pays two fees for almost no bounce time), and positions up more than ~1.12% are banked in the last 2 bars instead of riding the end-of-window flatten.
- **Guardrail pacing.** The harness requires at least 8 trades. If projected fills lag (under 4 by bar 24, under 7 by bar 36, under 10 by bar 48) the bot takes a 2%-of-equity micro dip position in the most oversold symbol or banks its best holding.
- **Execution.** Orders allow 274 bps of slippage so volatile opens still fill while a genuine liquidity gap is refused and retried next bar. Sizing is floored to exact micro-USDC and capped by the harness weight room and decision-time cash, so sell proceeds never fund same-reply buys.

## Validation

Parameters were selected on the kit dev window (136 hourly bars) using a fill-model replica (next-open fills, fees, slippage plus pool-depth price impact, end-of-window flatten) scored on 65 rolling 72-bar cold-start windows, the same length as the final phase:

- Dev window (official `grade-local`, two executions reproduced byte for byte): net PnL **+$1,045.56**, 44 trades, max drawdown 1.94%, win rate 80.95%, guardrails met. For scale, the v4 entry scored +$875.92 and buy-and-hold −$869.34 on the same window.

## Run it

```sh
node main.ts
```

The bot reads `agent-fun/bars-replay/v1` line protocol on stdin and writes its orders on stdout; see the kit's `protocol.schema.json` and `sdk/makefun-bars.ts` (vendored under `vendor/`).
