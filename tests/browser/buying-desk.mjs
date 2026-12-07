// Test task: exercise the new review desk against isolated HTTP/SQLite services.
// Scope: default review view, ready/observe/verify classifications, 24/48-hour
// same-condition ruler data, selection and keyboard controls, star/target saves,
// 7-day-to-1-year history, empty and long-title states, legacy changes/report
// flow, and 360-390/1440px overflow. Run with the project's Python 3.12.15,
// Node 24, local Playwright and CARTWATCH_CHROMIUM pointing at the approved
// Chrome executable. Pass: all assertions below succeed, no page errors or
// non-local requests occur, and the two screenshots are written under temp/.
// No production service, shopping site, browser profile or Agent is contacted.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync, mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {once} from 'node:events';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require('playwright');}
catch {playwright=require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||'', 'playwright'));}
const projectRoot=fileURLToPath(new URL('../../',import.meta.url));
const root=path.resolve(process.env.CARTWATCH_SERVICE_ROOT||projectRoot);
const screenshotDir=path.resolve(process.env.CARTWATCH_QA_SCREENSHOT_DIR||path.join(projectRoot,'temp/buying-desk'));
mkdirSync(screenshotDir,{recursive:true});
const executablePath=process.env.CARTWATCH_CHROMIUM||playwright.chromium.executablePath();
assert.ok(existsSync(executablePath),'CARTWATCH_CHROMIUM must point to the approved local Chrome executable.');

const fixture=String.raw`
import json,signal,tempfile,threading
from datetime import datetime,timedelta,timezone
from pathlib import Path
from cartwatch.config import Config
from cartwatch.store import Store
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer

temps=[];services=[];stop=threading.Event();counter=0
def make_service(empty=False):
    global counter
    directory=tempfile.TemporaryDirectory(prefix='cartwatch-buying-desk-')
    temps.append(directory)
    data_dir=Path(directory.name)
    cfg=Config(data_dir)
    cfg.update({'scan_enabled':False,'scan_interval_minutes':60,
                'reports':{'enabled':False,'since_hours':24},
                'agent':{'enabled':False,'notify_macos':False},
                'notifications':{'enabled':False,'notify_macos':False}},local=True)
    store=Store(data_dir/'cartwatch.sqlite3',collection_limits={'min_gap_seconds':0,'global_gap_seconds':0,'daily_limit':10000})
    if not empty:
        def add(account,product_id,title,price,age_minutes,*,quantity=1,spec='黑色 / 标准版'):
            global counter
            counter+=1
            captured=(datetime.now(timezone.utc)-timedelta(minutes=age_minutes)).isoformat()
            item={'product_id':product_id,'sku_id':product_id,'title':title,'spec_text':spec,
                  'shop':'合成演示商店','url':'https://item.jd.com/'+product_id+'.html',
                  'quantity':quantity,'price_fen':price,'price_kind':'cart_display',
                  'price_text':'¥'+format(price/100,'.2f'),'promotion_text':'','region_key':'desk-fixture',
                  'confidence':'high','cart_position':counter}
            result=store.ingest({'schema_version':1,'run_id':'desk-sample-'+str(counter),'platform':'jd',
                'account_key':account,'captured_at':captured,'source_url':'https://cart.jd.com/cart_index',
                'status':'ok','coverage':'complete','expected_count':1,'errors':[],'items':[item]})
            assert result['accepted']==1, result
            return next(item['id'] for item in store.list_items(60)
                        if item['title']==title and item['account_key']==account)
        def series(account,product_id,title,samples,spec='黑色 / 标准版'):
            item_id=None
            for age,price in samples:
                item_id=add(account,product_id,title,price,age,spec=spec)
            return item_id

        reached=series('desk-target','91001','达到目标价的耳机',[(360,12000),(120,10500),(1,10000)])
        store.update_item(reached,{'target_fen':10000})
        dropped=series('desk-drop','91002','区间净降咖啡壶',[(360,25000),(120,21000),(1,20000)])
        rebound=series('desk-rebound','91003','降后回涨机械键盘',[(360,30000),(120,20000),(1,24000)])
        range_shift=series('desk-range-shift','91009','范围切换语义耳机',[(2800,10000),(1400,20000),(1,15000)])
        flat=series('desk-flat','91004','平价保温杯',[(360,10000),(120,10000),(1,10000)])
        stale_id=series('desk-stale','91005','陈旧样本风扇',[(130,7000)])
        missing_id=series('desk-missing','91006','本轮缺价收纳箱',[(60,18000)])
        counter+=1
        empty_snapshot={'schema_version':1,'run_id':'desk-empty-latest-'+str(counter),'platform':'jd',
            'account_key':'desk-missing','captured_at':datetime.now(timezone.utc).isoformat(),
            'source_url':'https://cart.jd.com/cart_index','status':'ok','coverage':'complete',
            'expected_count':0,'errors':[],'items':[]}
        assert store.ingest(empty_snapshot)['accepted']==0

        mismatch=series('desk-context','91007','购买数量改变的吸尘器',[(120,19000)])
        store.update_item(mismatch,{'target_fen':18000})
        mismatch_latest=add('desk-context','91007','购买数量改变的吸尘器',17000,1,quantity=2)
        assert mismatch_latest==mismatch

        long_title='长标题测试 · '+('轻量便携智能降噪头戴式蓝牙耳机与多设备连接套装 / ' * 5).strip()
        trend_id=None
        ages=list(range(364*24*60, 0, -7*24*60))+[1]
        for index,age in enumerate(ages):
            trend_id=add('desk-long','91008',long_title,30000-index*170,age,spec='曜石灰 / 专业套装')

        scheduler=Scheduler(store,cfg)
        server=LocalServer(cfg,store,scheduler,port=0)
        services.append((server,scheduler))
        return {'port':server.server_address[1],'token':cfg.get()['token'],
                'ids':{'reached':reached,'dropped':dropped,'rebound':rebound,'flat':flat,
                       'range_shift':range_shift,'stale':stale_id,'missing':missing_id,'mismatch':mismatch,'long':trend_id}}
    scheduler=Scheduler(store,cfg)
    server=LocalServer(cfg,store,scheduler,port=0)
    services.append((server,scheduler))
    return {'port':server.server_address[1],'token':cfg.get()['token']}

seeded=make_service()
blank=make_service(empty=True)
threads=[threading.Thread(target=server.serve_forever,kwargs={'poll_interval':.05},daemon=True)
         for server,_ in services]
for thread in threads:thread.start()
def terminate(signum,frame):stop.set()
signal.signal(signal.SIGTERM,terminate)
print(json.dumps({'seeded':seeded,'blank':blank}),flush=True)
stop.wait()
for server,scheduler in services:
    server.shutdown();scheduler.stop();server.server_close()
for directory in temps:directory.cleanup()
`;
const pythonCommand=process.env.CARTWATCH_PYTHON||'mise';
const pythonArgs=process.env.CARTWATCH_PYTHON?['-u','-c',fixture]:['exec','python@3.12.15','--','python','-u','-c',fixture];
const service=spawn(pythonCommand,pythonArgs,{cwd:root,stdio:['ignore','pipe','pipe']});
let stderr='',browser;
service.stderr.on('data',chunk=>stderr+=chunk);
const completed=[];
const pass=label=>{completed.push(label);console.log('PASS: '+label);};
try {
  const ready=await new Promise((resolve,reject)=>{
    let output='';
    const timer=setTimeout(()=>reject(new Error(stderr||'Isolated fixture startup timed out')),20000);
    service.stdout.on('data',chunk=>{
      output+=chunk;
      if(output.includes('\n')){clearTimeout(timer);try{resolve(JSON.parse(output.split('\n')[0]));}catch(error){reject(error);}}
    });
    service.once('error',reject);
    service.once('exit',code=>{clearTimeout(timer);reject(new Error(`Fixture service exited (${code}): ${stderr}`));});
  });
  const base='http://127.0.0.1:'+ready.seeded.port;
  const blankBase='http://127.0.0.1:'+ready.blank.port;
  async function api(endpoint,method='GET',body){
    const response=await fetch(base+'/api/v1/'+endpoint,{method,
      headers:{Authorization:'Bearer '+ready.seeded.token,...(body===undefined?{}:{'Content-Type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body)});
    const data=await response.json();assert.ok(response.ok,`${method} ${endpoint}: ${JSON.stringify(data)}`);return data;
  }
  const seeded=(await api('items')).items;
  const itemFor=title=>seeded.find(item=>item.title===title);
  for(const [key,title,expectedLow,expectedHigh,expectedCount] of [
    ['reached','达到目标价的耳机',10000,12000,3],
    ['dropped','区间净降咖啡壶',20000,25000,3],
    ['rebound','降后回涨机械键盘',20000,30000,3],
    ['flat','平价保温杯',10000,10000,3],
  ]){
    const item=itemFor(title);assert.ok(item,`missing fixture ${key}`);
    for(const hours of ['24','48']){
      const window=item.price_windows[hours];
      assert.equal(window.low_fen,expectedLow,`${key} ${hours}h low`);
      assert.equal(window.high_fen,expectedHigh,`${key} ${hours}h high`);
      assert.equal(window.sample_count,expectedCount,`${key} ${hours}h sample count`);
    }
  }
  assert.equal(itemFor('达到目标价的耳机').price_fen,itemFor('达到目标价的耳机').target_fen);
  assert.equal(itemFor('购买数量改变的吸尘器').quantity,2);
  assert.equal(itemFor('购买数量改变的吸尘器').target_context_matches,false);
  assert.equal(itemFor('范围切换语义耳机').price_windows['24'].change_fen,-5000);
  assert.equal(itemFor('范围切换语义耳机').price_windows['48'].change_fen,5000);
  assert.equal(itemFor('本轮缺价收纳箱').seen_in_latest_scan,false);
  assert.equal(itemFor('陈旧样本风扇').stale,true);
  assert.equal((await api(`items/${ready.seeded.ids.long}/trend?hours=8760&bucket_minutes=10080`)).sample_count,53);
  pass('合成样本确认 24/48 小时同条件低价、高价、样本数及各核价边界');

  browser=await playwright.chromium.launch({headless:true,executablePath,
    args:['--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync','--disable-default-apps','--metrics-recording-only']});
  const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1,locale:'zh-CN',timezoneId:'Asia/Shanghai'});
  const page=await context.newPage();
  page.setDefaultTimeout(12000);page.setDefaultNavigationTimeout(15000);
  const pageErrors=[],externalRequests=[],trendRequests=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  page.on('request',request=>{
    if(!request.url().startsWith(base)&&!request.url().startsWith(blankBase)&&!request.url().startsWith('data:'))externalRequests.push(request.url());
    if(request.url().includes('/trend?'))trendRequests.push(new URL(request.url()).searchParams.get('hours'));
  });
  await page.goto(base+'/#token='+encodeURIComponent(ready.seeded.token),{waitUntil:'domcontentloaded'});
  await page.locator('#workspace').waitFor({state:'visible'});
  const timeline=page.locator('[data-view="timeline"]');
  if(await timeline.count()){
    assert.equal(await timeline.getAttribute('aria-pressed'),'true','timeline should be the default view');
    await page.locator('#price-timeline').waitFor({state:'visible'});
    await page.locator('[data-view="review"]').click();
  }
  const review=page.locator('[data-view="review"]');
  assert.equal(await review.getAttribute('aria-pressed'),'true');
  await page.locator('#buying-desk').waitFor({state:'visible'});
  assert.equal(await page.locator('#items').evaluate(node=>getComputedStyle(node.closest('.table-wrap')).display==='none'),true);
  assert.equal(await page.locator('#desk-card').getAttribute('data-item-id'),ready.seeded.ids.reached);
  assert.match(await page.locator('#desk-card .desk-reason').textContent(),/已达目标价/);
  const targetWindow=itemFor('达到目标价的耳机').price_windows['24'];
  const targetRuler=page.locator('#desk-card .price-ruler');
  assert.match(await targetRuler.locator('.ruler-head small').textContent(),/24 小时 · 3 次采样/);
  assert.match(await targetRuler.locator('.ruler-ends').textContent(),/低 ¥100\.00/);
  assert.match(await targetRuler.locator('.ruler-ends').textContent(),/高 ¥120\.00/);
  assert.equal(targetWindow.low_fen,10000);
  pass('默认核价单按已达目标价优先显示，价格尺使用真实 24 小时采样');

  const card=page.locator('#desk-card');
  assert.equal(await page.locator('.desk-prev').isDisabled(),true);
  assert.equal(await page.locator('#desk-position').getAttribute('aria-live'),'polite');
  const secondReadyId=await page.locator('.desk-pick').nth(1).getAttribute('data-item-id');
  await page.locator('.desk-next').focus();
  await page.locator('.desk-next').press('Enter');
  assert.equal(await card.getAttribute('data-item-id'),secondReadyId);
  await page.locator('.desk-prev').focus();await page.locator('.desk-prev').press('Enter');
  assert.equal(await card.getAttribute('data-item-id'),ready.seeded.ids.reached);
  const dropPick=page.locator(`.desk-pick[data-item-id="${ready.seeded.ids.dropped}"]`);
  await dropPick.focus();await dropPick.press('Enter');
  assert.equal(await card.getAttribute('data-item-id'),ready.seeded.ids.dropped);
  assert.match(await card.locator('.desk-reason').textContent(),/区间净降/);
  const dropRuler=card.locator('.price-ruler');
  assert.match(await dropRuler.locator('.ruler-head small').textContent(),/3 次采样/);
  assert.match(await dropRuler.locator('.ruler-ends').textContent(),/低 ¥200\.00/);
  assert.match(await dropRuler.locator('.ruler-ends').textContent(),/高 ¥250\.00/);
  const star=card.locator('.desk-star');
  await star.focus();await star.press('Enter');
  await page.waitForFunction(id=>document.querySelector('#desk-card').dataset.itemId===id
    &&document.querySelector('#desk-card .desk-star')?.getAttribute('aria-pressed')==='true',ready.seeded.ids.dropped);
  assert.equal((await api('items')).items.find(item=>item.id===ready.seeded.ids.dropped).priority,true);
  const targetDisclosure=card.locator('.desk-target');
  await targetDisclosure.locator('summary').click();
  await targetDisclosure.locator('.target-input').fill('180.00');
  await targetDisclosure.getByRole('button',{name:'保存'}).click();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('核价设置已保存'));
  assert.equal((await api('items')).items.find(item=>item.id===ready.seeded.ids.dropped).target_fen,18000);
  pass('键盘前后选品、列表回选、加星与目标价保存写入隔离服务');

  await page.locator(`.desk-pick[data-item-id="${ready.seeded.ids.range_shift}"]`).click();
  assert.match(await card.locator('.desk-reason').textContent(),/区间净降/);
  await page.locator('[data-change-hours="48"]').click();
  assert.equal(await card.getAttribute('data-item-id'),ready.seeded.ids.range_shift);
  assert.equal(await page.locator('[data-desk-mode="observe"]').getAttribute('aria-pressed'),'true');
  assert.match(await card.locator('.desk-reason').textContent(),/区间净涨/);
  assert.match(await card.locator('.price-ruler .ruler-head small').textContent(),/48 小时/);
  await page.locator('[data-change-hours="24"]').click();
  assert.equal(await card.getAttribute('data-item-id'),ready.seeded.ids.range_shift);
  assert.equal(await page.locator('[data-desk-mode="ready"]').getAttribute('aria-pressed'),'true');
  await page.locator(`.desk-pick[data-item-id="${ready.seeded.ids.dropped}"]`).click();
  pass('24/48小时窗口改变核价理由时跨队列保留同一商品');
  await page.locator('[data-desk-mode="observe"]').click();
  assert.equal(await card.getAttribute('data-item-id'),ready.seeded.ids.flat);
  assert.match(await card.locator('.desk-reason').textContent(),/采样价持平/);
  await page.locator('[data-desk-mode="verify"]').click();
  for(const id of [ready.seeded.ids.stale,ready.seeded.ids.missing,ready.seeded.ids.mismatch,ready.seeded.ids.long])
    assert.equal(await page.locator(`.desk-pick[data-item-id="${id}"]`).count(),1,`verify queue should contain ${id}`);
  await page.locator(`.desk-pick[data-item-id="${ready.seeded.ids.mismatch}"]`).click();
  assert.match(await card.locator('.desk-reason').textContent(),/目标价待核对/);
  await card.locator('.desk-target>summary').click();
  assert.match(await card.locator('.desk-target-form').textContent(),/原目标价 .*条件已变化/);
  await card.locator('.desk-target-form .target-input').fill('175.00');
  await card.locator('.desk-target-form').getByRole('button',{name:'保存'}).click();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('核价设置已保存'));
  const repaired=(await api('items')).items.find(item=>item.id===ready.seeded.ids.mismatch);
  assert.equal(repaired.target_fen,17500);assert.equal(repaired.target_context_matches,true);
  pass('继续观察、陈旧/缺失/目标口径待核实分组与当前口径重绑');

  await page.locator('[data-desk-mode="verify"]').click();
  await page.locator(`.desk-pick[data-item-id="${ready.seeded.ids.long}"]`).click();
  assert.match(await page.locator('#desk-position').textContent(),/^\d+ \/ \d+$/);
  assert.equal(await card.locator('.desk-title').textContent(),itemFor('长标题测试 · '+('轻量便携智能降噪头戴式蓝牙耳机与多设备连接套装 / '.repeat(5)).trim()).title);
  assert.ok((await card.locator('.desk-title').boundingBox()).width>0);
  const titleToggle=card.locator('.desk-show-title');
  assert.equal(await titleToggle.textContent(),'完整品名与规格');
  await titleToggle.click();
  assert.equal(await titleToggle.getAttribute('aria-expanded'),'true');
  assert.equal(await card.locator('.desk-info').evaluate(node=>node.classList.contains('show-full-name')),true);
  await card.locator('.desk-title').focus();
  await page.evaluate(()=>refresh());
  assert.equal(await page.evaluate(()=>document.activeElement.id),'desk-title');
  assert.equal(await card.locator('.desk-show-title').getAttribute('aria-expanded'),'true');
  const shopLink=card.locator('.desk-shop-link');
  assert.equal(await shopLink.getAttribute('href'),'https://item.jd.com/91008.html');
  const historyButton=card.locator('.desk-history');
  await historyButton.click();
  await page.locator('#history-panel').waitFor({state:'visible'});
  assert.equal(await page.locator('#trend-range').inputValue(),'168');
  const ranges=[['168','60'],['336','360'],['720','1440'],['2160','1440'],['4320','4320'],['8760','10080']];
  for(const [hours,bucket] of ranges){
    await page.locator('#trend-range').selectOption(hours);
    assert.equal(await page.locator('#trend-bucket').inputValue(),bucket);
    const before=trendRequests.length;
    await page.locator('#trend-form button[type="submit"]').click();
    await page.waitForFunction(()=>!document.querySelector('#trend-summary').textContent.includes('正在读取'));
    assert.ok(trendRequests.slice(before).includes(hours),`expected isolated HTTP trend request for ${hours} hours`);
    assert.match(await page.locator('#trend-summary').textContent(),/次有效采样/);
  }
  assert.match(await page.locator('#trend-summary').textContent(),/存在较长采样缺口/);
  await page.locator('#close-history').click();
  await page.locator('#history-panel').waitFor({state:'hidden'});
  assert.equal(await page.locator('#desk-card + .desk-trend').count(),0);
  assert.equal(await historyButton.getAttribute('aria-expanded'),'false');
  pass('长标题与店铺链接可读，7天至一年历史区间都经隔离 HTTP 返回并可关闭');

  for(const width of [360,375,390,1440]){
    await page.setViewportSize({width,height:900});
    const layout=await page.evaluate(()=>({viewport:innerWidth,document:document.documentElement.scrollWidth,
      body:document.body.scrollWidth,desk:document.querySelector('#buying-desk').getBoundingClientRect(),
      card:document.querySelector('#desk-card').getBoundingClientRect()}));
    assert.ok(layout.document<=width&&layout.body<=width,`${width}px page overflow: ${JSON.stringify(layout)}`);
    assert.ok(layout.desk.left>=0&&layout.desk.right<=width+1,`${width}px desk overflow: ${JSON.stringify(layout)}`);
    if(layout.card.width>0)assert.ok(layout.card.right<=width+1,`${width}px card overflow: ${JSON.stringify(layout)}`);
  }
  await page.setViewportSize({width:360,height:900});
  const expandedMobile=await page.evaluate(()=>({document:document.documentElement.scrollWidth,
    body:document.body.scrollWidth,card:document.querySelector('#desk-card').getBoundingClientRect()}));
  assert.ok(expandedMobile.document<=360&&expandedMobile.body<=360&&expandedMobile.card.right<=361,
    `expanded long title overflows at 360px: ${JSON.stringify(expandedMobile)}`);
  await page.setViewportSize({width:1440,height:1200});
  await page.evaluate(()=>{window.scrollTo(0,0);const toast=document.querySelector('#toast');if(toast)toast.hidden=true;if(document.activeElement instanceof HTMLElement)document.activeElement.blur();});
  await page.screenshot({path:path.join(screenshotDir,'buying-desk-desktop.png'),animations:'disabled'});
  await page.setViewportSize({width:390,height:1280});
  await page.evaluate(()=>{window.scrollTo(0,0);const toast=document.querySelector('#toast');if(toast)toast.hidden=true;if(document.activeElement instanceof HTMLElement)document.activeElement.blur();});
  await page.screenshot({path:path.join(screenshotDir,'buying-desk-mobile.png'),animations:'disabled'});
  pass('360/375/390/1440px 核价页布局无横向溢出');

  await page.locator('[data-view="all"]').click();
  await page.waitForFunction(()=>document.querySelectorAll('#items > tr.item-row').length>0);
  assert.equal(await page.locator('[data-view="all"]').getAttribute('aria-pressed'),'true');
  await page.locator('#item-filters summary').click();
  await page.locator('#item-filter').selectOption('changed');
  await page.locator('#item-filters summary').click();
  const legacyDrop=page.locator('#items > tr.item-row').filter({hasText:'区间净降咖啡壶'});
  assert.equal(await legacyDrop.count(),1);
  const detail=legacyDrop.locator('xpath=following-sibling::tr[1]');
  await legacyDrop.locator('.record-toggle').click();
  await detail.waitFor({state:'visible'});
  await detail.locator('.history-button').click();
  await page.locator('#history-panel').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('3次有效采样'));
  assert.equal(await page.locator('#items > tr.trend-row').count(),1);
  await page.locator('#close-history').click();
  await page.locator('[data-tab="reports"]').click();
  await page.locator('#run-report').click();
  await page.waitForFunction(()=>document.querySelector('#report-content').textContent.includes('CartWatch 重点关注简报'),{},{timeout:15000});
  pass('全部商品变价筛选、商品详情趋势和本地定时报告入口保持可用');

  await page.locator('[data-tab="products"]').click();
  await page.locator('[data-view="review"]').click();
  await page.locator('#search').fill('不存在的买前核价样本');
  await page.locator('#desk-empty').waitFor({state:'visible'});
  await page.locator('#desk-empty').getByRole('button',{name:'清除筛选'}).click();
  assert.equal(await page.evaluate(()=>document.activeElement.id),'search');
  pass('清除核价筛选后键盘焦点返回搜索框');

  const blankPage=await context.newPage();
  await blankPage.goto(blankBase+'/#token='+encodeURIComponent(ready.blank.token),{waitUntil:'domcontentloaded'});
  await blankPage.locator('#workspace').waitFor({state:'visible'});
  const blankTimeline=blankPage.locator('[data-view="timeline"]');
  if(await blankTimeline.count()){
    assert.equal(await blankTimeline.getAttribute('aria-pressed'),'true','timeline should be the default empty view');
    await blankPage.locator('[data-view="review"]').click();
  }
  assert.equal(await blankPage.locator('[data-view="review"]').getAttribute('aria-pressed'),'true');
  assert.equal(await blankPage.locator('#buying-desk').isVisible(),false);
  await blankPage.locator('#empty').waitFor({state:'visible'});
  assert.equal(await blankPage.locator('#desk-card').isVisible(),false);
  assert.equal(await blankPage.locator('.desk-pick').count(),0);
  pass('空库核价页显示首次同步提示，不渲染虚构商品');

  assert.deepEqual(pageErrors,[],'no uncaught page exceptions');
  assert.deepEqual(externalRequests,[],'browser must not contact external hosts');
  console.log(`PASS: ${completed.length} isolated buying-desk scenarios; no uncaught page errors or external requests.`);
} finally {
  if(browser)await browser.close();
  if(service.exitCode===null){const done=once(service,'exit');service.kill('SIGTERM');await done;}
}
