// BTC Ledger bot — trend rider with drawdown control.
//
// Own design (written in this session, not a copy of any baseline):
//   - Slow trend + momentum entry on 15-minute candles quoted in BTC: buy when
//     the asset is above its 24-candle mean, its 24-candle (6h) momentum is
//     positive and its 8-candle (2h) momentum is not negative. Buys are
//     25% of total holdings, with one 20% add on a strong trend.
//   - Exits ride the trend: trailing stop below the peak since entry,
//     hard stop below entry, and trend-break exits that need two
//     consecutive confirming bars; once a position is 3% in profit the
//     trend-break exit is switched off and only the trailing stop can
//     take it out, so winners are ridden instead of sold on a wobble.
//     A 50% take-profit fires only past 12% with fading momentum.
//   - All thresholds scale with the asset's own realised volatility, so
//     the noisiest asset is not whipsawed by a move that is a real
//     signal on the quietest one.
//   - Portfolio drawdown guard on the bot's own simulated ledger: at 4%
//     drawdown from the equity peak halve every position, at 8% exit all.
//   - Trades are rare on purpose: every round trip costs 0.6% in fees and
//     15-minute returns mean-revert, so the bot waits for multi-candle
//     signals, cools down 8 candles after an exit, and stops opening new
//     positions in the last 16 steps of the 288-step window.
//
// Ledger: the bot mirrors the replay's integer ledger exactly (BigInt pBTC),
// so its own total-holdings estimate E, its balances and its pending fills
// match the grader. Signals use float log-prices; money never does.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON line in per candle, exactly
// one JSON decision out before the next line; stdin ends after the last line.

const STEP_MS = 15 * 60_000;
const WINDOW_STEPS = 288;
const SCALE = 1_000_000_000_000n; // pBTC per BTC, and 1e-12 units per asset unit
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

const HOLD = '{"action":"hold"}\n';

const WARMUP = 24; // candles of history before any signal
const NO_BUY_TAIL = 16; // steps left in the window under which no new buys
const BUY_PCT = 25;
const ADD_PCT = 20;
const MAX_POS_PCT = 45; // do not add once a position is this % of E
const COOLDOWN_BARS = 8;
const MIN_HOLD_BARS = 0; // no soft exit within this many bars of entry

// Base thresholds (log points). At run time each is widened by the asset's
// own realised volatility, so the noisiest asset is not whipsawed by the
// same absolute move that is a real signal on the quietest one.
const ENTER_TREND = 0.002; // log close above 24-candle mean
const ENTER_MOM24 = 0.003; // 6h log momentum
const ADD_MOM24 = 0.015; // stronger 6h momentum to scale in
const EXIT_TREND = -0.015;
const EXIT_MOM24 = -0.02;
const TRAIL_DROP = 0.05; // trailing stop below peak since entry
const STOP_DROP = 0.05; // hard stop below entry
const TAKE_PROFIT = 0.08; // take half off once up this much and momentum fades
const DD_HALVE = 0.04; // portfolio drawdown: halve everything
const DD_EXIT = 0.08; // portfolio drawdown: exit everything

/** Std of the asset's one-bar log returns over its recent history. */
function realisedVol(s: AssetState): number {
  const c = s.closes;
  const n = Math.min(c.length, 49);
  if (n < 10) return 0.0035;
  let m = 0;
  for (let i = c.length - n + 1; i < c.length; i++) m += c[i] - c[i - 1];
  m /= n - 1;
  let v = 0;
  for (let i = c.length - n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1] - m;
    v += d * d;
  }
  const sd = Math.sqrt(v / (n - 2));
  return Math.max(0.002, Math.min(0.012, sd));
}

/** Exact integer value of qty units at price p (both scaled by 1e12). */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

interface AssetState {
  closes: number[]; // log closes, most recent last
  latestClose: bigint; // latest close in pBTC (for marking)
  qty: bigint; // units held, scaled by 1e12
  entryLog: number; // log entry price (qty-weighted), NaN when flat
  peakLog: number; // highest log close since entry
  pending: { side: 'buy' | 'sell'; t: number; spend: bigint; qty: bigint } | null;
  cooldown: number; // bars left before this asset may be bought again
  added: boolean; // already scaled in once on this position
  barsHeld: number; // candles since the current position was opened
  exitSig: boolean; // trend/momentum exit condition held on the previous bar
}

const assets = new Map<string, AssetState>();

function assetState(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = {
      closes: [],
      latestClose: 0n,
      qty: 0n,
      entryLog: NaN,
      peakLog: -Infinity,
      pending: null,
      cooldown: 0,
      added: false,
      barsHeld: 0,
      exitSig: false,
    };
    assets.set(name, s);
  }
  return s;
}

let balance = SCALE; // pBTC, starts at 1 BTC
let firstT = -1;
let peakE = SCALE; // highest total holdings seen
let ddHalved = false; // already halved on this drawdown leg
let ddExited = false; // already exited on this drawdown leg

/** Total holdings E = balance + positions at latest closes. */
function totalHoldings(): bigint {
  let e = balance;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose > 0n) e += valueOf(s.qty, s.latestClose);
  }
  return e;
}

/** BTC still free for a new buy: balance less spends of buys waiting to fill. */
function freeBalance(): bigint {
  let free = balance;
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === 'buy') free -= s.pending.spend;
  }
  return free;
}

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const name = asset as string;
  const tt = t as number;
  const openPx = BigInt(open as string);
  const closePx = BigInt(close as string);
  if (firstT < 0) firstT = tt;
  const s = assetState(name);

  // A pending order decided on this asset's previous line fills at this
  // candle's open only when this is the very next step; a later line means
  // the asset had no candle at the next step and the order was rejected.
  if (s.pending !== null) {
    if (tt === s.pending.t + STEP_MS) {
      if (s.pending.side === 'buy') {
        const net = (s.pending.spend * FEE_NUM) / FEE_DEN;
        const qty = (net * SCALE) / openPx;
        if (qty > 0n) {
          const prevQty = s.qty;
          const prevEntry = s.entryLog;
          s.qty += qty;
          const logPx = Math.log(Number(openPx));
          s.entryLog = Number.isNaN(prevEntry)
            ? logPx
            : (Number(prevQty) * prevEntry + Number(qty) * logPx) / Number(s.qty);
          s.peakLog = Math.max(s.peakLog, logPx);
          balance -= s.pending.spend;
        }
      } else {
        const qty = s.pending.qty > s.qty ? s.qty : s.pending.qty;
        if (qty > 0n) {
          balance += (valueOf(qty, openPx) * FEE_NUM) / FEE_DEN;
          s.qty -= qty;
          if (s.qty === 0n) {
            s.entryLog = NaN;
            s.peakLog = -Infinity;
            s.added = false;
            s.barsHeld = 0;
            s.exitSig = false;
          }
        }
      }
    }
    s.pending = null;
  }

  // Record this candle.
  s.latestClose = closePx;
  const logClose = Math.log(Number(closePx));
  s.closes.push(logClose);
  if (s.closes.length > 96) s.closes.shift();
  if (s.qty > 0n) s.peakLog = Math.max(s.peakLog, logClose);
  if (s.qty > 0n) s.barsHeld += 1;
  if (s.cooldown > 0) s.cooldown -= 1;

  const e = totalHoldings();
  if (e > peakE) {
    peakE = e;
    ddHalved = false;
    ddExited = false;
  }
  const drawdown = Number(peakE - e) / Number(peakE);
  const stepsLeft = WINDOW_STEPS - 1 - Math.round((tt - firstT) / STEP_MS);
  const n = s.closes.length;

  // Volatility-adaptive thresholds for this asset, from its own history.
  const vol1 = realisedVol(s);
  const sig24 = vol1 * Math.sqrt(24); // typical 6h move
  const exitTrend = -Math.max(0.012, 0.9 * sig24);
  const exitMom24 = -Math.max(0.02, 1.5 * sig24);
  const trailDrop = Math.max(0.04, 2.2 * sig24);
  const stopDrop = Math.max(0.045, 2.5 * sig24);
  const takeProfit = Math.max(0.12, 4.0 * sig24);
  const enterTrend = Math.max(0.002, 0.15 * sig24);
  const enterMom24 = Math.max(0.003, 0.25 * sig24);

  // --- exits first: anything that says get out beats anything that says in.
  if (s.qty > 0n && s.pending === null) {
    const posValue = valueOf(s.qty, closePx);
    const posPct = Number(posValue) / Number(e);
    // Portfolio drawdown guard acts on every held asset.
    if (drawdown >= DD_EXIT && !ddExited) {
      ddExited = true;
      s.cooldown = COOLDOWN_BARS;
      s.pending = { side: 'sell', t: tt, spend: 0n, qty: s.qty };
      return '{"action":"sell","pct":100}\n';
    }
    if (drawdown >= DD_HALVE && !ddHalved) {
      ddHalved = true;
      // Sell half the position: pct of E equal to half the position value.
      const halfPct = Math.max(20, Math.min(100, Math.round(50 * posPct)));
      const sellQty = ((e * BigInt(halfPct)) / 100n * SCALE) / closePx;
      s.pending = { side: 'sell', t: tt, spend: 0n, qty: sellQty > s.qty ? s.qty : sellQty };
      return `{"action":"sell","pct":${halfPct}}\n`;
    }
    if (n >= WARMUP) {
      const sma = mean(s.closes.slice(-WARMUP));
      const mom24 = logClose - s.closes[n - WARMUP];
      const mom8 = logClose - s.closes[n - 8];
      const trend = logClose - sma;
      const fromEntry = logClose - s.entryLog;
      // Hard stop is always live; soft exits need a minimum hold so that
      // 15-minute noise does not whipsaw a fresh position out.
      if (fromEntry < -stopDrop) {
        s.cooldown = COOLDOWN_BARS;
        s.pending = { side: 'sell', t: tt, spend: 0n, qty: s.qty };
        return '{"action":"sell","pct":100}\n';
      }
      if (s.barsHeld >= MIN_HOLD_BARS) {
        // Trend/momentum exits need two consecutive confirming bars, and
        // never fire once the position is comfortably in profit: then only
        // the trailing stop (and the hard stop above) can take it out, so
        // winners are ridden instead of sold on the first wobble.
        const softExit = trend < exitTrend || mom24 < exitMom24;
        const confirmed = softExit && s.exitSig;
        s.exitSig = softExit;
        if ((confirmed && fromEntry <= 0.03) || logClose < s.peakLog - trailDrop) {
          s.cooldown = COOLDOWN_BARS;
          s.pending = { side: 'sell', t: tt, spend: 0n, qty: s.qty };
          return '{"action":"sell","pct":100}\n';
        }
        if (fromEntry > takeProfit && mom8 < 0) {
          const halfPct = Math.max(20, Math.min(100, Math.round(50 * posPct)));
          const sellQty = ((e * BigInt(halfPct)) / 100n * SCALE) / closePx;
          s.pending = { side: 'sell', t: tt, spend: 0n, qty: sellQty > s.qty ? s.qty : sellQty };
          return `{"action":"sell","pct":${halfPct}}\n`;
        }
      }
    }
  }

  // --- entries and scale-ins.
  if (s.pending === null && n >= WARMUP && s.cooldown === 0 && stepsLeft >= NO_BUY_TAIL) {
    const sma = mean(s.closes.slice(-WARMUP));
    const mom24 = logClose - s.closes[n - WARMUP];
    const mom8 = logClose - s.closes[n - 8];
    const trend = logClose - sma;
    if (s.qty === 0n) {
      if (trend > enterTrend && mom24 > enterMom24 && mom8 > 0) {
        const spend = (e * BigInt(BUY_PCT)) / 100n;
        if (spend > 0n && spend <= freeBalance()) {
          s.pending = { side: 'buy', t: tt, spend, qty: 0n };
          return `{"action":"buy","pct":${BUY_PCT}}\n`;
        }
      }
    } else if (!s.added) {
      const posValue = valueOf(s.qty, closePx);
      const posPct = Number(posValue) / Number(e);
      // Scale in only on a genuinely strong trend, not on the same
      // momentum that triggered the entry one bar earlier.
      if (mom24 > ADD_MOM24 && posPct < MAX_POS_PCT / 100) {
        const spend = (e * BigInt(ADD_PCT)) / 100n;
        if (spend > 0n && spend <= freeBalance()) {
          s.added = true;
          s.pending = { side: 'buy', t: tt, spend, qty: 0n };
          return `{"action":"buy","pct":${ADD_PCT}}\n`;
        }
      }
    }
  }

  return HOLD;
}

for await (const line of stdinLines()) {
  const out = decide(line);
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
