// Node --import hook. Records input-data coverage and caches identical successful
// Yahoo requests within this one run. Does not change the scanner's selection logic.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const originalFetch = globalThis.fetch;
const seen = new Map();
const today = process.env.SCAN_TODAY;
const minimum = Number(process.env.SCAN_MIN_BARS || 1);
const fixture = process.env.SCAN_FIXTURE || '';
function synthetic(ticker) {
  const dates = [];
  for (let d = new Date(today + 'T00:00:00Z'); dates.length < 270; d.setUTCDate(d.getUTCDate()-1)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.unshift(d.getTime()/1000);
  }
  const k = Number(ticker.match(/\d+/)?.[0] || 0);
  const close = dates.map((_, i) => {
    if (k % 2 === 0 && i >= 245) return i === 269 ? 207 : 200 + 2*Math.sin(i*1.3);
    return 100 + i*.37 + 2.5*Math.sin(i/5 + k);
  });
  const open = close.map((c,i) => i === 269 && k % 2 === 0 ? 201 : c*.999);
  const high = close.map((c,i) => Math.max(c,open[i])*1.006);
  const low = close.map((c,i) => Math.min(c,open[i])*.994);
  return JSON.stringify({chart:{result:[{timestamp:dates,indicators:{quote:[{open,high,low,close,volume:dates.map((_,i)=>i===269?4e6:2e6)}]}}]}});
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== 'query1.finance.yahoo.com' || !url.pathname.startsWith('/v8/finance/chart/')) {
    return originalFetch(input, {...options, signal: options.signal || AbortSignal.timeout(20000)});
  }
  const ticker = decodeURIComponent(url.pathname.split('/').at(-1));
  const key = join(process.env.SCAN_CACHE, createHash('sha256').update(url.href).digest('hex') + '.json');
  let raw, status = 200;
  try {
    if (fixture === 'failure') return new Response('fixture outage', {status:503});
    if (existsSync(key)) raw = readFileSync(key,'utf8');
    else if (fixture) raw = synthetic(ticker);
    else {
      const response = await originalFetch(input,{...options,signal: options.signal || AbortSignal.timeout(20000)});
      if (!response.ok) return response;
      status = response.status;
      raw = await response.text();
    }
    const result = JSON.parse(raw)?.chart?.result?.[0];
    const q = result?.indicators?.quote?.[0];
    const dates = (result?.timestamp || []).filter((ts,i) =>
      Number.isFinite(ts) && ['open','high','low','close'].every(c => Number.isFinite(q?.[c]?.[i])));
    if (dates.length >= minimum) {
      seen.set(ticker,new Date(Math.max(...dates)*1000).toISOString().slice(0,10));
    }
    if (dates.length && !existsSync(key)) writeFileSync(key,raw);
    return new Response(raw,{status,headers:{'Content-Type':'application/json'}});
  } catch (e) {
    // Preserve the scanner's retry/error path; log coverage at exit.
    throw e;
  }
};

process.on('exit', () => {
  try {
    const dates = {};
    for (const [ticker,date] of seen) {
      if (ticker.startsWith('^')) continue; // benchmark is not a scanned equity
      dates[date] = (dates[date] || 0)+1;
    }
    writeFileSync(process.env.SCAN_STATS,JSON.stringify({usable:Object.values(dates).reduce((a,b)=>a+b,0),dates}));
  } catch (e) { console.error('Could not write scanner coverage:',e.message); }
});
