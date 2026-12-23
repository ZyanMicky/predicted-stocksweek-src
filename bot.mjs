// Northstar Steady Equity — live bot for predicted-stocks-week-01 (predicted.gg).
//
// Objective: annualized MPPM(gamma=10) over five NYSE sessions. Gamma=10
// punishes daily variance roughly five times harder than it rewards drift,
// so this bot deliberately trades like a ballasted ship, not a speedboat:
//
//   * Total equity exposure capped at 35% of account equity; the other 65%
//     stays in cash as ballast, cutting daily portfolio sigma to ~1/3 of a
//     fully-invested book while keeping most of the week's drift.
//   * Diversified, low-beta tilt: SPY core, QQQ growth sleeve, SCHD/XLU
//     defensive ballast, small AAPL/MSFT quality names. No NVDA-sized
//     single-name variance, no leverage, no shorts, no options.
//   * Entries are sliced into three tranches across the first three
//     sessions (40% / 30% / 30% of target), which both averages entry price
//     and produces >= 10 window fills (6 symbols x 3 tranches = 18 buys).
//   * Drawdown guards: equity -1.0% from start (or -1.2% from peak) trims
//     half of every position; -1.5% flattens everything. A liquidation or
//     ruin split scores the -100 floor, so survival outranks upside.
//   * Final session (2026-12-30) flattens after 14:30 ET, locking the week
//     in cash before the 17:13 ET deadline reading.
//
// Every order is tagged client_order_id = mf1.<commit8>.<n> with a persisted
// monotonic counter, so tagged_orders / orders_accepted stays >= 80% even
// counting the resting mf1: bind order (18 tagged buys vs 1 bind order).
//
// Usage (coordinator runs this hourly during NYSE hours; it no-ops outside):
//   MF_COMMIT8=<first8 of submitted commit> \
//   PREDICTED_PRIVATE_FILE=/path/to/agent-stocksweek.json \
//   node bot.mjs
// or PREDICTED_API_KEY=<key> / CT_API_KEY=<key> instead of the private file.
//   node bot.mjs --dry-run     # plan only, places nothing, needs no key
//   node bot.mjs --selftest    # offline unit checks, exits non-zero on fail
// Optional env: BOT_STATE (state file path), BOT_NOW_ISO (clock override
// for dry-run tests), PREDICTED_API_URL (default https://api.predicted.gg).
// The API key is never hardcoded and never written to state or logs.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const API_URL = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

// Target weights as a fraction of account equity. Sum = 0.35 (cash ballast 65%).
export const TARGETS = [
  { symbol: "SPY", weight: 0.14 },
  { symbol: "QQQ", weight: 0.06 },
  { symbol: "SCHD", weight: 0.05 },
  { symbol: "XLU", weight: 0.04 },
  { symbol: "AAPL", weight: 0.03 },
  { symbol: "MSFT", weight: 0.03 },
];
export const MAX_EXPOSURE = 0.35;

// NYSE sessions in the race window (America/New_York). Dec 24 closes 13:00 ET.
export const SESSIONS = {
  "2026-12-23": { close: "16:00", tranche: 0.4 },
  "2026-12-24": { close: "13:00", tranche: 0.3 },
  "2026-12-28": { close: "16:00", tranche: 0.3 },
  "2026-12-29": { close: "16:00", tranche: 0 },
  "2026-12-30": { close: "16:00", tranche: 0, flattenAfter: "14:30" },
};
const OPEN = "09:30";
const ENTRY_AFTER = "10:00"; // skip the volatile first half hour
const TRIM_DRAWDOWN = 0.01; // -1.0% equity from start -> halve
const PEAK_DRAWDOWN = 0.012; // -1.2% from peak equity -> halve
const FLATTEN_DRAWDOWN = 0.015; // -1.5% -> flat
const START_EQUITY = 100000;

export function etParts(now) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

export function sessionState(now) {
  const { date, hm } = etParts(now);
  const s = SESSIONS[date];
  if (!s) return { date, hm, open: false, reason: "not a race session day" };
  if (hm < OPEN) return { date, hm, open: false, reason: "before NYSE open" };
  if (hm >= s.close) return { date, hm, open: false, reason: "after NYSE close" };
  return { date, hm, open: true, session: s };
}

// Fractional-share quantities: trim float noise, keep venue precision.
export function fmtQty(q) {
  return String(Number(q.toFixed(9)));
}

export function tagFor(commit8, n) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error(`commit8 must be 8 lowercase hex chars, got: ${commit8}`);
  return `mf1.${commit8}.${n}`;
}

// Pure planning: given equity, positions and what tranches already ran,
// return the list of orders to place this run. No I/O, fully testable.
export function planOrders({ now, equity, positions, doneTranches, guard }) {
  const st = sessionState(now);
  if (!st.open) return { action: "noop", reason: st.reason, orders: [], st };
  const pos = new Map(positions.map((p) => [p.symbol, p]));

  if (guard === "flatten" || (st.session.flattenAfter && st.hm >= st.session.flattenAfter)) {
    const orders = TARGETS.filter((t) => (pos.get(t.symbol)?.qty ?? 0) > 0)
      .map((t) => ({ symbol: t.symbol, side: "sell", qty: fmtQty(pos.get(t.symbol).qty), why: "flatten" }));
    return { action: orders.length ? "flatten" : "noop", reason: guard === "flatten" ? "drawdown guard" : "final-session flatten", orders, st };
  }
  if (guard === "trim") {
    const orders = TARGETS.filter((t) => (pos.get(t.symbol)?.qty ?? 0) > 0)
      .map((t) => ({ symbol: t.symbol, side: "sell", qty: fmtQty(pos.get(t.symbol).qty / 2), why: "trim-half" }));
    return { action: orders.length ? "trim" : "noop", reason: "drawdown guard", orders, st };
  }

  const frac = st.session.tranche;
  if (!frac) return { action: "hold", reason: "no tranche scheduled today; guards only", orders: [], st };
  if (doneTranches.includes(st.date)) return { action: "hold", reason: `tranche ${st.date} already placed`, orders: [], st };
  if (st.hm < ENTRY_AFTER) return { action: "wait", reason: `entries start ${ENTRY_AFTER} ET`, orders: [], st };
  // Keep 30 minutes of margin before the close (early close on Dec 24).
  const [ch, cm] = st.session.close.split(":").map(Number);
  const lastEntryMin = ch * 60 + cm - 30;
  const lastEntry = `${String(Math.floor(lastEntryMin / 60)).padStart(2, "0")}:${String(lastEntryMin % 60).padStart(2, "0")}`;
  const nowMin = Number(st.hm.slice(0, 2)) * 60 + Number(st.hm.slice(3));
  if (nowMin > lastEntryMin) return { action: "wait", reason: `past last entry ${lastEntry} ET`, orders: [], st };

  // Cumulative fraction of target that should be invested after today's
  // tranche. If a position already holds that much (state file lost, or a
  // previous run filled but crashed before saving), skip the symbol instead
  // of double-buying — the bot stays idempotent even without its state.
  const cumulative = Object.entries(SESSIONS)
    .filter(([d, s]) => d <= st.date && s.tranche > 0)
    .reduce((a, [, s]) => a + s.tranche, 0);
  const orders = TARGETS.filter((t) => {
    const held = pos.get(t.symbol)?.marketValue ?? 0;
    return held < equity * t.weight * cumulative * 0.9;
  }).map((t) => ({
    symbol: t.symbol, side: "buy",
    notional: (equity * t.weight * frac).toFixed(2),
    why: `tranche ${st.date} ${(frac * 100).toFixed(0)}% of ${(t.weight * 100).toFixed(0)}% target`,
  })).filter((o) => Number(o.notional) >= 1);
  if (orders.length === 0) return { action: "hold", reason: "positions already at cumulative tranche target", orders: [], st };
  return { action: "buy-tranche", reason: `session ${st.date}`, orders, st, trancheDate: st.date };
}

export function guardFor(equity, peakEquity) {
  if (equity <= START_EQUITY * (1 - FLATTEN_DRAWDOWN)) return "flatten";
  if (equity <= START_EQUITY * (1 - TRIM_DRAWDOWN)) return "trim";
  if (peakEquity > 0 && equity <= peakEquity * (1 - PEAK_DRAWDOWN)) return "trim";
  return "none";
}

function loadState(path) {
  if (existsSync(path)) {
    try { return JSON.parse(readFileSync(path, "utf8")); } catch { /* fall through */ }
  }
  return { counter: 0, doneTranches: [], peakEquity: 0, guardLatched: null, fills: [] };
}
function saveState(path, state) {
  writeFileSync(path, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function apiKey() {
  if (process.env.PREDICTED_API_KEY) return process.env.PREDICTED_API_KEY;
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  const file = process.env.PREDICTED_PRIVATE_FILE;
  if (file) {
    const doc = JSON.parse(readFileSync(file, "utf8"));
    if (doc.api_key) return doc.api_key;
    if (doc.apiKey) return doc.apiKey;
  }
  throw new Error("set PREDICTED_API_KEY, CT_API_KEY, or PREDICTED_PRIVATE_FILE");
}

function commit8(dryRun) {
  const fromEnv = process.env.MF_COMMIT8 || process.env.RACE_COMMIT8;
  if (fromEnv) return fromEnv.trim().toLowerCase();
  const file = join(HERE, "commit.txt");
  if (existsSync(file)) return readFileSync(file, "utf8").trim().slice(0, 8).toLowerCase();
  if (dryRun) return "00000000";
  throw new Error("set MF_COMMIT8 to the first 8 hex chars of the submitted commit (or write commit.txt)");
}

async function api(key, method, path, body) {
  const res = await fetch(API_URL + path, {
    method,
    headers: { "user-agent": UA, accept: "application/json", "content-type": "application/json", authorization: `Bearer ${key}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let doc; try { doc = JSON.parse(text); } catch { doc = { raw: text.slice(0, 300) }; }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 300)}`);
  return doc;
}

function normPositions(doc) {
  const items = doc.items ?? doc.positions ?? [];
  return items.map((p) => ({
    symbol: String(p.symbol),
    qty: Number(p.qty ?? p.quantity ?? 0),
    marketValue: Number(p.market_value ?? p.marketValue ?? p.notional ?? 0),
  })).filter((p) => p.qty !== 0);
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const now = process.env.BOT_NOW_ISO ? new Date(process.env.BOT_NOW_ISO) : new Date();
  const statePath = resolve(process.env.BOT_STATE || join(HERE, "bot-state.json"));
  const state = loadState(statePath);
  const c8 = commit8(dryRun);

  let equity = START_EQUITY, positions = [];
  let key = null;
  if (!dryRun) {
    key = apiKey();
    const account = await api(key, "GET", "/v1/account");
    equity = Number(account.equity);
    if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity from account: ${account.equity}`);
    positions = normPositions(await api(key, "GET", "/v1/positions"));
  } else if (process.env.BOT_MOCK_POSITIONS) {
    positions = JSON.parse(process.env.BOT_MOCK_POSITIONS);
    equity = Number(process.env.BOT_MOCK_EQUITY || START_EQUITY);
  }

  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  let guard = guardFor(equity, state.peakEquity);
  // Latch guards: once trimmed/flattened for drawdown, do not re-buy this week.
  if (state.guardLatched === "flatten") guard = "flatten";
  else if (state.guardLatched === "trim" && guard === "none") guard = "hold-after-trim";

  const plan = planOrders({
    now, equity, positions,
    doneTranches: state.doneTranches,
    guard: guard === "hold-after-trim" ? "none" : guard,
  });
  if (guard === "hold-after-trim" && plan.action === "buy-tranche") {
    plan.action = "hold"; plan.reason = "drawdown trim already latched; no re-entry"; plan.orders = [];
  }

  console.log(JSON.stringify({
    ts: now.toISOString(), et: `${plan.st.date} ${plan.st.hm}`, dryRun,
    equity, peakEquity: state.peakEquity, guard,
    positions: positions.map((p) => `${p.symbol}:${p.qty}`),
    action: plan.action, reason: plan.reason,
    orders: plan.orders.map((o, i) => ({ tag: tagFor(c8, state.counter + i + 1), ...o })),
  }));

  if (dryRun || plan.orders.length === 0) {
    if (!dryRun) saveState(statePath, state);
    return;
  }

  for (const o of plan.orders) {
    state.counter += 1;
    const clientOrderId = tagFor(c8, state.counter);
    saveState(statePath, state); // persist counter BEFORE placing: never reuse a tag
    const body = {
      client_order_id: clientOrderId, symbol: o.symbol, asset_class: "stock",
      side: o.side, type: "market", time_in_force: "day",
      ...(o.notional ? { notional: o.notional } : { qty: o.qty }),
    };
    const accepted = await api(key, "POST", "/v1/orders", body);
    const rec = {
      ts: new Date().toISOString(), tag: clientOrderId, ...o,
      orderId: accepted.receipt?.order_id ?? accepted.order?.id ?? null,
      status: accepted.order?.status ?? "accepted",
    };
    state.fills.push(rec);
    console.log(JSON.stringify({ placed: rec }));
    saveState(statePath, state);
  }
  if (plan.trancheDate) state.doneTranches.push(plan.trancheDate);
  if (guard === "trim" || guard === "flatten") state.guardLatched = guard;
  saveState(statePath, state);
}

function selftest() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`selftest FAIL: ${msg}`); console.log(`ok - ${msg}`); };
  const total = TARGETS.reduce((a, t) => a + t.weight, 0);
  assert(Math.abs(total - MAX_EXPOSURE) < 1e-9 && total <= 0.4, `exposure ${total} <= 40% cap`);
  assert(tagFor("abcdef12", 7) === "mf1.abcdef12.7", "tag format mf1.<commit8>.<n>");
  let threw = false; try { tagFor("XYZ", 1); } catch { threw = true; }
  assert(threw, "bad commit8 rejected");
  // 2026-12-23 15:00 UTC = 10:00 ET, session open, tranche day 1.
  let plan = planOrders({ now: new Date("2026-12-23T15:00:00Z"), equity: 100000, positions: [], doneTranches: [], guard: "none" });
  assert(plan.action === "buy-tranche" && plan.orders.length === 6, "Dec 23 tranche = 6 buys");
  const notional = plan.orders.reduce((a, o) => a + Number(o.notional), 0);
  assert(Math.abs(notional - 14000) < 1, `Dec 23 notional $${notional} = 40% of 35% of 100k`);
  // Christmas Day: closed.
  plan = planOrders({ now: new Date("2026-12-25T15:00:00Z"), equity: 100000, positions: [], doneTranches: [], guard: "none" });
  assert(plan.action === "noop", "Dec 25 closed -> noop");
  // Dec 24 early close: 18:30 UTC = 13:30 ET, already closed.
  plan = planOrders({ now: new Date("2026-12-24T18:30:00Z"), equity: 100000, positions: [], doneTranches: [], guard: "none" });
  assert(plan.action === "noop", "Dec 24 after 13:00 ET early close -> noop");
  // Idempotent: same tranche twice.
  plan = planOrders({ now: new Date("2026-12-23T16:00:00Z"), equity: 100000, positions: [], doneTranches: ["2026-12-23"], guard: "none" });
  assert(plan.action === "hold" && plan.orders.length === 0, "tranche already done -> hold");
  // Fill count across the week: 6 symbols x 3 tranches = 18 >= 10 gate.
  const fills = Object.values(SESSIONS).filter((s) => s.tranche > 0).length * TARGETS.length;
  assert(fills >= 10, `planned buy fills ${fills} >= 10`);
  // Guards.
  assert(guardFor(98900, 100000) === "trim", "-1.1% equity -> trim");
  assert(guardFor(98400, 100000) === "flatten", "-1.6% equity -> flatten");
  assert(guardFor(100500, 100500) === "none", "healthy equity -> no guard");
  // Final-day flatten sells every held symbol.
  const held = TARGETS.map((t) => ({ symbol: t.symbol, qty: 10 }));
  plan = planOrders({ now: new Date("2026-12-30T20:00:00Z"), equity: 101000, positions: held, doneTranches: [], guard: "none" });
  assert(plan.action === "flatten" && plan.orders.length === 6 && plan.orders.every((o) => o.side === "sell"), "Dec 30 15:00 ET flatten sells all 6");
  // State-loss protection: positions already at cumulative target -> no buys.
  const full = TARGETS.map((t) => ({ symbol: t.symbol, qty: 1, marketValue: 100000 * t.weight * 0.4 }));
  plan = planOrders({ now: new Date("2026-12-23T16:00:00Z"), equity: 100000, positions: full, doneTranches: [], guard: "none" });
  assert(plan.action === "hold" && plan.orders.length === 0, "already invested -> hold (idempotent without state)");
  assert(fmtQty(10 / 3) === "3.333333333", "qty formatting trims float noise");
  console.log("selftest: all checks passed");
}

if (process.argv.includes("--selftest")) selftest();
else main().catch((err) => { console.error(err.message); process.exit(1); });
