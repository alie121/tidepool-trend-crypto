// Tidepool Trend Crypto — strategy core, shared by the live bot and the
// backtester so both run exactly the same signal and sizing rules.
//
// Idea: a diversified basket of the nine liquid Hyperliquid perpetuals that
// predicted.gg lists. Each hour, every coin gets a trend score: the gap
// between a fast and a slow EMA of 15-minute closes, divided by its recent
// average true range so a quiet coin and a wild coin are compared in the
// same units. Coins whose score clears the entry bar, in the same direction
// as their 24-hour trend EMA, are held long or short with volatility-scaled
// size. Everything else about the design is loss control, because the race
// is scored by MPPM at gamma = 10, which punishes drawdown far more than it
// rewards a lucky spike: a hard gross cap, a per-coin cap, a venue-side
// resting stop on every position, a daily profit lock, a daily loss guard,
// and an equity kill switch.

export const CONFIG = {
  // Universe: symbol on predicted.gg -> Hyperliquid coin for price data.
  universe: [
    ["BTC-PERP.HYPERLIQUID", "BTC"],
    ["ETH-PERP.HYPERLIQUID", "ETH"],
    ["SOL-PERP.HYPERLIQUID", "SOL"],
    ["HYPE-PERP.HYPERLIQUID", "HYPE"],
    ["XRP-PERP.HYPERLIQUID", "XRP"],
    ["DOGE-PERP.HYPERLIQUID", "DOGE"],
    ["AAVE-PERP.HYPERLIQUID", "AAVE"],
    ["NEAR-PERP.HYPERLIQUID", "NEAR"],
    ["ZEC-PERP.HYPERLIQUID", "ZEC"],
  ],
  candleInterval: "15m",
  emaFast: 8, // 2 hours of 15m bars
  emaSlow: 32, // 8 hours
  emaTrend: 96, // 24 hours, direction filter
  atrBars: 14,
  entryScore: 0.35, // |score| needed to open
  exitScore: 0.12, // hold while |score| stays above this, same sign
  maxPositions: 6,
  grossCap: 0.4, // total |notional| <= 40% of equity
  perCoinCap: 0.12, // one coin <= 12% of equity (venue order cap is 25%)
  volReference: 0.0035, // 15m ATR of 0.35% earns the full per-coin weight
  minWeightShare: 0.35, // never size below 35% of the per-coin cap
  stopPct: 0.009, // venue-side stop-limit trigger, 0.9% against entry
  stopLimitBuffer: 0.003, // limit price sits 0.3% beyond the trigger
  dailyProfitLock: 0.004, // +0.40% on the UTC day: flatten, done for today
  dailyLossGuard: -0.0035, // -0.35% on the UTC day: flatten, done for today
  killEquity: 97500, // hard floor on the $100,000 paper account
  killDrawdown: 0.03, // or 3% below the equity peak: flatten and halt
  stopCooldownMs: 2 * 3600 * 1000, // no re-entry for 2h after a stop-out
  exitCooldownMs: 3600 * 1000, // 1h after a signal exit
  raceEndUtc: "2027-01-04T21:54:00Z",
  flattenBeforeEndMs: 25 * 60 * 1000, // flat 25 minutes before the deadline
  noEntryBeforeEndMs: 55 * 60 * 1000, // no fresh entries in the last 55 min
};

export function ema(values, span) {
  const k = 2 / (span + 1);
  let e = values[0];
  for (const v of values) e = v * k + e * (1 - k);
  return e;
}

// candles: [{t, o, h, l, c}] oldest first, numbers already parsed.
// Returns null when there is not enough history to judge.
export function signalFor(candles, cfg = CONFIG) {
  if (!candles || candles.length < cfg.emaTrend + 4) return null;
  // Always judge from the same trailing window, however much history the
  // caller fetched, so the live bot and the backtester see identical EMAs.
  const window = candles.slice(-240);
  const closes = window.map((b) => b.c);
  const price = closes[closes.length - 1];
  const fast = ema(closes, cfg.emaFast);
  const slow = ema(closes, cfg.emaSlow);
  const trend = ema(closes, cfg.emaTrend);
  let trSum = 0;
  const tail = candles.slice(-cfg.atrBars);
  for (let i = 0; i < tail.length; i++) {
    const b = tail[i];
    const prevClose = i === 0 ? b.c : tail[i - 1].c;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - prevClose), Math.abs(b.l - prevClose));
    trSum += tr / b.c;
  }
  const atrPct = trSum / tail.length;
  const score = (fast / slow - 1) / Math.max(atrPct, 1e-6);
  return { price, score, atrPct, trendUp: price > trend };
}

// signals: Map symbol -> signalFor() result (or null).
// held: Map symbol -> signed weight currently open (fraction of equity).
// cooldownUntil: Map symbol -> epoch ms; entries are blocked before that.
// Returns Map symbol -> target signed weight. Open positions are never
// resized, only held, closed, or flipped, which keeps turnover (and fees)
// down; a held coin stays while its score keeps its sign above exitScore.
export function targetWeights(signals, held, cooldownUntil, nowMs, cfg = CONFIG) {
  const ranked = [];
  for (const [symbol, sig] of signals) {
    if (!sig) continue;
    const long = sig.score > 0;
    if (Math.abs(sig.score) < cfg.entryScore) continue;
    if (long !== sig.trendUp) continue; // trade with the 24h trend only
    if ((cooldownUntil.get(symbol) ?? 0) > nowMs && !held.has(symbol)) continue;
    ranked.push({ symbol, sig });
  }
  ranked.sort((a, b) => Math.abs(b.sig.score) - Math.abs(a.sig.score));

  const targets = new Map();
  for (const { symbol, sig } of ranked.slice(0, cfg.maxPositions)) {
    const volScale = Math.min(1, cfg.volReference / Math.max(sig.atrPct, 0.001));
    const weight = cfg.perCoinCap * Math.max(volScale, cfg.minWeightShare);
    targets.set(symbol, Math.sign(sig.score) * weight);
  }
  // Hysteresis: keep a held coin that still trends our way, even if it fell
  // out of the top ranks, instead of churning out and back in.
  for (const [symbol, weight] of held) {
    if (targets.has(symbol)) continue;
    const sig = signals.get(symbol);
    if (sig && Math.abs(sig.score) >= cfg.exitScore && Math.sign(sig.score) === Math.sign(weight)) {
      targets.set(symbol, weight);
    }
  }
  let gross = 0;
  for (const w of targets.values()) gross += Math.abs(w);
  if (gross > cfg.grossCap) {
    const scale = cfg.grossCap / gross;
    for (const [symbol, w] of targets) targets.set(symbol, w * scale);
  }
  return targets;
}

// Daily lock/guard and kill-switch decisions, kept pure for the backtester.
// dayReturn is equity relative to the UTC day's opening equity.
export function riskState({ equity, peakEquity, dayReturn }, cfg = CONFIG) {
  if (equity <= cfg.killEquity) return "kill";
  if (peakEquity > 0 && equity <= peakEquity * (1 - cfg.killDrawdown)) return "kill";
  if (dayReturn >= cfg.dailyProfitLock) return "lock";
  if (dayReturn <= cfg.dailyLossGuard) return "guard";
  return "trade";
}
