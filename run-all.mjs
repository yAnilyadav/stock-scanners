import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const fixture = args.includes('--fixture-failure') ? 'failure' : args.includes('--fixture') ? 'success' : '';
const symbolsOption = args.includes('--symbols') ? args[args.indexOf('--symbols')+1] : '';
if (args.includes('--symbols') && !symbolsOption) throw new Error('Supply a path after --symbols');
const out = join(root,fixture?'preview':'site');
const work = mkdtempSync(join(tmpdir(),'nse-scanners-'));
const cache = join(work,'cache');
mkdirSync(cache);
const start = new Date();
const date = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(start);
const time = start.toLocaleString('en-IN',{timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short'});
const config = [
  {id:'swing-v1',name:'Swing Scanner V1',detail:'EMA20 > EMA50 > EMA200 · multiple swing setups',minimum:60},
  {id:'swing-v2',name:'Swing Scanner V2',detail:'EMA20 > EMA200 · multiple swing setups and filter checks',minimum:60},
  {id:'pullback',name:'Pullback Scanner',detail:'Uptrend pullbacks to moving averages or support',minimum:210},
  {id:'price-action',name:'Price Action Scanner',detail:'Price patterns and breakout confirmations',minimum:1},
];
const esc = s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = n => n == null ? '—' : String(n);
const css = `
*{box-sizing:border-box}body{margin:0;background:#f4f6f9;color:#19283d;font:15px/1.55 system-ui,-apple-system,sans-serif}header{background:#14283e;color:white;padding:34px 24px}header div,main{max-width:960px;margin:auto}header p{margin:4px 0;color:#c9d5e2}h1{margin:0;font-size:30px;letter-spacing:-.5px}main{padding:26px 20px 50px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,350px),1fr));gap:18px}.card{background:white;border:1px solid #dce3eb;border-radius:14px;padding:22px;display:flex;flex-direction:column;gap:10px;box-shadow:0 3px 12px #172a4410}.card h2{font-size:19px;margin:0}.muted{color:#596b80;font-size:14px}.number{font-size:36px;font-weight:700;line-height:1.2}.status{font-size:12px;font-weight:700;color:#176d4c}.warn{color:#945c03}.failed{color:#a52535}.note{background:#fff7e4;border-left:4px solid #c18b22;padding:13px 16px;margin:0 0 20px;border-radius:4px}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:auto;padding-top:6px}a{color:#155d98}a.btn{padding:9px 14px;background:#145a88;color:white;text-decoration:none;border-radius:7px;font-weight:650}a.secondary{background:#edf3f9;color:#234d71}footer{color:#66768a;margin:24px 0 0;font-size:13px}.detail{margin:0}.table{display:grid;grid-template-columns:1fr auto;gap:5px}body.report main{max-width:740px}
`;
function page(title,body) {return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+esc(title)+'</title><style>'+css+'</style></head><body>'+body+'</body></html>';}
function fallback(dest,r) {
  const body='<header><div><h1>'+esc(r.name)+'</h1><p>'+esc(time)+' IST</p></div></header><main><p><a href="../index.html">← All scanners</a></p><div class="card"><h2>'+esc(r.status)+'</h2><p>'+esc(r.message)+'</p><p>Data coverage: '+fmt(r.usable)+' / '+fmt(r.total)+'</p><p>Latest candle: '+esc(r.latest||'Unavailable')+'</p></div></main>';
  writeFileSync(join(dest,'report.html'),page(r.name,body));
}
function csvFields(line) {
  const fields=[]; let field='', quoted=false;
  for(let i=0;i<line.length;i++){
    const ch=line[i];
    if(ch==='"'){
      if(quoted && line[i+1]==='"'){field+='"';i++;}
      else quoted=!quoted;
    } else if(ch===',' && !quoted){ fields.push(field);field=''; }
    else field+=ch;
  }
  fields.push(field); return fields;
}
async function universe(){
  if(fixture) return ['FIXTURE1.NS','FIXTURE2.NS','FIXTURE3.NS','FIXTURE4.NS'];
  let list;
  if(symbolsOption) list=readFileSync(resolve(symbolsOption),'utf8').split(/\s+/).filter(Boolean);
  else {
    const res=await fetch('https://archives.nseindia.com/content/equities/EQUITY_L.csv',{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(30000)});
    if(!res.ok) throw Error('NSE equity list returned HTTP '+res.status);
    const lines=(await res.text()).trim().split(/\r?\n/);
    const header=csvFields(lines.shift()).map(s=>s.trim().replace(/^\uFEFF/,'').replaceAll('"',''));
    const si=header.indexOf('SYMBOL'),se=header.indexOf('SERIES');
    if(si<0||se<0)throw Error('NSE equity-list headers not found');
    list=lines.map(csvFields).filter(c=>c[se]?.trim()==='EQ').map(c=>c[si]?.trim()).filter(Boolean);
    if(list.length<100)throw Error('Unexpectedly small NSE equity list; check its format');
  }
  const clean=[...new Set(list.map(x=>x.toUpperCase().replace(/\.NS$/,'')+'.NS'))];
  if(!clean.length || clean.some(x=>!/^[A-Z0-9&_.-]+\.NS$/.test(x)))throw Error('Empty or invalid NSE ticker list');
  return clean;
}
function dashboard(results) {
  const cards=results.map(r=>{
    const kind=r.state==='failed'?'failed':r.state==='warning'?'warn':'';
    return '<article class="card"><div class="status '+kind+'">'+esc(r.status)+'</div><h2>'+esc(r.name)+'</h2><p class="muted detail">'+esc(r.detail)+'</p><div class="number">'+fmt(r.count)+'</div><div class="muted">Unique stocks in exported report</div><div class="table"><span>Usable histories</span><b>'+fmt(r.usable)+' / '+fmt(r.total)+'</b><span>Latest input candle</span><b>'+esc(r.latest||'Unavailable')+'</b></div><p class="muted detail">'+esc(r.message)+'</p><div class="actions"><a class="btn" href="'+r.id+'/report.html">Open report</a>'+(r.csv?'<a class="btn secondary" href="'+r.id+'/results.csv" download>Download CSV</a>':'')+'</div></article>';
  }).join('');
  const banner=fixture?'TEST PREVIEW — synthetic data only; no live market scan.':results.some(r=>r.state!=='ok')?'One or more scans were incomplete or used older market data. Review each status before using the report.':'All four reports are generated independently; totals are not combined.';
  const html=page('NSE Stock Scanners','<header><div><h1>NSE Stock Scanners</h1><p>Last run: '+esc(time)+' IST · separately refreshed reports</p></div></header><main><div class="note">'+esc(banner)+'</div><div class="grid">'+cards+'</div><footer>Latest run only. Data: NSE equity list and Yahoo Finance daily candles. Scanner results are screening candidates, not recommendations. Verify dates and charts independently.</footer></main>');
  writeFileSync(join(out,'index.html'),html);
  writeFileSync(join(out,'summary.json'),JSON.stringify({generatedAt:start.toISOString(),date,time,fixture:!!fixture,results},null,2));
  writeFileSync(join(out,'.nojekyll'),'');
}
try {
  rmSync(out,{recursive:true,force:true});mkdirSync(out,{recursive:true});
  let tickers=[], universeError='';
  try {tickers=await universe();}catch(e){universeError=e.message;console.error('Universe download failed:',e.message);}
  const symbolFile=join(work,'symbols.txt');writeFileSync(symbolFile,tickers.join('\n')+'\n');
  const results=[];
  for(const c of config){
    const dest=join(out,c.id), cwd=join(work,c.id);mkdirSync(dest);mkdirSync(cwd);
    const r={...c,count:null,usable:null,total:tickers.length||null,latest:null,csv:false,state:'failed',status:'Scan failed',message:universeError?'Could not load the NSE equity universe. Check the workflow log.':'Scanner did not complete.'};
    try {
      if (!universeError) {
        console.log('\n=== '+c.name+' ===');
        const stats=join(cwd,'coverage.json');
        const proc=spawnSync(process.execPath,['--import',join(root,'scripts','market-fetch.mjs'),join(root,'scanners',c.id+'.mjs'),'--symbols',symbolFile,'--no-open'],{cwd,env:{...process.env,SCAN_CACHE:cache,SCAN_STATS:stats,SCAN_MIN_BARS:String(c.minimum),SCAN_TODAY:date,SCAN_FIXTURE:fixture},encoding:'utf8',timeout:20*60*1000,killSignal:'SIGKILL',maxBuffer:4*1024*1024});
        console.log(proc.stdout||'');if(proc.stderr)console.error(proc.stderr);if(proc.error)console.error(proc.error.message);
        const coverage=existsSync(stats)?JSON.parse(readFileSync(stats,'utf8')):{usable:0,dates:{}};
        r.usable=coverage.usable;r.latest=Object.keys(coverage.dates).sort().at(-1)||null;
        const files=readdirSync(cwd), html=files.find(f=>f.endsWith('.html')), csv=files.find(f=>f.endsWith('.csv'));
        if(proc.status!==0 || proc.error) r.message='The scanner exited with an error or timed out. See Actions logs.';
        else if(!r.usable)r.message='No usable price histories were returned. This is a data failure, not a zero-match result.';
        else {
          const ratio=r.usable/tickers.length, fresh=coverage.dates[date]||0;
          r.state=ratio<0.7||fresh<r.usable?'warning':'ok';
          r.status=r.state==='warning'?'Data coverage / date warning':'Completed';
          r.message=(ratio<0.7?'Less than 70% of the universe had usable history. ':'')+(fresh<r.usable?'Some or all latest candles are older than the run date (holiday, stale data or halted stocks). ':'')+(r.state==='ok'?'Scan completed. ':'')+'Counts reflect the scanner’s exported rows, including its existing top limits.';
          if(html&&csv){
            copyFileSync(join(cwd,html),join(dest,'report.html'));copyFileSync(join(cwd,csv),join(dest,'results.csv'));r.csv=true;
            const rows=readFileSync(join(cwd,csv),'utf8').trim().split(/\r?\n/).slice(1).filter(Boolean);
            r.count=new Set(rows.map(s=>s.split(',')[c.id.startsWith('swing')?1:0]).filter(Boolean)).size;
          } else if(/No (?:pullback )?candidates today\./i.test(proc.stdout||'')){
            r.count=0;r.message='No matches in the available data. '+r.message;
          } else{
            r.state='failed';r.status='Missing report';r.message='No expected report was created. See Actions logs.';
          }
        }
      }
    }catch(e){r.state='failed';r.status='Scan failed';r.message='Unexpected processing error. See Actions logs.';console.error(e);}
    if(!existsSync(join(dest,'report.html')))fallback(dest,r);
    results.push(r);
    console.log(c.name+': '+r.status+'; unique stocks '+fmt(r.count));
  }
  dashboard(results);
  console.log('Dashboard:',join(out,'index.html'));
  // Failure is surfaced in the dashboard; workflow publishes it even after a failed scan.
  if (results.some(r=>r.state==='failed')) process.exitCode=2;
}finally {rmSync(work,{recursive:true,force:true});}
