#!/usr/bin/env node
/**
 * NSE swing-trade scanner. Zero dependencies. Needs Node 18+. Run after 4 PM IST (post market close):
 *   node nse-swing-scanner.mjs
 *
 * STOCK FILTER (the only one): a stock is considered only if
 *   1. its close is above the 200-day EMA and 20 EMA > 200 EMA,
 *   2. it shows higher highs and higher lows (swing structure, moves of at least 4%), and
 *   3. breakout signals occur on the latest completed candle and have relative volume >= --min-volume.
 * Relative volume is latest volume / average volume over the prior 20 sessions.
 *
 * SETUPS (each gets its own ranked list; stocks that appear in several are shown first):
 *   1. Minervini - VCP: pullbacks that keep getting tighter, then a break above the pivot
 *   2. O'Neil    - cup-with-handle and flat-base breakouts
 *   3. Classic   - resistance breakout, double bottom, inverse head & shoulders
 *   4. Nison     - bullish candle (hammer, engulfing, piercing, morning star) at support
 *   5. Elder     - pullback to the 20-day EMA, entry when price takes out yesterday's high
 * Trade limits (not stock filters): stop no more than 8% away, not more than 5% above the pivot.
 * Risk (Tharp / Elder): every pick gets a stop, targets and a position size from --capital and --risk.
 *
 * Backtest: --backtest 5 scans as of day 1 of the last 5 trading days, then shows how each pick moved on days 2-5 (short diagnostic only)
 *   (stops and Target 1 are simulated on the daily highs and lows).
 * Options: --top 10  --capital 500000  --risk 1  --min-turnover 5e7  --symbols file.txt
 *          --only minervini,oneil,classic,nison,elder   --concurrency 8  --min-volume 1.3  --no-open
 *          --demo   (simulated stocks, to test the report without internet)
 * BSE: put one ticker per line (e.g. 500325.BO) in a file and pass it with --symbols.
 *
 * The rules are my reading of each method, not the authors' exact text, and are untested on real data.
 * Educational tool, not financial advice.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { exec } from 'node:child_process';
import { resolve } from 'node:path';

const CFG = {
  minPrice: 20, minTurnover: 5e7, concurrency: 8, top: 10, minBreakoutVol: 1.3,  // liquidity floor so picks are tradable (--min-turnover 0 turns it off)
  minBars: 210,           // history needed for a meaningful 200-day EMA
  swingPct: 0.04,         // a swing high/low must move at least 4% (ignores noise)
  lookback: 3,            // breakout must be within the last N candles
  maxExtension: 0.05,     // trade limit: skip if price is >5% above the pivot
  capital: 500000, riskPct: 1, maxPosPct: 25,   // Tharp / Elder: fixed-fraction risk, cap on one position
};
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
CFG.top = +opt('--top', CFG.top);
CFG.minTurnover = +opt('--min-turnover', CFG.minTurnover);
CFG.concurrency = +opt('--concurrency', CFG.concurrency);
CFG.capital = +opt('--capital', CFG.capital);
CFG.riskPct = +opt('--risk', CFG.riskPct);
CFG.minBreakoutVol = +opt('--min-volume', CFG.minBreakoutVol);
if (!(CFG.capital > 0) || !(CFG.riskPct > 0 && CFG.riskPct <= 2) || !(CFG.minBreakoutVol >= 0)) {
  console.error('Use positive --capital, --risk between 0 and 2, and non-negative --min-volume.'); process.exit(1);
}
const ONLY = opt('--only', '') ? opt('--only').split(',') : null;

const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = { 'User-Agent': 'Mozilla/5.0' };
const f2 = (v) => v.toFixed(2);
const sg = (v) => (v >= 0 ? '+' : '') + v.toFixed(1) + '%';

// ---- data ----------------------------------------------------------------------------------
async function nseSymbols() {
  try {
    const r = await fetch('https://archives.nseindia.com/content/equities/EQUITY_L.csv', { headers: UA });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const lines = (await r.text()).trim().split(/\r?\n/);
    const head = lines[0].split(',').map((s) => s.trim());
    const si = head.indexOf('SYMBOL'), se = head.indexOf('SERIES');
    return lines.slice(1).map((l) => l.split(',')).filter((c) => c[se]?.trim() === 'EQ').map((c) => c[si].trim() + '.NS');
  } catch (e) {
    console.error(`Could not download the NSE list (${e.message}). Save tickers one per line ` +
      '(e.g. RELIANCE.NS) in a file and run with --symbols file.txt');
    process.exit(1);
  }
}

async function fetchCandles(ticker, tries = 3) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=5y&interval=1d`;
  for (let a = 0; a < tries; a++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (r.status === 429) { await sleep(1500 * (a + 1)); continue; }
      if (!r.ok) return null;
      const res = (await r.json()).chart?.result?.[0];
      if (!res?.timestamp) return null;
      const q = res.indicators.quote[0];
      const out = [];
      res.timestamp.forEach((ts, i) => {
        if ([q.open[i], q.high[i], q.low[i], q.close[i]].some((v) => v == null)) return;
        // Use Yahoo's quoted OHLC consistently. Do not scale OHLC by adjclose: that series
        // includes dividend adjustments and can distort historical pivots/stops/turnover.
        out.push({ d: new Date(ts * 1000).toISOString().slice(0, 10), o: q.open[i], h: q.high[i],
                   l: q.low[i], c: q.close[i], v: q.volume[i] || 0 });
      });
      return out.length >= 60 ? out : null;
    } catch { await sleep(500); }
  }
  return null;
}

async function loadAll(tickers) {
  const data = new Map();
  let next = 0, done = 0;
  const worker = async () => {
    while (next < tickers.length) {
      const t = tickers[next++];
      const c = await fetchCandles(t);
      if (c) data.set(t, c);
      if (++done % 100 === 0) console.log(`Downloaded ${done} of ${tickers.length}...`);
    }
  };
  await Promise.all(Array.from({ length: CFG.concurrency }, worker));
  return data;
}

function demoData(extra = 0) { // simulated stocks, each drawn to match one setup, plus noise stocks; extra = bars after the signal day
  let s = 11;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const dates = [];
  for (let d = new Date('2026-12-04'); dates.length < 260 + extra; d = new Date(d.getTime() - 864e5))
    if (d.getUTCDay() % 6) dates.unshift(d.toISOString().slice(0, 10));
  const WAY = {
    0: [[0, 50], [130, 100], [165, 75], [190, 98], [215, 86], [240, 96.5], [252, 91.5], [256, 95], [258, 98.5], [259, 99.5]],
    1: [[0, 60], [130, 100], [185, 76], [235, 99], [247, 91.5], [256, 96], [258, 100.2], [259, 102]],
    2: [[0, 50], [200, 100], [215, 93], [225, 99], [235, 94], [245, 99.5], [255, 96], [257, 97.5], [258, 101], [259, 102.5]],
    3: [[0, 60], [160, 97], [170, 104], [180, 97.5], [190, 104.4], [200, 98], [210, 104.8], [220, 99.6], [230, 105], [240, 99.8], [250, 106.2], [258, 100.1], [259, 100.8]],
    4: [[0, 60], [60, 80], [70, 75], [130, 92], [140, 88], [200, 100], [210, 96], [240, 106], [254, 97.5], [257, 99.5], [258, 102], [259, 104]],
    5: [[0, 135], [60, 135], [160, 100], [185, 118], [210, 102.5], [222, 109], [228, 105], [238, 113], [244, 109], [248, 114.5], [251, 110.5], [254, 114.5], [255, 112], [257, 116.5], [258, 119.5], [259, 121]],
  };
  const interp = (w, i) => {
    for (let m = 1; m < w.length; m++) if (i <= w[m][0]) {
      const [x0, y0] = w[m - 1], [x1, y1] = w[m];
      return y0 + (y1 - y0) * (i - x0) / (x1 - x0);
    }
    return w[w.length - 1][1];
  };
  const data = new Map();
  for (let k = 0; k < 100; k++) {
    const kind = k < 16 ? k % 8 : 7, sc = (100 + rnd() * 400) / 100, way = WAY[kind];
    const out = []; let prev = (way ? way[0][1] : 100) * sc;
    for (let i = 0; i < 260 + extra; i++) {
      let t;
      if (way && i >= 260) t = prev * (1 + (rnd() - 0.45) * 0.02);
      else if (way) t = interp(way, i) * sc * (1 + (rnd() - 0.5) * 0.004);
      else if (kind === 6) t = i >= 257 ? sc * (111 + (i - 257) * 0.8) : (100 + 8 * Math.sin(i / 5) + i * 0.004) * sc * (1 + (rnd() - 0.5) * 0.004);
      else t = prev * (1 + (rnd() - 0.52) * 0.025);
      let o = prev, c = t, h = Math.max(o, c) * (1 + rnd() * 0.003), l = Math.min(o, c) * (1 - rnd() * 0.003);
      if (kind === 3 && i === 259) { o = 100.7 * sc; h = 101.08 * sc; l = 100.1 * sc; c = 100.95 * sc; } // hammer
      let v = 2e6 * (0.8 + rnd() * 0.4);
      if (kind === 0 && i >= 215 && i <= 252) v *= 0.55;
      if (([0, 1, 2, 5].includes(kind) && i >= 258) || (kind === 6 && i >= 257)) v *= 3;
      out.push({ d: dates[i], o, h, l, c, v }); prev = c;
    }
    data.set(`DEMO${k}.NS`, out);
  }
  return data;
}

// ---- indicators and helpers ----------------------------------------------------------------
function ema(vals, p) {
  const k = 2 / (p + 1), out = []; let e = vals[0];
  vals.forEach((v, i) => { e = i ? v * k + e * (1 - k) : v; out.push(e); });
  return out;
}
function swings(b, k) {
  const hs = [], ls = [];
  for (let i = k; i < b.length - k; i++) {
    let hi = true, lo = true;
    for (let j = i - k; j <= i + k; j++) { if (b[j].h > b[i].h) hi = false; if (b[j].l < b[i].l) lo = false; }
    if (hi) hs.push(i);
    if (lo) ls.push(i);
  }
  return { hs, ls };
}
function findLevels(b, minTouches = 3) { // support/resistance = clusters of swing highs and lows
  const { hs, ls } = swings(b, 4);
  const pts = [...hs.map((i) => b[i].h), ...ls.map((i) => b[i].l)].sort((a, c) => a - c), groups = [];
  for (const p of pts) {
    const g = groups[groups.length - 1];
    if (g && Math.abs(p - mean(g)) / mean(g) < 0.012) g.push(p); else groups.push([p]);
  }
  return groups.filter((g) => g.length >= minTouches).map((g) => ({ p: mean(g), n: g.length }));
}
function zigzag(b, pct) { // alternating swing highs/lows that moved at least pct, ignores small noise
  const out = []; let dir = 0, hi = 0, lo = 0;
  for (let i = 1; i < b.length; i++) {
    if (dir === 0) {
      if (b[i].h > b[hi].h) hi = i;
      if (b[i].l < b[lo].l) lo = i;
      if ((b[hi].h - b[i].l) / b[hi].h >= pct) { out.push({ i: hi, p: b[hi].h, t: 'H' }); dir = -1; lo = i; }
      else if ((b[i].h - b[lo].l) / b[lo].l >= pct) { out.push({ i: lo, p: b[lo].l, t: 'L' }); dir = 1; hi = i; }
    } else if (dir === 1) {
      if (b[i].h > b[hi].h) hi = i;
      else if ((b[hi].h - b[i].l) / b[hi].h >= pct) { out.push({ i: hi, p: b[hi].h, t: 'H' }); dir = -1; lo = i; }
    } else {
      if (b[i].l < b[lo].l) lo = i;
      else if ((b[i].h - b[lo].l) / b[lo].l >= pct) { out.push({ i: lo, p: b[lo].l, t: 'L' }); dir = 1; hi = i; }
    }
  }
  return out;
}
// Higher highs + higher lows (Dow theory) on swings of at least swingPct.
// Higher high: the last swing high beats the one before it, or price is already above the last swing high.
// Higher low: the last swing low beats the one before it (a pullback still in progress counts as the latest low).
function structure(b) {
  const z = zigzag(b, CFG.swingPct), H = z.filter((p) => p.t === 'H'), L = z.filter((p) => p.t === 'L');
  if (H.length < 2 || L.length < 2) return { hh: false, hl: false, H, L };
  let lows = L;
  const lastPiv = z[z.length - 1];
  if (lastPiv.t === 'H' && lastPiv.i + 1 < b.length) {
    let m = lastPiv.i + 1;
    for (let i = m; i < b.length; i++) if (b[i].l < b[m].l) m = i;
    lows = [...L, { i: m, p: b[m].l, t: 'L' }];
  }
  return { hh: H[H.length - 1].p > H[H.length - 2].p || b[b.length - 1].c > H[H.length - 1].p,
           hl: lows[lows.length - 1].p > lows[lows.length - 2].p, H, L: lows };
}
// The stock filter: close above EMA200, EMA20 above EMA200, higher highs and higher lows.
// Setups also require the latest close above EMA20 unless explicitly noted otherwise.
const gate = (x, needE20 = true) => {
  const last = x.b[x.n - 1].c;
  return x.n >= CFG.minBars && last > x.e200[x.n - 1] && x.e20[x.n - 1] > x.e200[x.n - 1] && (!needE20 || last > x.e20[x.n - 1]) && x.st.hh && x.st.hl;
};
const volRatio = (b, j) => { const a = mean(b.slice(Math.max(0, j - 20), j).map((z) => z.v)); return a > 0 ? b[j].v / a : 0; };
const breakoutVolumeOk = (b, j) => volRatio(b, j) >= CFG.minBreakoutVol;

function mkHit(strategy, setup, why, x, j, o) {
  if (j !== x.n - 1) return null; // signal must be on the latest completed candle
  const last = x.b[x.n - 1].c, risk = last - o.stop;
  if (!(risk > 0)) return null;
  const t1 = o.t1 ?? last + 2 * risk, t2 = o.t2 ?? last + 3 * risk;
  return { strategy, setup, why, ticker: x.t, symbol: x.t.replace(/\.(NS|BO)$/, ''), entry: last, stop: o.stop, t1, t2,
    riskPct: risk / last * 100, rr: (t1 - last) / risk, sigIdx: j, pivot: o.pivot ?? null, vol: volRatio(x.b, j),
    e20: (last / x.e20[x.n - 1] - 1) * 100, e200: (last / x.e200[x.n - 1] - 1) * 100, score: o.score, pat: o.pat || null };
}

// ---- setup 1: Minervini VCP -----------------------------------------------------------------------
function minervini(x) {
  const { b, n } = x, last = b[n - 1].c;
  if (!gate(x)) return null;
  const off = n - 140, z = zigzag(b.slice(off), 0.035).map((p) => ({ ...p, i: p.i + off }));
  const conts = [];
  for (let m = 0; m + 1 < z.length; m++)
    if (z[m].t === 'H' && z[m + 1].t === 'L') conts.push({ hI: z[m].i, hP: z[m].p, lI: z[m + 1].i, lP: z[m + 1].p, d: (z[m].p - z[m + 1].p) / z[m].p });
  let k = conts.length - 1;
  while (k > 0 && conts[k - 1].d > conts[k].d && conts.length - k < 4) k--;
  const seq = conts.slice(k);
  if (seq.length < 2 || seq[seq.length - 1].d > 0.12) return null;
  const lastC = seq[seq.length - 1], pivot = lastC.hP;
  let best = null;
  for (let j = n - 1; j < n; j++) {
    if (!(b[j].c > pivot * 1.001 && b[j - 1].c <= pivot) || (last - pivot) / pivot > CFG.maxExtension || !breakoutVolumeOk(b, j)) continue;
    const stop = Math.max(lastC.lP * 0.99, last * 0.925);
    const score = 10 + seq.length + (CFG.lookback - (n - 1 - j)) - (last - stop) / last * 20;
    const pts = seq.flatMap((c, q) => [{ i: c.hI, y: c.hP, label: 'H' + (q + 1), top: true }, { i: c.lI, y: c.lP, label: 'L' + (q + 1) }]);
    const h = mkHit('minervini', 'VCP pivot breakout',
      `Trend is up (above the 200-day and 20-day EMA, higher highs and higher lows). Pullbacks kept tightening (${seq.map((c) => (c.d * 100).toFixed(0) + '%').join(' → ')}), ` +
      `then price closed above the pivot ₹${f2(pivot)}.`,
      x, j, { stop, pivot, score, pat: { pts, lines: [[{ i: lastC.hI, y: pivot }, { i: -1, y: pivot }]] } });
    if (h && (!best || h.score > best.score)) best = h;
  }
  return best;
}

// ---- setup 2: O'Neil cup with handle / flat base ------------------------------------------------
function cupHandle(b, e) {
  const s = Math.max(0, e - 150);
  if (e - s < 60) return null;
  let L = s; for (let i = s; i <= e - 30; i++) if (b[i].h > b[L].h) L = i;
  let B = L + 1; for (let i = L + 1; i <= e - 5; i++) if (b[i].l < b[B].l) B = i;
  let R = B + 1; for (let i = B + 1; i <= e; i++) if (b[i].h > b[R].h) R = i;
  const hL = b[L].h, lB = b[B].l, hR = b[R].h, depth = (hL - lB) / hL, cup = R - L, hLen = e - R;
  if (depth < 0.12 || depth > 0.35 || cup < 30) return null;
  const frac = (B - L) / cup;
  if (frac < 0.25 || frac > 0.75 || hR < hL * 0.93 || hR > hL * 1.04 || hLen < 3 || hLen > 25) return null;
  let hl = Infinity; for (let i = R + 1; i <= e; i++) hl = Math.min(hl, b[i].l);
  const hd = (hR - hl) / hR;
  if (hd < 0.03 || hd > 0.15 || hl < lB + 0.5 * (hL - lB)) return null;
  let pre = Infinity; for (let i = Math.max(0, L - 120); i <= L; i++) pre = Math.min(pre, b[i].l);
  if (hL < pre * 1.3) return null;
  return { name: 'Cup with handle', pivot: hR, stopRef: hl,
    desc: `Cup with handle: ${(depth * 100).toFixed(0)}% deep, ${Math.round(cup / 5)} weeks long, handle pulled back ${(hd * 100).toFixed(0)}% over ${hLen} days in the upper half of the cup.`,
    pts: [{ i: L, y: hL, label: 'Left rim', top: true }, { i: B, y: lB, label: 'Cup low' }, { i: R, y: hR, label: 'Handle high', top: true }],
    lines: [[{ i: R, y: hR }, { i: -1, y: hR }]] };
}
function flatBase(b, e) {
  let best = null;
  for (let W = 25; W <= 50; W += 5) {
    if (e - W < 120) break;
    let top = 0, bot = Infinity;
    for (let i = e - W + 1; i <= e; i++) { top = Math.max(top, b[i].h); bot = Math.min(bot, b[i].l); }
    if ((top - bot) / top <= 0.12) best = { W, top, bot }; else break;
  }
  if (!best) return null;
  let pre = Infinity; for (let i = e - best.W - 120; i <= e - best.W; i++) pre = Math.min(pre, b[i].l);
  if (b[e - best.W].c < pre * 1.2) return null;
  return { name: 'Flat base', pivot: best.top, stopRef: best.bot,
    desc: `Flat base: ${Math.round(best.W / 5)} weeks moving sideways within ${((best.top - best.bot) / best.top * 100).toFixed(0)}% after a strong advance.`,
    pts: [], lines: [[{ i: e - best.W + 1, y: best.top }, { i: -1, y: best.top }]] };
}
function oneil(x) {
  const { b, n } = x, last = b[n - 1].c;
  if (!gate(x)) return null;
  let best = null;
  for (let j = n - 1; j < n; j++) {
    const base = cupHandle(b, j - 1) || flatBase(b, j - 1);
    if (!base || !(b[j].c > base.pivot * 1.001) || (last - base.pivot) / base.pivot > CFG.maxExtension || !breakoutVolumeOk(b, j)) continue;
    const stop = Math.max(base.stopRef * 0.99, last * 0.92); // O'Neil: cut losses at 7-8%
    const score = 10 + (base.name === 'Cup with handle' ? 2 : 1) + (CFG.lookback - (n - 1 - j)) - (last - stop) / last * 20;
    const h = mkHit('oneil', base.name + ' breakout',
      `${base.desc} Price closed above the buy point ₹${f2(base.pivot)}. Trend is up: above the 200-day and 20-day EMA, with higher highs and higher lows.`,
      x, j, { stop, pivot: base.pivot, score, t1: last * 1.2, t2: last * 1.25, pat: { pts: base.pts, lines: base.lines } });
    if (h && (!best || h.score > best.score)) best = h;
  }
  return best;
}

// ---- setup 3: classic patterns -------------------------------------------------------------------
function planLong(last, level, lv) {
  const stop = level * 0.99, above = lv.filter((q) => q.p > last * 1.01).map((q) => q.p);
  let target;
  if (above.length) target = Math.min(...above);
  else { const below = lv.filter((q) => q.p < level).map((q) => q.p); target = level + (level - (below.length ? Math.max(...below) : level * 0.92)); }
  const risk = last - stop;
  if (risk <= 0 || risk / last > 0.08 || (target - last) / risk < 1.5) return null;
  return { stop, target };
}
function classic(x) {
  const { b, n, lv3 } = x, last = b[n - 1].c;
  if (!gate(x)) return null;
  let best = null;
  const take = (h) => { if (h && (!best || h.score > best.score)) best = h; };
  for (let j = n - 1; j < n; j++) {
    const xx = b[j], y = b[j - 1], ago = n - 1 - j;
    if (!breakoutVolumeOk(b, j)) continue;
    for (const L of lv3) {
      if (!(y.c <= L.p && xx.c > L.p * 1.002 && last > L.p && (last - L.p) / L.p <= CFG.maxExtension)) continue;
      const pl = planLong(last, L.p, lv3);
      if (!pl) continue;
      take(mkHit('classic', 'Resistance breakout',
        `Closed above resistance ₹${f2(L.p)}, which was tested ${L.n} times before. Trend is up: above the 200-day and 20-day EMA, with higher highs and higher lows.`,
        x, j, { stop: pl.stop, t1: pl.target, t2: last + (pl.target - last) * 1.5, pivot: L.p, score: 6 + Math.min(L.n, 5) + (CFG.lookback - ago) }));
    }
  }
  const { ls } = swings(b, 4), minI = n - 110, cands = [];
  const peak = (a, z) => { let m = a; for (let i = a; i <= z; i++) if (b[i].h > b[m].h) m = i; return m; };
  for (let m = 0; m + 1 < ls.length; m++) { // double bottom
    const a = ls[m], c = ls[m + 1];
    if (a < minI || c - a < 10 || c - a > 60) continue;
    const l1 = b[a].l, l2 = b[c].l, pk = peak(a, c), neck = b[pk].h, low = Math.min(l1, l2);
    if (Math.abs(l2 - l1) / l1 > 0.03 || (neck - low) / neck < 0.05) continue;
    cands.push({ name: 'Double bottom breakout', neck: () => neck, height: neck - low, rightLow: l2,
      desc: `Double bottom: price held ₹${f2(l1)} and ₹${f2(l2)} twice, neckline ₹${f2(neck)}.`,
      pts: [{ i: a, y: l1, label: 'Low 1' }, { i: c, y: l2, label: 'Low 2' }, { i: pk, y: neck, label: 'Neckline', top: true }],
      lines: [[{ i: pk, y: neck }, { i: -1, y: neck }]] });
  }
  for (let m = 0; m + 2 < ls.length; m++) { // inverse head & shoulders
    const a = ls[m], h = ls[m + 1], c = ls[m + 2];
    if (a < minI || h - a < 5 || c - h < 5) continue;
    const la = b[a].l, lh = b[h].l, lc = b[c].l;
    if (lh > la * 0.98 || lh > lc * 0.98 || Math.abs(la - lc) / ((la + lc) / 2) > 0.05) continue;
    const p1 = peak(a, h), p2 = peak(h, c), y1 = b[p1].h, y2 = b[p2].h;
    if (Math.abs(y2 - y1) / y1 > 0.05) continue;
    const neck = (q) => y1 + (y2 - y1) * (q - p1) / (p2 - p1);
    cands.push({ name: 'Inverse head & shoulders breakout', neck, height: neck(h) - lh, rightLow: lc,
      desc: `Inverse head & shoulders: left shoulder ₹${f2(la)}, head ₹${f2(lh)}, right shoulder ₹${f2(lc)}.`,
      pts: [{ i: a, y: la, label: 'Left shoulder' }, { i: h, y: lh, label: 'Head' }, { i: c, y: lc, label: 'Right shoulder' },
            { i: p1, y: y1, label: 'Neckline', top: true }, { i: p2, y: y2, label: '', top: true }],
      lines: [[{ i: p1, y: y1 }, { i: -1, y: neck(n - 1) }]] });
  }
  for (const c of cands) {
    const nkNow = c.neck(n - 1);
    for (let j = n - 1; j < n; j++) {
      const xx = b[j], y = b[j - 1], ago = n - 1 - j;
      if (!breakoutVolumeOk(b, j)) continue;
      if (!(y.c <= c.neck(j - 1) && xx.c > c.neck(j) * 1.002 && last > nkNow && (last - nkNow) / nkNow <= CFG.maxExtension)) continue;
      const stop = Math.max(c.rightLow * 0.99, nkNow * 0.96), target = nkNow + c.height, risk = last - stop;
      if (risk <= 0 || risk / last > 0.08 || (target - last) / risk < 1.5) continue;
      take(mkHit('classic', c.name, `${c.desc} Closed above the neckline. Trend filter passed: above the 200-day and 20-day EMA, with higher highs and higher lows. Target is the pattern height added to the neckline.`,
        x, j, { stop, t1: target, t2: last + (target - last) * 1.5, pivot: nkNow,
          score: 8 + (CFG.lookback - ago) + Math.min((target - last) / risk, 4), pat: { pts: c.pts, lines: c.lines } }));
    }
  }
  return best;
}

// ---- setup 4: Nison candlestick reversal at support ---------------------------------------------
function bullishCandle(b, j) {
  const x = b[j], y = b[j - 1], z = b[j - 2];
  const body = Math.abs(x.c - x.o), rng = x.h - x.l || 1e-9;
  const lw = Math.min(x.o, x.c) - x.l, uw = x.h - Math.max(x.o, x.c);
  if (z && z.c < z.o && (z.o - z.c) / (z.h - z.l || 1e-9) >= 0.6 && Math.abs(y.c - y.o) <= 0.3 * (z.o - z.c) &&
      Math.max(y.o, y.c) <= z.c * 1.005 && x.c > x.o && x.c > (z.o + z.c) / 2)
    return { name: 'morning star', w: 4, low: Math.min(x.l, y.l, z.l) };
  if (x.c > x.o && y.c < y.o && x.c >= y.o && x.o <= y.c) return { name: 'bullish engulfing', w: 3.5, low: Math.min(x.l, y.l) };
  if (y.c < y.o && x.c > x.o && x.o <= y.c && x.c > (y.o + y.c) / 2 && x.c < y.o) return { name: 'piercing line', w: 3, low: Math.min(x.l, y.l) };
  if (lw >= 2 * body && uw <= body * 0.6 && body / rng < 0.4 && lw / rng > 0.55) return { name: 'hammer', w: 3, low: x.l };
  return null;
}
function nison(x) {
  const { b, n, lv2 } = x, last = b[n - 1].c;
  if (!gate(x, false)) return null; // a pullback candle may sit below the 20-day EMA, so only the 200-day EMA and structure apply
  let best = null;
  for (let ago = 1; ago <= 1; ago++) { // pattern candle is yesterday; today must confirm it
    const j = n - 1 - ago;
    if (j < 6) continue;
    const bc = bullishCandle(b, j);
    if (!bc || !(last > b[j].h)) continue;                         // Nison: today's close must confirm yesterday's candle
    if (!(b[j - 1].c < b[j - 6].c * 0.97)) continue;             // pattern must follow a decline
    const sup = lv2.filter((q) => Math.abs(bc.low - q.p) / q.p <= 0.015).sort((a, c) => c.n - a.n)[0];
    if (!sup) continue;
    const near = (e) => Math.abs(bc.low - e) / e <= 0.015, conf = near(x.e20[j]) ? '20-day EMA' : near(x.e200[j]) ? '200-day EMA' : null;
    const stop = bc.low * 0.99, risk = last - stop;
    if (risk <= 0 || risk / last > 0.08) continue;
    const above = lv2.filter((q) => q.p > last * 1.01).map((q) => q.p), t1 = above.length ? Math.min(...above) : last + 2 * risk;
    if ((t1 - last) / risk < 1.5) continue;
    const score = bc.w + Math.min(sup.n, 6) * 0.5 + (ago === 1 ? 2 : 0) + (conf ? 1.5 : 0) + Math.min((t1 - last) / risk, 4);
    const h = mkHit('nison', `${bc.name[0].toUpperCase() + bc.name.slice(1)} at support`,
      `A ${bc.name} formed after a decline, right at support ₹${f2(sup.p)} (held ${sup.n} times), inside an uptrend (above the 200-day EMA, higher highs and higher lows).` +
      (conf ? ` The ${conf} sits in the same zone, adding confluence. ` : ' ') +
      'Today closed above yesterday’s pattern high, providing the confirmation candle.',
      x, n - 1, { stop, t1, t2: Math.max(last + 3 * risk, t1 + risk), pivot: sup.p, score,
        pat: { pts: [{ i: j, y: bc.low, label: bc.name }], lines: [[{ i: Math.max(0, j - 40), y: sup.p }, { i: -1, y: sup.p }]] } });
    if (h && (!best || h.score > best.score)) best = h;
  }
  return best;
}

// ---- setup 5: pullback to the 20-day EMA (Elder-style) ---------------------------------------------
function elder(x) {
  const { b, n } = x, last = b[n - 1].c;
  if (!gate(x, false)) return null;                                                              // uptrend: above the 200-day EMA, higher highs and higher lows
  const tag = Math.min(...b.slice(-6).map((z, q) => (z.l - x.e20[n - 6 + q]) / x.e20[n - 6 + q]));
  if (tag > 0.02 || !(last > x.e20[n - 1])) return null;                                         // pullback reached the 20-day EMA zone and price is back above it
  if (!(last > b[n - 2].h)) return null;                                                         // entry: price takes out yesterday's high
  const stop = Math.min(...b.slice(-5).map((z) => z.l)) * 0.995, risk = last - stop;
  if (risk <= 0 || risk / last > 0.08) return null;
  const low5 = b.slice(-6, -1).reduce((m, z, q) => (z.l < b[n - 6 + m].l ? q : m), 0);
  return mkHit('elder', 'Pullback to 20-day EMA in uptrend',
    `Uptrend intact (above the 200-day EMA, higher highs and higher lows). Price pulled back to the 20-day EMA zone, closed back above it, and just took out yesterday’s high. Stop sits under the pullback low.`,
    x, n - 1, { stop, t1: last + 2 * risk, t2: Math.max(Math.max(...b.slice(-20).map((z) => z.h)), last + 3 * risk),
      score: 8 + Math.max(0, 0.02 - tag) * 100 + (n - 1 > 0 ? 2 : 0),
      pat: { pts: [{ i: n - 6 + low5, y: b[n - 6 + low5].l, label: 'Pullback low' }], lines: [] } });
}

const STRATEGIES = [
  { id: 'minervini', name: 'Minervini: VCP breakout', book: 'Trade Like a Stock Market Wizard', fn: minervini },
  { id: 'oneil', name: 'O’Neil: cup-with-handle / flat-base breakout', book: 'How to Make Money in Stocks', fn: oneil },
  { id: 'classic', name: 'Classic patterns: resistance breakout, double bottom, inverse H&S', book: 'Murphy / Bulkowski', fn: classic },
  { id: 'nison', name: 'Nison: bullish candle reversal at support', book: 'Japanese Candlestick Charting Techniques', fn: nison },
  { id: 'elder', name: 'Elder: pullback to the 20-day EMA', book: 'Come Into My Trading Room', fn: elder },
].filter((s) => !ONLY || ONLY.includes(s.id));

// ---- position sizing (Tharp / Elder) ---------------------------------------------------------------
function sizing(h) {
  const per = h.entry - h.stop, byRisk = Math.floor(CFG.capital * CFG.riskPct / 100 / per);
  const qty = Math.max(0, Math.min(byRisk, Math.floor(CFG.capital * CFG.maxPosPct / 100 / h.entry)));
  return { qty, value: qty * h.entry, atRisk: qty * per };
}

// ---- report ----------------------------------------------------------------------------------------
function chartScript(id, x, hits) {
  const b = x.b, n = b.length, v = b.slice(-120), off = n - v.length, h = hits[0];
  const idx = (i) => (i < 0 ? n - 1 : i), vis = (i) => idx(i) >= off, X = (i) => v[idx(i) - off].d;
  const lo = Math.min(...v.map((z) => z.l)), hi = Math.max(...v.map((z) => z.h));
  const line = (y, color, dash) => ({ type: 'line', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: y, y1: y, line: { color, width: 1.2, dash } });
  const lvs = x.lv3.filter((L) => L.p >= lo * 0.98 && L.p <= hi * 1.02);
  const shapes = [...lvs.map((L) => line(L.p, 'rgba(59,91,219,.5)', 'dash')), line(h.stop, '#c8372d', 'solid'), line(h.t1, '#0f8a5f', 'solid')];
  const ann = [...lvs.map((L) => ({ xref: 'paper', x: 1, y: L.p, text: `${f2(L.p)} (${L.n}x)`, showarrow: false, xanchor: 'left', font: { size: 10, color: '#3b5bdb' } })),
    { xref: 'paper', x: 0, y: h.stop, text: 'Stop', showarrow: false, xanchor: 'left', yshift: -9, font: { size: 10, color: '#c8372d' } },
    { xref: 'paper', x: 0, y: h.t1, text: 'Target 1', showarrow: false, xanchor: 'left', yshift: 9, font: { size: 10, color: '#0f8a5f' } }];
  const ma = (arr, name, color) => ({ type: 'scatter', mode: 'lines', name, x: v.map((z) => z.d), y: arr.slice(-120), line: { color, width: 1.4 }, hoverinfo: 'skip' });
  const traces = [
    { type: 'candlestick', x: v.map((z) => z.d), open: v.map((z) => z.o), high: v.map((z) => z.h), low: v.map((z) => z.l), close: v.map((z) => z.c),
      increasing: { line: { color: '#0f8a5f' } }, decreasing: { line: { color: '#c8372d' } } },
    ma(x.e20, '20-day EMA', '#3b9ddb'), ma(x.e200, '200-day EMA', '#14202e'),
  ];
  // swing points behind the higher-highs / higher-lows test
  const sw = (arr, key, top) => arr.slice(-2).filter((p) => p.i >= off);
  const SH = sw(x.st.H), SL = sw(x.st.L);
  traces.push({ type: 'scatter', mode: 'markers+text', x: [...SH, ...SL].map((p) => v[p.i - off].d), y: [...SH, ...SL].map((p) => p.p),
    text: [...SH.map(() => 'swing high'), ...SL.map(() => 'swing low')], textposition: [...SH.map(() => 'top center'), ...SL.map(() => 'bottom center')],
    marker: { size: 7, color: '#5d6b7a' }, textfont: { size: 9, color: '#5d6b7a' } });
  for (const q of hits) if (q.sigIdx >= off)
    traces.push({ type: 'scatter', mode: 'markers', x: [b[q.sigIdx].d], y: [b[q.sigIdx].l * 0.985], marker: { symbol: 'triangle-up', size: 13, color: '#0f8a5f' }, hovertext: q.setup });
  for (const q of hits) if (q.pat) {
    const P = q.pat.pts.filter((p) => vis(p.i));
    traces.push({ type: 'scatter', mode: 'markers+text', x: P.map((p) => X(p.i)), y: P.map((p) => p.y), text: P.map((p) => p.label),
      textposition: P.map((p) => (p.top ? 'top center' : 'bottom center')), marker: { size: 8, color: '#e08a00', symbol: 'diamond' }, textfont: { size: 10, color: '#e08a00' } });
    for (const ln of q.pat.lines) {
      const N = ln.filter((p) => vis(p.i));
      if (N.length === 2) traces.push({ type: 'scatter', mode: 'lines', x: N.map((p) => X(p.i)), y: N.map((p) => p.y), line: { color: '#e08a00', width: 2 } });
      else if (N.length === 1 && ln[0].i < off) traces.push({ type: 'scatter', mode: 'lines', x: [v[0].d, v[v.length - 1].d], y: [ln[0].y, ln[1].y], line: { color: '#e08a00', width: 2 } });
    }
  }
  traces.push({ type: 'bar', x: v.map((z) => z.d), y: v.map((z) => z.v), yaxis: 'y2', marker: { color: v.map((z) => (z.c >= z.o ? '#0f8a5f' : '#c8372d')) } });
  const layout = { height: 540, showlegend: false, margin: { l: 50, r: 80, t: 20, b: 30 }, shapes, annotations: ann,
    xaxis: { rangeslider: { visible: false }, rangebreaks: [{ bounds: ['sat', 'mon'] }], anchor: 'y2' },
    yaxis: { domain: [0.25, 1] }, yaxis2: { domain: [0, 0.2], title: { text: 'Volume (info)', font: { size: 10 } }, showticklabels: false } };
  return `Plotly.newPlot(${JSON.stringify(id)},${JSON.stringify(traces)},${JSON.stringify(layout)},{responsive:true});`;
}

function buildReport(byStrat, bySymbol, ctxs, asof, scanned, regime, path, extra = '', title = null) {
  const row = (h, i) => { const z = sizing(h); return `<tr><td>${i}</td><td><a href="#${h.symbol}">${h.symbol}</a></td><td>${h.setup}</td><td>${f2(h.entry)}</td>` +
    `<td>${f2(h.stop)}</td><td>${f2(h.t1)}</td><td>${f2(h.t2)}</td><td>${h.riskPct.toFixed(1)}%</td><td>${h.rr.toFixed(1)}</td>` +
    `<td>${sg(h.e20)}</td><td>${sg(h.e200)}</td><td>${h.vol.toFixed(1)}x</td><td>${z.qty}</td></tr>`; };
  const head = '<tr><th>#</th><th>Stock</th><th>Setup</th><th>Entry</th><th>Stop</th><th>Target 1</th><th>Target 2</th><th>Risk</th><th>R:R</th><th>vs 20 EMA</th><th>vs 200 EMA</th><th>Rel vol</th><th>Qty</th></tr>';
  const conf = [...bySymbol].filter(([, hs]) => new Set(hs.map((q) => q.strategy)).size >= 2)
    .sort((a, c) => new Set(c[1].map((q) => q.strategy)).size - new Set(a[1].map((q) => q.strategy)).size || c[1][0].score - a[1][0].score).slice(0, 15);
  const confHtml = conf.length ? `<table><tr><th>Stock</th><th>Setups</th><th>Entry</th><th>Stop</th></tr>${conf.map(([sym, hs]) =>
    `<tr><td><a href="#${sym}">${sym}</a></td><td>${[...new Set(hs.map((q) => q.strategy))].map((id) => STRATEGIES.find((s) => s.id === id)?.name.split(':')[0]).join(', ')}</td><td>${f2(hs[0].entry)}</td><td>${f2(hs[0].stop)}</td></tr>`).join('')}</table>`
    : '<p class="n">No stock showed more than one setup today.</p>';
  const sections = STRATEGIES.map((s) => `<h2>${s.name}</h2><p class="n">Book: ${s.book}. ${byStrat[s.id].length ? '' : 'No candidates today.'}</p>` +
    (byStrat[s.id].length ? `<table>${head}${byStrat[s.id].map((h, i) => row(h, i + 1)).join('')}</table>` : '')).join('');
  const showSyms = new Set([...Object.values(byStrat).flat().map((h) => h.symbol), ...conf.map(([s]) => s)]);
  const order = [...showSyms].sort((a, c) => new Set(bySymbol.get(c).map((q) => q.strategy)).size - new Set(bySymbol.get(a).map((q) => q.strategy)).size);
  const cards = order.map((sym, i) => {
    const hs = bySymbol.get(sym), x = ctxs.get(hs[0].ticker), h0 = hs[0];
    const checks = [
      ['Close above 200-day EMA', h0.entry > x.e200[x.n - 1]],
      ['20-day EMA above 200-day EMA', x.e20[x.n - 1] > x.e200[x.n - 1]],
      ['Higher highs', x.st.hh],
      ['Higher lows', x.st.hl],
      ['Latest close above 20-day EMA', h0.entry > x.e20[x.n - 1]],
      ['Relative volume ≥ ' + CFG.minBreakoutVol.toFixed(1) + 'x (breakouts)', !/breakout/i.test(h0.setup) || h0.vol >= CFG.minBreakoutVol],
    ];
    const panel = `<div class="filters"><b>Filter checks</b><div class="checks">${checks.map(([label, ok]) => `<span class="check ${ok ? 'pass' : 'fail'}">${ok ? '✓' : '✕'} ${label}</span>`).join('')}</div></div>`;
    const items = hs.map((h) => { const z = sizing(h); return `<p><b>${STRATEGIES.find((s) => s.id === h.strategy).name.split(':')[0]}: ${h.setup}</b><br>${h.why}<br>` +
      `<span class="n">Entry ≈ ₹${f2(h.entry)} · Stop ₹${f2(h.stop)} (${h.riskPct.toFixed(1)}% risk) · Target 1 ₹${f2(h.t1)} · Target 2 ₹${f2(h.t2)} · ` +
      `Size ${z.qty} shares (₹${Math.round(z.value).toLocaleString('en-IN')}, risking ₹${Math.round(z.atRisk).toLocaleString('en-IN')}) · ${sg(h.e20)} vs 20-day EMA · ${sg(h.e200)} vs 200-day EMA · relative volume ${h.vol.toFixed(1)}x 20-day average</span></p>`; }).join('');
    return `<section id="${sym}"><h3>${sym}</h3>${panel}${items}<div id="c${i}"></div></section>`;
  }).join('');
  const scripts = order.map((sym, i) => { const hs = bySymbol.get(sym); return chartScript('c' + i, ctxs.get(hs[0].ticker), hs); }).join('\n');
  writeFileSync(path, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>NSE swing picks ${asof}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>
<style>body{font-family:system-ui,sans-serif;max-width:1040px;margin:auto;padding:16px;color:#14202e;line-height:1.45}
table{border-collapse:collapse;width:100%;font-size:13px;margin-bottom:8px}td,th{border-bottom:1px solid #d5dbe2;padding:5px 7px;text-align:left}
section{margin:26px 0;padding-top:10px;border-top:2px solid #14202e}h2{margin-top:30px}h3{margin:0 0 6px}.n{color:#5d6b7a;font-size:13px}.d{font-size:12px;color:#5d6b7a}.filters{border:1px solid #d5dbe2;border-radius:8px;padding:9px 11px;margin:8px 0 12px;font-size:13px}.checks{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}.check{padding:3px 7px;border-radius:5px;background:#f2f4f7}.check.pass{color:#126b45}.check.fail{color:#b42318}
.reg{padding:8px 12px;border-left:4px solid #3b5bdb;background:#eef1f8}</style></head><body>
<h1>${title || 'NSE swing candidates for ' + asof}</h1>
<p class="reg"><b>${title ? 'Backtest' : 'Market check'}:</b> ${regime}</p>${extra}
<p>${scanned} stocks scanned. Stock filter: close above 200-day EMA, 20-day EMA above 200-day EMA, and higher highs/higher lows. Setups also require the latest close above the 20-day EMA. Breakouts require at least ${CFG.minBreakoutVol.toFixed(1)}x 20-day average volume.
Sizing assumes capital ₹${CFG.capital.toLocaleString('en-IN')} and ${CFG.riskPct}% risk per trade (max ${CFG.maxPosPct}% of capital in one stock).
Keep the total risk across all open trades under about 6% of capital (Elder’s 6% rule).</p>
<h2>Shown by more than one setup</h2>${confHtml}${sections}<h2>Charts and reasons</h2>${cards}
<p class="d">Educational scanner, not a validated trading system. Yahoo/NSE data can be incomplete or delayed; verify every chart and corporate action. Backtest output is only a short rolling-window diagnostic, excludes costs/slippage and may contain survivorship bias. Paper trade before risking capital.</p>
<script>${scripts}</script></body></html>`);
}

// ---- backtest helpers ------------------------------------------------------------------------------
function forward(h, fut) { // follow a pick on the days after the signal; stop is assumed to fill before target on a day that touches both
  if (!fut.length) return null;
  let exit = null, outcome = null;
  fut.forEach((z, k) => {
    if (outcome) return;
    if (z.l <= h.stop) { exit = Math.min(h.stop, z.o); outcome = `Stopped out day ${k + 2}`; }
    else if (z.h >= h.t1) { exit = h.t1; outcome = `Target 1 hit day ${k + 2}`; }
  });
  if (!outcome) { exit = fut[fut.length - 1].c; outcome = `Still open on day ${fut.length + 1}`; }
  return { closes: fut.map((z) => (z.c / h.entry - 1) * 100), d5: (fut[fut.length - 1].c / h.entry - 1) * 100, outcome,
    R: (exit - h.entry) / (h.entry - h.stop), ret: (exit / h.entry - 1) * 100,
    maxGain: (Math.max(...fut.map((z) => z.h)) / h.entry - 1) * 100, maxDD: (Math.min(...fut.map((z) => z.l)) / h.entry - 1) * 100 };
}
function backtestHtml(byStrat, bySymbol, days) {
  const col = (v) => (v == null ? '-' : `<span style="color:${v >= 0 ? '#0f8a5f' : '#c8372d'}">${sg(v)}</span>`);
  const stat = (hs) => {
    hs = hs.filter((h) => h.fwd);
    const n = hs.length;
    if (!n) return null;
    const p = (fn) => (hs.filter(fn).length / n * 100).toFixed(0) + '%';
    return [n, p((h) => h.fwd.d5 > 0), sg(mean(hs.map((h) => h.fwd.d5))), mean(hs.map((h) => h.fwd.R)).toFixed(2) + 'R',
      p((h) => h.fwd.outcome.startsWith('Stopped')), p((h) => h.fwd.outcome.startsWith('Target')), sg(mean(hs.map((h) => h.fwd.maxDD)))];
  };
  const listed = new Set(Object.values(byStrat).flat().map((h) => h.symbol));
  const uniq = [...listed].map((sym) => bySymbol.get(sym)[0]);
  const rows = [...STRATEGIES.map((s) => [s.name.split(':')[0], stat(byStrat[s.id])]), ['All picks (each stock once)', stat(uniq)]]
    .filter(([, v]) => v).map(([nm, v]) => `<tr><td>${nm}</td>${v.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
  const summary = `<h2>Results summary</h2><table><tr><th>Setup</th><th>Picks</th><th>Up at last day</th><th>Avg return at last day</th><th>Avg R (stop and Target 1 rules)</th><th>Stopped out</th><th>Hit Target 1</th><th>Avg worst dip</th></tr>${rows}</table>
<p class="n">Entry is the day-1 close. R is the result divided by the risk to the stop. Stop is assumed first if stop and target are both touched in one daily candle. This short rolling-window check is not a robust backtest: it excludes costs/slippage and still uses today's available symbol universe.</p>`;
  const heads = Array.from({ length: days - 1 }, (_, k) => `<th>Day ${k + 2}</th>`).join('');
  const tables = STRATEGIES.map((s) => byStrat[s.id].length ? `<h3>${s.name}</h3><table><tr><th>Stock</th><th>Setup</th><th>Entry</th>${heads}<th>Best</th><th>Worst</th><th>Outcome</th><th>R</th></tr>` +
    byStrat[s.id].map((h) => { const f = h.fwd; return `<tr><td><a href="#${h.symbol}">${h.symbol}</a></td><td>${h.setup}</td><td>${f2(h.entry)}</td>` +
      Array.from({ length: days - 1 }, (_, k) => `<td>${col(f?.closes[k])}</td>`).join('') +
      `<td>${col(f?.maxGain)}</td><td>${col(f?.maxDD)}</td><td>${f ? f.outcome : '-'}</td><td>${f ? f.R.toFixed(1) : '-'}</td></tr>`; }).join('') + '</table>' : '').join('');
  return summary + tables;
}

// ---- main -------------------------------------------------------------------------------------------
const BT = +opt('--backtest', 0); // 0 = normal scan; 5 = scan as of 5 trading days ago and follow days 2-5
if (BT === 1 || BT < 0) { console.error('--backtest needs at least 2 (day 1 plus one day to follow)'); process.exit(1); }
const tickers = flag('--demo') ? [] : opt('--symbols') ? readFileSync(opt('--symbols'), 'utf8').split(/\s+/).filter(Boolean) : await nseSymbols();
if (!flag('--demo')) console.log(`${tickers.length} symbols to scan`);
const fullAll = flag('--demo') ? demoData(Math.max(0, BT - 1)) : await loadAll(tickers);

let all = fullAll, d1 = null, d5 = null;
const cutAt = new Map();
if (BT) { // cut every stock's history at day 1, so the scan cannot see the days that follow
  const ref = [...fullAll.values()].sort((a, c) => c.length - a.length)[0];
  d1 = ref[ref.length - BT].d; d5 = ref[ref.length - 1].d;
  all = new Map();
  for (const [t, b] of fullAll) {
    let k = -1;
    for (let i = b.length - 1; i >= 0; i--) if (b[i].d <= d1) { k = i; break; }
    if (k < 60 || b[k].d !== d1) continue;
    cutAt.set(t, k); all.set(t, b.slice(0, k + 1));
  }
  console.log(`Backtest: signals as of ${d1}, followed through ${d5}`);
}

const data = new Map([...all].filter(([, b]) => b[b.length - 1].c >= CFG.minPrice && mean(b.slice(-20).map((z) => z.c * z.v)) >= CFG.minTurnover));
console.log(`${data.size} stocks pass the price and liquidity floor`);

const ctxs = new Map(), byStrat = Object.fromEntries(STRATEGIES.map((s) => [s.id, []])), bySymbol = new Map();
let trendOk = 0;
for (const [t, b] of data) {
  const c = b.map((z) => z.c), n = b.length;
  const x = { t, b, n, e20: ema(c, 20), e200: ema(c, 200), st: structure(b), lv3: findLevels(b, 3), lv2: findLevels(b, 2) };
  if (gate(x, false)) trendOk++;
  for (const s of STRATEGIES) {
    const h = s.fn(x);
    if (!h) continue;
    byStrat[s.id].push(h); ctxs.set(t, x);
    if (!bySymbol.has(h.symbol)) bySymbol.set(h.symbol, []);
    bySymbol.get(h.symbol).push(h);
  }
}
console.log(`${trendOk} stocks are above the 200-day EMA with higher highs and higher lows`);
for (const hs of bySymbol.values()) hs.sort((a, c) => c.score - a.score);
for (const s of STRATEGIES) byStrat[s.id] = byStrat[s.id].sort((a, c) => c.score - a.score).slice(0, CFG.top);
for (const s of STRATEGIES) console.log(`${s.name.split(':')[0].padEnd(10)} ${byStrat[s.id].length} candidates`);
if (!Object.values(byStrat).some((a) => a.length)) { console.log('No candidates today.'); process.exit(0); }

let regime = 'not checked in demo mode.', extra = '', title = null, ctxOut = ctxs;
if (BT) {
  for (const hs of bySymbol.values()) for (const h of hs) h.fwd = forward(h, fullAll.get(h.ticker).slice(cutAt.get(h.ticker) + 1, cutAt.get(h.ticker) + BT));
  let bench = 'not available in demo mode';
  if (!flag('--demo')) {
    const idx = await fetchCandles('^NSEI'), a = idx?.findIndex((z) => z.d === d1), z = idx?.findIndex((q) => q.d === d5);
    bench = a >= 0 && z >= 0 ? sg((idx[z].c / idx[a].c - 1) * 100) : 'could not be downloaded';
  }
  regime = `Signals were generated on the close of ${d1} and followed through ${d5}. Nifty 50 over the same days: ${bench}.`;
  title = `NSE swing backtest: signals on ${d1}, followed to ${d5}`;
  ctxOut = new Map(); // charts show the full week: EMAs recomputed on the longer series; swing points stay as of day 1
  for (const [t, x] of ctxs) {
    const fb = fullAll.get(t).slice(0, cutAt.get(t) + BT), c = fb.map((z) => z.c);
    ctxOut.set(t, { ...x, b: fb, n: fb.length, e20: ema(c, 20), e200: ema(c, 200) });
  }
  extra = backtestHtml(byStrat, bySymbol, BT);
  for (const s of STRATEGIES) {
    const hs = byStrat[s.id].filter((h) => h.fwd);
    if (hs.length) console.log(`${s.name.split(':')[0].padEnd(10)} avg day-${BT} return ${sg(mean(hs.map((h) => h.fwd.d5)))}, up ${hs.filter((h) => h.fwd.d5 > 0).length}/${hs.length}`);
  }
} else if (!flag('--demo')) {
  const idx = await fetchCandles('^NSEI');
  if (idx) {
    const c = idx.map((z) => z.c), last = c[c.length - 1], a20 = ema(c, 20).pop(), a200 = ema(c, 200).pop();
    regime = `Nifty 50 closed at ${f2(last)}, ${last > a20 ? 'above' : 'below'} its 20-day EMA and ${last > a200 ? 'above' : 'below'} its 200-day EMA. ` +
      (last < a200 ? 'With the index below its 200-day EMA, breakouts fail more often: be selective or stay out.' : last > a20 ? 'Conditions are supportive for breakouts.' : 'Mixed: size down.');
  } else regime = 'could not download the Nifty 50 index. Check the market trend yourself before buying.';
}

const asof = [...data.values()].map((b) => b[b.length - 1].d).sort().pop();
const stem = BT ? `nse_swing_backtest_${asof}` : `nse_swing_picks_${asof}`;
buildReport(byStrat, bySymbol, ctxOut, asof, data.size, regime, `${stem}.html`, extra, title);
const fwdCols = BT ? ',' + Array.from({ length: BT - 1 }, (_, k) => `day${k + 2}_pct`).join(',') + ',best_pct,worst_pct,outcome,R' : '';
writeFileSync(`${stem}.csv`, 'strategy,symbol,setup,entry,stop,target1,target2,risk_pct,rr,pct_vs_ema20,pct_vs_ema200,volume_x,score,qty' + fwdCols + '\n' +
  Object.entries(byStrat).flatMap(([id, hs]) => hs.map((h) => {
    const base = [id, h.symbol, h.setup, h.entry, h.stop, h.t1, h.t2, h.riskPct, h.rr, h.e20, h.e200, h.vol, h.score, sizing(h).qty];
    const f = h.fwd, add = BT ? [...Array.from({ length: BT - 1 }, (_, k) => f?.closes[k] ?? ''), f?.maxGain ?? '', f?.maxDD ?? '', f?.outcome ?? '', f?.R ?? ''] : [];
    return [...base, ...add].map((v) => (typeof v === 'number' ? +v.toFixed(2) : v)).join(',');
  })).join('\n'));
console.log(`Report: ${stem}.html`);
if (!flag('--no-open')) exec(`${process.platform === 'win32' ? 'start ""' : process.platform === 'darwin' ? 'open' : 'xdg-open'} "${resolve(`${stem}.html`)}"`);
