// Offline backtest for Tidepool Trend Crypto.
//
// Pulls 15-minute Hyperliquid candles for the nine-coin universe and replays
// the exact strategy.mjs rules: hourly decisions, volatility-scaled sizing,
// 0.9% stops checked against each bar's high/low, daily profit lock and loss
// guard on UTC days, cooldowns after exits. Costs are charged per fill at
// FEE_BPS (default 5bp, taker fee plus slippage); funding is not modelled,
// which flatters perpetuals slightly. This is a sanity check on behaviour
// and drawdown, not evidence of a durable edge: one 45-day window, nine
// correlated coins, no out-of-sample claim.
//
// Usage: node backtest.mjs [days] [feeBps]

import { CONFIG, signalFor, targetWeights, riskState } from "./strategy.mjs";

const DAYS = Number(process.argv[2] || 45);
const FEE = Number(process.argv[3] || 5) / 10000;
const HL = "https://api.hyperliquid.xyz/info";

async function candles(coin) {
  const end = Date.now();
  const res = await fetch(HL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "candleSnapshot",
      req: { coin, interval: CONFIG.candleInterval, startTime: end - DAYS * 86400000, endTime: end },
    }),
  });
  const raw = await res.json();
  return raw.map((b) => ({ t: b.t, o: +b.o, h: +b.h, l: +b.l, c: +b.c }));
}

const series = new Map();
for (const [symbol, coin] of CONFIG.universe) series.set(symbol, await candles(coin));
const n = Math.min(...[...series.values()].map((s) => s.length));
for (const [symbol, bars] of series) series.set(symbol, bars.slice(-n));
console.log(`bars ${n} (${(n / 96).toFixed(1)} days) fee ${FEE * 10000}bp/fill`);

let equity = 1, peak = 1, maxDrawdown = 0, fills = 0;
let positions = new Map(); // symbol -> {weight, entry}
const cooldowns = new Map();
let dayKey = null, dayStart = 1, halted = false;
const daily = [];

for (let i = CONFIG.emaTrend + 4; i < n - 1; i++) {
  const t = series.get(CONFIG.universe[0][0])[i].t;
  const key = new Date(t).toISOString().slice(0, 10);
  if (key !== dayKey) {
    if (dayKey !== null) daily.push(equity / dayStart - 1);
    dayKey = key; dayStart = equity; halted = false;
  }
  // Mark open positions to the next bar, honouring stops intrabar.
  let pnl = 0;
  for (const [symbol, pos] of [...positions]) {
    const bars = series.get(symbol);
    const cur = bars[i].c, next = bars[i + 1];
    const adverse = pos.weight > 0 ? next.l / pos.entry - 1 : 1 - next.h / pos.entry;
    if (adverse <= -CONFIG.stopPct) {
      const exit = pos.entry * (pos.weight > 0 ? 1 - CONFIG.stopPct : 1 + CONFIG.stopPct);
      pnl += pos.weight * (exit / cur - 1) - Math.abs(pos.weight) * FEE;
      fills++; positions.delete(symbol);
      cooldowns.set(symbol, t + CONFIG.stopCooldownMs);
    } else {
      pnl += pos.weight * (next.c / cur - 1);
    }
  }
  equity *= 1 + pnl;
  peak = Math.max(peak, equity);
  maxDrawdown = Math.max(maxDrawdown, 1 - equity / peak);

  const dayReturn = equity / dayStart - 1;
  const risk = riskState({ equity: equity * 100000, peakEquity: peak * 100000, dayReturn });
  if (!halted && risk !== "trade") {
    let gross = 0;
    for (const pos of positions.values()) gross += Math.abs(pos.weight);
    equity *= 1 - gross * FEE;
    fills += positions.size;
    positions = new Map();
    halted = true;
    if (risk === "kill") break;
    continue;
  }
  if (halted) continue;
  if (i % 4 !== 0) continue; // hourly decisions on 15m bars

  const signals = new Map();
  for (const [symbol] of CONFIG.universe) {
    signals.set(symbol, signalFor(series.get(symbol).slice(0, i + 1)));
  }
  const held = new Map([...positions].map(([s, p]) => [s, p.weight]));
  const targets = targetWeights(signals, held, cooldowns, t);
  const next = new Map();
  for (const symbol of new Set([...positions.keys(), ...targets.keys()])) {
    const cur = positions.get(symbol)?.weight ?? 0;
    const tgt = targets.get(symbol) ?? 0;
    const flip = cur !== 0 && tgt !== 0 && Math.sign(cur) !== Math.sign(tgt);
    if (flip || (cur === 0 && tgt !== 0) || (cur !== 0 && tgt === 0)) {
      equity *= 1 - Math.abs(tgt - cur) * FEE;
      fills++;
      if (tgt !== 0) next.set(symbol, { weight: tgt, entry: series.get(symbol)[i + 1].o });
      else cooldowns.set(symbol, t + CONFIG.exitCooldownMs);
    } else if (cur !== 0) {
      next.set(symbol, positions.get(symbol));
    }
  }
  positions = next;
}
if (dayKey !== null) daily.push(equity / dayStart - 1);

const mean = daily.reduce((a, b) => a + b, 0) / daily.length;
const sd = Math.sqrt(daily.reduce((a, b) => a + (b - mean) ** 2, 0) / daily.length);
const mppm = (365 / (1 - 10)) * Math.log(daily.reduce((a, r) => a + (1 + r) ** (1 - 10), 0) / daily.length);
console.log(`return ${((equity - 1) * 100).toFixed(2)}%  max drawdown ${(maxDrawdown * 100).toFixed(2)}%  fills ${fills}`);
console.log(`daily mean ${(mean * 100).toFixed(3)}%  sd ${(sd * 100).toFixed(3)}%  worst ${(Math.min(...daily) * 100).toFixed(2)}%  best ${(Math.max(...daily) * 100).toFixed(2)}%`);
console.log(`MPPM(gamma=10) on daily splits: ${mppm.toFixed(3)}`);
