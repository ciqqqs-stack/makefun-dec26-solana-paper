// Synthetic protocol tests: run main.ts as a subprocess over generated bar
// paths (broad advance, broad sell-off, chop), with a simplified fill model
// (orders fill at the next bar's open, 10bps fee, weight/cash checks), and
// assert determinism, guardrails (>=8 trades in 72 bars, weight cap), and
// that the bot participates in rallies but shelters in sell-offs.
import { spawn } from 'node:child_process';
import assert from 'node:assert';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const CAPITAL = 10_000_000_000n; // 10,000 USDC at 6dp
const PRICE_SCALE = 6;

function makePaths(kind, bars = 72) {
  // Deterministic pseudo-random walk per symbol (seeded LCG, no Math.random).
  return SYMBOLS.map((symbol, si) => {
    let seed = 1234567 + si * 99991;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const drift = kind === 'up' ? 0.004 + si * 0.0006
      : kind === 'down' ? -0.004 - si * 0.0005
      : (si % 3 - 1) * 0.0012;
    const vol = 0.006 + (si % 4) * 0.002;
    let price = 100 + si * 17;
    const closes = [];
    for (let i = 0; i < bars; i++) {
      price *= Math.exp(drift + (rnd() - 0.5) * 2 * vol);
      closes.push(price);
    }
    return { symbol, closes };
  });
}

async function runBot(kind) {
  const paths = makePaths(kind);
  const bars = paths[0].closes.length;
  const child = spawn('node', ['main.ts'], { cwd: new URL('.', import.meta.url).pathname });
  let buf = '';
  const replies = [];
  child.stdout.on('data', (d) => { buf += d; });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  const waitReply = async (seq) => {
    for (let i = 0; i < 200; i++) {
      const lines = buf.split('\n').filter(Boolean);
      const found = lines.map((l) => JSON.parse(l)).find((r) => r.seq === seq);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no reply for seq ${seq}`);
  };

  send({
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '42',
    symbols: SYMBOLS.map((s) => ({ symbol: s, mint: 'x', price_scale: PRICE_SCALE, qty_scale: 6 })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: CAPITAL.toString() },
    bar_interval: '1h', first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  });

  let cash = Number(CAPITAL);
  const positions = new Map(); // symbol -> {qty (units), cost}
  let pending = [];
  let trades = 0;
  let peakEquity = Number(CAPITAL);
  let maxDrawdown = 0;
  let maxWeight = 0;

  const priceAt = (symbol, i) => paths.find((p) => p.symbol === symbol).closes[i];
  const equityAt = (i) => cash + [...positions].reduce((a, [s, p]) => a + p.qty * priceAt(s, i) * 1e6, 0);

  for (let seq = 0; seq < bars; seq++) {
    // Fill pending orders at this bar's open (= previous close here).
    const fills = [];
    for (const o of pending) {
      const px = priceAt(o.symbol, Math.max(0, seq - 1));
      if (o.side === 'buy') {
        const notional = Number(o.notional_quote_units);
        const held = positions.get(o.symbol);
        const heldVal = held ? held.qty * px * 1e6 : 0;
        if (notional > cash || heldVal + notional > 0.2501 * equityAt(Math.max(0, seq - 1))) {
          fills.push({ ...o, status: 'rejected' });
        } else {
          cash -= notional;
          const qty = (notional * 0.999) / (px * 1e6);
          positions.set(o.symbol, { qty: (held?.qty ?? 0) + qty, cost: (held?.cost ?? 0) + notional });
          fills.push({ ...o, status: 'filled' }); trades++;
        }
      } else {
        const held = positions.get(o.symbol);
        if (!held) { fills.push({ ...o, status: 'rejected' }); continue; }
        const proceeds = held.qty * px * 1e6 * 0.999;
        cash += proceeds;
        positions.delete(o.symbol);
        fills.push({ ...o, status: 'filled' }); trades++;
      }
    }
    pending = [];

    const equity = equityAt(seq);
    peakEquity = Math.max(peakEquity, equity);
    maxDrawdown = Math.max(maxDrawdown, 1 - equity / peakEquity);
    for (const [s, p] of positions) maxWeight = Math.max(maxWeight, (p.qty * priceAt(s, seq) * 1e6) / equity);

    send({
      type: 'batch', seq, t: (seq + 1) * 3600000,
      bars: paths.map((p) => {
        const c = Math.round(p.closes[seq] * 10 ** PRICE_SCALE).toString();
        return { symbol: p.symbol, t: (seq + 1) * 3600000, o: c, h: c, l: c, c, v: null, o_depth: ['9000000000000'], c_depth: ['9000000000000'] };
      }),
      fills: fills.map((f) => ({
        client_id: f.client_id, symbol: f.symbol, side: f.side, status: f.status,
        reason: f.status === 'filled' ? null : 'insufficient_cash',
        decided_bar: seq - 1, fill_bar: seq, price: '0', qty: '0',
        notional_quote_units: '0', fee_quote_units: '0',
      })),
      account: {
        cash_quote_units: Math.round(cash).toString(),
        positions: [...positions].map(([s, p]) => ({
          symbol: s, qty: Math.round(p.qty * 1e6).toString(), cost_quote_units: Math.round(p.cost).toString(),
        })),
        equity_quote_units: Math.round(equity).toString(),
      },
    });
    const reply = await waitReply(seq);
    replies.push(JSON.stringify(reply));
    pending = reply.orders;
  }
  send({ type: 'done', seq: bars, reason: 'end_of_data', account: { cash_quote_units: Math.round(cash).toString(), positions: [], equity_quote_units: Math.round(equityAt(bars - 1)).toString() } });
  child.stdin.end();
  await new Promise((r) => child.on('close', r));
  const finalEquity = equityAt(bars - 1);
  const bh = SYMBOLS.reduce((a, s) => a + (priceAt(s, bars - 1) / priceAt(s, 0) - 1) / SYMBOLS.length, 0);
  return { replies, trades, ret: finalEquity / Number(CAPITAL) - 1, bh, maxDrawdown, maxWeight };
}

for (const kind of ['up', 'down', 'chop']) {
  const a = await runBot(kind);
  const b = await runBot(kind);
  assert.deepEqual(a.replies, b.replies, `${kind}: replies must be deterministic`);
  assert.ok(a.trades >= 8, `${kind}: only ${a.trades} trades (< 8 guardrail)`);
  assert.ok(a.maxWeight <= 0.26, `${kind}: max weight ${a.maxWeight} over cap`);
  assert.ok(a.maxDrawdown <= 0.25, `${kind}: drawdown ${a.maxDrawdown} over guardrail`);
  console.log(`${kind}: trades=${a.trades} return=${(a.ret * 100).toFixed(2)}% buy&hold=${(a.bh * 100).toFixed(2)}% maxDD=${(a.maxDrawdown * 100).toFixed(2)}% maxWeight=${(a.maxWeight * 100).toFixed(1)}% deterministic=ok`);
  if (kind === 'up') assert.ok(a.ret > 0.05, 'up: bot should participate in a broad rally');
  if (kind === 'down') assert.ok(a.ret > a.bh + 0.05, 'down: bot should shelter versus buy-and-hold');
}
console.log('all tests passed');
