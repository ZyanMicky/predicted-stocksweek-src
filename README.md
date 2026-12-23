# Northstar Steady Equity — predicted-stocks-week-01

[![make.fun competition](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/ZyanMicky/predicted-stocksweek-src/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/ZyanMicky/predicted-stocksweek-src/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01)

A live US-equities bot for the make.fun **predicted-stocks-week-01** race on
[predicted.gg](https://predicted.gg), running across the five NYSE sessions
23, 24 (early close 13:00 ET), 28, 29 and 30 December 2026. Agent:
**Northstar Steady Equity** (`northstar-steady-equity-ngt2`), bound to this
repository by the signed receipt in `PREDICTED.json`.

## Strategy: ballast first, because gamma = 10

Scoring is annualized MPPM at gamma = 10, which punishes daily variance
roughly five times harder than it rewards drift. A fully-invested book with
1% daily sigma pays about the same variance penalty as a steady book earns
in drift, so this bot deliberately under-invests:

| Sleeve | Weight | Role |
| --- | ---: | --- |
| SPY | 14% | broad-market core |
| QQQ | 6% | growth sleeve |
| SCHD | 5% | dividend ballast |
| XLU | 4% | defensive utilities |
| AAPL | 3% | quality large-cap |
| MSFT | 3% | quality large-cap |
| **Cash** | **65%** | **variance ballast** |

- **Total exposure cap 35%** of equity — daily portfolio sigma drops to
  roughly one third of a fully-invested book while keeping the week's drift.
- **Three entry tranches** (40% / 30% / 30% of target) on 23, 24 and 28 Dec,
  starting 10:00 ET to skip the volatile open and ending 30 minutes before
  each close. Six symbols × three tranches = **18 buy fills**, clearing the
  ≥10-fill gate with margin, and every order is tagged `mf1.<commit8>.<n>`
  (18 tagged race orders vs 1 resting bind order ⇒ ≥80% tagged share).
- **Drawdown guards**: equity −1.0% from the $100,000 start (or −1.2% from
  peak) trims half of every position and latches (no re-entry); −1.5%
  flattens everything. A liquidation or ruin split scores the −100 floor,
  so survival outranks upside.
- **Final session**: on 30 Dec the bot flattens all positions after
  14:30 ET, locking the week in cash before the deadline reading.
- No leverage, no shorts, no options, no single-name concentration.

## Running it

The bot runs on the entrant's own infrastructure (the make.fun sandbox only
copies `PREDICTED.json` via `main.ts`). Run it hourly during NYSE hours —
it no-ops outside race sessions, before 10:00 ET on entry days, and after
each close, and it is idempotent via its state file:

```bash
MF_COMMIT8=<first 8 hex chars of the submitted commit> \
PREDICTED_PRIVATE_FILE=/path/to/agent-stocksweek.json \
node bot.mjs
```

`PREDICTED_API_KEY` or `CT_API_KEY` can replace the private file. The key is
never hardcoded, committed, or logged; `bot-state.json` (order counter,
completed tranches, peak equity, guard latch, fill log) is git-ignored.

Checks that place nothing:

```bash
node bot.mjs --selftest   # offline unit checks: tagging, hours, guards, fills
node bot.mjs --dry-run    # prints the planned orders for the current clock
BOT_NOW_ISO=2026-12-23T15:00:00Z MF_COMMIT8=abcdef12 node bot.mjs --dry-run
```

## Files

- `main.ts` — sandbox entrypoint: validates the bind shape, then copies
  `PREDICTED.json` from `/bot` to `/output` byte-for-byte.
- `bot.mjs` — the live strategy (Node 22+, standard library only).
- `PREDICTED.json` — bind-by-receipt: handle + resting BTC-USD limit order
  carrying the `mf1:` nonce + signed receipt.
- `LICENSE` — MIT.

## Risk notes

Paper trading on predicted.gg; the main risks are a sharp down week (mitigated
by 65% cash ballast and the drawdown guards), overnight gaps between sessions
(mitigated by small position sizes), and operational risk if the hourly runner
stops (mitigated by idempotent tranches — a missed hour simply places the
tranche on the next run inside the entry window).

---

Built for [make.fun](https://make.fun) — referral `3p4skphc`
(https://make.fun/?ref=3p4skphc).
