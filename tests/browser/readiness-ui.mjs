// Production UI + real HTTP/SQLite, rendered in an isolated Chromium page.
// No shopping websites, real users, payment operations or live Agent requests.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {readFileSync,mkdirSync} from 'node:fs';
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
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4
from cartwatch.config import Config
from cartwatch.store import Store
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer
with tempfile.TemporaryDirectory(prefix='cw-ui-040-') as directory:
 cfg=Config(directory);cfg.update({'scan_interval_minutes':60,'reports':{'enabled':False},'agent':{'notify_macos':False},'notifications':{'notify_macos':False}},local=True)
 store=Store(Path(directory)/'cartwatch.sqlite3')
 now=datetime.now(timezone.utc)-timedelta(seconds=15)
 products=[('jd','机械键盘 · 无线三模','浅灰 / 87键',49900,39900),('jd','无线降噪耳机','银色 / 标准版',129900,109900),('jd','便携固态硬盘','深空灰 / 1TB',59900,52900),('jd','桌面扩展坞','九合一 / 100W',27900,25900),('taobao','手冲咖啡器具套装','玻璃壶 / 原木色',25900,22900),('taobao','纯棉四件套','米白 / 1.8米床',49900,45900),('taobao','桌面收纳托盘','橡木色 / 大号',12900,11900),('taobao','便携保温杯','雾蓝 / 500mL',15900,13900)]
 for hour in range(25):
  when=now-timedelta(hours=24-hour)
  for plat in ['jd','taobao']:
   rows=[]
   for i,(p,title,spec,old,new) in enumerate(products):
    if p!=plat or (i==7 and hour>21):continue
    price=old if hour<8 else round(old-(old-new)*min(1,(hour-8)/12))
    ident=str(100001+i)
    rows.append({'product_id':ident,'sku_id':ident,'title':'演示 · '+title,'spec_text':spec,'shop':'合成测试店铺','url':('https://item.jd.com/'+ident+'.html') if p=='jd' else ('https://item.taobao.com/item.htm?id='+ident),'quantity':1,'price_fen':price,'price_text':'¥'+str(price/100),'price_kind':'cart_display','promotion_text':'','region_key':'demo-region','confidence':'high'})
    if p=='taobao': rows[-1]['cart_position']={4:3,5:1,6:2,7:4}[i]
   data={'schema_version':1,'run_id':str(uuid4()),'platform':plat,'account_key':'demo-account','captured_at':when.isoformat(),'source_url':'https://cart.jd.com/cart_index' if plat=='jd' else 'https://cart.taobao.com/cart.htm','status':'ok','coverage':'complete','expected_count':len(rows),'errors':[],'items':rows}
   with patch('cartwatch.store._utcnow',return_value=when):store.ingest(data)
 items=store.list_items(60)
 for i in items:
  if i['product_id'] in ['100001','100005']:store.update_item(i['id'],{'target_fen':i['price_fen']+1000})
 store.heartbeat('demo',{'protocol':3,'approved_platforms':['taobao']})
 scheduler=Scheduler(store,cfg);scheduler.maintenance.run();scheduler.runtime.reconcile(scheduler.health()['issues'])
 server=LocalServer(cfg,store,scheduler,port=0)
 def stop(*args):raise KeyboardInterrupt
 signal.signal(signal.SIGTERM,stop)
 print(json.dumps({'port':server.server_address[1],'token':cfg.get()['token']}),flush=True)
 try:
  # Exercise the unsupported-platform UI without sending a system notification.
  with patch('cartwatch.runtime.sys', SimpleNamespace(platform='linux')):
   server.serve_forever(poll_interval=.05)
 except KeyboardInterrupt:pass
 finally:scheduler.stop();server.server_close()
`;
const service=spawn(process.env.CARTWATCH_PYTHON||'python3',['-u','-c',fixture],{cwd:root,stdio:['ignore','pipe','pipe']});
let browser,stderr='';service.stderr.on('data',b=>stderr+=b);
const passed=[];const pass=t=>{passed.push(t);console.log('PASS: '+t);};
try{
 const ready=await new Promise((resolve,reject)=>{let data='';const timer=setTimeout(()=>reject(new Error(stderr||'Fixture timeout')),15000);service.stdout.on('data',b=>{data+=b;if(data.includes('\n')){clearTimeout(timer);resolve(JSON.parse(data.split('\n')[0]));}});service.once('exit',()=>reject(new Error(stderr||'Fixture exited')));});
 const base='http://127.0.0.1:'+ready.port;
 async function api(endpoint,method='GET',body){const r=await fetch(base+'/api/v1/'+endpoint,{method,headers:{Authorization:'Bearer '+ready.token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});const data=await r.json();assert(r.ok,JSON.stringify(data));return data;}
 const itemRows=()=>page.locator('#items > tr.item-row');
 const findItem=name=>itemRows().filter({hasText:name});
 async function itemDetail(row){
  const detail=row.locator('xpath=following-sibling::tr[1]');
  const toggle=row.locator('.record-toggle');
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
  await detail.waitFor({state:'visible'});
  assert.equal(await detail.evaluate(node=>node.matches('.item-detail')),true);
  return detail;
 }
 async function openFilters(){
  const filters=page.locator('details#item-filters');
  if(!(await filters.evaluate(node=>node.open)))await filters.locator('summary').click();
 }
 browser=await playwright.chromium.launch({headless:true,executablePath:process.env.CARTWATCH_CHROMIUM||playwright.chromium.executablePath()});
 const page=await browser.newPage({viewport:{width:1440,height:1080},deviceScaleFactor:1});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 let offline=false,rejectSettings=false,problemCount=0;
 await page.exposeFunction('__http',async(endpoint,options)=>{
  if(offline)throw new Error('Synthetic local service offline');
  if(rejectSettings&&options.method==='PATCH'&&endpoint.endsWith('/config'))return {status:400,text:JSON.stringify({error:'模拟配置写入失败'})};
  const r=await fetch(base+endpoint,{method:options.method,headers:options.headers,body:options.body});
  if(problemCount&&r.ok&&endpoint.endsWith('/state')){
   const data=await r.json();data.problem_log=Array.from({length:problemCount},(_,index)=>({job_id:'fixture-problem-'+(index+1),platform:index%2?'taobao':'jd',
    reason:'scheduled',outcome:'partial',at:'2026-11-01T08:00:00Z',verified:29,
    samples:[{phase:'waiting_more',elapsed_ms:18000,visibility:'visible',scroller:'list',position:'bottom',rows:30,expected:217,verified:29,unavailable:1,loading:true}]}));
   return {status:r.status,text:JSON.stringify(data)};
  }
  return {status:r.status,text:await r.text()};
 });
 const html=readFileSync(path.join(root,'dashboard/index.html'),'utf8').replace(/<script[^>]*src="[^"]+"[^>]*><\/script>/g,'').replace(/<link[^>]*stylesheet[^>]*>/g,'');
 await page.route(base+'/fixture-preview',route=>route.fulfill({contentType:'text/html',body:html}));
 await page.goto(base+'/fixture-preview');await page.addStyleTag({path:path.join(root,'dashboard/style.css')});
 const binding=`const location={origin:${JSON.stringify(base)},hash:${JSON.stringify('#token='+ready.token)},pathname:'/'};const history={replaceState(){location.hash='';}};const storage=new Map();const sessionStorage={getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};const fetch=async(endpoint,options)=>{const r=await window.__http(endpoint,options);return new Response(r.text,{status:r.status,headers:{'Content-Type':'application/json'}});};`;
 await page.addScriptTag({content:'(()=>{'+binding+readFileSync(path.join(root,'dashboard/app.js'),'utf8')+'})();'});
 await page.locator('#workspace').waitFor({state:'visible'});
 assert.equal(await page.locator('[data-view=timeline]').getAttribute('aria-pressed'),'true');
 await page.locator('[data-view=review]').click();
 assert.equal(await page.locator('[data-view=review]').getAttribute('aria-pressed'),'true');
 await page.locator('#buying-desk').waitFor({state:'visible'});
 await page.locator('[data-view=all]').click();
 assert.equal(await page.locator('[data-view=all]').getAttribute('aria-pressed'),'true');
 assert.equal(await page.locator('.sidebar').count(),0);assert.equal(await page.locator('#overview-chart, #overview-item, #history-dialog').count(),0);
 assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase()),'#5147cc');
 const nav=await page.locator('header.app-nav').boundingBox();assert.equal(Math.round(nav.x),0);assert.equal(Math.round(nav.width),1440);
 assert.equal(await page.locator('#count').textContent(),'8');assert.equal(await page.locator('#watched').textContent(),'0');assert.equal(await page.locator('#stale').textContent(),'1');assert.equal(await page.locator('#missing').textContent(),'0');assert.match(await page.locator('#freshness-label').textContent(),/95/);pass('靛蓝主题、通栏导航与商品页共享95分钟更新阈值');
 assert.equal(await page.locator('#count').evaluate(node=>node.closest('[data-view=all]')!==null),true);assert.equal(await page.locator('#watched').evaluate(node=>node.closest('[data-view=focus]')!==null),true);
 const keyboardRow=findItem('机械键盘');
 const keyboardDetail=await itemDetail(keyboardRow);
 await keyboardDetail.locator('.history-button').click();await page.locator('#history-panel').waitFor({state:'visible'});await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('−¥100.00'));
 assert.equal(await page.locator('#items > tr.trend-row').count(),1);assert.equal(await page.locator('#items > tr.trend-row #history-panel').count(),1);assert.equal(await page.locator('#history-panel').evaluate(panel=>panel.closest('dialog')),null);
 const placement=await page.locator('#items > tr.trend-row').evaluate(row=>{const box=node=>{const r=node.getBoundingClientRect();return {top:r.top,bottom:r.bottom};};return {previous:box(row.previousElementSibling),trend:box(row),next:box(row.nextElementSibling)};});
 assert.ok(placement.previous.bottom<=placement.trend.top+1&&placement.trend.bottom<=placement.next.top+1,JSON.stringify(placement));
 assert.ok(await page.locator('#chart circle').count()>1);assert.equal(await page.locator('#history-panel details').filter({hasText:'分段价格明细'}).locator('#trend-table').isVisible(),false);
 const lastPoint=page.locator('#chart circle').last();
 await lastPoint.scrollIntoViewIfNeeded();
 const lastPointBox=await lastPoint.boundingBox(),chartTip=page.locator('#chart .chart-tip');
 await page.mouse.move(lastPointBox.x+lastPointBox.width/2,lastPointBox.y+lastPointBox.height/2-9);
 assert.equal(await chartTip.isVisible(),true);
 assert.match(await chartTip.textContent(),/¥399\.00/);
 assert.match(await chartTip.locator('time').textContent(),/\d{2}\/\d{2} \d{2}:\d{2}/);
 const tipFits=await chartTip.evaluate(node=>node.getBoundingClientRect().right<=node.parentElement.getBoundingClientRect().right);
 assert.equal(tipFits,true);
 await page.mouse.move(0,0);
 assert.equal(await chartTip.isVisible(),false);
 await page.locator('#chart svg').focus();
 assert.equal(await chartTip.isVisible(),true);
 const newestSampleTime=await chartTip.locator('time').textContent();
 await page.keyboard.press('ArrowLeft');
 assert.notEqual(await chartTip.locator('time').textContent(),newestSampleTime);
 const previousSampleTime=await chartTip.locator('time').textContent();
 const beforeResize=await page.locator('#chart svg').elementHandle();
 await page.setViewportSize({width:390,height:844});
 await page.waitForFunction(node=>!node.isConnected,beforeResize);
 assert.equal(await page.locator('#chart svg').evaluate(node=>node===document.activeElement),true);
 assert.equal(await chartTip.locator('time').textContent(),previousSampleTime);
 assert.equal(await chartTip.evaluate(node=>node.getBoundingClientRect().right<=node.parentElement.getBoundingClientRect().right),true);
 await beforeResize.dispose();
 await page.keyboard.press('Escape');
 assert.equal(await chartTip.isVisible(),false);
 await page.setViewportSize({width:1440,height:1080});
 pass('历史走势提示价格和时间，键盘选点在窄屏重绘后保留且提示不溢出');
 const range=page.locator('#trend-range'),bucket=page.locator('#trend-bucket');
 await range.selectOption('1');assert.equal(await bucket.inputValue(),'15');await page.locator('#trend-form button').click();await page.waitForFunction(()=>!document.querySelector('#trend-summary').textContent.includes('正在读取'));
 assert.match(await page.locator('#trend-summary').textContent(),/有效采样/);await range.selectOption('24');assert.equal(await bucket.inputValue(),'60');await page.locator('#trend-form button').click();await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('−¥100.00'));
 const headphoneRow=findItem('无线降噪耳机');await (await itemDetail(headphoneRow)).locator('.history-button').click();await page.waitForFunction(()=>document.querySelector('#history-panel').textContent.includes('无线降噪耳机'));
 assert.equal(await page.locator('#items > tr.trend-row').count(),1);assert.equal(await page.locator('#items > tr.trend-row').evaluate(row=>row.previousElementSibling.matches('tr.item-detail')&&row.previousElementSibling.previousElementSibling.textContent.includes('无线降噪耳机')),true);
 await page.locator('#close-history').click();await page.locator('#items > tr.trend-row').waitFor({state:'detached'});pass('趋势行展开、切换商品、收起和区间更新正常');
 await openFilters();
 await page.locator('#item-filter').selectOption('stale');assert.equal(await itemRows().count(),1);assert.match(await page.locator('#items').textContent(),/保温杯/);pass('按更新延迟筛选商品');
 await page.locator('#item-filter').selectOption('target');assert.equal(await itemRows().count(),2);pass('目标达标筛选只纳入近期同条件数据');
 await page.locator('#item-filter').selectOption('all');await page.locator('[data-platform=taobao]').click();
 assert.equal(await page.locator('#item-sort').inputValue(),'cart');
 assert.deepEqual(await itemRows().locator('.product-title').allTextContents(),['演示 · 纯棉四件套','演示 · 桌面收纳托盘','演示 · 手冲咖啡器具套装','演示 · 便携保温杯']);
 await page.locator('[data-platform=all]').click();pass('默认按购物车行号显示淘宝商品，较旧购物车记录列在后面');
 await openFilters();
 await page.locator('#item-filter').selectOption('all');await page.locator('#item-sort').selectOption('low');assert.match(await itemRows().first().textContent(),/收纳托盘/);pass('商品排序和清单数量正确');
 await page.locator('#item-sort').selectOption('recent');
 const screenshotDir=process.env.CARTWATCH_SCREENSHOT_DIR;if(screenshotDir)mkdirSync(screenshotDir,{recursive:true});
 async function shot(name){if(screenshotDir){await page.locator('#toast').waitFor({state:'hidden'});await page.evaluate(()=>{const host=document.querySelector('.page-actions');if(host&&!document.getElementById('synthetic-preview-label')){const badge=document.createElement('span');badge.id='synthetic-preview-label';badge.textContent='合成数据';badge.setAttribute('aria-label','合成数据，本地浏览器验收');host.append(badge);}});await page.screenshot({path:path.join(screenshotDir,name+'.png'),fullPage:true});}}
 await shot('products-desktop');
 await page.locator('[data-tab=runs]').click();assert.equal(await page.locator('.health-card').count(),4);assert.equal(await page.locator('#health-checks').isVisible(),false);
 assert.equal(await page.locator('#platform-cards .platform-card').count(),2);
 assert.match(await page.locator('.platform-card.jd').textContent(),/等待插件启用/);
 const setupStates=[['login','需要确认登录','去确认登录'],['check','需要验收采集规则','去检查采集规则'],
   ['review','需要核对采集样本','去核对采集样本']];
 const extensionId='a'.repeat(32);
 for(const [setup,label,action] of setupStates){
  await api('jobs/claim','POST',{worker_id:'demo',protocol:3,platforms:['taobao'],platform_setup:{jd:setup},extension_id:extensionId});
  await page.locator('#refresh').click();
  const jd=page.locator('.platform-card.jd');
  await jd.getByText(label,{exact:true}).waitFor();
  assert.equal(await jd.getByRole('link',{name:action}).getAttribute('href'),'chrome-extension://'+extensionId+'/options.html#jd');
 }
 pass('京东状态卡说明缺登录确认、采集检查或样本核对，并链接到对应平台');
 assert.match(await page.locator('.platform-card.taobao').textContent(),/1 条监控记录超过 95 分钟未取得新价格/);
 assert.equal(await page.locator('#issue-count').isVisible(),false);
 assert.equal(await page.locator('#active-issues').isVisible(),false);
 const oldItem=(await api('items')).items.find(item=>item.product_id==='100008');
 await api('items/'+oldItem.id,'PATCH',{priority:true});
 await page.locator('#refresh').click();
 await page.getByText('淘宝重点关注商品长期未更新',{exact:true}).waitFor();
 assert.equal(await page.locator('#issue-count').textContent(),'1');
 assert.match(await page.locator('#problem-log').textContent(),/暂无采集问题/);assert.equal(await page.locator('#runs-next').isDisabled(),true);
 await page.locator('[data-run-view=incident-list]').click();assert.equal(await page.locator('#problem-log').isVisible(),false);
 pass('待启用和普通旧价只在平台卡片显示，重点关注旧价计入告警，运行记录仍可查看');
 problemCount=19;await page.locator('[data-run-view=problem-log]').click();await page.locator('#refresh').click();
 await page.getByRole('button',{name:'采集问题 19'}).waitFor();assert.equal(await page.locator('#problem-log article').count(),8);
 await page.locator('#problem-log summary').first().press('Enter');
 assert.equal(await page.locator('#problem-log details[open]').count(),1);
 problemCount=20;await page.locator('#refresh').evaluate(button=>button.click());await page.getByRole('button',{name:'采集问题 20'}).waitFor();
 assert.equal(await page.locator('#problem-log details[open] summary').evaluate(node=>node===document.activeElement),true);
 await shot('operations-desktop');
 await page.locator('#runs-next').press('Enter');assert.match(await page.locator('#runs-page-label').textContent(),/9–16 \/ 20/);
 await page.locator('#runs-next').click();assert.equal(await page.locator('#problem-log article').count(),4);
 assert.equal(await page.locator('#runs-next').isDisabled(),true);
 await page.locator('[data-run-view=jobs]').click();assert.equal(await page.locator('#jobs').isVisible(),true);
 await page.locator('[data-run-view=problem-log]').click();assert.match(await page.locator('#runs-page-label').textContent(),/17–20 \/ 20/);
 await page.setViewportSize({width:390,height:844});await shot('operations-mobile');await page.setViewportSize({width:1440,height:1080});
 pass('运行记录每页八条，支持键盘翻页和分类，刷新保留已展开的诊断与焦点');
 await page.locator('[data-tab=settings]').click();assert.match(await page.locator('#backup-status').textContent(),/完整性已校验/);assert.ok(await page.locator('.backup-entry').count()>0);pass('备份路径、记录数与已校验状态可查看');
 await page.locator('#test-notification').click();await page.waitForFunction(()=>document.querySelector('#notification-result').textContent.includes('非 macOS'));pass('非macOS通知测试明确不支持，不显示成功送达');
 await page.locator('#backup-keep').fill('3');await page.locator('#report-keep-days').fill('14');await page.locator('#maintenance-form button[type=submit]').click();await page.waitForFunction(()=>document.querySelector('#toast').textContent==='维护与通知设置已保存');const cfg=await api('config');assert.equal(cfg.maintenance.backup_keep,3);assert.equal(cfg.scan_interval_minutes,60);pass('维护设置可保存且不改动原采集计划');
 rejectSettings=true;await page.locator('#backup-keep').fill('2');await page.locator('#maintenance-form button[type=submit]').click();await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('模拟配置写入失败'));assert.equal((await api('config')).maintenance.backup_keep,3);rejectSettings=false;pass('维护配置保存失败不伪报成功');
 await page.locator('[data-tab=products]').click();await page.locator('[data-tab=settings]').click();assert.equal(await page.locator('#backup-keep').inputValue(),'3');
 await page.locator('#create-backup').click();await page.waitForFunction(()=>document.querySelectorAll('.backup-entry').length>=2);pass('立即备份按钮真实生成校验归档');await shot('settings-desktop');
 for(const width of [390,360]){
  await page.setViewportSize({width,height:844});
  for(const tab of ['products','runs','settings','reports']){
   await page.locator(`[data-tab=${tab}]`).click();
   const overflow=await page.evaluate(()=>{
    const nav=document.querySelector('header.app-nav'),buttons=[...nav.querySelectorAll('[data-tab]')].map(node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width};});
    if(document.documentElement.scrollWidth<=innerWidth&&Math.abs(nav.getBoundingClientRect().width-innerWidth)<1&&buttons.every(button=>button.width>0&&button.left>=0&&button.right<=innerWidth))return [];
    const outside=[...document.querySelectorAll('main *')].filter(node=>node.getBoundingClientRect().right>innerWidth)
      .slice(0,8).map(node=>node.id||node.className||node.tagName);
    return ['scrollWidth '+document.documentElement.scrollWidth,'nav '+JSON.stringify(buttons),...outside];
   });
   assert.deepEqual(overflow,[],`${tab} at ${width}`);
  }
 }pass('四个栏目在390px和360px均无整页横向溢出');
 await page.setViewportSize({width:390,height:844});await page.locator('[data-tab=products]').click();await shot('products-mobile');
 await page.setViewportSize({width:1440,height:1080});await (await itemDetail(itemRows().first())).locator('.history-button').click();await page.locator('#history-panel').waitFor({state:'visible'});await page.waitForFunction(()=>!document.querySelector('#trend-summary').textContent.includes('正在'));await shot('inline-trend');await page.locator('#close-history').click();
 offline=true;await page.locator('[data-tab=runs]').click();await page.locator('#refresh').click();await page.waitForFunction(()=>document.querySelector('#collection-health').textContent.includes('缓存'));assert.match(await page.locator('#connection').textContent(),/未连接/);pass('服务断线后明确标记缓存，避免误认仍在监控');offline=false;
 await page.locator('#refresh').click();await page.waitForFunction(()=>document.querySelector('#connection').textContent==='本地服务已连接');pass('服务恢复后重新加载真实状态');
 assert.deepEqual(errors,[]);console.log(`PASS: ${passed.length} readiness UI scenarios, production assets and real local HTTP/SQLite; browser navigation and MV3 not covered.`);
}finally{if(browser)await browser.close();if(service.exitCode===null){const done=once(service,'exit');service.kill('SIGTERM');await done;}}
