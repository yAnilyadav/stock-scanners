#!/usr/bin/env node
/**
 * NSE uptrend pullback watchlist scanner. Node 18+, zero npm dependencies.
 * Finds stocks in established uptrends that are correcting towards EMA20/EMA50
 * or a recent support zone. It is a WATCHLIST scanner, not an automatic buy signal.
 * Usage: node nse-pullback-scanner.mjs [--top 50] [--symbols file.txt] [--concurrency 8] [--min-turnover 50000000] [--min-price 20] [--demo] [--no-open]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { exec } from 'node:child_process';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f, d) => has(f) ? args[args.indexOf(f) + 1] : d;
const CFG = { top: +opt('--top', 60), concurrency: +opt('--concurrency', 8), minPrice: +opt('--min-price', 20), minTurnover: +opt('--min-turnover', 5e7) };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const mean = a => a.reduce((s,x)=>s+x,0)/(a.length||1);
const f2 = x => Number(x).toFixed(2);
const pct = x => `${x >= 0 ? '+' : ''}${x.toFixed(1)}%`;
const UA = { 'User-Agent': 'Mozilla/5.0' };

async function symbols() {
  const r = await fetch('https://archives.nseindia.com/content/equities/EQUITY_L.csv', { headers: UA });
  if (!r.ok) throw new Error(`NSE symbol list HTTP ${r.status}`);
  const lines = (await r.text()).trim().split(/\r?\n/), h = lines[0].split(',');
  const si = h.indexOf('SYMBOL'), se = h.indexOf('SERIES');
  return lines.slice(1).map(x=>x.split(',')).filter(c=>c[se]?.trim()==='EQ').map(c=>c[si].trim()+'.NS');
}
async function candles(t) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?range=3y&interval=1d`;
  for (let k=0;k<3;k++) try {
    const r=await fetch(url,{headers:UA}); if(r.status===429){await sleep(1200*(k+1));continue;} if(!r.ok)return null;
    const q=(await r.json()).chart?.result?.[0]; if(!q?.timestamp)return null;
    const z=q.indicators.quote[0], out=[];
    q.timestamp.forEach((ts,i)=>{if([z.open[i],z.high[i],z.low[i],z.close[i]].some(v=>v==null))return;out.push({d:new Date(ts*1000).toISOString().slice(0,10),o:z.open[i],h:z.high[i],l:z.low[i],c:z.close[i],v:z.volume[i]||0});});
    return out.length>=210?out:null;
  } catch { await sleep(400); }
  return null;
}
function ema(a,p){const k=2/(p+1),out=[];let e=a[0];a.forEach((v,i)=>{e=i?v*k+e*(1-k):v;out.push(e)});return out;}
function swingStructure(b){
  // Confirmed local pivots (3 bars on each side); compare the two latest highs and lows.
  const H=[],L=[],k=3;
  for(let i=k;i<b.length-k;i++){
    if(Array.from({length:2*k+1},(_,j)=>b[i-k+j].h).every(v=>v<=b[i].h))H.push({i,p:b[i].h});
    if(Array.from({length:2*k+1},(_,j)=>b[i-k+j].l).every(v=>v>=b[i].l))L.push({i,p:b[i].l});
  }
  return {hh:H.length>=2&&H.at(-1).p>H.at(-2).p,hl:L.length>=2&&L.at(-1).p>L.at(-2).p,H,L};
}
function detect(t,b){
  const n=b.length,c=b.map(x=>x.c),e20=ema(c,20),e50=ema(c,50),e200=ema(c,200),st=swingStructure(b),i=n-1,last=b[i],high20=Math.max(...b.slice(-20).map(x=>x.h));
  if(last.c<CFG.minPrice || !(last.c>e200[i]&&e20[i]>e200[i]) || !st.hh || !st.hl)return null;
  const recent=b.slice(-8), low8=Math.min(...recent.map(x=>x.l)), dist20=(low8/e20[i]-1)*100, dist50=(low8/e50[i]-1)*100;
  const pullback=(high20-low8)/high20*100;
  const near20=Math.abs(dist20)<=2.5 || (low8<e20[i]&&last.c>e20[i]);
  const near50=Math.abs(dist50)<=3.0 || (low8<e50[i]&&last.c>e50[i]);
  const support=st.L.filter(x=>x.i>=n-45).at(-1);
  const nearSwing=support && Math.abs(low8/support.p-1)<=0.025;
  if(pullback<2.0 || pullback>13 || !(near20||near50||nearSwing))return null;
  const green=last.c>last.o, reclaim20=last.c>e20[i]&&b[i-1].c<=e20[i-1], reclaim50=last.c>e50[i]&&b[i-1].c<=e50[i-1];
  const bullish=green && (last.c>b[i-1].h || reclaim20 || reclaim50);
  const zones=[];if(near20)zones.push('EMA20');if(near50)zones.push('EMA50');if(nearSwing)zones.push('recent swing support');
  const status=bullish?'Potential recovery confirmation':'Pullback in progress — wait for confirmation';
  const supportRef=Math.max(e200[i],Math.min(e20[i],e50[i]));
  const stop=Math.min(low8, support?.p??low8)*0.99;
  const score=(st.hh?2:0)+(st.hl?2:0)+(near20?3:0)+(near50?2:0)+(nearSwing?2:0)+(bullish?3:0)+Math.max(0,2-Math.abs(dist20)/2);
  return {ticker:t,symbol:t.replace(/\.(NS|BO)$/,''),b,e20,e50,e200,entry:last.c,stop,high20,pullback,dist20,dist50,zones,status,bullish,score,vol:last.v,avgVol:mean(b.slice(-21,-1).map(x=>x.v)),support:support?.p??null,st};
}
function chart(id,x){
 const b=x.b.slice(-100),e20=x.e20.slice(-100),e50=x.e50.slice(-100),e200=x.e200.slice(-100);
 const traces=[{type:'candlestick',x:b.map(z=>z.d),open:b.map(z=>z.o),high:b.map(z=>z.h),low:b.map(z=>z.l),close:b.map(z=>z.c),increasing:{line:{color:'#12805c'}},decreasing:{line:{color:'#c43d3d'}}},
 ...[[e20,'EMA20','#2676c9'],[e50,'EMA50','#d28a19'],[e200,'EMA200','#596575']].map(([a,n,c])=>({type:'scatter',mode:'lines',name:n,x:b.map(z=>z.d),y:a,line:{color:c,width:1.4}})),
 {type:'bar',x:b.map(z=>z.d),y:b.map(z=>z.v),yaxis:'y2',marker:{color:b.map(z=>z.c>=z.o?'#12805c':'#c43d3d')}}];
 const layout={height:430,margin:{l:50,r:20,t:15,b:35},showlegend:true,legend:{orientation:'h'},xaxis:{rangeslider:{visible:false},rangebreaks:[{bounds:['sat','mon']}]},yaxis:{domain:[.25,1]},yaxis2:{domain:[0,.18],showticklabels:false}};
 return `Plotly.newPlot('${id}',${JSON.stringify(traces)},${JSON.stringify(layout)},{responsive:true});`;
}
function report(hits,asof,scanned){
 const cards=hits.map((x,i)=>`<section><h2><a href="https://www.nseindia.com/get-quotes/equity?symbol=${x.symbol}" target="_blank">${x.symbol}</a> <small>#${i+1} · score ${x.score.toFixed(1)}</small></h2><p><b>${x.status}</b> · Zones: ${x.zones.join(', ')}</p><div class="metrics"><span>Close ₹${f2(x.entry)}</span><span>Pullback ${x.pullback.toFixed(1)}%</span><span>Low vs EMA20 ${pct(x.dist20)}</span><span>Low vs EMA50 ${pct(x.dist50)}</span><span>Reference stop ₹${f2(x.stop)}</span></div><p class="muted">Trend: higher highs ${x.st.hh?'✓':'—'}, higher lows ${x.st.hl?'✓':'—'}. A green/reclaim candle is ${x.bullish?'present':'not yet present'}.</p><div id="chart${i}"></div></section>`).join('');
 const js=hits.map((x,i)=>chart('chart'+i,x)).join('\n');
 const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NSE Pullback Watchlist ${asof}</title><script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script><style>body{font:15px system-ui,sans-serif;max-width:1050px;margin:auto;padding:16px;color:#17212b}section{border-top:2px solid #d7dde4;padding:14px 0 22px}h1{font-size:25px}h2{font-size:19px}small,.muted{color:#66717e;font-weight:400}.metrics{display:flex;flex-wrap:wrap;gap:8px}.metrics span{background:#f0f3f6;border-radius:6px;padding:6px 9px;font-size:13px}.note{background:#fff7df;padding:12px;border-left:4px solid #d59b24}</style></head><body><h1>NSE Uptrend Pullback Watchlist</h1><p>As of ${asof} · ${scanned} liquid stocks evaluated · ${hits.length} candidates</p><p class="note"><b>Important:</b> These are watchlist candidates, not buy signals. A pullback can continue falling. Wait for price-action confirmation and define your own invalidation level. The reference stop is a rough chart reference, not a guaranteed exit.</p>${cards}<p class="muted">Data: Yahoo Finance daily OHLCV. EMA and pattern calculations are approximate. Verify prices, liquidity, corporate actions and charts independently. Not financial advice.</p><script>${js}</script></body></html>`;
 writeFileSync(`nse_pullback_watchlist_${asof}.html`,html);
 writeFileSync(`nse_pullback_watchlist_${asof}.csv`,'symbol,date,close,pullback_pct,low_vs_ema20_pct,low_vs_ema50_pct,zones,status,reference_stop,score\n'+hits.map(x=>[x.symbol,asof,x.entry,x.pullback,x.dist20,x.dist50,x.zones.join('|'),x.status,x.stop,x.score].join(',')).join('\n'));
}

let data;
if(has('--demo')){
 // Deterministic synthetic uptrends with a controlled 8-session pullback.
 // These are test fixtures, not real stocks or market data.
 const demo=[];
 for(let k=0;k<5;k++){
  const b=[];
  for(let i=0;i<260;i++){
   let c=100+i*.45+Math.sin(i/5)*2+Math.sin(i/13)*1.5+k*3;
   if(i>=252)c=(100+251*.45+Math.sin(251/5)*2+Math.sin(251/13)*1.5+k*3)-(i-251)*.55;
   b.push({d:new Date(Date.UTC(2025,0,1+i)).toISOString().slice(0,10),o:c*1.003,h:c*1.008,l:c*.992,c,v:1000000});
  }
  demo.push([`DEMO${k+1}.NS`,b]);
 }
 data=new Map(demo);
}else{
 const tickers=opt('--symbols')?readFileSync(opt('--symbols'),'utf8').split(/\s+/).filter(Boolean):await symbols();console.log(`${tickers.length} symbols to scan`);data=new Map();let next=0,done=0;const worker=async()=>{while(next<tickers.length){const t=tickers[next++],b=await candles(t);if(b)data.set(t,b);if(++done%100===0)console.log(`Downloaded ${done}/${tickers.length}`);}};await Promise.all(Array.from({length:CFG.concurrency},worker));
}
const eligible=new Map([...data].filter(([,b])=>b.at(-1).c>=CFG.minPrice&&mean(b.slice(-20).map(z=>z.c*z.v))>=CFG.minTurnover));
const hits=[];for(const [t,b] of eligible){const h=detect(t,b);if(h)hits.push(h);}hits.sort((a,b)=>b.score-a.score||a.pullback-b.pullback);const top=hits.slice(0,CFG.top);
console.log(`${eligible.size} stocks passed price/liquidity floor; ${hits.length} pullback candidates.`);
if(!top.length){console.log('No pullback candidates today.');process.exit(0);}const asof=[...eligible.values()].map(b=>b.at(-1).d).sort().at(-1);report(top,asof,eligible.size);console.log(`Reports: nse_pullback_watchlist_${asof}.html and .csv`);if(!has('--no-open'))exec(`${process.platform==='darwin'?'open':process.platform==='win32'?'start ""':'xdg-open'} "${resolve(`nse_pullback_watchlist_${asof}.html`)}"`);
