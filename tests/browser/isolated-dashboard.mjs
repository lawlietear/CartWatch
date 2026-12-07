// Real Chromium layout/events and real local HTTP/SQLite via a test-only bridge.
// This does NOT verify browser navigation, CORS, or a loaded MV3 extension.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {once} from 'node:events';
const require=createRequire(import.meta.url);
let playwright;try{playwright=require('playwright');}catch{playwright=require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||'', 'playwright'));}
const root=fileURLToPath(new URL('../../',import.meta.url));
const fixture=String.raw`
import json,signal,tempfile
from datetime import datetime,timedelta,timezone
from pathlib import Path
from cartwatch.config import Config
from cartwatch.store import Store
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer
with tempfile.TemporaryDirectory() as directory:
 cfg=Config(directory);cfg.update({'scan_enabled':False,'reports':{'enabled':False},'agent':{'notify_macos':False}},local=True)
 store=Store(Path(directory)/'test.sqlite3',collection_limits={'min_gap_seconds':0,'global_gap_seconds':0,'daily_limit':10000})
 now=datetime.now(timezone.utc)
 historical=[(360,13000),(330,12500),(300,12000),(180,11000),(150,10500),(120,10000),(60,9500),(30,9000),(10,8500)]
 for index,(days,price) in enumerate(historical):
  captured=(now-timedelta(days=days)).isoformat()
  store.ingest({'schema_version':1,'run_id':'year-fixture-'+str(index),'platform':'jd','account_key':'fixture','captured_at':captured,
   'source_url':'https://cart.jd.com/cart_index','status':'ok','coverage':'complete','expected_count':1,'errors':[],
   'items':[{'product_id':'123','sku_id':'123','title':'测试样本 · 无线耳机 <img src=x onerror="window.__xss=1">','spec_text':'黑色','shop':'测试店铺',
    'url':'https://item.jd.com/123.html','quantity':1,'price_fen':price,'price_kind':'cart_display','price_text':'¥'+str(price/100),
    'promotion_text':'','region_key':'fixture','confidence':'high'}]})
 scheduler=Scheduler(store,cfg);server=LocalServer(cfg,store,scheduler,port=0)
 def stop(*args):raise KeyboardInterrupt
 signal.signal(signal.SIGTERM,stop)
 print(json.dumps({'port':server.server_address[1],'token':cfg.get()['token']}),flush=True)
 try:server.serve_forever(poll_interval=.05)
 except KeyboardInterrupt:pass
 finally:scheduler.stop();server.server_close()
`;
const service=spawn(process.env.CARTWATCH_PYTHON||'python3',['-u','-c',fixture],{cwd:root,stdio:['ignore','pipe','pipe']});
let browser,errors='';service.stderr.on('data',b=>errors+=b);
const completed=[];const pass=name=>{completed.push(name);console.log('PASS: '+name);};
try{
 const ready=await new Promise((resolve,reject)=>{let data='';const timer=setTimeout(()=>reject(new Error(errors||'Startup timeout')),10000);service.stdout.on('data',b=>{data+=b;if(data.includes('\n')){clearTimeout(timer);resolve(JSON.parse(data.split('\n')[0]));}});service.once('error',reject);});
 const base='http://127.0.0.1:'+ready.port;
 async function api(endpoint,method='GET',body){const r=await fetch(base+'/api/v1/'+endpoint,{method,headers:{Authorization:'Bearer '+ready.token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});const d=await r.json();assert(r.ok,JSON.stringify(d));return d;}
 const itemRows=()=>page.locator('#items > tr.item-row');
 const itemRow=name=>itemRows().filter({hasText:name});
 async function itemDetail(row){
  const detail=row.locator('xpath=following-sibling::tr[1]');
  const toggle=row.locator('.record-toggle');
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
  await detail.waitFor({state:'visible'});
  assert.equal(await detail.evaluate(node=>node.matches('.item-detail')),true);
  return detail;
 }
 async function openItemFilters(){
  const filters=page.locator('details#item-filters');
  if(!(await filters.evaluate(node=>node.open)))await filters.locator('summary').click();
 }
 const title='测试样本 · 无线耳机 <img src=x onerror="window.__xss=1">';
 // Populate two synthetic current-time observations through completed jobs.
 async function collect(price){const {job}=await api('scan','POST',{platform:'jd'});await api('jobs/claim','POST',{worker_id:'ui-test',protocol:3,platforms:['jd','taobao']});const d={schema_version:1,run_id:crypto.randomUUID(),platform:'jd',account_key:'fixture',captured_at:new Date().toISOString(),source_url:'https://cart.jd.com/cart_index',status:'ok',coverage:'complete',expected_count:1,errors:[],items:[{product_id:'123',sku_id:'123',title,spec_text:'黑色',shop:'测试店铺',url:'https://item.jd.com/123.html',quantity:1,price_fen:price,price_kind:'cart_display',price_text:'¥'+(price/100).toFixed(2),promotion_text:'',region_key:'fixture',confidence:'high'}]};await api('jobs/'+job.id+'/result','POST',d);}
 await collect(10000);await new Promise(r=>setTimeout(r,5));await collect(8000);
 const seeded=(await api('items')).items[0];
 for(const hours of ['24','48']){
  const window=seeded.price_windows[hours];
  assert.deepEqual(
   ['reference_fen','reference_at','last_fen','last_at','change_fen','has_sampling_gap','start','end'].filter(key=>!(key in window)),
   [],
   hours+'h window must expose comparable prices, sampling quality, and explicit boundaries',
  );
  assert.equal(window.reference_fen,10000);
  assert.equal(window.last_fen,8000);
  assert.equal(window.change_fen,-2000);
  assert.equal(Date.parse(window.end)-Date.parse(window.start),Number(hours)*60*60*1000);
  assert.equal(window.last_at,seeded.last_seen);
 }
 assert.deepEqual(seeded.recent_changes.map(change=>[change.previous_fen,change.price_fen]),[[8500,10000],[10000,8000]]);
 assert.equal(seeded.recent_changes[0].after_gap,true,'an old comparison sample must expose the sampling gap');
 browser=await playwright.chromium.launch({headless:true,executablePath:process.env.CARTWATCH_CHROMIUM||playwright.chromium.executablePath()});
 const page=await browser.newPage({viewport:{width:1280,height:900}}),pageErrors=[];
 page.on('pageerror',e=>pageErrors.push(e.message));
 const requests=[];
 let rejectPatch=false,delayState=null;
 await page.exposeFunction('__http',async(endpoint,options)=>{
   requests.push(endpoint);
   if(rejectPatch&&options.method==='PATCH'&&endpoint.includes('/items/'))return {status:400,text:JSON.stringify({error:'模拟写入失败'})};
   if(delayState&&endpoint.endsWith('/state'))await delayState;
   const response=await fetch(base+endpoint,{method:options.method,headers:options.headers,body:options.body});return {status:response.status,text:await response.text()};
 });
 const html=readFileSync(path.join(root,'dashboard/index.html'),'utf8').replace(/<script[^>]*src="[^"]+"[^>]*><\/script>/g,'').replace(/<link[^>]*stylesheet[^>]*>/g,'');
 await page.setContent(html);await page.addStyleTag({path:path.join(root,'dashboard/style.css')});
 const bindings=`const location={origin:${JSON.stringify(base)},hash:${JSON.stringify('#token='+ready.token)},pathname:'/'};const history={replaceState(){location.hash='';}};const storage=new Map();const sessionStorage={getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};const fetch=async(endpoint,options)=>{const r=await window.__http(endpoint,options);return new Response(r.text,{status:r.status,headers:{'Content-Type':'application/json'}});};`;
 await page.addScriptTag({content:'(()=>{'+bindings+readFileSync(path.join(root,'dashboard/app.js'),'utf8')+'\n})();'});
 await page.locator('#workspace').waitFor({state:'visible'});
 assert.equal(await page.locator('[data-view=timeline]').getAttribute('aria-pressed'),'true');
 await page.locator('[data-view=review]').click();
 assert.equal(await page.locator('[data-view=review]').getAttribute('aria-pressed'),'true');
 await page.locator('#buying-desk').waitFor({state:'visible'});
 assert.equal(await page.locator('#desk-card').isVisible(),true);
 await page.locator('[data-view=all]').click();
 assert.equal(await page.locator('[data-view=all]').getAttribute('aria-pressed'),'true');
 assert.equal(await itemRows().count(),1);
 await page.locator('[data-view=all]').click();
 assert.equal(await page.locator('.sidebar').count(),0);assert.equal(await page.locator('#overview-chart, #overview-item, #history-dialog').count(),0);
 const nav=await page.locator('header.app-nav').boundingBox();assert.equal(Math.round(nav.x),0);assert.equal(Math.round(nav.width),1280);pass('顶部通栏导航取代侧栏与旧总览');
 assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase()),'#5147cc');
 assert.equal(await page.locator('#count').textContent(),'1');assert.equal(await page.locator('#items img').count(),0);assert.equal(await page.evaluate(()=>window.__xss),undefined);pass('加载真实数据库并安全显示商品文本');
 let detail=await itemDetail(itemRow('测试样本'));
 await detail.locator('.target-input').fill('75.50');await detail.locator('.target-input').press('Tab');
 await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('目标价已保存'));
 assert.equal((await api('items')).items[0].target_fen,7550);pass('价格目标按分保存到真实服务');
 detail=await itemDetail(itemRow('测试样本'));
 rejectPatch=true;await detail.locator('.target-input').fill('66.66');await detail.locator('.target-input').press('Tab');await page.waitForFunction(()=>document.querySelector('.target-input').value==='75.50');rejectPatch=false;pass('写入失败恢复已保存目标价');
 detail=await itemDetail(itemRow('测试样本'));
 await detail.locator('.history-button').click();await page.locator('#history-panel').waitFor({state:'visible'});await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('2次有效采样'));
 assert.equal(await page.locator('#items > tr.trend-row').count(),1);assert.equal(await page.locator('#items > tr.trend-row #history-panel').count(),1);assert.equal(await page.locator('#history-panel').evaluate(panel=>panel.closest('dialog')),null);
 assert.match(await page.locator('#trend-summary').textContent(),/−¥20.00/);assert.equal(await page.locator('#chart circle').count(),1);assert.equal(await page.locator('#history-table tr').count(),12);pass('区间涨跌、最低最高、分段图及含年跨度的原始记录');
 assert.equal(await page.locator('#chart line').count(),0);assert.equal(await page.locator('#history-panel details').filter({hasText:'分段价格明细'}).locator('#trend-table').isVisible(),false);await page.locator('#history-panel details').filter({hasText:'分段价格明细'}).locator('summary').click();assert.match(await page.locator('#trend-table').textContent(),/未采集/);pass('缺失时段不补零、不跨缺口连线，分段表默认折叠');
 await page.locator('#trend-range').selectOption('1');await page.locator('#trend-bucket').selectOption('15');await page.locator('#trend-form button').click();await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('2次有效采样'));assert.ok(await page.locator('#trend-table tr').count()>=5);pass('切换小时范围及15分钟粒度');
 await page.locator('#trend-range').selectOption('custom');await page.locator('#trend-start').fill('2026-01-01T09:00');await page.locator('#trend-end').fill('2026-01-01T10:00');await page.locator('#trend-form button').click();await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('0次有效采样'));assert.match(await page.locator('#chart').textContent(),/没有有效采样/);pass('自定义北京时间区间与无数据状态');
 const longRanges=[['168','60'],['336','360'],['720','1440'],['2160','1440'],['4320','4320'],['8760','10080']];
 for(const [hours,bucketMinutes] of longRanges){
  await page.locator('#trend-range').selectOption(hours);assert.equal(await page.locator('#trend-bucket').inputValue(),bucketMinutes,`${hours} hours should select ${bucketMinutes}-minute buckets`);
  const before=requests.length;await page.locator('#trend-form button').click();await page.waitForFunction(()=>!document.querySelector('#trend-summary').textContent.includes('正在读取'));
  const trendRequest=requests.slice(before).find(endpoint=>endpoint.includes('/trend?'));assert.ok(trendRequest,`no trend API request for ${hours} hours`);
  const query=new URL(trendRequest,'http://127.0.0.1').searchParams;assert.equal(query.get('hours'),hours);assert.equal(query.get('bucket_minutes'),bucketMinutes);
  assert.match(await page.locator('#trend-summary').textContent(),/次有效采样/);assert.ok(await page.locator('#trend-table tr').count()>1);
  pass(`${hours}小时趋势经真实API读取，粒度${bucketMinutes}分钟`);
 }
 assert.match(await page.locator('#trend-summary').textContent(),/存在较长采样缺口/);
 await page.setViewportSize({width:360,height:844});await page.locator('#history-panel details').filter({hasText:'最近200条原始记录'}).locator('summary').click();
 const mobileHistory=await page.evaluate(()=>({width:innerWidth,document:document.documentElement.scrollWidth,body:document.body.scrollWidth,panel:document.querySelector('#history-panel').getBoundingClientRect().right,history:{client:document.querySelector('#history-table').clientWidth,scroll:document.querySelector('#history-table').scrollWidth,overflow:getComputedStyle(document.querySelector('#history-table')).overflowX}}));
 assert.ok(mobileHistory.document<=360&&mobileHistory.body<=360&&mobileHistory.panel<=360,JSON.stringify(mobileHistory));assert.equal(mobileHistory.history.overflow,'auto');pass('年趋势及商品原始历史表在360px内滚动，不撑宽整页');
 await page.setViewportSize({width:1280,height:900});await page.locator('#history-panel details').filter({hasText:'最近200条原始记录'}).locator('summary').click();
 await detail.locator('.target-input').fill('75.51');await detail.locator('.target-input').press('Tab');await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('目标价已保存'));
 assert.equal(await page.locator('#history-panel').isVisible(),true);assert.equal(await page.locator('#items > tr.trend-row').count(),1);pass('商品刷新后仍保留选中趋势行');
 await page.locator('#close-history').click();await page.locator('#items > tr.trend-row').waitFor({state:'detached'});await page.locator('#search').fill('不存在的商品');await page.getByText('没有符合筛选条件的商品。',{exact:true}).waitFor();await page.locator('#search').fill('');pass('关闭趋势后移除行内面板，商品筛选正常');
 const beforeRepeat=(await api('items')).items[0];
 await collect(8000);
 await itemRow('测试样本').locator('.priority-button').click();
 await page.waitForFunction(()=>document.querySelector('#toast').textContent==='已加入重点关注');
 assert.equal(await page.locator('#watched').textContent(),'1');
 await page.locator('[data-view=focus]').click();
 assert.equal(await itemRows().count(),1);
 assert.match(await itemRows().textContent(),/降 ¥20\.00/);
 const starred=(await api('items')).items[0];
 assert.equal(starred.last_change.at,beforeRepeat.last_seen);
 assert.notEqual(starred.last_seen,starred.last_change.at);
 await (await itemDetail(itemRows().first())).locator('.history-button').click();
 await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('3次有效采样'));
 assert.equal(await page.locator('#trend-range').inputValue(),'168');
 await page.locator('#close-history').click();
 pass('加星后显示最近一次变价和七天趋势，连续同价仅更新采样时间');
 await page.locator('[data-tab=settings]').click();await page.locator('#interval').fill('60');await page.locator('#report-mode').selectOption('interval');await page.locator('#report-interval').fill('60');await page.locator('#report-hours').fill('1');await page.locator('#settings-form button[type=submit]').click();await page.waitForFunction(()=>document.querySelector('#toast').textContent==='计划已保存');const cfg=await api('config');assert.equal(cfg.scan_interval_minutes,60);assert.equal(cfg.reports.mode,'interval');assert.equal(cfg.reports.since_hours,1);pass('每小时采集与汇报设置独立保存');
 await page.locator('[data-tab=reports]').click();await page.locator('#run-report').click();await page.waitForFunction(()=>document.querySelector('#report-content').textContent.includes('重点关注简报'),{},{timeout:10000});const brief=await page.locator('#report-content').textContent();assert.match(brief,/另有 1 件降价/);assert.match(brief,/采集保护状态/);pass('本地简报使用同一份重点清单');
 await page.locator('[data-tab=products]').click();await itemRows().locator('.priority-button').click();
 await page.locator('[data-view=focus]').click();
 assert.equal(await itemRows().count(),0);
 assert.equal((await api('items')).items[0].priority,false);pass('取消星标后回到重点清单空状态');
 for(const width of [390,360]){await page.setViewportSize({width,height:844});await page.locator('[data-tab=products]').click();const layout=await page.evaluate(()=>({scrollWidth:document.documentElement.scrollWidth,header:document.querySelector('header.app-nav').getBoundingClientRect().width,buttons:[...document.querySelectorAll('header.app-nav [data-tab]')].map(node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width};})}));assert.ok(layout.scrollWidth<=width&&Math.abs(layout.header-width)<1&&layout.buttons.every(button=>button.width>0&&button.left>=0&&button.right<=width),`${width}px navigation/product layout: ${JSON.stringify(layout)}`);}
 pass('390px与360px顶部导航和商品页均无横向溢出');
 await collect(8100);await collect(8100);
 await page.locator('[data-tab=runs]').click();await page.locator('#refresh').click();
 await page.locator('[data-tab=products]').click();
 await page.locator('[data-view=all]').click();
 await page.locator('#item-filters summary').click();
  await page.locator('#item-filter').selectOption('changed');
  await page.locator('#item-filters summary').click();
 await page.getByText('1 件商品 · 3 次变价',{exact:true}).waitFor();
 assert.equal(await itemRows().count(),1);
 assert.match(await itemRows().locator('.net-change').textContent(),/降 ¥19\.00/);
 assert.match(await itemRows().locator('.price-change').textContent(),/涨 ¥1\.00/);
 const changingDetail=await itemDetail(itemRows().first());
 assert.match(await changingDetail.locator('.event-reference').textContent(),/¥85\.00/);
 assert.equal(await changingDetail.locator('.event-point').count(),3);
 assert.match(await changingDetail.locator('.event-point').nth(0).textContent(),/涨价 \+¥15\.00/);
 assert.match(await changingDetail.locator('.event-point').nth(0).textContent(),/采样有缺口/);
 assert.match(await changingDetail.locator('.event-point').nth(1).textContent(),/降价 −¥20\.00/);
 assert.match(await changingDetail.locator('.event-point').nth(2).textContent(),/涨价 \+¥1\.00/);
 await openItemFilters();
 await page.locator('#item-filter').selectOption('down');
 assert.equal(await (await itemDetail(itemRows().first())).locator('.event-point').count(),3);
 assert.equal(await page.locator('.price-change:visible').count(),1);
 await page.locator('#item-filter').selectOption('up');
 assert.equal(await page.locator('.price-change:visible').count(),1);
 await page.locator('#item-filter').selectOption('all');
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),360);
 await page.locator('[data-change-hours="24"]').click();
 assert.equal(await page.locator('[data-change-hours="24"]').getAttribute('aria-pressed'),'true');
 assert.equal(await itemRows().count(),1);
 await page.locator('[data-change-hours="48"]').click();
 assert.equal(await page.locator('[data-change-hours="48"]').getAttribute('aria-pressed'),'true');
 assert.equal(await itemRows().count(),1);
 await (await itemDetail(itemRows().first())).locator('.history-button').click();
 assert.equal(await page.locator('#trend-range').inputValue(),'48');
 const before24Trend=requests.length;
 await page.locator('[data-change-hours="24"]').click();
 await page.waitForFunction(()=>document.querySelector('#trend-range').value==='24'&&!document.querySelector('#trend-summary').textContent.includes('正在读取'));
 assert.ok(requests.slice(before24Trend).some(endpoint=>endpoint.includes('/trend?')&&new URL(endpoint,'http://127.0.0.1').searchParams.get('hours')==='24'));
 await page.locator('#trend-range').selectOption('168');
 await page.locator('#trend-form button').click();
 await page.waitForFunction(()=>!document.querySelector('#trend-summary').textContent.includes('正在读取'));
 const beforeManualWindowSwitch=requests.length;
 await page.locator('[data-change-hours="48"]').click();
 assert.equal(await page.locator('#trend-range').inputValue(),'168');
 assert.equal(requests.slice(beforeManualWindowSwitch).some(endpoint=>endpoint.includes('/trend?')),false);
 await page.locator('#close-history').click();
 pass('24/48小时入口切换净变化，趋势随联动，用户改选七天后范围保持');
 const {job}=await api('scan','POST',{platform:'jd'});await api('jobs/claim','POST',{worker_id:'risk-fixture',protocol:3,platforms:['jd','taobao']});await api('safety/jd/signal','POST',{job_id:job.id,event_id:'risk',status:'verification_required'});
 await page.locator('[data-tab=runs]').click();await page.locator('#refresh').click();await page.getByRole('button',{name:'已人工处理，恢复此平台'}).waitFor();assert.match(await page.locator('#safety-panel').textContent(),/已保护性暂停/);assert.match(await page.locator('#active-issues').textContent(),/网站要求人工验证/);pass('持久安全暂停及验证操作指引置于首屏');
 await page.getByRole('button',{name:'已人工处理，恢复此平台'}).click();await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('暂停已解除'));const guard=(await api('safety')).jd;assert.equal(guard.manual_hold,false);assert.equal(guard.can_scan,false);pass('人工恢复不跳过冷却');
 let release;delayState=new Promise(r=>release=r);await page.locator('[data-tab=runs]').click();await page.locator('#refresh').click();await page.locator('[data-tab=settings]').click();await page.locator('#disconnect').click();release();await page.waitForTimeout(200);assert.equal(await page.locator('#workspace').isVisible(),false);assert.equal(await page.locator('#items tr').count(),0);pass('断开后迟到的HTTP结果不会恢复会话');
 assert.deepEqual(pageErrors,[]);console.log(`PASS: ${completed.length} isolated DOM + bridged HTTP scenarios; no uncaught page errors.`);
}finally{if(browser)await browser.close();if(service.exitCode===null){const done=once(service,'exit');service.kill('SIGTERM');await done;}}
