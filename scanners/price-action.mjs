#!/usr/bin/env node
/**
 * NSE PRICE-ACTION PATTERN SCANNER (Node 18+, zero npm dependencies)
 *
 * Run after market close:
 *   node price-action-pattern-scanner.mjs
 *   node price-action-pattern-scanner.mjs --symbols nifty500.txt
 *   node price-action-pattern-scanner.mjs --top 30 --concurrency 6
 *
 * Detects bullish price/structure patterns only. No EMA, SMA, RSI, MACD,
 * volume, relative strength, or indicator-based trend filters are used.
 * Patterns: bull flag/pennant, inverse head & shoulders, double bottom,
 * ascending triangle, rectangle/base breakout, cup & handle, falling wedge.
 * A pattern is reported when a recent daily close confirms its breakout.
 * These are rule-based approximations, not discretionary chart reading.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';

const args = process.argv.slice(2);
const opt = (k, d) => args.includes(k) ? args[args.indexOf(k) + 1] : d;
const CFG = { top: Number(opt('--top', 100)), concurrency: Number(opt('--concurrency', 6)), minPrice: Number(opt('--min-price', 20)), lookback: 3 };
const UA = { 'User-Agent': 'Mozilla/5.0' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const n2 = x => Number(x).toFixed(2);

async function getUniverse() {
  const file = opt('--symbols', null);
  if (file) return readFileSync(resolve(file), 'utf8').split(/\r?\n/).map(x => x.trim()).filter(Boolean).map(x => x.endsWith('.NS') ? x : x + '.NS');
  const r = await fetch('https://archives.nseindia.com/content/equities/EQUITY_L.csv', { headers: UA });
  if (!r.ok) throw new Error(`NSE symbol list failed: HTTP ${r.status}. Use --symbols file.txt`);
  const lines = (await r.text()).trim().split(/\r?\n/), h = lines[0].split(',').map(x => x.trim());
  const si = h.indexOf('SYMBOL'), se = h.indexOf('SERIES');
  if (si < 0 || se < 0) throw new Error('Unexpected NSE equity list format.');
  return lines.slice(1).map(l => l.split(',')).filter(c => c[se]?.trim() === 'EQ').map(c => c[si].trim() + '.NS');
}
async function candles(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=2y&interval=1d`;
  for (let k = 0; k < 3; k++) try {
    const r = await fetch(url, { headers: UA });
    if (r.status === 429) { await sleep(1200 * (k + 1)); continue; }
    if (!r.ok) return null;
    const z = (await r.json()).chart?.result?.[0]; if (!z?.timestamp) return null;
    const q = z.indicators.quote[0];
    return z.timestamp.map((t,i) => ({ d:new Date(t*1000).toISOString().slice(0,10), o:q.open[i], h:q.high[i], l:q.low[i], c:q.close[i] }))
      .filter(x => [x.o,x.h,x.l,x.c].every(Number.isFinite));
  } catch { await sleep(400); }
  return null;
}
function pivots(b, type, left=3, right=3) {
  const out=[];
  for(let i=left;i<b.length-right;i++) {
    let ok=true; for(let j=i-left;j<=i+right;j++) if(j!==i && (type==='H' ? b[j].h>=b[i].h : b[j].l<=b[i].l)){ok=false;break;}
    if(ok) out.push(i);
  }
  return out;
}
function detect(ticker,b) {
  const n=b.length, last=b[n-1].c, hits=[]; if(n<100 || last<CFG.minPrice) return hits;
  const highs=pivots(b,'H'), lows=pivots(b,'L');
  const add=(pattern,pivot,stop,detail,confidence='Confirmed')=>{
    if(!(last>pivot*1.001) || (last-pivot)/pivot>0.06 || stop>=last || (last-stop)/last>0.12) return;
    const risk=last-stop, target=last+Math.max(pivot-stop,2*risk);
    if((target-last)/risk<1.5) return;
    hits.push({ticker,pattern,signalDate:b[n-1].d,close:last,pivot,stop,target,rr:(target-last)/risk,detail,confidence,chartData:b.slice(-90).map(z=>({d:z.d,o:z.o,h:z.h,l:z.l,c:z.c}))});
  };
  // Recent breakout window: only a close above the pattern trigger counts.
  const recent = i => i>=n-CFG.lookback;

  // Double bottom: two swing lows within 4%, separated by a reaction high.
  for(let k=Math.max(0,lows.length-8);k+1<lows.length;k++) {
    const a=lows[k], c=lows[k+1], gap=c-a; if(!recent(c) && n-1-c>35) continue; if(gap<12||gap>75) continue;
    const x=b[a].l,y=b[c].l, neck=Math.max(...b.slice(a,c+1).map(z=>z.h));
    if(Math.abs(x-y)/((x+y)/2)<=0.04 && (neck-Math.min(x,y))/neck>=0.06 && b[n-2].c<=neck*1.005 && last>neck*1.002)
      add('Double bottom breakout',neck,Math.min(x,y)*0.985,`Two lows near ₹${n2(x)} and ₹${n2(y)}; neckline ₹${n2(neck)}.`);
  }
  // Inverse head and shoulders: three troughs, middle materially deeper, shoulders similar.
  for(let k=Math.max(0,lows.length-10);k+2<lows.length;k++) {
    const [a,h,c]=lows.slice(k,k+3); if(c-a>100||h-a<5||c-h<5) continue;
    const L=b[a].l,H=b[h].l,R=b[c].l;
    if(H>L*.96 && H<R*.96) continue;
    if(H>=L*.96 || H>=R*.96 || Math.abs(L-R)/((L+R)/2)>.07) continue;
    const p1=Math.max(...b.slice(a,h+1).map(z=>z.h)), p2=Math.max(...b.slice(h,c+1).map(z=>z.h));
    const neck=(p1+p2)/2;
    if(Math.abs(p1-p2)/neck>.08 || n-1-c>35 || b[n-2].c>neck*1.005 || last<=neck*1.002) continue;
    add('Inverse head & shoulders',neck,Math.min(H,R)*.985,`Shoulders ₹${n2(L)} / ₹${n2(R)}, head ₹${n2(H)}, neckline about ₹${n2(neck)}.`);
  }
  // Ascending triangle: repeated horizontal highs, rising swing lows.
  for(let end=n-1;end>=n-4;end--) {
    const start=Math.max(0,end-55), hh=highs.filter(i=>i>=start&&i<=end-1), ll=lows.filter(i=>i>=start&&i<=end-1);
    if(hh.length<2||ll.length<2) continue;
    const top=Math.max(...hh.map(i=>b[i].h)), floor=hh.map(i=>b[i].h).filter(v=>Math.abs(v-top)/top<.025);
    const recentL=ll.slice(-3); if(floor.length<2||recentL.length<2) continue;
    if(b[recentL.at(-1)].l<=b[recentL[0]].l*1.015) continue;
    if(b[end-1].c<=top*1.003||b[end].c<=top*1.002) continue;
    add('Ascending triangle breakout',top,Math.min(...recentL.map(i=>b[i].l))*.99,`Horizontal resistance near ₹${n2(top)} with rising swing lows.`); break;
  }
  // Bull flag: strong impulse, compact downward/sloping consolidation, close above flag high.
  for(let end=n-1;end>=n-3;end--) {
    for(let w=8;w<=22;w++) {
      const s=end-w+1, impulseStart=s-20; if(impulseStart<0) continue;
      const impulseLow=Math.min(...b.slice(impulseStart,s).map(z=>z.l));
      const impulseHigh=Math.max(...b.slice(impulseStart,s).map(z=>z.h));
      const flag=b.slice(s,end), flagHigh=Math.max(...flag.map(z=>z.h)), flagLow=Math.min(...flag.map(z=>z.l));
      const impulse=(impulseHigh-impulseLow)/impulseLow, retrace=(impulseHigh-flagLow)/(impulseHigh-impulseLow||1);
      const closes=flag.map(z=>z.c), falling=closes.at(-1)<=closes[0]*1.015;
      if(impulse>=.12 && retrace>=.15 && retrace<=.55 && (flagHigh-flagLow)/impulseHigh<.12 && falling && b[end-1].c<=flagHigh*1.003 && b[end].c>flagHigh*1.002) {
        add('Bull flag / pennant breakout',flagHigh,flagLow*.99,`Prior pole +${(impulse*100).toFixed(1)}%; consolidation retraced ${(retrace*100).toFixed(0)}%.`); break;
      }
    }
    if(hits.some(x=>x.ticker===ticker&&x.pattern.startsWith('Bull flag'))) break;
  }
  // Rectangle / horizontal base breakout (6-45 sessions, range <= 12%).
  for(let w=15;w<=45;w+=5) {
    const s=n-w-1, base=b.slice(s,n-1); if(s<0) continue;
    const top=Math.max(...base.map(z=>z.h)), bot=Math.min(...base.map(z=>z.l));
    const touchesTop=base.filter(z=>Math.abs(z.h-top)/top<.025).length, touchesBot=base.filter(z=>Math.abs(z.l-bot)/bot<.025).length;
    if((top-bot)/top<=.12 && touchesTop>=2 && touchesBot>=2 && b[n-2].c<=top*1.003 && last>top*1.002) {
      add('Rectangle / horizontal base breakout',top,bot*.99,`${w}-session range ₹${n2(bot)}–₹${n2(top)}.`); break;
    }
  }
  // Cup and handle: rounded correction with recovery, then a shallow handle and pivot break.
  for(let w=35;w<=100;w+=5) {
    const s=n-w-1, cup=b.slice(s,n-8); if(s<0||cup.length<25) continue;
    const left=Math.max(...cup.slice(0,Math.floor(cup.length*.3)).map(z=>z.h));
    const bottom=Math.min(...cup.map(z=>z.l));
    const right=Math.max(...cup.slice(Math.floor(cup.length*.7)).map(z=>z.h));
    const handle=b.slice(n-8,n-1), hLow=Math.min(...handle.map(z=>z.l)), pivot=Math.min(left,right);
    const depth=(left-bottom)/left, rimDiff=Math.abs(left-right)/left, handleDepth=(pivot-hLow)/pivot;
    if(depth>=.12&&depth<=.45&&rimDiff<=.06&&handleDepth<=.12&&b[n-2].c<=pivot*1.003&&last>pivot*1.002) {
      add('Cup & handle breakout',pivot,hLow*.99,`Cup depth ${(depth*100).toFixed(1)}%; handle retracement ${(handleDepth*100).toFixed(1)}%.`); break;
    }
  }
  // Falling wedge: lower highs and lower lows, contracting range, upside close above descending resistance.
  for(let w=20;w<=55;w+=5) {
    const s=n-w-1, hs=highs.filter(i=>i>=s&&i<n-2), ls=lows.filter(i=>i>=s&&i<n-2); if(s<0||hs.length<2||ls.length<2) continue;
    const h1=hs[0],h2=hs.at(-1),l1=ls[0],l2=ls.at(-1);
    const upperSlope=(b[h2].h-b[h1].h)/(h2-h1), lowerSlope=(b[l2].l-b[l1].l)/(l2-l1);
    if(upperSlope<0&&lowerSlope<0&&Math.abs(upperSlope)>Math.abs(lowerSlope)*.7&&b[n-1].c>b[n-2].h) {
      const pivot=b[n-2].h; add('Falling wedge upside break',pivot,Math.min(...b.slice(s).map(z=>z.l))*.99,'Lower highs and lower lows with contracting range; close broke above prior candle high.'); break;
    }
  }
  return hits;
}
function csvCell(v){const s=String(v??'');return /[",\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;}
async function main(){
  console.log('Loading NSE equity universe...'); const symbols=await getUniverse(); console.log(`Scanning ${symbols.length} symbols using daily price action...`);
  const results=[]; let next=0,done=0,failed=0;
  const worker=async()=>{while(next<symbols.length){const t=symbols[next++];const b=await candles(t);if(b){results.push(...detect(t,b));}else failed++;done++;if(done%100===0)console.log(`Processed ${done}/${symbols.length}; pattern hits: ${results.length}`);}};
  await Promise.all(Array.from({length:CFG.concurrency},worker));
  results.sort((a,b)=>b.rr-a.rr || a.ticker.localeCompare(b.ticker));
  const date=new Date().toISOString().slice(0,10), stem=`nse_price_action_patterns_${date}`;
  const rows=results.slice(0,CFG.top), keys=['ticker','pattern','signalDate','close','pivot','stop','target','rr','detail','confidence'];
  writeFileSync(`${stem}.csv`,[keys.join(','),...rows.map(r=>keys.map(k=>csvCell(k==='rr'?r[k].toFixed(2):['close','pivot','stop','target'].includes(k)?n2(r[k]):r[k])).join(','))].join('\n'));
  const body=rows.map((r,i)=>`<tr><td><button class="chart-toggle" onclick="toggleChart(${i})">＋ ${r.ticker}</button></td><td>${r.pattern}</td><td>${r.signalDate}</td><td>${n2(r.close)}</td><td>${n2(r.pivot)}</td><td>${n2(r.stop)}</td><td>${n2(r.target)}</td><td>${r.rr.toFixed(2)}R</td><td>${r.detail}</td></tr><tr id="chart-row-${i}" class="chart-row" hidden><td colspan="9"><div class="chart-wrap"><div class="chart-title">${r.ticker} · Daily candlesticks · Last ${r.chartData.length} sessions</div><svg id="chart-${i}" class="price-chart" viewBox="0 0 1000 300" preserveAspectRatio="none" role="img" aria-label="${r.ticker} daily candlestick chart"></svg><div class="legend"><span>Green: close above open</span><span>Red: close below open</span><span>Dashed line: breakout pivot ₹${n2(r.pivot)}</span></div></div></td></tr>`).join('');
  const chartPayload=JSON.stringify(rows.map(r=>({data:r.chartData,pivot:r.pivot,stop:r.stop,target:r.target}))).replaceAll('<','\\u003c');
  const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NSE Price Action Patterns</title><style>body{font:14px Arial;margin:24px;color:#222;background:#fafafa}h1{font-size:22px}p{color:#555}.table-wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:12px;background:white}th,td{padding:9px;border:1px solid #ddd;text-align:left}th{background:#f2f2f2;position:sticky;top:0}.chart-toggle{border:0;background:none;color:#1459a6;text-decoration:underline;cursor:pointer;font-weight:bold;padding:0}.chart-row td{padding:12px;background:#fff}.chart-wrap{max-width:1100px;margin:8px auto}.chart-title{font-weight:bold;margin:4px 0 10px}.price-chart{width:100%;height:300px;background:#fff;border:1px solid #e5e5e5}.legend{display:flex;gap:18px;flex-wrap:wrap;color:#666;font-size:11px;margin-top:8px}.legend span:first-child:before{content:'● ';color:#15965b}.legend span:nth-child(2):before{content:'● ';color:#d64b4b}.legend span:nth-child(3):before{content:'┄ ';color:#d18a18}[hidden]{display:none!important}</style></head><body><h1>NSE Price Action Pattern Scanner</h1><p>Generated ${date}. Scanned ${symbols.length}; unavailable data ${failed}; detected ${results.length}; showing ${rows.length}. Price-action patterns only: no moving averages, oscillators or volume filters. Click any symbol to expand its candlestick chart.</p><div class="table-wrap"><table><thead><tr><th>Symbol / chart</th><th>Pattern</th><th>Signal date</th><th>Close</th><th>Pivot</th><th>Stop ref</th><th>Target</th><th>Reward/risk</th><th>Pattern notes</th></tr></thead><tbody>${body||'<tr><td colspan="9">No confirmed patterns found.</td></tr>'}</tbody></table></div><p>Charts show the last 90 daily sessions. Pattern detection is mechanical and approximate. Verify each chart manually; this is not a trade recommendation.</p><script>const CHARTS=${chartPayload};function toggleChart(i){const row=document.getElementById('chart-row-'+i);row.hidden=!row.hidden;const btn=document.querySelectorAll('.chart-toggle')[i];btn.textContent=(row.hidden?'＋ ':'－ ')+btn.textContent.replace(/^[＋－]\s*/, ''); if(!row.hidden)drawChart(i)}function drawChart(i){const svg=document.getElementById('chart-'+i);if(svg.dataset.drawn)return;svg.dataset.drawn='1';const x=CHARTS[i],d=x.data,W=1000,H=300,pad=28,lo=Math.min(...d.map(v=>v.l),x.stop),hi=Math.max(...d.map(v=>v.h),x.target),span=hi-lo||1,y=v=>H-pad-(v-lo)/span*(H-2*pad),step=(W-2*pad)/d.length,cw=Math.max(3,step*.58);let out='';for(let k=0;k<5;k++){const yy=pad+k*(H-2*pad)/4,val=hi-k*span/4;out+='<line x1="'+pad+'" y1="'+yy+'" x2="'+(W-pad)+'" y2="'+yy+'" stroke="#eee"/><text x="'+(W-pad+4)+'" y="'+(yy+4)+'" font-size="10" fill="#666">'+val.toFixed(1)+'</text>'}d.forEach((v,j)=>{const cx=pad+(j+.5)*step,up=v.c>=v.o,col=up?'#15965b':'#d64b4b',top=y(Math.max(v.o,v.c)),bot=y(Math.min(v.o,v.c)),bh=Math.max(1,bot-top);out+='<line x1="'+cx+'" y1="'+y(v.h)+'" x2="'+cx+'" y2="'+y(v.l)+'" stroke="'+col+'"/><rect x="'+(cx-cw/2)+'" y="'+top+'" width="'+cw+'" height="'+bh+'" fill="'+col+'"/>'});const yy=y(x.pivot);out+='<line x1="'+pad+'" y1="'+yy+'" x2="'+(W-pad)+'" y2="'+yy+'" stroke="#d18a18" stroke-dasharray="7 5"/><text x="'+(pad+4)+'" y="'+Math.max(12,yy-5)+'" fill="#b8790c" font-size="12">Pivot '+x.pivot.toFixed(2)+'</text>';svg.innerHTML=out}</script></body></html>`;
  writeFileSync(`${stem}.html`,html);
  console.log(`\nDone. ${results.length} pattern hits; ${failed} symbols had unavailable data.`);
  console.log(`Created ${stem}.csv and ${stem}.html`);
}
main().catch(e=>{console.error(e.message);process.exit(1);});
