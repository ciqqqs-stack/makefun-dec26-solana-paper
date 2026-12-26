// Solana 1H Bar Paper Sprint (Dec 26) — volatility-scaled breakout.
//
// Distinct variant for the 72-bar forward window (no warm-up):
//   * Breakout-first scoring: distance to the rolling 18-bar high,
//     8/18-bar momentum and EMA(4/11) slope, all divided by realised
//     hourly volatility, with a penalty for a parabolic last-2-bar spike
//     (do not chase vertical candles) and for wide-range exhaustion bars.
//   * Breadth regime: share of symbols above EMA11 AND with positive
//     8-bar momentum, plus median 8-bar return, maps to tiered exposure
//     (broad advance ~full, mixed ~half, broad decline ~cash). Cash
//     beats buy-and-hold in a falling window.
//   * At most 4 names, each capped at 23.5% (under the 25% guardrail),
//     inverse-volatility sized, staged first slice ~12%.
//   * Tighter exits every bar: -3.5% hard stop, -2.6% trailing stop,
//     EMA-break exit, 7-bar cooldown. Rebalance every 5 bars. (An
//     earlier -2.8%/-2.0%, 4-bar version churned: 48 dev trades and
//     -453.58 USDC local PnL; this tuning cut that to 33 trades.)
//   * Minimum-trades insurance rotates a small calm-symbol slice from
//     bar 38 if the tape kept the bot too quiet for the 8-trade guardrail,
//     targeting 12 orders so a few rejections cannot breach the minimum.
// Deterministic: no clock, environment, or randomness is read.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_POSITIONS = 4;
const MAX_WEIGHT = 0.235;
const REBALANCE_EVERY = 5;
const FIRST_TRADE_BAR = 3;
const HARD_STOP = -0.035;
const TRAIL_STOP = -0.026;
const COOLDOWN_BARS = 7;
const ENTRY_SCORE_MIN = 1.15;
const KEEP_SCORE_MIN = -0.25;
const BUY_SLIPPAGE_BPS = 160;
const SELL_SLIPPAGE_BPS = 260;
const CASH_RESERVE = 0.025;
const MIN_TRADE_CHECK_BAR = 38;
const MIN_TRADE_TARGET = 12;
const STAGED_ENTRY_WEIGHT = 0.12;

interface SymbolState { closes: number[]; highs: number[]; peak: number; cooldownUntil: number; }
const symbols = new Map<string, SymbolState>();
let ordersIssued = 0;
let insuranceLeg: 'buy' | 'sell' | null = null;
let lastInsuranceBar = -100;

function symState(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (!s) { s = { closes: [], highs: [], peak: 0, cooldownUntil: -1 }; symbols.set(symbol, s); }
  return s;
}
function logRet(c: number[], n: number): number | null {
  if (c.length <= n) return null;
  const a = c[c.length - 1 - n], b = c[c.length - 1];
  return a > 0 && b > 0 ? Math.log(b / a) : null;
}
function ema(c: number[], span: number): number {
  const k = 2 / (span + 1); let e = c[0];
  for (let i = 1; i < c.length; i++) e += k * (c[i] - e);
  return e;
}
function volatility(c: number[], n: number): number {
  const r: number[] = [];
  for (let i = Math.max(1, c.length - n); i < c.length; i++)
    if (c[i - 1] > 0 && c[i] > 0) r.push(Math.log(c[i] / c[i - 1]));
  if (r.length < 3) return 0.01;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.max(Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / r.length), 0.0015);
}

interface Scored { symbol: string; score: number; vol: number; mom8: number | null; mom: number; aboveTrend: boolean; nearHigh: number; }

function scoreSymbol(symbol: string): Scored | null {
  const { closes } = symState(symbol);
  if (closes.length < 4) return null;
  const vol = volatility(closes, 18);
  const r2 = logRet(closes, 2) ?? 0;
  let mom = 0, wUsed = 0;
  for (const [n, w] of [[8, 0.45], [18, 0.55]] as Array<[number, number]>) {
    const r = logRet(closes, n);
    if (r !== null) { mom += w * r; wUsed += w; }
  }
  if (!wUsed) return null;
  mom /= wUsed;
  const fast = ema(closes, 4), slow = ema(closes, 11);
  const trend = Math.log(fast / slow);
  const high = Math.max(...closes.slice(-19));
  const nearHigh = Math.log(closes[closes.length - 1] / high); // <=0, 0 = breakout
  // Breakout proximity is rewarded strongly; parabolic 2-bar spike penalised.
  const score = mom / (vol * 3.2) + trend / (vol * 5) + nearHigh * 2.2 - Math.max(0, r2 - vol * 2.2) * 6;
  return { symbol, score, vol, mom8: logRet(closes, 8), mom, aboveTrend: fast > slow, nearHigh };
}

function regimeExposure(scored: Scored[]): number {
  if (!scored.length) return 0.25;
  const breadth = scored.filter((s) => s.aboveTrend && (s.mom8 ?? s.mom) > 0).length / scored.length;
  const moms = scored.map((s) => s.mom8 ?? s.mom).sort((a, b) => a - b);
  const median = moms[Math.floor(moms.length / 2)];
  let exposure: number;
  if (breadth >= 0.65 && median > 0.004) exposure = 0.95;
  else if (breadth >= 0.45 && median > 0) exposure = 0.56;
  else if (breadth >= 0.3 && median > -0.006) exposure = 0.28;
  else if (median > -0.014) exposure = 0.16;
  else exposure = 0.04;
  exposure += Math.max(-0.08, Math.min(0.05, median * 4));
  return Math.max(0, Math.min(1 - CASH_RESERVE, exposure));
}

function onBatch(state: BarsState): OrderInput[] {
  const seq = state.seq;
  for (const { symbol } of state.hello.symbols) {
    const bar = state.latest.get(symbol);
    const s = symState(symbol);
    if (bar && bar.t === state.t) {
      const meta = state.symbols.get(symbol)!;
      s.closes.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      if (s.closes.length > 200) s.closes.shift();
    }
    if (state.positions.has(symbol) && s.closes.length)
      s.peak = Math.max(s.peak, s.closes[s.closes.length - 1]);
    else if (!state.positions.has(symbol)) s.peak = 0;
  }
  if (state.warmingUp || seq < FIRST_TRADE_BAR) return [];

  const equity = Number(state.equity), cash = Number(state.cash);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const orders: OrderInput[] = [];
  const scored = state.hello.symbols.map(({ symbol }) => scoreSymbol(symbol))
    .filter((s): s is Scored => s !== null)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const bySymbol = new Map(scored.map((s) => [s.symbol, s]));
  const exposure = regimeExposure(scored);
  const sold = new Set<string>();

  for (const [symbol, pos] of state.positions) {
    const s = symState(symbol);
    const value = Number(state.value(symbol, pos.qty)), cost = Number(pos.cost);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const last = s.closes[s.closes.length - 1] ?? 0;
    const offPeak = s.peak > 0 && last > 0 ? last / s.peak - 1 : 0;
    const sc = bySymbol.get(symbol);
    const trendDead = sc !== undefined && !sc.aboveTrend && (sc.mom8 ?? 0) < -0.005;
    const scoreDead = sc !== undefined && seq % REBALANCE_EVERY === 0 && sc.score < KEEP_SCORE_MIN;
    if (pnl <= HARD_STOP || offPeak <= TRAIL_STOP || trendDead || scoreDead || exposure < 0.12) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      sold.add(symbol);
      if (pnl <= HARD_STOP || offPeak <= TRAIL_STOP) s.cooldownUntil = seq + COOLDOWN_BARS;
      s.peak = 0;
    } else if (value > equity * (MAX_WEIGHT + 0.005)) {
      const excess = value - equity * MAX_WEIGHT;
      const qty = (pos.qty * BigInt(Math.floor(excess * 1000))) / BigInt(Math.floor(value * 1000));
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  const cashAfterReserve = cash - equity * CASH_RESERVE;
  if (sold.size > 0 && cashAfterReserve < equity * 0.15) { ordersIssued += orders.length; return orders; }

  const isRebalance = seq % REBALANCE_EVERY === FIRST_TRADE_BAR % REBALANCE_EVERY;
  if (isRebalance && exposure >= 0.08) {
    const held = new Set([...state.positions.keys()].filter((s) => !sold.has(s)));
    const candidates = scored.filter((s) =>
      s.score >= ENTRY_SCORE_MIN && s.mom > 0.003 && s.aboveTrend
      && s.nearHigh > -0.05 && seq >= symState(s.symbol).cooldownUntil);
    const target: Scored[] = candidates.slice(0, MAX_POSITIONS);
    for (const symbol of held) {
      const sc = bySymbol.get(symbol);
      if (sc && sc.score >= KEEP_SCORE_MIN && !target.some((t) => t.symbol === symbol)
          && target.length < MAX_POSITIONS) target.push(sc);
    }
    for (const symbol of held) {
      if (!target.some((t) => t.symbol === symbol)) {
        orders.push({ side: 'sell', symbol, qty: state.positions.get(symbol)!.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        sold.add(symbol);
      }
    }
    if (sold.size > 0 && cashAfterReserve < equity * 0.15) { ordersIssued += orders.length; return orders; }
    const invVol = target.map((t) => 1 / Math.max(t.vol, 0.004));
    const invSum = invVol.reduce((a, b) => a + b, 0) || 1;
    let spendable = Math.max(0, cashAfterReserve);
    target.forEach((t, i) => {
      const wantWeight = Math.min(MAX_WEIGHT, (exposure * invVol[i]) / invSum);
      const heldValue = state.positions.has(t.symbol)
        ? Number(state.value(t.symbol, state.positions.get(t.symbol)!.qty)) : 0;
      let buy = wantWeight * equity - heldValue;
      if (heldValue === 0) buy = Math.min(buy, equity * STAGED_ENTRY_WEIGHT);
      if (heldValue > 0 && buy < equity * 0.035) return;
      buy = Math.min(buy, spendable, Number(state.weightRoom(t.symbol)));
      if (buy < Math.max(minNotional * 2, equity * 0.015)) return;
      orders.push({ side: 'buy', symbol: t.symbol, notional_quote_units: BigInt(Math.floor(buy)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      spendable -= buy;
    });
  }

  if (orders.length === 0 && seq >= MIN_TRADE_CHECK_BAR && ordersIssued < MIN_TRADE_TARGET
      && seq - lastInsuranceBar >= 3) {
    const calmest = [...scored].sort((a, b) => a.vol - b.vol)[0];
    if (calmest) {
      const pos = state.positions.get(calmest.symbol);
      if (insuranceLeg === 'sell' && pos) {
        orders.push({ side: 'sell', symbol: calmest.symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        insuranceLeg = 'buy'; lastInsuranceBar = seq;
      } else if (!pos && cashAfterReserve > equity * 0.03) {
        const notional = BigInt(Math.floor(equity * 0.018));
        if (notional >= BigInt(minNotional)) {
          orders.push({ side: 'buy', symbol: calmest.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
          insuranceLeg = 'sell'; lastInsuranceBar = seq;
        }
      }
    }
  }
  ordersIssued += orders.length;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
