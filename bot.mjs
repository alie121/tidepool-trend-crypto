// Tidepool Trend Crypto — live bot for predicted-crypto-week-02.
//
// Runs on the entrant's own machine against https://api.predicted.gg with
// price history from Hyperliquid's public candle API (the venue these
// perpetuals mirror). Every order it sends — entries, exits, flips and the
// resting venue-side stops — carries client_order_id "mf1.<commit8>.<n>"
// with a persisted monotonic counter, so the tagged-order share stays at
// 100%. Stops rest on the venue, not in this process: if this machine dies,
// the stops still protect the book. The bot never resizes an open position,
// decides entries/exits once an hour, but checks the daily lock, daily
// guard, kill switch and final flatten every minute.
//
// Environment:
//   PREDICTED_API_KEY  agent key (required, never committed)
//   MF_COMMIT8         first 8 hex chars of the submitted commit (required)
//   STATE_FILE         where counter/peak/cooldowns persist (default ./state.json)
//   DRY_RUN=1          print intended orders instead of sending them
// Flags: --once runs a single cycle and exits.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { CONFIG, signalFor, targetWeights, riskState } from "./strategy.mjs";

const API = process.env.PREDICTED_API_URL || "https://api.predicted.gg";
const HL = "https://api.hyperliquid.xyz/info";
const KEY = process.env.PREDICTED_API_KEY || process.env.CT_API_KEY;
const COMMIT8 = process.env.MF_COMMIT8;
const STATE_FILE = process.env.STATE_FILE || "./state.json";
const DRY_RUN = process.env.DRY_RUN === "1";
const ONCE = process.argv.includes("--once");
const RACE_END = Date.parse(CONFIG.raceEndUtc);

if (!KEY) { console.error("PREDICTED_API_KEY is required"); process.exit(1); }
if (!COMMIT8 || !/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error("MF_COMMIT8 must be the first 8 hex chars of the submitted commit");
  process.exit(1);
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const state = existsSync(STATE_FILE)
  ? JSON.parse(readFileSync(STATE_FILE, "utf8"))
  : { counter: 0, peakEquity: 0, dayKey: "", dayStartEquity: 0, haltedDay: "",
      killed: false, cooldowns: {}, held: {}, lastDecisionHour: -1, ordersSent: 0 };
function saveState() { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }

async function httpJson(url, options = {}, tries = 4) {
  let lastError;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(20000) });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      if (!res.ok) throw new Error(`${options.method || "GET"} ${url} -> ${res.status} ${text.slice(0, 200)}`);
      return body;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastError;
}

function api(path, options = {}) {
  return httpJson(API + path, {
    ...options,
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(options.headers || {}) },
  });
}

async function candles(coin) {
  const end = Date.now();
  const body = { type: "candleSnapshot", req: { coin, interval: CONFIG.candleInterval, startTime: end - 62 * 3600 * 1000, endTime: end } };
  const raw = await httpJson(HL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  // Drop the still-forming last bar so signals only use closed candles.
  return raw.slice(0, -1).map((b) => ({ t: b.t, o: +b.o, h: +b.h, l: +b.l, c: +b.c }));
}

let instrumentMeta = null;
async function meta() {
  if (instrumentMeta) return instrumentMeta;
  const page = await api("/v1/instruments?asset_class=crypto&instrument_type=perp&limit=100");
  instrumentMeta = new Map();
  for (const inst of page.instruments || page.items || []) {
    instrumentMeta.set(inst.symbol, {
      qtyIncrement: parseFloat(inst.qty_increment) || 0.001,
      minQty: parseFloat(inst.min_qty) || 0,
      priceIncrement: parseFloat(inst.price_increment) || 0.0001,
    });
  }
  return instrumentMeta;
}

function roundQty(symbol, qty) {
  const m = instrumentMeta?.get(symbol) || { qtyIncrement: 0.001, minQty: 0 };
  const rounded = Math.floor(qty / m.qtyIncrement) * m.qtyIncrement;
  return rounded >= m.minQty ? Number(rounded.toFixed(8)) : 0;
}

function roundPrice(symbol, price) {
  const m = instrumentMeta?.get(symbol) || { priceIncrement: 0.0001 };
  const decimals = Math.max(0, Math.min(8, Math.round(-Math.log10(m.priceIncrement))));
  // Venue also enforces Hyperliquid's 5-significant-figure price rule,
  // which is coarser than the listed increment for prices above ~10.
  const sigFig = Number(price.toPrecision(5));
  return Number(sigFig.toFixed(decimals));
}

async function sendOrder(order) {
  state.counter += 1;
  state.ordersSent += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  saveState();
  const payload = { asset_class: "crypto", time_in_force: "gtc", ...order, client_order_id: clientOrderId };
  if (DRY_RUN) { log("DRY-RUN order", JSON.stringify(payload)); return { order: { id: "dry", status: "accepted" } }; }
  const accepted = await api("/v1/orders", { method: "POST", body: JSON.stringify(payload) });
  log("order", clientOrderId, payload.symbol, payload.side, payload.type, payload.qty,
      "->", accepted.order?.status, accepted.order?.id);
  return accepted;
}

async function cancelOrder(id) {
  if (DRY_RUN) { log("DRY-RUN cancel", id); return; }
  try { await api(`/v1/orders/${id}`, { method: "DELETE" }); log("cancelled", id); }
  catch (err) { log("cancel failed", id, String(err).slice(0, 160)); }
}

// Positions as Map symbol -> {qty (signed), avgCost, mark}
async function fetchPositions() {
  const page = await api("/v1/positions");
  const list = page.positions || page.items || page || [];
  const out = new Map();
  for (const p of list) {
    let qty = parseFloat(p.qty);
    if (!qty) continue;
    if (qty > 0 && (p.outcome_side === "short" || p.side === "short")) qty = -qty;
    out.set(p.symbol, { qty, avgCost: parseFloat(p.avg_cost), mark: parseFloat(p.mark_price) });
  }
  return out;
}

async function fetchOpenOrders() {
  const page = await api("/v1/orders?status=open&limit=200");
  return page.orders || page.items || [];
}

async function placeStop(symbol, position) {
  const long = position.qty > 0;
  const trigger = position.avgCost * (long ? 1 - CONFIG.stopPct : 1 + CONFIG.stopPct);
  const limit = trigger * (long ? 1 - CONFIG.stopLimitBuffer : 1 + CONFIG.stopLimitBuffer);
  try {
    await sendOrder({
    symbol,
    side: long ? "sell" : "buy",
    type: "stop_limit",
    qty: String(Math.abs(position.qty)),
    stop_price: String(roundPrice(symbol, trigger)),
    limit_price: String(roundPrice(symbol, limit)),
      position_effect: "close",
    });
  } catch (err) {
    // Never abort the cycle for one refused stop; the minute-level
    // reconciliation retries until a resting stop is in place.
    log("stop placement failed for", symbol, String(err).slice(0, 200));
  }
}

async function closePosition(symbol, position) {
  await sendOrder({
    symbol,
    side: position.qty > 0 ? "sell" : "buy",
    type: "market",
    qty: String(Math.abs(position.qty)),
    position_effect: "close",
  });
}

async function flatten(positions, openOrders, why) {
  log("flatten:", why);
  for (const o of openOrders) {
    if (o.type === "stop_limit" || o.type === "stop") await cancelOrder(o.id);
  }
  for (const [symbol, position] of positions) await closePosition(symbol, position);
  state.held = {};
  saveState();
}

async function cycle() {
  const now = Date.now();
  const account = await api("/v1/account");
  const equity = parseFloat(account.equity);
  const positions = await fetchPositions();
  const openOrders = await fetchOpenOrders();
  await meta();

  const dayKey = new Date(now).toISOString().slice(0, 10); // UTC day, as scored
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    log("new UTC day", dayKey, "opening equity", equity);
  }
  state.peakEquity = Math.max(state.peakEquity || equity, equity);
  const dayReturn = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;

  // Detect stop-outs: held last cycle, gone now, and we did not close it.
  for (const symbol of Object.keys(state.held)) {
    if (!positions.has(symbol)) {
      log("position gone (stop-out or external close):", symbol);
      state.cooldowns[symbol] = now + CONFIG.stopCooldownMs;
      delete state.held[symbol];
    }
  }

  const grossNow = [...positions.values()].reduce(
    (sum, p) => sum + Math.abs(p.qty * (p.mark || p.avgCost)), 0) / equity;
  log(`equity ${equity.toFixed(2)} day ${(dayReturn * 100).toFixed(3)}% ` +
      `positions ${positions.size} gross ${(grossNow * 100).toFixed(1)}% orders ${state.ordersSent}`);

  if (state.killed) {
    if (positions.size) await flatten(positions, openOrders, "kill switch latched");
    saveState();
    return;
  }
  if (now >= RACE_END - CONFIG.flattenBeforeEndMs) {
    if (positions.size || openOrders.some((o) => o.type.startsWith("stop"))) {
      await flatten(positions, openOrders, "race ending, flattening for the deadline reading");
    }
    state.killed = true;
    saveState();
    return;
  }
  const risk = riskState({ equity, peakEquity: state.peakEquity, dayReturn });
  if (risk === "kill") {
    await flatten(positions, openOrders, `kill switch at equity ${equity.toFixed(2)}`);
    state.killed = true;
    saveState();
    return;
  }
  if ((risk === "lock" || risk === "guard") && state.haltedDay !== dayKey) {
    await flatten(positions, openOrders, `daily ${risk} at ${(dayReturn * 100).toFixed(3)}%`);
    state.haltedDay = dayKey;
    saveState();
    return;
  }
  if (state.haltedDay === dayKey) { saveState(); return; }

  // Keep a resting venue stop on every open position, and clear orphan stops.
  const stopSymbols = new Set(openOrders.filter((o) => o.type.startsWith("stop")).map((o) => o.symbol));
  for (const [symbol, position] of positions) {
    if (!stopSymbols.has(symbol)) {
      log("placing missing venue stop for", symbol);
      await placeStop(symbol, position);
    }
  }
  for (const o of openOrders) {
    if (o.type.startsWith("stop") && !positions.has(o.symbol)) await cancelOrder(o.id);
  }

  // Entries/exits once an hour; risk checks above run every cycle.
  const hour = Math.floor(now / 3600000);
  if (hour === state.lastDecisionHour) { saveState(); return; }
  state.lastDecisionHour = hour;

  const signals = new Map();
  for (const [symbol, coin] of CONFIG.universe) {
    try { signals.set(symbol, signalFor(await candles(coin))); }
    catch (err) { log("candles failed", coin, String(err).slice(0, 120)); signals.set(symbol, null); }
  }
  for (const [symbol, sig] of signals) {
    if (sig) log(`signal ${symbol} score ${sig.score.toFixed(2)} atr ${(sig.atrPct * 100).toFixed(2)}% trend ${sig.trendUp ? "up" : "down"} px ${sig.price}`);
  }

  const heldWeights = new Map();
  for (const [symbol, p] of positions) {
    heldWeights.set(symbol, (p.qty * (p.mark || p.avgCost)) / equity);
  }
  const cooldowns = new Map(Object.entries(state.cooldowns).map(([k, v]) => [k, Number(v)]));
  let targets = targetWeights(signals, heldWeights, cooldowns, now);
  if (now >= RACE_END - CONFIG.noEntryBeforeEndMs) {
    targets = new Map([...targets].filter(([s]) => positions.has(s)));
  }

  // Close anything no longer targeted, or targeted the other way (flip).
  for (const [symbol, position] of positions) {
    const target = targets.get(symbol);
    if (target === undefined || Math.sign(target) !== Math.sign(position.qty)) {
      for (const o of openOrders) {
        if (o.symbol === symbol && o.type.startsWith("stop")) await cancelOrder(o.id);
      }
      await closePosition(symbol, position);
      delete state.held[symbol];
      if (target === undefined) state.cooldowns[symbol] = now + CONFIG.exitCooldownMs;
    }
  }
  // Open fresh targets.
  for (const [symbol, weight] of targets) {
    const existing = positions.get(symbol);
    if (existing && Math.sign(existing.qty) === Math.sign(weight)) {
      state.held[symbol] = { qty: existing.qty, avgCost: existing.avgCost };
      continue;
    }
    const sig = signals.get(symbol);
    if (!sig) continue;
    const qty = roundQty(symbol, (Math.abs(weight) * equity) / sig.price);
    if (!qty) { log("qty rounds to zero, skipping", symbol); continue; }
    await sendOrder({
      symbol,
      side: weight > 0 ? "buy" : "sell",
      type: "market",
      qty: String(qty),
      position_effect: "open",
    });
    state.held[symbol] = { qty: Math.sign(weight) * qty, avgCost: sig.price };
    // Rest the protective stop on the venue immediately after entry.
    await placeStop(symbol, { qty: Math.sign(weight) * qty, avgCost: sig.price });
  }
  saveState();
}

log(`Tidepool Trend Crypto starting; dry-run=${DRY_RUN} commit8=${COMMIT8} race ends ${CONFIG.raceEndUtc}`);
for (;;) {
  try { await cycle(); }
  catch (err) { log("cycle error:", String(err).slice(0, 300)); }
  if (ONCE) break;
  await new Promise((r) => setTimeout(r, 60000));
}
