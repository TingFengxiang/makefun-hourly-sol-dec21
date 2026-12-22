import { BPS, runBars, type Bar, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

type Mode = 'trend' | 'bounce' | 'probe';
type Plan = { mode: Mode; risk: number };
type Trade = Plan & { first: number; best: number; attempts: number };

const closes = new Map<string, number[]>();
const requests = new Map<string, Plan>();
const trades = new Map<string, Trade>();
const nextBuy = new Map<string, number>();
let fills = 0;
let highWater = 0n;
let stopped = false;

const bound = (x: number, low: number, high: number) => Math.min(high, Math.max(low, x));
const smaller = (x: bigint, y: bigint) => x < y ? x : y;
const group = (symbol: string) => symbol === 'JITOSOL' ? 'SOL' : symbol;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

// Correlation with time measures how consistently price has advanced.
// A single spike after a long decline will usually have a poor fit.
function direction(xs: number[]) {
  const center = mean(xs);
  const mid = (xs.length - 1) / 2;
  let covariance = 0, variance = 0, timeVariance = 0;
  xs.forEach((v, i) => {
    covariance += (v - center) * (i - mid);
    variance += (v - center) ** 2;
    timeVariance += (i - mid) ** 2;
  });
  return variance && timeVariance ? covariance / Math.sqrt(variance * timeVariance) : 0;
}

// Look for a selloff dominated by down bars, followed by a reclaim of
// the preceding close or two consecutive advances from the bottom.
function reversal(xs: number[], risk: number) {
  if (xs.length < 8 || xs.at(-1)! <= xs.at(-2)!) return 0;
  const bottom = xs.length - (xs.at(-2)! > xs.at(-3)! ? 3 : 2);
  const prior = xs.slice(Math.max(0, bottom - 12), bottom + 1);
  const low = xs[bottom];
  if (low !== Math.min(...prior) || xs.at(-1)! <= xs.at(-3)!) return 0;
  const peak = Math.max(...prior);
  const drop = 1 - low / peak;
  // Demand an actual shock in the downswing. Slow orderly declines
  // often keep drifting after a couple of positive closes.
  const downswing = prior.slice(prior.lastIndexOf(peak));
  const shock = downswing.some((p, i) => i > 0 && 1 - p / downswing[i - 1] >= Math.max(0.02, 2 * risk));
  if (!shock) return 0;
  const recovery = xs.at(-1)! / low - 1;
  const leg = prior.slice(-7);
  const distance = leg.slice(1).reduce((sum, p, i) => sum + Math.abs(p - leg[i]), 0);
  if (leg[0] - low < 0.5 * distance || drop < Math.max(0.03, 3 * risk)) return 0;
  // Favor rebounds with follow-through over the biggest percentage losers.
  return recovery >= 0.5 * risk && recovery < 0.6 * drop
    ? recovery / risk * Math.sqrt(drop / risk) : 0;
}

function observe(bar: Bar) {
  const symbol = bar.symbol;
  const xs = closes.get(symbol) ?? [];
  const price = Number(bar.c);
  xs.push(price);
  if (xs.length > 19) xs.shift();
  closes.set(symbol, xs);

  const change = (n: number) => price / xs[Math.max(0, xs.length - 1 - n)] - 1;
  const moves = xs.slice(1).map((p, i) => p / xs[i] - 1);
  const risk = moves.length ? Math.max(0.004, Math.sqrt(mean(moves.map(r => r * r)))) : 0.004;
  const fast = change(3), medium = change(6), slow = change(12);
  const fit = direction(xs);
  const rising = xs.length >= 5 && fit > 0.55 && slow > risk && medium > 0.75 * risk;
  const strong = rising && fit > 0.75 && medium > 1.5 * risk;
  const intact = fit > 0.35 && slow > 0;
  const leader = rising && fast > 0 && change(1) > 0 && change(1) < 3 * risk &&
    price >= Math.max(...xs.slice(-7)) * (1 - risk);
  const rank = (slow + medium + fast / 2) * fit / Math.sqrt(risk);
  return { symbol, price, risk, rising, strong, intact, leader, rank, fast, medium,
    last: change(1), average: mean(xs.slice(-8)), bounce: reversal(xs, risk) };
}
type Signal = ReturnType<typeof observe>;

function reconcile(batch: Batch) {
  for (const f of batch.fills) {
    const key = f.symbol;
    if (f.status === 'rejected') {
      if (f.side === 'buy') nextBuy.set(key, batch.seq + 2);
      continue;
    }
    fills++;
    if (f.side === 'buy') {
      const plan = requests.get(key)!;
      trades.set(key, { ...plan, first: batch.seq, best: Number(f.price), attempts: 0 });
    } else {
      const closed = trades.get(key)!;
      nextBuy.set(key, batch.seq + (closed.mode === 'probe' ? 1 : 4));
      trades.delete(key);
    }
  }
  requests.clear();
}

function exitSignal(t: Trade, s: Signal, gain: number, hours: number, weak: boolean) {
  t.best = Math.max(t.best, s.price);
  const trend = t.mode === 'trend';
  const lossLimit = bound(t.risk * (trend ? 2.5 : 1.7), trend ? 0.022 : 0.014, 0.045);
  const trail = trend && !weak ? bound(3 * t.risk, 0.024, 0.05) : bound(1.8 * t.risk, 0.014, 0.035);
  if (gain <= -lossLimit || s.price < t.best * (1 - trail)) return true;
  if (!trend) return gain >= Math.max(0.016, 2 * t.risk) || hours >= 7;
  return (weak && s.price < s.average && s.fast < 0) ||
    (hours >= 12 && s.medium <= 0 && (gain < 0.005 || !s.intact));
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  const signals = batch.bars.map(observe);
  if (state.warmingUp) return [];
  reconcile(batch);
  const { caps, fees, capital } = state.hello;
  const elapsed = batch.seq - state.warmupBars + 1;
  if (!highWater) highWater = BigInt(capital.quote_units);
  if (state.equity > highWater) highWater = state.equity;
  stopped ||= 100n * state.equity <= 94n * highWater;

  // One vote and one portfolio slot for the SOL pair.
  const count = (test: (s: Signal) => boolean) =>
    new Set(signals.filter(test).map(s => group(s.symbol))).size;
  const breadth = count(s => s.rising);
  const broad = count(s => s.strong) >= 5;
  // Require more evidence to open a trend than to hold it through noise.
  const weak = count(s => s.intact) < 3;
  const recovering = count(s => s.last > 0) >= 4;
  const orders: OrderInput[] = [];
  const occupied = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    occupied.add(group(symbol));
    const trade = trades.get(symbol)!;
    const signal = signals.find(s => s.symbol === symbol);
    const gain = Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1;
    const age = batch.seq - trade.first + 1;
    const sell = stopped || trade.attempts > 0 || trade.mode === 'probe' ||
      (signal && exitSignal(trade, signal, gain, age, weak));
    if (sell && orders.length < caps.max_orders_per_bar) {
      // Once triggered, persist even if a gap takes the first sale outside its limit.
      const limit = trade.attempts === 0 ? 800 : trade.attempts === 1 ? 2500 : 10000;
      orders.push({ symbol, side: 'sell', qty: pos.qty, max_slippage_bps: limit });
      trade.attempts++;
    }
  }

  let cash = state.cash;
  const minimum = BigInt(fees.min_notional_quote_units);
  const probe = 5n * 10n ** BigInt(capital.quote_scale);
  function enter(s: Signal, mode: Mode, target: bigint) {
    const { symbol, risk } = s;
    if (occupied.has(group(symbol)) || batch.seq < (nextBuy.get(symbol) ?? 0) ||
        orders.length >= caps.max_orders_per_bar ||
        state.positions.size + requests.size >= caps.max_open_positions) return false;
    const size = smaller(smaller(target, state.weightRoom(symbol)), cash);
    if (size < minimum) return false;
    const impact = Number(state.impactBps(symbol, size)!);
    if (mode !== 'probe' && impact > 25) return false;
    const buffer = mode === 'probe' ? 400 : bound(Math.ceil(15000 * risk), 100, 250);
    orders.push({ side: 'buy', symbol, notional_quote_units: size,
      max_slippage_bps: Math.min(500, fees.slippage_bps + impact + buffer) });
    requests.set(symbol, { mode, risk });
    occupied.add(group(symbol));
    cash -= size;
    return true;
  }

  // Use only uncommitted cash. A sale above doesn't release a slot or
  // fund a purchase until confirmed by the next account snapshot.
  if (!stopped) {
    const trending = breadth >= 4;
    const slots = broad ? 4 : 3;
    const reserve = state.equity * (broad ? 2n : trending ? 50n : 76n) / 100n;
    const candidates = signals.filter(s => trending ? s.leader : recovering && s.bounce > 0);
    candidates.sort((a, b) => trending ? b.rank - a.rank : b.bounce - a.bounce);
    for (const s of candidates) {
      if (occupied.size >= slots || cash <= reserve) break;
      const base = broad ? 2400 : trending ? 1600 : 800;
      const bps = Math.floor(base * bound(0.012 / s.risk, 0.35, 1));
      const stake = state.equity * BigInt(bps) / BPS;
      if (cash - reserve >= stake / 2n) enter(s, trending ? 'trend' : 'bounce', smaller(cash - reserve, stake));
    }
  }

  // Reach eight fills by about hour 50 without counting any automatic
  // liquidation. Leave a long retry window and keep going under the brake.
  const due = Math.min(8, 2 * Math.floor(elapsed / 12));
  if (fills < due && (orders.length === 0 || elapsed >= 54)) {
    // Compare depth using a larger reference ticket, since impact on
    // five USDC often rounds to zero across every pool.
    const reference = state.equity / 5n;
    const impact = (s: Signal) => Number(state.impactBps(s.symbol, reference)!);
    signals.sort((a, b) => a.risk - b.risk || impact(a) - impact(b));
    for (const s of signals) if (enter(s, 'probe', probe)) break;
  }
  return orders;
}

await runBars({ onBatch: decide });
