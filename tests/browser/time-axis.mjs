// Test task: validate the price timeline with isolated SQLite/HTTP fixtures.
// Run with Python 3.12.15, Node 24, local Playwright, and approved system Chrome.
// Pass: real 24/48 samples, quote evidence, SVG gap breaks, mouse/keyboard
// expansion and stepping, retained product actions, and 360/390/1024/1440px
// layouts succeed. --long-range adds 168h–8760h fetch/hover/race coverage.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync, mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require('playwright');}
catch {playwright=require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||'', 'playwright'));}
const projectRoot=fileURLToPath(new URL('../../',import.meta.url));
const baselineMode=process.argv.includes('--baseline');
if(baselineMode)assert.ok(process.env.CARTWATCH_BASELINE_ROOT,'Set CARTWATCH_BASELINE_ROOT to a baseline source checkout.');
const qaRoot=path.join(projectRoot,'temp/quote-qa');
const runLongRange=process.argv.includes('--long-range');
mkdirSync(qaRoot,{recursive:true});
const executablePath=process.env.CARTWATCH_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
assert.ok(existsSync(executablePath),'CARTWATCH_CHROMIUM must point to the approved system Chrome.');

const fixture=String.raw`
import json,os,signal,subprocess,tempfile,threading
from datetime import datetime,timedelta,timezone
from hashlib import sha256
from pathlib import Path
from cartwatch.config import Config
from cartwatch.store import Store
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer

qa=Path(__import__('os').environ['CARTWATCH_QA_ROOT'])
tmp=tempfile.TemporaryDirectory(prefix='cartwatch-time-axis-',dir=qa)
data_dir=Path(tmp.name)
cfg=Config(data_dir)
cfg.update({'scan_enabled':False,'scan_interval_minutes':60,
    'reports':{'enabled':False,'since_hours':24},
    'agent':{'enabled':False,'notify_macos':False},
    'notifications':{'enabled':False,'notify_macos':False}},local=True)
store=Store(data_dir/'cartwatch.sqlite3',collection_limits={'min_gap_seconds':0,'global_gap_seconds':0,'daily_limit':10000})
counter=0
now=datetime.now(timezone.utc)
fixture_images=Path(__import__('os').environ['CARTWATCH_PROJECT_ROOT'])/'tests/fixtures/products'
thumb_dir=data_dir/'thumbnails';thumb_dir.mkdir()
def add(product,sku,title,spec,price,age,*,quantity=1,price_kind='cart_display',image='headphones.jpg'):
    global counter
    counter+=1
    source=f'https://img.alicdn.com/cartwatch-fixtures/{product}-{sku}.jpg'
    snapshot={'schema_version':1,'run_id':f'time-axis-{counter}','platform':'taobao',
        'account_key':'timeline-fixture','captured_at':(now-timedelta(hours=age)).isoformat(),
        'source_url':'https://cart.taobao.com/cart.htm','status':'ok','coverage':'complete',
        'expected_count':1,'errors':[],'items':[{
          'product_id':str(product),'sku_id':str(sku),'title':title,'spec_text':spec,
          'shop':'合成演示商店','url':f'https://item.taobao.com/item.htm?id={product}&skuId={sku}',
          'quantity':quantity,'price_fen':price,'price_kind':price_kind,
          'price_text':'¥'+format(price/100,'.2f'),'promotion_text':'','region_key':'timeline-fixture',
          'confidence':'high','cart_position':counter,'image_url':source}]}
    result=store.ingest(snapshot)
    assert result['accepted']==1,result
    item=next(row for row in store.list_items(60) if row['product_id']==str(product) and row['sku_id']==str(sku))
    key=sha256(source.encode()).hexdigest()
    converted=thumb_dir/(key+'.png')
    jpg=fixture_images/image
    if not converted.exists():
        subprocess.run(['/usr/bin/sips','-s','format','png',str(jpg),'--out',str(converted)],
            check=True,capture_output=True)
    return item['id']

def series(product,sku,title,spec,samples,**kwargs):
    item_id=None
    for age,price in samples:
        item_id=add(product,sku,title,spec,price,age,**kwargs)
    return item_id

ids={}
ids['standard']=series(30001,501,'降价的耳机 · 曜石黑','曜石黑 / 标准版',[(46,16800),(45,15900),(20,14900),(19,13900),(1,12900)],image='headphones.jpg')
ids['pro']=series(30001,502,'降价的耳机 · 银色专业版','银色 / 专业版',[(55,22800),(24,20800),(1,18800)],image='headphones.jpg')
ids['starred']=series(30002,601,'重点关注的手冲咖啡壶','耐热玻璃 / 600毫升',[(72,25000),(50,25000),(1,25000)],image='coffee.jpg')
ids['target']=series(30003,701,'达到目标价的机械键盘','深灰 / 87键',[(48,32000),(23,30000),(1,28000)],image='keyboard.jpg')
ids['long']=series(30004,801,'长标题验证 · '+('轻量便携智能降噪头戴式蓝牙耳机和多设备连接套装 / '*5).strip(),
    '云雾灰 / 专业套装',[(60,18800),(20,16800),(1,15800)],image='headphones.jpg')
ids['flat']=series(30005,901,'无事件且未标记的保温杯','海盐蓝 / 500毫升',[(50,9900),(1,9900)],image='bottle.jpg')
ids['same']=series(30016,1011,'区间同价的玻璃水杯','透明 / 500毫升',[(46,9900),(20,9900),(1,9900)],image='bottle.jpg')
ids['single']=series(30017,1012,'单次采样的蓝牙耳机','雾灰 / 标准版',[(0,7900)],image='headphones.jpg')
ids['stale']=series(30018,1013,'陈旧采样的便携音箱','深蓝 / 迷你版',[(12,8800)],image='headphones.jpg')
ids['coupon']=series(30019,1014,'券后预估价的滤杯','透明 / 一人份',[(20,12000),(1,11000)],price_kind='coupon_estimate',image='coffee.jpg')
if os.environ.get('CARTWATCH_LONG_RANGE')=='1':
    add(30005,901,'无事件且未标记的保温杯','海盐蓝 / 500毫升',10900,72,image='bottle.jpg')
    ids['longRange']=series(30020,1015,'跨年趋势的便携相机','石墨灰 / 标准套装',
        [(8500,30000),(4200,28000),(2150,26000),(700,24000),(320,22000),(160,20000),
         (48,18000),(24,16000),(1,14000)],image='headphones.jpg')
store.update_item(ids['starred'],{'priority':True})
store.update_item(ids['target'],{'target_fen':28000})
for key in ('same','single','stale','coupon'):
    store.update_item(ids[key],{'priority':True})
if 'longRange' in ids:
    store.update_item(ids['longRange'],{'priority':True})

extra=[
 (30006,1001,'涨价的手冲咖啡壶组合','滤杯+分享壶 / 玻璃',[(18,8800),(1,9900)],'coffee.jpg'),
 (30007,1002,'连续降价的复古机械键盘','米白绿 / 108键',[(20,12900),(12,11900),(1,10900)],'keyboard.jpg'),
 (30008,1003,'涨后回落的保温杯','砂岩白 / 600毫升',[(36,12900),(22,17900),(10,14900),(1,15900)],'bottle.jpg'),
 (30009,1004,'价格波动的头戴耳机','樱花粉 / 标准版',[(19,20900),(8,21900),(1,19900)],'headphones.jpg'),
 (30010,1005,'精选咖啡滤杯','透明 / 一人份',[(16,6200),(1,5900)],'coffee.jpg'),
 (30011,1006,'复古机械键盘','米白绿 / 薄款',[(15,39900),(1,35900)],'keyboard.jpg'),
 (30012,1007,'涨价的轻量保温杯','雾蓝 / 500毫升',[(13,14900),(1,15900)],'bottle.jpg'),
 (30013,1008,'降价的手冲咖啡套装','滤杯+分享壶 / 玻璃',[(11,23900),(1,21900)],'coffee.jpg'),
 (30014,1009,'机械键盘键帽套装','渐变紫 / 108键',[(9,12900),(1,11900)],'keyboard.jpg'),
 (30015,1010,'降噪头戴耳机','烟灰 / 头戴式',[(8,8800),(1,7900)],'headphones.jpg'),
]
products={ids['standard']:'30001',ids['pro']:'30001',ids['starred']:'30002',
    ids['target']:'30003',ids['long']:'30004',ids['flat']:'30005',ids['same']:'30016',
    ids['single']:'30017',ids['stale']:'30018',ids['coupon']:'30019'}
if 'longRange' in ids:
    products[ids['longRange']]='30020'
for product,sku,title,spec,samples,image in extra:
    key='extra-'+str(product)
    ids[key]=series(product,sku,title,spec,samples,image=image)
    products[ids[key]]=str(product)
store.update_item(ids['extra-30008'],{'priority':True})
latest_items=[]
for item in store.list_items(60):
    if item['id']==ids['stale']:
        continue
    source=store.image_source(item['id'])[0]
    price=item['price_fen']-1000 if item['id']==ids.get('longRange') else item['price_fen']
    latest_items.append({
        'product_id':item['product_id'],'sku_id':item['sku_id'],'title':item['title'],
        'spec_text':item['spec_text'],'shop':item['shop'],'url':item['url'],
        'quantity':item['quantity'],'price_fen':price,'price_kind':item['price_kind'],
        'price_text':'¥'+format(price/100,'.2f'),'promotion_text':item['promotion_text'],
        'region_key':item['region_key'],'confidence':'high','cart_position':item['cart_position'],
        'image_url':source})
latest=store.ingest({'schema_version':1,'run_id':'time-axis-latest','platform':'taobao',
    'account_key':'timeline-fixture','captured_at':now.isoformat(),
    'source_url':'https://cart.taobao.com/cart.htm','status':'ok','coverage':'complete',
    'expected_count':len(latest_items),'errors':[],'items':latest_items})
assert latest['accepted']==len(latest_items),latest
store.heartbeat('synthetic-timeline-worker',{'protocol':3,'approved_platforms':['taobao']})

empty_dir=Path(tmp.name)/'empty';empty_dir.mkdir()
empty_cfg=Config(empty_dir)
empty_cfg.update({'scan_enabled':False,'scan_interval_minutes':60,
    'reports':{'enabled':False,'since_hours':24},
    'agent':{'enabled':False,'notify_macos':False},
    'notifications':{'enabled':False,'notify_macos':False}},local=True)
empty_store=Store(empty_dir/'cartwatch.sqlite3')
services=[]
def serve(config,store):
    scheduler=Scheduler(store,config)
    server=LocalServer(config,store,scheduler,port=0)
    services.append((server,scheduler))
    return {'port':server.server_address[1],'token':config.get()['token']}
ready={'seeded':serve(cfg,store),'blank':serve(empty_cfg,empty_store),'ids':ids,'products':products}
threads=[threading.Thread(target=server.serve_forever,kwargs={'poll_interval':.05},daemon=True)
    for server,_ in services]
for thread in threads:thread.start()
stop=threading.Event()
def terminate(signum,frame):stop.set()
signal.signal(signal.SIGTERM,terminate)
print(json.dumps(ready,ensure_ascii=False),flush=True)
stop.wait()
for server,scheduler in services:
    server.shutdown();scheduler.stop();server.server_close()
tmp.cleanup()
`;

const pythonCommand=process.env.CARTWATCH_PYTHON||'mise';
const pythonArgs=process.env.CARTWATCH_PYTHON?['-u','-c',fixture]:['exec','python@3.12.15','--','python','-u','-c',fixture];
const serviceRoot=baselineMode?path.resolve(process.env.CARTWATCH_BASELINE_ROOT):projectRoot;
const label=process.argv.includes('--baseline')?'baseline':'timeline';
const outputDir=path.join(qaRoot,label);mkdirSync(outputDir,{recursive:true});
const service=spawn(pythonCommand,pythonArgs,{cwd:serviceRoot,
  env:{...process.env,CARTWATCH_QA_ROOT:qaRoot,CARTWATCH_PROJECT_ROOT:projectRoot,
    CARTWATCH_LONG_RANGE:runLongRange?'1':'0'},
  stdio:['ignore','pipe','pipe']});
let stderr='',browser;
service.stderr.on('data',chunk=>stderr+=chunk);
const pass=label=>console.log('PASS: '+label);
try {
  let output='';
  const ready=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error(stderr||'Isolated fixture startup timed out')),30000);
    service.stdout.on('data',chunk=>{
      output+=chunk;
      if(output.includes('\n')){clearTimeout(timer);try{resolve(JSON.parse(output.split('\n')[0]));}catch(error){reject(error);}}
    });
    service.once('error',reject);
    service.once('exit',code=>{clearTimeout(timer);reject(new Error(`Fixture service exited (${code}): ${stderr}`));});
  });
  const base='http://127.0.0.1:'+ready.seeded.port;
  const blankBase='http://127.0.0.1:'+ready.blank.port;
  const ids=ready.ids;
  async function api(endpoint,method='GET',body){
    const response=await fetch(base+'/api/v1/'+endpoint,{method,headers:{Authorization:'Bearer '+ready.seeded.token,
      ...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
    const data=await response.json();assert.ok(response.ok,`${method} ${endpoint}: ${JSON.stringify(data)}`);return data;
  }
  const initial=(await api('items')).items;
  assert.equal(initial.length,20+Number(runLongRange));
  assert.equal(initial.find(item=>item.id===ids.starred).priority,true);
  assert.equal(initial.find(item=>item.id===ids.target).target_fen,28000);
  const histories=new Map();
  for(const id of Object.values(ids))histories.set(id,(await api(`items/${id}/history`)).observations);

  browser=await playwright.chromium.launch({headless:true,executablePath,
    args:['--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync','--disable-default-apps','--metrics-recording-only']});
  const context=await browser.newContext({viewport:{width:1440,height:900},deviceScaleFactor:1,locale:'zh-CN',timezoneId:'Asia/Shanghai'});
  const page=await context.newPage();page.setDefaultTimeout(12000);page.setDefaultNavigationTimeout(15000);
  const pageErrors=[],externalRequests=[],longRangeRequests=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  page.on('request',request=>{
    if(!request.url().startsWith(base)&&!request.url().startsWith(blankBase)&&!request.url().startsWith('data:'))externalRequests.push(request.url());
    if(runLongRange&&request.url().startsWith(base+'/api/v1/timeline?'))longRangeRequests.push(request.url());
  });
  await page.goto(base+'/#token='+encodeURIComponent(ready.seeded.token),{waitUntil:'domcontentloaded'});
  await page.locator('#workspace').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('#collection-health')?.hidden
    &&document.querySelector('#extension-status')?.textContent.includes('插件最近连接'));

  if(label==='baseline'){
    assert.equal(await page.locator('[data-view="review"]').getAttribute('aria-pressed'),'true','legacy purchase desk remains the old default');
    await page.locator('#buying-desk').waitFor({state:'visible'});
    await page.setViewportSize({width:1440,height:900});
    await page.evaluate(()=>{window.scrollTo(0,0);const toast=document.querySelector('#toast');if(toast)toast.hidden=true;if(document.activeElement instanceof HTMLElement)document.activeElement.blur();});
    await page.screenshot({path:path.join(outputDir,'desktop.png'),animations:'disabled'});
    const baselineMetrics=await page.evaluate(()=>{
      const card=document.querySelector('#desk-card'),title=card?.querySelector('.desk-title'),price=card?.querySelector('.desk-price');
      const within=node=>{const r=node?.getBoundingClientRect();return Boolean(r&&r.top>=0&&r.bottom<=innerHeight);};
      const style=title?getComputedStyle(title):null,heading=document.querySelector('#page-title');
      const headingStyle=heading?getComputedStyle(heading):null;
      return {viewport:{width:innerWidth,height:innerHeight},completeDistinctProducts:Number(within(title)&&within(price)),
        titleFontSize:headingStyle?.fontSize||null,titleLineHeight:headingStyle?.lineHeight||null,
        productTitleFontSize:style?.fontSize||null,productTitleLineHeight:style?.lineHeight||null,
        documentWidth:document.documentElement.scrollWidth};
    });
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>window.scrollTo(0,0));
    await page.screenshot({path:path.join(outputDir,'mobile.png'),animations:'disabled'});
    console.log('METRIC: baseline desktop '+JSON.stringify(baselineMetrics));
    pass('same synthetic fixture captured from legacy default view');
  }else{
    const timelineTab=page.locator('[data-view="timeline"]');
    assert.equal(await timelineTab.getAttribute('aria-pressed'),'true','timeline is the default view');
    const timeline=page.locator('#price-timeline');await timeline.waitFor({state:'visible'});
    const rows=timeline.locator('.axis-row[data-item-id]');
    const includeWatch=page.locator('#axis-include-watch');
    assert.equal(await includeWatch.getAttribute('aria-pressed'),'false');
    for(const id of [ids.starred,ids.same,ids.single,ids.stale]){
      assert.equal(await timeline.locator(`.axis-row[data-item-id="${id}"]`).count(),0,'unchanged watch rows are opt-in');
    }
    await includeWatch.click();
    await page.waitForFunction(expected=>document.querySelectorAll('#price-timeline .axis-row[data-item-id]').length>=expected,19+Number(runLongRange));
    await page.waitForFunction(()=>document.querySelectorAll('#price-timeline .product-thumbnail img').length>=5);
    const idsShown=await rows.evaluateAll(nodes=>nodes.map(node=>node.dataset.itemId));
    for(const id of Object.entries(ids).filter(([key])=>key!=='flat').map(([,id])=>id))
      assert.ok(idsShown.includes(id),`missing qualified SKU ${id}`);
    assert.ok(!idsShown.includes(ids.flat),'unmarked/no-event SKU should not appear');
    const standardRow=timeline.locator(`.axis-row[data-item-id="${ids.standard}"]`);
    const seededById=new Map(initial.map(item=>[item.id,item]));
    const standard=seededById.get(ids.standard);
    assert.equal(standard.price_windows['24'].sample_count,4,'24-hour quote uses three historical samples plus the latest scan');
    assert.equal(standard.price_windows['48'].sample_count,6,'48-hour quote uses five historical samples plus the latest scan');
    assert.equal(seededById.get(ids.single).price_windows['24'].sample_count,1,'single-sample fixture has exactly one current observation');
    for(const hours of ['24','48']){
      const window=standard.price_windows[hours];
      const observed=histories.get(ids.standard).filter(sample=>sample.captured_at>=window.start&&sample.captured_at<=window.end)
        .sort((a,b)=>a.captured_at.localeCompare(b.captured_at));
      assert.equal(observed.length,window.sample_count,`${hours}h count matches the isolated SQLite history`);
      assert.deepEqual(standard.price_trace.filter(([at])=>at>=window.start&&at<=window.end),
        observed.map(sample=>[sample.captured_at,sample.price_fen]),`${hours}h trace is the real ordered history`);
    }
    assert.equal('price_trace' in seededById.get(ids.flat),false,'the server omits an unneeded empty trace');
    const targetQuote=timeline.locator(`.axis-row[data-item-id="${ids.target}"] .axis-quote`);
    assert.match(await targetQuote.locator('.axis-assessment').innerText(),/已达目标价/);
    assert.match(await targetQuote.locator('.axis-amount').innerText(),/280/);
    assert.equal(await targetQuote.locator('.range-low-amount').innerText(),'¥280.00');
    assert.equal(standard.price_windows['24'].low_fen,12900);
    assert.match(await standardRow.locator('.axis-quote .axis-assessment').innerText(),/区间最低/);
    const lowDiffRow=timeline.locator(`.axis-row[data-item-id="${ids['extra-30008']}"]`);
    async function expectLow(row, label, low, gap){
      const strip=row.locator('.range-low');
      assert.equal(await strip.locator('.range-low-label').innerText(),label);
      assert.equal(await strip.locator('.range-low-amount').innerText(),low);
      if(gap)assert.equal(await strip.locator('.range-low-gap').innerText(),gap);
      else assert.equal(await strip.locator('.range-low-gap').count(),0);
    }
    await expectLow(lowDiffRow,'24h 最低','¥149.00','高 ¥10.00');
    assert.match(await timeline.locator(`.axis-row[data-item-id="${ids.same}"] .axis-quote .axis-assessment`).innerText(),/期间同价/);
    assert.match(await timeline.locator(`.axis-row[data-item-id="${ids.single}"] .axis-quote .axis-assessment`).innerText(),/仅一次采样/);
    assert.equal(await timeline.locator(`.axis-row[data-item-id="${ids.single}"] .axis-track .trace-single`).count(),1,
      'a lone real observation is rendered as a point rather than an invented line');
    assert.match(await timeline.locator(`.axis-row[data-item-id="${ids.stale}"] .axis-quote .axis-assessment`).innerText(),/本轮缺价/);
    await expectLow(timeline.locator(`.axis-row[data-item-id="${ids.stale}"]`),'24h 最低','¥88.00');
    const couponRow=timeline.locator(`.axis-row[data-item-id="${ids.coupon}"]`);
    assert.match(await couponRow.locator('.axis-quote').innerText(),/¥110\.00/);
    assert.match(await couponRow.locator('.axis-quote').innerText(),/券后预估价/);

    const axisBounds=await standardRow.evaluate(row=>{
      const bounds=node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width};};
      return {row:bounds(row.querySelector('.axis-name')),quote:bounds(row.querySelector('.axis-quote')),
        track:bounds(row.querySelector('.axis-track'))};
    });
    assert.ok(axisBounds.row.right<=axisBounds.quote.left+1&&axisBounds.quote.right<=axisBounds.track.left+1,
      `desktop places the quote centrally between product and trend: ${JSON.stringify(axisBounds)}`);
    const svg24=standardRow.locator('.axis-track .axis-spark');
    assert.equal(await svg24.evaluate(node=>node.tagName.toLowerCase()),'svg');
    assert.equal(await svg24.locator('polyline').count(),2,'24-hour SVG starts a new segment after the long gap');
    assert.equal(await standardRow.locator('.axis-track .trace-single').count(),0,'24-hour samples on both sides form separate real segments');

    const lowOnly=page.locator('#axis-low-only');
    await lowOnly.click();assert.equal(await lowOnly.getAttribute('aria-pressed'),'true');
    const lowRows=timeline.locator('.axis-row[data-item-id]');
    assert.ok(await lowRows.count()>0,'fresh target/low-price matches remain visible');
    const assessments=await lowRows.locator('.axis-assessment').allInnerTexts();
    assert.ok(assessments.every(text=>/已达目标价|区间最低/.test(text)),`low filter excludes unsupported candidates: ${assessments}`);
    for(const id of [ids.same,ids.single,ids.stale,ids['extra-30008']])
      assert.equal(await timeline.locator(`.axis-row[data-item-id="${id}"]`).count(),0,`low filter excludes ${id}`);
    await lowOnly.click();assert.equal(await lowOnly.getAttribute('aria-pressed'),'false');

    const hours24=page.locator('[data-change-hours="24"]');
    const hours48=page.locator('[data-change-hours="48"]');
    await hours48.click();assert.equal(await hours48.getAttribute('aria-pressed'),'true');
    await expectLow(lowDiffRow,'48h 最低','¥129.00','高 ¥30.00');
    assert.ok(await rows.count()>=19,'48-hour switch retains eligible rows');
    assert.equal(standard.price_windows['48'].sample_count,6,'48-hour view is backed by six actual samples');
    assert.equal(await standardRow.locator('.axis-track .axis-spark polyline').count(),3,'48-hour chart restarts after both long gaps');
    assert.equal(await standardRow.locator('.axis-track .trace-single').count(),0);
    const gapEvent=standard.recent_changes.find(event=>event.after_gap&&event.at>=standard.price_windows['48'].start);
    assert.ok(gapEvent,'48-hour sample data contains a real event after a long sampling gap');
    const standardHistory=[...histories.get(ids.standard)].sort((a,b)=>a.captured_at.localeCompare(b.captured_at));
    assert.ok(standardHistory.some(sample=>sample.captured_at===gapEvent.previous_at&&sample.price_fen===gapEvent.previous_fen));
    assert.ok(standardHistory.some(sample=>sample.captured_at===gapEvent.at&&sample.price_fen===gapEvent.price_fen));
    const plot=standardRow.locator('.axis-track .axis-plot');
    await plot.scrollIntoViewIfNeeded();
    const plotBounds=await plot.boundingBox();
    const fraction=(Date.parse(gapEvent.at)-Date.parse(standard.price_windows['48'].start))
      /(Date.parse(standard.price_windows['48'].end)-Date.parse(standard.price_windows['48'].start));
    await page.mouse.click(plotBounds.x+plotBounds.width*fraction,plotBounds.y+plotBounds.height/2);
    const detail=standardRow.locator('.axis-detail');await detail.waitFor({state:'visible'});
    assert.match(await detail.innerText(),/两次采样之间有缺口/,'detail explains the exact chart gap');
    assert.deepEqual(await detail.locator('.axis-sample time').evaluateAll(nodes=>nodes.map(node=>node.dateTime)),
      [gapEvent.previous_at,gapEvent.at],'selected before/after timestamps match stored observations');
    assert.match(await detail.locator('.axis-record-delta').innerText(),/本次降 ¥10/);
    const firstPosition=await detail.locator('.axis-stepper span').innerText();
    const previousStep=detail.getByRole('button',{name:'上次变价'});
    assert.equal(await previousStep.isDisabled(),false,'each event can be stepped back individually');
    await previousStep.focus();await previousStep.press('Enter');
    assert.notEqual(await detail.locator('.axis-stepper span').innerText(),firstPosition,'keyboard stepping changes the selected event');
    assert.match(await detail.locator('.axis-record-delta').innerText(),/本次降|本次涨/,'each selected step shows its own price difference');
    await detail.locator('.axis-close').click();
    await hours24.click();assert.equal(await hours24.getAttribute('aria-pressed'),'true');
    await standardRow.locator('.axis-name').focus();await standardRow.locator('.axis-name').press('Enter');
    await standardRow.locator('.axis-detail').waitFor({state:'visible'});
    await standardRow.locator('.axis-close').click();
    pass('时间轴报价覆盖目标、区间低点、同价、单次、陈旧和券后价；SVG缺口、鼠标/键盘明细均对应真实样本');
    assert.equal(await standardRow.locator('.axis-track .axis-spark polyline').count(),2);
    assert.equal(await standardRow.locator('.axis-track .trace-single').count(),0);
    pass('24/48 小时筛选可以往返切换');

    const risingRow=timeline.locator(`.axis-row[data-item-id="${ids['extra-30006']}"]`);
    await risingRow.locator('.axis-name').click();
    await risingRow.getByRole('button',{name:'在核价单查看'}).click();
    assert.equal(await page.locator('#desk-card').getAttribute('data-item-id'),ids['extra-30006']);
    assert.equal(await page.locator('[data-desk-mode="observe"]').getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('[data-platform="all"]').getAttribute('aria-pressed'),'true');
    await page.getByRole('button',{name:'返回时间轴'}).click();
    assert.equal(await risingRow.locator('.axis-detail').isVisible(),true);
    await risingRow.locator('.axis-close').click();

    for(const view of ['review','focus','all']){
      const tab=page.locator(`[data-view="${view}"]`);await tab.click();
      assert.equal(await tab.getAttribute('aria-pressed'),'true',`${view} view is selectable`);
      if(view==='review')continue;
      const row=page.locator(`#items > .item-row[data-item-id="${ids['extra-30008']}"]`);
      await expectLow(row,'24h 最低','¥149.00','高 ¥10.00');
    }
    pass('时间轴、重点关注和全部商品统一显示最低价与价差，24 和 48 小时使用各自的采样低点');
    await page.locator('#item-filters summary').click();
    await page.locator('#item-filter').selectOption('changed');
    await page.locator('#item-filters summary').click();
    assert.equal(await page.locator(`#items > .item-row[data-item-id="${ids.same}"]`).count(),0);
    await page.waitForFunction(()=>document.querySelectorAll('#items > tr.item-row').length>0);
    const legacyRow=page.locator('#items > tr.item-row').filter({hasText:'降价的耳机'}).first();
    await legacyRow.locator('.record-toggle').click();
    const legacyDetail=legacyRow.locator('xpath=following-sibling::tr[1]');await legacyDetail.waitFor({state:'visible'});
    await legacyDetail.locator('.history-button').click();await page.locator('#history-panel').waitFor({state:'visible'});
    await page.locator('#close-history').click();
    pass('全部商品可筛区间内变价，筛选后仍可打开单品历史');

    await page.locator('[data-view="timeline"]').click();
    assert.equal(await page.locator('#item-filter').inputValue(),'all');
    const detailOpen=standardRow.locator('#axis-detail');
    if(!(await detailOpen.isVisible()))await standardRow.locator('.axis-name').click();
    await detailOpen.waitFor({state:'visible'});
    const starButton=detailOpen.locator('.desk-star');await starButton.focus();await starButton.press('Enter');
    await page.waitForFunction(id=>document.querySelector(`#price-timeline .axis-row[data-item-id="${id}"] .desk-star`)?.getAttribute('aria-pressed')==='true',ids.standard);
    assert.equal((await api('items')).items.find(item=>item.id===ids.standard).priority,true,'star persisted to isolated SQLite');
    const target=detailOpen.locator('.desk-target');await target.locator('summary').click();
    const targetInput=target.locator('.target-input');await targetInput.fill('132.50');
    await target.getByRole('button',{name:'保存'}).click();
    await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('核价设置已保存'));
    assert.equal((await api('items')).items.find(item=>item.id===ids.standard).target_fen,13250,'target persisted to isolated SQLite');
    pass('时间轴中加星、设置目标价并从隔离数据库读回');

    if(runLongRange){
      const longRangeId=ids.longRange;
      const longRow=timeline.locator(`.axis-row[data-item-id="${longRangeId}"]`);
      const picker=page.locator('#axis-long-range');await picker.waitFor({state:'visible'});
      assert.deepEqual(await picker.locator('option').evaluateAll(options=>options.map(option=>option.value)),
        ['', '168', '336', '720', '2160', '4320', '8760']);
      const expectedSamples={'168':5,'336':6,'720':7,'2160':8,'4320':9,'8760':10};
      const expectedRanges=new Map();
      const longHistory=[...histories.get(longRangeId)].sort((a,b)=>a.captured_at.localeCompare(b.captured_at));
      for(const [hours,count] of Object.entries(expectedSamples)){
        const data=await api(`timeline?hours=${hours}`),record=data.items[longRangeId];
        assert.ok(record,`${hours}h API result includes the prioritized SKU`);
        assert.equal(record.window.sample_count,count,`${hours}h contains the expected distinct observations`);
        const observed=longHistory.filter(sample=>sample.captured_at>=record.window.start&&sample.captured_at<=record.window.end)
          .map(sample=>[sample.captured_at,sample.price_fen]);
        assert.deepEqual(record.segments.flat(),observed,`${hours}h SVG segments retain actual sample values`);
        assert.equal(record.count,record.recent_changes.length,`${hours}h preview contains all events in the small fixture`);
        expectedRanges.set(hours,record);
      }

      let slowRequestStarted;
      const slowStarted=new Promise(resolve=>{slowRequestStarted=resolve;});
      const longRoute='**/api/v1/timeline*';
      await page.route(longRoute,async route=>{
        if(new URL(route.request().url()).searchParams.get('hours')==='8760'){
          slowRequestStarted();
          await new Promise(resolve=>setTimeout(resolve,500));
        }
        await route.continue();
      });
      await picker.selectOption('8760');
      await Promise.race([slowStarted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('year-range request did not start')),5000))]);
      await picker.selectOption('4320');
      const mediumYear=expectedRanges.get('4320');
      await page.waitForFunction(({id,count})=>{
        const row=document.querySelector(`#price-timeline .axis-row[data-item-id="${id}"]`);
        return document.querySelector('#axis-long-range')?.value==='4320'
          && row?.querySelector('.axis-trace-count')?.textContent.trim()===count+' 次';
      },{id:longRangeId,count:mediumYear.count});
      await page.waitForTimeout(600);
      assert.equal(await picker.inputValue(),'4320','late year response cannot replace the latest selected range');
      assert.equal(await longRow.locator('.axis-trace-count').innerText(),mediumYear.count+' 次');
      await page.unroute(longRoute);

      for(const [hours,record] of expectedRanges){
        await picker.selectOption(hours);
        await page.waitForFunction(({id,hours,count})=>{
          const row=document.querySelector(`#price-timeline .axis-row[data-item-id="${id}"]`);
          return document.querySelector('#axis-long-range')?.value===hours
            && row?.querySelector('.axis-trace-count')?.textContent.trim()===count+' 次'
            && row?.querySelector('.axis-spark');
        },{id:longRangeId,hours,count:record.count});
        assert.ok(longRangeRequests.some(url=>new URL(url).searchParams.get('hours')===hours),
          `browser fetched the isolated ${hours}h timeline endpoint`);
        const samples=record.window.sample_count;
        assert.equal(await longRow.locator('.axis-track .axis-spark polyline').count(),1,
          `${hours}h retains the final consecutive pair as a line`);
        assert.equal(await longRow.locator('.axis-track .trace-single').count(),samples-2,
          `${hours}h leaves every sample across long gaps disconnected`);
      }

      await picker.selectOption('168');
      await page.waitForFunction(({id,count})=>{
        const row=document.querySelector(`#price-timeline .axis-row[data-item-id="${id}"]`);
        return document.querySelector('#axis-long-range')?.value==='168'
          && row?.querySelector('.axis-trace-count')?.textContent.trim()===count+' 次';
      },{id:longRangeId,count:expectedRanges.get('168').count});
      const priorDetailClose=timeline.locator('#axis-detail .axis-close');
      if(await priorDetailClose.isVisible())await priorDetailClose.click();
      await page.evaluate(()=>window.scrollTo(0,0));
      await page.locator('#toast').evaluate(node=>{node.hidden=true;});
      const longPlot=longRow.locator('.axis-track .axis-plot');await longPlot.scrollIntoViewIfNeeded();
      const longBounds=await longPlot.boundingBox();
      const finalEvent=expectedRanges.get('168').recent_changes.at(-1);
      const rangeStart=Date.parse(expectedRanges.get('168').window.start);
      const rangeEnd=Date.parse(expectedRanges.get('168').window.end);
      const hoverFraction=Math.min(.9999,(Date.parse(finalEvent.at)-rangeStart)/(rangeEnd-rangeStart));
      await page.mouse.move(longBounds.x+longBounds.width*hoverFraction,longBounds.y+longBounds.height/2);
      const tooltip=longRow.locator('.trace-tip');await tooltip.waitFor({state:'visible'});
      assert.match(await tooltip.innerText(),/↘ 降 ¥10/);
      assert.match(await tooltip.innerText(),/¥140\.00 → ¥130\.00/);
      await page.screenshot({path:path.join(qaRoot,'hover.png'),animations:'disabled'});
      await longPlot.click({position:{x:longBounds.width*hoverFraction,y:longBounds.height/2}});
      const longDetail=longRow.locator('.axis-detail');await longDetail.waitFor({state:'visible'});
      assert.deepEqual(await longDetail.locator('.axis-sample time').evaluateAll(nodes=>nodes.map(node=>node.dateTime)),
        [finalEvent.previous_at,finalEvent.at],'long-period detail opens the real hovered price pair');
      assert.match(await longDetail.locator('.axis-record-delta').innerText(),/本次降 ¥10/);
      const finalPosition=await longDetail.locator('.axis-stepper span').innerText();
      await longDetail.locator('.axis-stepper button').filter({hasText:'上次变价'}).focus();
      await longDetail.locator('.axis-stepper button').filter({hasText:'上次变价'}).press('Enter');
      assert.notEqual(await longDetail.locator('.axis-stepper span').innerText(),finalPosition,
        'long-period detail can step through older actual events');
      const selectedPosition=await longDetail.locator('.axis-stepper span').innerText();
      await longDetail.getByRole('button',{name:'在核价单查看'}).press('Enter');
      const deskCard=page.locator(`#desk-card[data-item-id="${longRangeId}"]`);
      await deskCard.waitFor({state:'visible'});
      assert.equal(await picker.inputValue(),'168','review retains the timeline window');
      assert.match(await deskCard.locator('.ruler-head').innerText(),/近一周/);
      assert.equal(await page.evaluate(()=>document.activeElement.id),'desk-title');
      await page.getByRole('button',{name:'返回时间轴'}).click();
      await longDetail.waitFor({state:'visible'});
      assert.equal(await picker.inputValue(),'168');
      assert.equal(await longDetail.locator('.axis-stepper span').innerText(),selectedPosition);
      pass('时间轴可携带商品和周期打开核价单，返回后恢复选中的变价');
      await longDetail.locator('.axis-close').click();
      await page.locator('[data-change-hours="24"]').click();
      assert.equal(await picker.inputValue(),'','short-range control restores the 24-hour window');
      assert.equal(await page.locator('[data-change-hours="24"]').getAttribute('aria-pressed'),'true');
      assert.equal(await standardRow.locator('.axis-track .axis-spark polyline').count(),2,
        'returning to 24 hours restores short-range trace data');
      pass('周/月/季/年时间轴取数与样本一致；悬停/逐条明细、竞态切换和短周期返回通过');

      await page.locator('[data-view="all"]').click();
      await picker.waitFor({state:'visible'});
      const rows=page.locator('#items > .item-row');
      const olderRow=rows.filter({hasText:'无事件且未标记的保温杯'});
      assert.equal(await olderRow.locator('.record-count').innerText(),'采样详情');
      await page.locator('#item-filters summary').click();
      await page.locator('#item-sort').selectOption('changed');
      await page.locator('#item-filters summary').click();
      const labels={'168':'近一周','336':'近两周','720':'近一月','2160':'近一季','4320':'近半年','8760':'近一年'};
      for(const [hours,record] of expectedRanges){
        await picker.selectOption(hours);
        const label=labels[hours]+'净变化';
        await page.getByRole('columnheader',{name:label,exact:true}).waitFor();
        const camera=rows.locator(`xpath=self::tr[@data-item-id="${longRangeId}"]`);
        const yen=fen=>'¥'+(fen/100).toFixed(2);
        await expectLow(camera,labels[hours]+' 最低',yen(record.window.low_fen));
        assert.equal(await camera.locator('.reference-price').innerText(),yen(record.window.reference_fen)+' → '+yen(record.window.last_fen));
        assert.equal(await camera.locator('.record-count').innerText(),record.count+' 次变价');
        assert.equal(await camera.locator('.net-cell').getAttribute('data-label'),label);
        assert.equal(await olderRow.locator('.record-count').innerText(),'1 次变价');
        assert.equal(await olderRow.locator('.reference-price').innerText(),'¥109.00 → ¥99.00');
        assert.equal(await rows.first().getAttribute('data-item-id'),longRangeId);
        const idsByOrder=await rows.evaluateAll(nodes=>nodes.map(node=>node.dataset.itemId));
        assert.ok(idsByOrder.indexOf(ids.flat)<idsByOrder.indexOf(ids.starred),'a change outside 48 hours sorts ahead of unchanging products');
      }
      await olderRow.locator('.record-toggle').click();
      const olderDetail=page.locator('#detail-'+ids.flat);
      await olderDetail.locator('.event-point').waitFor();
      await olderDetail.locator('.history-button').click();
      assert.equal(await page.locator('#trend-range').inputValue(),'8760');
      assert.equal(await page.locator('#trend-bucket').inputValue(),'10080');
      await page.locator('#chart svg').waitFor();
      await page.locator('#close-history').click();
      const allSummary=await page.locator('#change-summary').textContent();
      const annual=await api('timeline?hours=8760');
      assert.equal(allSummary,`${initial.length} 件商品 · ${Object.values(annual.items).reduce((sum,record)=>sum+record.count,0)} 次变价`);
      await page.locator('#item-filters summary').click();
      await page.locator('#item-filter').selectOption('changed');
      await page.locator('#item-filters summary').click();
      assert.equal(await olderRow.isVisible(),true,'annual change survives the all-items filter');
      await page.locator('[data-change-hours="24"]').click();
      assert.equal(await olderRow.count(),0,'older changes do not match the 24-hour filter');
      await picker.selectOption('8760');
      await olderRow.waitFor();
      await page.locator('#item-filters summary').click();
      await page.locator('#item-filter').selectOption('all');
      await page.locator('#item-filters summary').click();
      for(const width of [360,390]){
        await page.setViewportSize({width,height:844});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.equal(await picker.isVisible(),true);
      }
      await page.setViewportSize({width:1440,height:900});
      await page.locator('[data-view="timeline"]').click();
      assert.equal(await picker.inputValue(),'8760');
      await page.locator('[data-change-hours="24"]').click();
      await page.locator('[data-view="all"]').click();
      assert.equal(await olderRow.locator('.record-count').innerText(),'采样详情');
      pass('全部商品六个长周期更新净变化、次数、总计与最近变价排序，桌面及窄屏可用');
    }

    await page.locator('[data-view="timeline"]').click();
    await page.setViewportSize({width:1440,height:900});
    await page.evaluate(()=>{window.scrollTo(0,0);const toast=document.querySelector('#toast');if(toast)toast.hidden=true;});
    const openDetail=timeline.locator('#axis-detail .axis-close');
    if(await openDetail.isVisible())await openDetail.click();
    const desktopMetrics=await page.evaluate(idToProduct=>{
      const nodes=[...document.querySelectorAll('#price-timeline .axis-row[data-item-id]')];
      const visible=nodes.filter(node=>{const r=node.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight;});
      const productIds=new Set(visible.map(node=>idToProduct[node.dataset.itemId]));
      const title=document.querySelector('#price-timeline .axis-identity strong');
      const style=title?getComputedStyle(title):null,heading=document.querySelector('#page-title');
      const headingStyle=heading?getComputedStyle(heading):null;
      return {viewport:{width:innerWidth,height:innerHeight},completeDistinctProducts:productIds.size,completeSkus:visible.length,
        pageTitleFontSize:headingStyle?.fontSize||null,pageTitleLineHeight:headingStyle?.lineHeight||null,
        skuTitleFontSize:style?.fontSize||null,skuTitleLineHeight:style?.lineHeight||null,
        rowHeight:visible[0]?.getBoundingClientRect().height||null,
        documentWidth:document.documentElement.scrollWidth};
    },ready.products);
    assert.equal(desktopMetrics.documentWidth,1440,`desktop overflow: ${JSON.stringify(desktopMetrics)}`);
    assert.ok(desktopMetrics.completeDistinctProducts>0,'desktop shows complete product rows');
    console.log('METRIC: timeline desktop '+JSON.stringify(desktopMetrics));
    await page.screenshot({path:path.join(qaRoot,'desktop.png'),animations:'disabled'});

    await page.setViewportSize({width:1024,height:900});
    const mediumLayout=await page.evaluate(id=>{
      const row=document.querySelector(`#price-timeline .axis-row[data-item-id="${id}"]`);
      const bounds=node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right};};
      return {viewport:innerWidth,document:document.documentElement.scrollWidth,body:document.body.scrollWidth,
        product:bounds(row.querySelector('.axis-name')),quote:bounds(row.querySelector('.axis-quote')),
        track:bounds(row.querySelector('.axis-track'))};
    },ids.standard);
    assert.ok(mediumLayout.document<=1024&&mediumLayout.body<=1024,`1024px overflow: ${JSON.stringify(mediumLayout)}`);
    assert.ok(mediumLayout.product.right<=mediumLayout.quote.left+1&&mediumLayout.quote.right<=mediumLayout.track.left+1,
      `1024px quote stays centered between identity and chart: ${JSON.stringify(mediumLayout)}`);

    for(const width of [390,360]){
      await page.setViewportSize({width,height:844});
      await page.evaluate(()=>window.scrollTo(0,0));
      const overflow=await page.evaluate(()=>({viewport:innerWidth,document:document.documentElement.scrollWidth,body:document.body.scrollWidth}));
      assert.ok(overflow.document<=width&&overflow.body<=width,`${width}px overflow: ${JSON.stringify(overflow)}`);
      assert.equal(await lowDiffRow.locator('.axis-track').isVisible(),true,`${width}px collapsed row keeps its small chart visible`);
      assert.equal(await lowDiffRow.locator('.axis-quote .axis-amount').isVisible(),true,`${width}px collapsed row keeps the current quote visible`);
      await expectLow(lowDiffRow,'24h 最低','¥149.00','高 ¥10.00');
      const stripBelowQuote=await lowDiffRow.evaluate(row=>
        row.querySelector('.range-low').getBoundingClientRect().top>=row.querySelector('.axis-quote-line').getBoundingClientRect().bottom);
      assert.equal(stripBelowQuote,true,`${width}px keeps the lowest price below the current quote`);
      await lowDiffRow.locator('.axis-track').click();
      await lowDiffRow.locator('.axis-detail').waitFor({state:'visible'});
      await lowDiffRow.locator('.axis-close').click();
      const row=timeline.locator(`.axis-row[data-item-id="${ids.long}"]`);
      assert.match(await row.locator('.axis-name strong').getAttribute('title'),/长标题验证/);
      await row.locator('.axis-name').click();
      await row.locator('.axis-detail').waitFor({state:'visible'});
      assert.match(await row.locator('.axis-detail h2').innerText(),/轻量便携智能降噪头戴式蓝牙耳机/);
      const rowBounds=await row.evaluate(node=>({left:node.getBoundingClientRect().left,right:node.getBoundingClientRect().right}));
      assert.ok(rowBounds.left>=0&&rowBounds.right<=width+1,`${width}px row overflow: ${JSON.stringify(rowBounds)}`);
      await row.locator('.axis-close').click();
    }
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>{window.scrollTo(0,0);const toast=document.querySelector('#toast');if(toast)toast.hidden=true;if(document.activeElement instanceof HTMLElement)document.activeElement.blur();});
    await page.screenshot({path:path.join(qaRoot,'mobile.png'),animations:'disabled'});
    pass('360/390px 无横向溢出，手机收起态显示现价与小图，趋势和商品名均可展开明细');

    const blankPage=await context.newPage();
    await blankPage.goto(blankBase+'/#token='+encodeURIComponent(ready.blank.token),{waitUntil:'domcontentloaded'});
    await blankPage.locator('#workspace').waitFor({state:'visible'});
    assert.equal(await blankPage.locator('[data-view="timeline"]').getAttribute('aria-pressed'),'true');
    await blankPage.locator('#empty').waitFor({state:'visible'});
    await blankPage.locator('#collection-health').waitFor({state:'visible'});
    assert.match(await blankPage.locator('#collection-health').innerText(),/插件尚未连接/);
    assert.equal(await blankPage.locator('#price-timeline .axis-row[data-item-id]').count(),0);
    pass('空库显示初次同步提示且不生成虚构商品');
  }

  assert.deepEqual(pageErrors,[],'no uncaught page exceptions');
  assert.deepEqual(externalRequests,[],'browser must not contact external hosts');
  console.log(`PASS: isolated ${label} time-axis acceptance; no uncaught page errors or external requests.`);
}finally{
  if(browser)await browser.close();
  service.kill('SIGTERM');
  await Promise.race([new Promise(resolve=>service.once('exit',resolve)),new Promise(resolve=>setTimeout(resolve,2500))]);
}
