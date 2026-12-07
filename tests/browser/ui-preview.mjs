// Full local UI acceptance with synthetic product images and disposable data.
// The image CDN URLs are intercepted by the Python fixture; no shopping site
// or production data directory is contacted.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {once} from 'node:events';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require('playwright');}
catch {playwright=require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||'','playwright'));}
const root=fileURLToPath(new URL('../../',import.meta.url));
const fixtures=path.join(root,'tests/fixtures/products');
const screenshotDir=process.env.CARTWATCH_SCREENSHOT_DIR||path.join(root,'temp/price-ledger-ui');
mkdirSync(screenshotDir,{recursive:true});
const executablePath=process.env.CARTWATCH_CHROMIUM||playwright.chromium.executablePath();
assert.ok(existsSync(executablePath),'Set CARTWATCH_CHROMIUM to the approved local Chrome executable.');
assert.ok(existsSync(path.join(fixtures,'keyboard.jpg')),'Synthetic product image fixtures are missing.');

const fixture=String.raw`
import json,os,signal,sqlite3,tempfile,threading
from datetime import datetime,timedelta,timezone
from pathlib import Path
from unittest.mock import patch
from cartwatch.config import Config
from cartwatch.store import Store
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer

with tempfile.TemporaryDirectory(prefix='cartwatch-ui-preview-') as directory:
    data_dir=Path(directory)
    cfg=Config(data_dir)
    cfg.update({'scan_enabled':True,'scan_interval_minutes':1440,
                'reports':{'enabled':False},
                'agent':{'enabled':False,'notify_macos':False},
                'notifications':{'enabled':False,'notify_macos':False}},local=True)
    limits={'min_gap_seconds':0,'global_gap_seconds':0,'daily_limit':10000}
    store=Store(data_dir/'cartwatch.sqlite3',collection_limits=limits)
    year_samples=[(350,149900),(300,139900),(240,134900),(180,129900)]
    for index,(days,price) in enumerate(year_samples):
        captured=(datetime.now(timezone.utc)-timedelta(days=days)).isoformat()
        store.ingest({'schema_version':1,'run_id':'year-preview-'+str(index),'platform':'jd','account_key':'合成预览',
            'captured_at':captured,'source_url':'https://cart.jd.com/cart_index','status':'ok','coverage':'complete','expected_count':1,'errors':[],
            'items':[{'product_id':'7002','sku_id':'7002','title':'轻奢主动降噪头戴式蓝牙耳机','spec_text':'曜石灰 / 国际版 / 40 小时续航',
                'shop':'合成声学工作室','url':'https://item.jd.com/7002.html','quantity':1,'price_fen':price,
                'price_kind':'cart_display','price_text':'¥'+str(price/100),'promotion_text':'','region_key':'preview-test','confidence':'high'}]})

    # Reopen a synthetic pre-thumbnail database to verify additive migration.
    legacy_path=data_dir/'legacy.sqlite3'
    legacy=Store(legacy_path)
    legacy.ingest({'schema_version':1,'run_id':'legacy-fixture','platform':'jd','account_key':'old-library',
        'captured_at':datetime.now(timezone.utc).isoformat(),'source_url':'https://cart.jd.com/cart_index',
        'status':'ok','coverage':'unknown','expected_count':None,'errors':[],
        'items':[{'product_id':'9001','sku_id':'9001','title':'旧库无图商品','spec_text':'黑色','shop':'合成店铺',
            'url':'https://item.jd.com/9001.html','quantity':1,'price_fen':9900,'price_kind':'cart_display',
            'price_text':'¥99.00','promotion_text':'','region_key':'fixture','confidence':'high'}]})
    with sqlite3.connect(legacy_path) as conn:
        conn.execute('DROP TABLE item_images')
    migrated=Store(legacy_path)
    old_item=migrated.list_items()[0]
    assert old_item.get('image_key') is None

    counts_path=data_dir/'download-counts.json'
    counts_path.write_text('{}',encoding='utf-8')
    counts={}
    counts_lock=threading.Lock()
    image_dir=Path(os.environ['CARTWATCH_PRODUCT_FIXTURES'])
    def local_download(url):
        with counts_lock:
            counts[url]=counts.get(url,0)+1
            counts_path.write_text(json.dumps(counts),encoding='utf-8')
        if url.endswith('/synthetic-fail.jpg'):
            raise ValueError('synthetic thumbnail failure')
        name=Path(url).name.removeprefix('synthetic-')
        return (image_dir/name).read_bytes()
    image_patch=patch('cartwatch.thumbnails.download',local_download)
    image_patch.start()
    store.heartbeat('synthetic-preview-worker',{'protocol':3,'approved_platforms':['jd','taobao']})
    scheduler=Scheduler(store,cfg)
    server=LocalServer(cfg,store,scheduler,port=0)
    def stop(*args):raise KeyboardInterrupt
    signal.signal(signal.SIGTERM,stop)
    print(json.dumps({'port':server.server_address[1],'token':cfg.get()['token'],
                      'data_dir':str(data_dir),'legacy_without_image':True}),flush=True)
    try:
        server.serve_forever(poll_interval=.05)
    except KeyboardInterrupt:
        pass
    finally:
        scheduler.stop()
        server.server_close()
        image_patch.stop()
`;

const pythonCommand=process.env.CARTWATCH_PYTHON||'mise';
const pythonArgs=process.env.CARTWATCH_PYTHON?['-u','-c',fixture]:['exec','python@3.12.15','--','python','-u','-c',fixture];
const python=spawn(pythonCommand,pythonArgs,{
  cwd:root,stdio:['ignore','pipe','pipe'],
  env:{...process.env,CARTWATCH_PRODUCT_FIXTURES:fixtures},
});
let stderr='';python.stderr.on('data',chunk=>stderr+=chunk);
let browser;
const passed=[];
const pass=label=>{passed.push(label);console.log('PASS: '+label);};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
try {
  const ready=await new Promise((resolve,reject)=>{
    let output='';
    const timer=setTimeout(()=>reject(new Error(stderr||'Isolated CartWatch service startup timed out')),15000);
    python.stdout.on('data',chunk=>{
      output+=chunk;
      if(output.includes('\n')){clearTimeout(timer);try{resolve(JSON.parse(output.split('\n')[0]));}catch(error){reject(error);}}
    });
    python.once('error',reject);
    python.once('exit',code=>{clearTimeout(timer);reject(new Error(`Fixture service exited (${code}): ${stderr}`));});
  });
  assert.equal(ready.legacy_without_image,true);
  const base='http://127.0.0.1:'+ready.port;
  async function api(endpoint,method='GET',body){
    const response=await fetch(base+'/api/v1/'+endpoint,{
      method,headers:{Authorization:'Bearer '+ready.token,...(body===undefined?{}:{'Content-Type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    const data=await response.json();
    assert.ok(response.ok,`${method} ${endpoint}: ${JSON.stringify(data)}`);
    return data;
  }
  const products={
    jd:[
      {product_id:'7001',sku_id:'7001',title:'旗舰三模机械键盘 Pro · 热插拔铝合金游戏办公键盘完整性价比套装',spec_text:'雾白 / 87键热插拔 / 三模 / 2.4G + 蓝牙 5.3 / US 配列',shop:'合成器物研究所',url:'https://item.jd.com/7001.html',quantity:1,price_kind:'cart_display',promotion_text:'',region_key:'preview-test',confidence:'high',cart_position:1,image_url:'https://img10.360buyimg.com/n7/synthetic-keyboard.jpg'},
      {product_id:'7002',sku_id:'7002',title:'轻奢主动降噪头戴式蓝牙耳机',spec_text:'曜石灰 / 国际版 / 40 小时续航',shop:'合成声学工作室',url:'https://item.jd.com/7002.html',quantity:1,price_kind:'cart_display',promotion_text:'',region_key:'preview-test',confidence:'high',cart_position:2,image_url:'https://img11.360buyimg.com/n7/synthetic-headphones.jpg'},
    ],
    taobao:[
      {product_id:'8001',sku_id:'8101',title:'手作咖啡滤杯与分享壶礼盒',spec_text:'烟灰玻璃 / 600mL / 原木底座',shop:'慢煮咖啡器具店',url:'https://item.taobao.com/item.htm?id=8001&skuId=8101',quantity:1,price_kind:'cart_display',promotion_text:'满减仅供演示',region_key:'preview-test',confidence:'high',cart_position:1,image_url:'https://img.alicdn.com/imgextra/synthetic-coffee.jpg'},
      {product_id:'8001',sku_id:'8102',title:'手作咖啡滤杯与分享壶礼盒',spec_text:'琥珀玻璃 / 600mL / 原木底座',shop:'慢煮咖啡器具店',url:'https://item.taobao.com/item.htm?id=8001&skuId=8102',quantity:1,price_kind:'cart_display',promotion_text:'满减仅供演示',region_key:'preview-test',confidence:'high',cart_position:2,image_url:'https://img.alicdn.com/imgextra/synthetic-coffee.jpg'},
      {product_id:'8002',sku_id:'8201',title:'轻量随行保温杯',spec_text:'雾蓝 / 500mL',shop:'山行日用',url:'https://item.taobao.com/item.htm?id=8002&skuId=8201',quantity:1,price_kind:'cart_display',promotion_text:'',region_key:'preview-test',confidence:'high',cart_position:3},
    ],
  };
  function sampled(row,price){
    return {...row,price_fen:price,price_text:'¥'+(price/100).toFixed(2)};
  }
  async function collect(platform,rows){
    const {job}=await api('scan','POST',{platform});
    const claim=await api('jobs/claim','POST',{worker_id:'synthetic-ui-preview',protocol:3,platforms:['jd','taobao']});
    assert.equal(claim.job.id,job.id);
    const capturedAt=new Date().toISOString();
    const snapshot={schema_version:1,run_id:crypto.randomUUID(),platform,account_key:'合成预览',captured_at:capturedAt,
      source_url:platform==='jd'?'https://cart.jd.com/cart_index':'https://cart.taobao.com/cart.htm',
      status:'ok',coverage:'complete',expected_count:rows.length,errors:[],
      items:rows.map(row=>({...row,quantity:row.quantity,price_text:row.price_text}))};
    const result=await api(`jobs/${job.id}/result`,'POST',snapshot);
    assert.equal(result.accepted,rows.length);
  }
  await collect('jd',[sampled(products.jd[0],89900),sampled(products.jd[1],129900)]);
  const sourceUrls=[products.jd[0].image_url,products.jd[1].image_url,products.taobao[0].image_url];
  async function downloadCounts(){
    try{return JSON.parse(readFileSync(path.join(ready.data_dir,'download-counts.json'),'utf8'));}catch{return {};}
  }
  async function waitForCount(url,count){
    const deadline=Date.now()+10000;
    while(Date.now()<deadline){if((await downloadCounts())[url]>=count)return;await sleep(40);}
    throw new Error(`thumbnail mock was not called ${count} time(s): ${url}`);
  }
  for(const url of sourceUrls.slice(0,2))await waitForCount(url,1);
  await collect('taobao',[sampled(products.taobao[0],35900),sampled(products.taobao[1],40900),sampled(products.taobao[2],12900)]);
  await waitForCount(sourceUrls[2],1);
  const countsAfterRepeat=await downloadCounts();
  for(const url of sourceUrls)assert.equal(countsAfterRepeat[url],1,`initial image should be cached once: ${url}`);
  pass('两平台首轮结果通过真实鉴权 API 写入隔离 SQLite，合成图首次缓存');

  const initialItems=(await api('items')).items;
  assert.equal(initialItems.length,5);
  const keyboard=initialItems.find(item=>item.product_id==='7001');
  const headphone=initialItems.find(item=>item.product_id==='7002');
  const coffee=initialItems.find(item=>item.product_id==='8001'&&item.sku_id==='8101');
  const bottle=initialItems.find(item=>item.product_id==='8002');
  assert.equal(bottle.image_key,null);
  const coffeeVariants=initialItems.filter(item=>item.product_id==='8001');
  assert.equal(coffeeVariants.length,2);
  assert.notEqual(coffeeVariants[0].spec_text,coffeeVariants[1].spec_text);
  const firstImage=(await api(`items/${keyboard.id}/thumbnail`)).image;
  assert.match(firstImage,/^data:image\/png;base64,/);
  pass('旧库无图行迁移后可读，同款两个规格保持独立记录，缺图商品使用占位');

  browser=await playwright.chromium.launch({headless:true,executablePath,args:['--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync','--disable-default-apps','--metrics-recording-only']});
  const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1,locale:'zh-CN',timezoneId:'Asia/Shanghai'});
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  page.setDefaultNavigationTimeout(15000);
  const pageErrors=[],externalRequests=[];let stateWithoutPlatform=null,resolveEmptyState=null;
  page.on('pageerror',error=>pageErrors.push(error.message));
  page.on('request',request=>{if(!request.url().startsWith(base)&&!request.url().startsWith('data:'))externalRequests.push(request.url());});
  await page.route('**/api/v1/state',async route=>{
    if(!stateWithoutPlatform){await route.continue();return;}
    const response=await route.fetch();
    const data=await response.json();data.items=data.items.filter(item=>item.platform!==stateWithoutPlatform);
    await route.fulfill({response,body:JSON.stringify(data)});
    resolveEmptyState?.();resolveEmptyState=null;
  });
  async function markSynthetic(){
    await page.evaluate(()=>{
      document.body.dataset.cartwatchFixture='synthetic';
      if(document.getElementById('synthetic-preview-label'))return;
      const badge=document.createElement('span');badge.id='synthetic-preview-label';badge.textContent='合成数据';badge.setAttribute('aria-label','合成数据，本地浏览器验收');
      badge.style.cssText='display:inline-block;margin-left:8px;padding:3px 8px;border-radius:12px;background:#f1eee4;color:#6f6041;font-size:10px;white-space:nowrap';
    document.querySelector('.page-actions')?.append(badge);
    });
  }
  async function clearPreviewToast(){
    await page.evaluate(()=>{
      const toast=document.querySelector('#toast');
      if(toast)toast.hidden=true;
      if(document.activeElement instanceof HTMLElement)document.activeElement.blur();
    });
  }
  await page.goto(base+'/#token='+encodeURIComponent(ready.token),{waitUntil:'domcontentloaded'});
  await page.locator('#workspace').waitFor({state:'visible'});
  assert.equal(new URL(page.url()).hash,'');
  await markSynthetic();
  assert.equal(await page.locator('.sidebar').count(),0);
  assert.equal(await page.locator('#overview-chart, #overview-item, #history-dialog').count(),0);
  assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase()),'#5147cc');
  assert.equal(await page.locator('[data-view=timeline]').getAttribute('aria-pressed'),'true');
  await page.locator('[data-view=review]').click();
  assert.equal(await page.locator('[data-view=review]').getAttribute('aria-pressed'),'true');
  await page.locator('#buying-desk').waitFor({state:'visible'});
  assert.equal(await page.locator('#desk-card').isVisible(),true);
  await page.locator('[data-view=all]').click();
  await page.locator('#item-filters summary').click();
  await page.locator('#item-filter').selectOption('changed');
  await page.locator('#item-filters summary').click();
  assert.equal(await page.locator('[data-view=all]').getAttribute('aria-pressed'),'true');
  assert.ok(await page.locator('[data-change-hours="24"]').count());
  assert.ok(await page.locator('[data-change-hours="48"]').count());
  const brandIcon=page.locator('.brand img');
  await brandIcon.waitFor({state:'visible'});
  assert.equal(await brandIcon.evaluate(image=>image.complete&&image.naturalWidth>0&&image.naturalHeight>0),true);
  assert.match(await brandIcon.getAttribute('src'),/brand\.png/);
  function itemRows(){return page.locator('#items > tr.item-row');}
  function findItem(name){return page.locator('#items > tr.item-row').filter({hasText:name});}
  async function itemDetail(row){
    const detail=row.locator('xpath=following-sibling::tr[1]');
    const toggle=row.locator('.record-toggle');
    if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
    await detail.waitFor({state:'visible'});
    assert.equal(await detail.evaluate(node=>node.matches('.item-detail')),true);
    return detail;
  }
  async function checkNavigation(width,height=1000){
    await page.setViewportSize({width,height});
    const layout=await page.evaluate(()=>{
      const header=document.querySelector('header.app-nav');
      const rect=node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width};};
      return {header:rect(header),buttons:[...header.querySelectorAll('[data-tab]')].map(rect),scrollWidth:document.documentElement.scrollWidth,
        selected:header.querySelector('[data-tab][aria-current="page"]')?.dataset.tab};
    });
    assert.ok(Math.abs(layout.header.left)<1&&Math.abs(layout.header.width-width)<1,`full-width navigation at ${width}px: ${JSON.stringify(layout)}`);
    assert.ok(layout.buttons.length===4&&layout.buttons.every(button=>button.width>0&&button.left>=0&&button.right<=width),`menu controls fit at ${width}px: ${JSON.stringify(layout)}`);
    assert.ok(layout.scrollWidth<=width,`page overflow at ${width}px: ${JSON.stringify(layout)}`);
    return layout;
  }
  await checkNavigation(1440);
  assert.equal((await checkNavigation(1280)).selected,'products');
  await page.waitForFunction(()=>/^\d+ 件商品 · \d+ 次变价$/.test(document.querySelector('#change-summary').textContent));
  assert.equal(await page.locator('#change-summary').textContent(),'0 件商品 · 0 次变价');
  assert.equal(await itemRows().count(),0,'a fresh synthetic cart has no price changes in the selected window');
  await page.locator('.no-matches').waitFor({state:'visible'});
  assert.equal(await page.locator('.no-matches').textContent(),'所选区间内未观察到变价。');
  await page.locator('#item-filters summary').click();
  await page.locator('#item-filter').selectOption('all');
  await page.locator('#item-filters summary').click();
  await itemRows().last().scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>{
    const images=[...document.querySelectorAll('.product-thumbnail img')];
    return images.length===4&&images.every(image=>image.complete&&image.naturalWidth>0&&image.naturalHeight>0);
  });
  await findItem('保温杯').locator('.product-thumbnail').filter({hasText:'暂无图'}).waitFor();
  assert.equal(await page.locator('#count').textContent(),'5');
  assert.equal(await page.locator('#count').count(),1);assert.equal(await page.locator('#watched').count(),1);
  assert.equal(await page.locator('.product-thumbnail img').count(),4);
  const oldDatabaseRow=findItem('旧库无图商品');
  assert.equal(await oldDatabaseRow.count(),0,'legacy migration fixture is separate from the dashboard database');
  const missing=findItem('保温杯');
  assert.equal(await missing.locator('.product-thumbnail img').count(),0);
  pass('实际控制台完成配对并显示五件商品、四个已解码图片和缺图占位');

  await page.locator('#search').fill('键盘');
  const keyboardRow=findItem('机械键盘');
  await keyboardRow.locator('.priority-button').click();
  await page.waitForFunction(()=>document.querySelector('#watched').textContent==='1');
  await page.locator('#search').fill('主动降噪');
  const headphoneRow=findItem('耳机');
  await headphoneRow.locator('.priority-button').click();
  await page.waitForFunction(()=>document.querySelector('#watched').textContent==='2');
  const headphoneDetail=await itemDetail(headphoneRow);
  assert.equal(await headphoneDetail.locator('input[type="checkbox"]').isChecked(),true,'new rows start with price reminders enabled');
  await headphoneDetail.locator('.target-input').fill('1200');
  await headphoneDetail.locator('.target-input').press('Tab');
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('目标价已保存'));
  await page.locator('#search').fill('手作咖啡');
  const coffeeRow=findItem('手作咖啡');
  assert.equal(await coffeeRow.count(),2,'same product must expose both synthetic specifications');
  await coffeeRow.first().locator('.priority-button').click();
  await page.waitForFunction(()=>document.querySelector('#watched').textContent==='3');
  await page.locator('#search').fill('保温杯');
  await findItem('保温杯').locator('.priority-button').click();
  await page.waitForFunction(()=>document.querySelector('#watched').textContent==='4');
  assert.equal(await page.locator('#missing').textContent(),'0','the latest Taobao scan still contains the starred bottle');
  await page.locator('#search').fill('');

  await collect('jd',[sampled(products.jd[0],79900),sampled(products.jd[1],116900)]);
  await collect('taobao',[sampled(products.taobao[0],31900),sampled(products.taobao[1],35900)]);
  await collect('jd',[sampled(products.jd[0],79900),sampled(products.jd[1],126000)]);
  await collect('taobao',[sampled(products.taobao[0],31900),sampled(products.taobao[1],34900)]);
  const progressed=(await api('items')).items;
  const progressedKeyboard=progressed.find(item=>item.id===keyboard.id);
  const progressedHeadphone=progressed.find(item=>item.id===headphone.id);
  const progressedBottle=progressed.find(item=>item.id===bottle.id);
  assert.equal(progressedKeyboard.last_change.price_fen,79900);
  assert.equal(progressedKeyboard.last_change.previous_fen,89900);
  for(const hours of ['24','48']){
    const window=progressedKeyboard.price_windows[hours];
    assert.equal(window.reference_fen,89900);
    assert.equal(window.last_fen,79900);
    assert.equal(window.change_fen,-10000);
    assert.equal(window.last_at,progressedKeyboard.last_seen);
    assert.equal(Date.parse(window.end)-Date.parse(window.start),Number(hours)*60*60*1000);
  }
  assert.equal(progressedHeadphone.price_windows['24'].change_fen,-3900);
  assert.notEqual(progressedHeadphone.price_windows['24'].change_fen,
    progressedHeadphone.last_change.price_fen-progressedHeadphone.last_change.previous_fen,
    'window net change must stay distinct from the latest individual rebound');
  assert.ok(Date.parse(progressedKeyboard.last_seen)>Date.parse(progressedKeyboard.last_change.at),'a repeated equal price must advance sampling time without creating another price change');
  assert.equal(progressedHeadphone.price_fen,126000);
  assert.equal(progressedHeadphone.target_fen,120000);
  assert.equal(progressedHeadphone.seen_in_latest_scan,true);
  assert.equal(progressedBottle.seen_in_latest_scan,false);
  const repeatedCounts=await downloadCounts();
  for(const url of sourceUrls)assert.equal(repeatedCounts[url],1,`repeat scan should reuse cached image: ${url}`);
  await page.reload({waitUntil:'domcontentloaded'});
  await page.locator('#workspace').waitFor({state:'visible'});
  await markSynthetic();
  const mixedItems=(await api('items')).items;
  const mixedByPlatform={jd:mixedItems.filter(item=>item.platform==='jd'),taobao:mixedItems.filter(item=>item.platform==='taobao')};
  const changedItems=items=>items.filter(item=>(item.recent_changes||[]).some(change=>change.at>=(item.price_windows?.['24']?.start||'')));
  const platformButton=value=>page.locator(`.platform-picker [data-platform="${value}"]`);
  async function selectPlatform(value){
    const button=platformButton(value);
    if(await button.getAttribute('aria-pressed')!=='true')await button.click();
    await page.waitForFunction(selected=>document.querySelector(`[data-platform="${selected}"]`)?.getAttribute('aria-pressed')==='true',value);
  }
  assert.equal(await page.locator('#item-filters').evaluate(node=>node.open),false);
  for(const value of ['all','jd','taobao']){
    const button=platformButton(value),box=await button.boundingBox();
    assert.ok(await button.isVisible()&&box?.width>0,`${value} platform switch is visible while filters are collapsed`);
    assert.equal(await button.evaluate(node=>node.closest('#item-filters')),null,'platform switching must not live inside the expandable filter sheet');
  }
  assert.equal(await platformButton('all').locator('span').textContent(),String(mixedItems.length));
  for(const value of ['jd','taobao'])assert.equal(await platformButton(value).locator('span').textContent(),String(mixedByPlatform[value].length));
  const allCounts=await page.locator('#watched,#count').evaluateAll(nodes=>nodes.map(node=>node.textContent));
  assert.deepEqual(allCounts,["4","5"]);
  pass('全部平台、京东购物车和淘宝购物车常显，并标出各自商品数');

  const expectedItemsForView=(value,view)=>{
    const source=mixedByPlatform[value];
    return view==='focus'?source.filter(item=>item.priority):view==='timeline'?changedItems(source):source;
  };
  async function visibleViewIds(view){
    if(view==='timeline')return page.locator('#axis-list > .axis-row').evaluateAll(rows=>rows.map(row=>row.dataset.itemId));
    if(view==='review')return page.evaluate(()=>{
      const card=document.querySelector('#desk-card');
      return [...new Set([...(card.hidden?[]:[card.dataset.itemId]),...[...document.querySelectorAll('#desk-picks .desk-pick')].map(node=>node.dataset.itemId)].filter(Boolean))];
    });
    return itemRows().evaluateAll(rows=>rows.map(row=>row.dataset.itemId));
  }
  for(const value of ['jd','taobao']){
    await selectPlatform(value);
    const products=mixedByPlatform[value],changes=changedItems(products),focus=products.filter(item=>item.priority);
    assert.equal(await page.locator('#count').textContent(),String(products.length));
    assert.equal(await page.locator('#watched').textContent(),String(focus.length));
    const latest=products.reduce((current,item)=>item.last_seen>current?item.last_seen:current,'');
    const expectedSample=await page.evaluate(value=>'最近采样 '+new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(value)),latest);
    assert.equal(await page.locator('#last-refresh').textContent(),expectedSample,`${value} latest sample time follows the selected cart`);
    for(const view of ['timeline','focus','all','review']){
      await page.locator(`[data-view="${view}"]`).click();
      const expected=expectedItemsForView(value,view),visible=await visibleViewIds(view);
      assert.equal(await platformButton(value).getAttribute('aria-pressed'),'true',`${value} selection survives switching to ${view}`);
      if(view==='review'){
        const queueCount=await page.locator('#buying-desk .desk-modes [data-desk-mode] span').evaluateAll(nodes=>nodes.reduce((sum,node)=>sum+Number(node.textContent),0));
        assert.equal(queueCount,products.length,`${value}核价单分组只计入该平台`);
        assert.ok(visible.every(id=>expected.some(item=>String(item.id)===id)),`${value}核价单不得展示另一平台商品`);
        assert.match(await page.locator('#change-summary').textContent(),new RegExp(`监控 ${products.length} 件商品`));
      }else{
        assert.deepEqual(new Set(visible),new Set(expected.map(item=>String(item.id))),`${value} ${view} view`);
        assert.match(await page.locator('#change-summary').textContent(),new RegExp(`^${expected.length} 件商品 · \\d+ 次变价$`));
        if(view!=='timeline')assert.equal(await page.locator('#item-result-count').textContent(),`显示 ${expected.length} / ${expected.length} 件`);
      }
    }
    await page.locator('[data-view="all"]').click();
    await page.locator('#item-filters summary').click();
    await page.locator('#item-filter').selectOption('changed');
    assert.deepEqual(new Set(await visibleViewIds('all')),new Set(changes.map(item=>String(item.id))));
    await page.locator('#item-filter').selectOption('all');
    await page.locator('#item-filters summary').click();
  }
  pass('平台范围贯穿时间轴、重点、全部和核价单；全部商品变价筛选也遵从平台范围');

  await selectPlatform('jd');await page.locator('[data-view="timeline"]').click();
  const longTimeline=await api('timeline?hours=8760');
  const longWindowLabels=value=>{
    const records=mixedByPlatform[value].map(item=>longTimeline.items[item.id]?.window).filter(Boolean);
    const first=Math.min(...records.map(record=>Date.parse(record.first_at))),last=Math.max(...records.map(record=>Date.parse(record.last_at)));
    const format=time=>new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(time));
    return {first:format(first),last:format(last)};
  };
  await page.locator('#axis-long-range').selectOption('8760');
  await page.waitForFunction(()=>document.querySelector('#axis-loading').hidden&&document.querySelector('#axis-list').children.length>0);
  const jdYearLabels=longWindowLabels('jd'),jdYearSpan=await page.locator('#axis-span').textContent();
  assert.match(jdYearSpan,new RegExp(jdYearLabels.first));assert.match(jdYearSpan,new RegExp(jdYearLabels.last));
  const jdYearIds=await visibleViewIds('timeline');assert.ok(jdYearIds.every(id=>mixedByPlatform.jd.some(item=>String(item.id)===id)));
  await selectPlatform('taobao');await page.waitForFunction(()=>document.querySelector('#axis-loading').hidden);
  assert.equal(await page.locator('#axis-long-range').inputValue(),'8760','long range remains selected across platform switches');
  const taobaoYearLabels=longWindowLabels('taobao'),taobaoYearSpan=await page.locator('#axis-span').textContent();
  assert.match(taobaoYearSpan,new RegExp(taobaoYearLabels.first));assert.match(taobaoYearSpan,new RegExp(taobaoYearLabels.last));
  const taobaoYearIds=await visibleViewIds('timeline');assert.ok(taobaoYearIds.every(id=>mixedByPlatform.taobao.some(item=>String(item.id)===id)));
  pass('近一年时间轴的采样起止时间与商品均随平台切换，不混入另一平台');

  await selectPlatform('jd');await page.locator('#search').fill('不存在的合成商品');
  await page.locator('#axis-browse').waitFor({state:'visible'});
  assert.equal(await page.locator('#axis-browse').textContent(),'清除筛选');
  await page.locator('#axis-browse').click();
  assert.equal(await platformButton('jd').getAttribute('aria-pressed'),'true','clearing ordinary search filters must keep the chosen platform');
  await page.waitForFunction(()=>document.querySelectorAll('#axis-list > .axis-row').length>0);
  await page.locator('[data-view="all"]').click();
  await page.locator('#item-filters summary').click();await page.locator('#item-filter').selectOption('up');
  assert.equal(await platformButton('jd').getAttribute('aria-pressed'),'true');
  assert.ok((await visibleViewIds('all')).every(id=>mixedByPlatform.jd.some(item=>String(item.id)===id)));
  await page.locator('#item-filter').selectOption('all');await page.locator('#item-filters summary').click();
  assert.equal(await platformButton('jd').getAttribute('aria-pressed'),'true');
  await page.setViewportSize({width:360,height:844});
  const narrowPlatform=await page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,buttons:[...document.querySelectorAll('.platform-picker [data-platform]')].map(node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width,visible:getComputedStyle(node).visibility!=='hidden'&&r.height>0};})}));
  assert.ok(narrowPlatform.scrollWidth<=360&&narrowPlatform.buttons.length===3&&narrowPlatform.buttons.every(button=>button.visible&&button.width>0&&button.left>=0&&button.right<=360),JSON.stringify(narrowPlatform));
  await page.setViewportSize({width:1440,height:1000});
  await page.reload({waitUntil:'domcontentloaded'});await page.locator('#workspace').waitFor({state:'visible'});await markSynthetic();
  assert.equal(await platformButton('jd').getAttribute('aria-pressed'),'true','platform choice survives browser refresh');
  pass('清空普通筛选不改变平台，窄屏三个平台入口仍可见且页面无横向溢出，刷新保留选择');
  await platformButton('all').click();

  await page.locator('[data-view=all]').click();
  await page.locator('#item-filters summary').click();
  await page.locator('#item-filter').selectOption('changed');
  await page.locator('#item-filters summary').click();
  await page.waitForFunction(()=>document.querySelectorAll('#items > tr.item-row').length>0);
  assert.equal(await findItem('机械键盘').count(),1,'multiple synthetic scans should put the changed keyboard in the change ledger');
  assert.match(await page.locator('#change-summary').textContent(),/次变价/);
  pass('全部商品可筛选连续采样中出现的变价');
  await page.locator('[data-view="focus"]').click();
  assert.equal(await itemRows().count(),4);
  assert.equal(await page.locator('#missing').textContent(),'1','missing count includes starred products absent from the latest scan');
  await itemRows().last().scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>{
    const images=[...document.querySelectorAll('.product-thumbnail img')];
    return images.length===3&&images.every(image=>image.complete&&image.naturalWidth>0&&image.naturalHeight>0);
  });
  const decoded=await page.locator('.product-thumbnail img').evaluateAll(images=>images.map(image=>({width:image.naturalWidth,height:image.naturalHeight,complete:image.complete})));
  assert.ok(decoded.every(image=>image.width>0&&image.height>0&&image.complete));
  await page.evaluate(()=>window.scrollTo(0,0));
  const headphoneFocusRow=findItem('耳机');
  const headphoneFocusDetail=await itemDetail(headphoneFocusRow);
  assert.match(await headphoneFocusRow.textContent()+await headphoneFocusDetail.textContent(),/还差 ¥60\.00/);
  pass('搜索、浏览、四件加星、重点清单、目标价回涨与图片解码正常');

  await page.setViewportSize({width:1440,height:1000});
  await clearPreviewToast();
  await page.screenshot({path:path.join(screenshotDir,'focus-desktop.png'),fullPage:true,animations:'disabled'});
  const headphoneHistory=(await itemDetail(findItem('耳机'))).locator('.history-button');
  assert.equal(await headphoneHistory.count(),1);await headphoneHistory.click();
  await page.locator('#history-panel').waitFor({state:'visible'});
  assert.equal(await headphoneHistory.getAttribute('aria-expanded'),'true');
  await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('3次有效采样'));
  assert.match(await page.locator('#trend-summary').textContent(),/−¥39\.00/);
  assert.ok(await page.locator('#chart circle').count()>0);
  assert.equal(await page.locator('#items > tr.trend-row').count(),1);assert.equal(await page.locator('#items > tr.trend-row #history-panel').count(),1);
  assert.equal(await page.locator('#history-panel').evaluate(panel=>panel.closest('dialog')),null);
  assert.equal(await page.locator('#items > tr.trend-row').evaluate(row=>row.previousElementSibling.matches('tr.item-detail')&&row.previousElementSibling.previousElementSibling.textContent.includes('耳机')),true);
  await page.locator('#trend-range').selectOption('8760');assert.equal(await page.locator('#trend-bucket').inputValue(),'10080');
  await page.locator('#trend-form button').click();await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('存在较长采样缺口'));
  assert.match(await page.locator('#trend-summary').textContent(),/7次有效采样/);
  await clearPreviewToast();
  await page.screenshot({path:path.join(screenshotDir,'inline-trend.png'),fullPage:true,animations:'disabled'});
  pass('年趋势从真实隔离 SQLite 读取，行内图、摘要及采样缺口同屏');
  const keyboardTrend=(await itemDetail(findItem('机械键盘'))).locator('.history-button');
  await keyboardTrend.click();await page.waitForFunction(()=>document.querySelector('#history-panel').textContent.includes('旗舰三模机械键盘'));
  assert.equal(await page.locator('#items > tr.trend-row').count(),1);assert.equal(await page.locator('#items > tr.trend-row').evaluate(row=>row.previousElementSibling.matches('tr.item-detail')&&row.previousElementSibling.previousElementSibling.textContent.includes('机械键盘')),true);
  await page.locator('#close-history').click();
  await page.locator('#items > tr.trend-row').waitFor({state:'detached'});assert.equal(await keyboardTrend.getAttribute('aria-expanded'),'false');pass('加星商品趋势可展开、切换和收起，刷新前读取真实采样');

  await page.locator('[data-tab="reports"]').click();
  assert.equal(await page.locator('.app-nav [data-tab="reports"]').getAttribute('aria-current'),'page');
  await page.locator('#run-report').click();
  await page.waitForFunction(()=>document.querySelector('#report-content').textContent.includes('CartWatch 重点关注简报'),{},{timeout:15000});
  const brief=await page.locator('#report-content').textContent();
  assert.match(brief,/轻奢主动降噪头戴式蓝牙耳机/);
  assert.match(brief,/手作咖啡滤杯与分享壶礼盒/);
  assert.match(brief,/采到达标价 ¥1,169\.00/);
  assert.match(brief,/距目标还差 ¥60\.00/);
  assert.match(brief,/最近一轮未取得该商品的有效价格/);
  pass('本地简报记录目标价触达后回涨，并标记缺价商品');

  await page.locator('[data-tab="products"]').click();
  assert.equal(await page.locator('.app-nav [data-tab="products"]').getAttribute('aria-current'),'page');
  await page.locator('[data-view="all"]').click();
  await page.locator('#search').fill('');
  await page.setViewportSize({width:1280,height:1000});
  assert.equal((await checkNavigation(1280)).selected,'products');
  await itemRows().last().scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>{
    const images=[...document.querySelectorAll('.product-thumbnail img')];
    return images.length===4&&images.every(image=>image.complete&&image.naturalWidth>0&&image.naturalHeight>0);
  });
  await page.evaluate(()=>window.scrollTo(0,0));
  await clearPreviewToast();
  await page.screenshot({path:path.join(screenshotDir,'all-desktop.png'),animations:'disabled'});
  pass('笔记本宽度全部商品预览图已解码并完成截图');

  for(const width of [390,360]){
    await page.setViewportSize({width,height:844});
    await page.locator('[data-tab="products"]').click();
    assert.equal((await checkNavigation(width,844)).selected,'products');
    for(const view of ['timeline','focus','all']){
      await page.locator('[data-view="'+view+'"]').click();
      const scroll=await page.evaluate(()=>({width:innerWidth,document:document.documentElement.scrollWidth,body:document.body.scrollWidth}));
      assert.ok(scroll.document<=width&&scroll.body<=width,`${view} at ${width}px overflows: ${JSON.stringify(scroll)}`);
    }
    await page.locator('[data-tab="reports"]').click();
    const reportWidth=await page.evaluate(()=>document.documentElement.scrollWidth);
    assert.ok(reportWidth<=width,`reports at ${width}px overflows to ${reportWidth}px`);
    await page.locator('[data-tab="products"]').click();await page.locator('[data-view="focus"]').click();
    const mobileTrend=await itemDetail(findItem('耳机'));
    await mobileTrend.locator('.history-button').click();await page.locator('#history-panel').waitFor({state:'visible'});
    await page.locator('#trend-range').selectOption('8760');assert.equal(await page.locator('#trend-bucket').inputValue(),'10080');
    await page.locator('#trend-form button').click();await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('存在较长采样缺口'));
    await page.locator('#history-panel details').filter({hasText:'最近200条原始记录'}).locator('summary').click();
    const trendWidth=await page.evaluate(()=>({viewport:innerWidth,document:document.documentElement.scrollWidth,body:document.body.scrollWidth,panel:document.querySelector('#history-panel').getBoundingClientRect().right}));
    assert.ok(trendWidth.document<=width&&trendWidth.body<=width&&trendWidth.panel<=width,`inline year trend at ${width}px overflows: ${JSON.stringify(trendWidth)}`);
    await page.locator('#close-history').click();await page.locator('#items > tr.trend-row').waitFor({state:'detached'});
  }
  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-tab="products"]').click();
  await page.locator('[data-view="focus"]').click();
  await itemRows().last().scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>{
    const images=[...document.querySelectorAll('.product-thumbnail img')];
    return images.length===3&&images.every(image=>image.complete&&image.naturalWidth>0&&image.naturalHeight>0);
  });
  await page.evaluate(()=>window.scrollTo(0,0));
  await clearPreviewToast();
  await page.screenshot({path:path.join(screenshotDir,'focus-mobile.png'),animations:'disabled'});
  pass('390px 与 360px 的重点、全部商品和简报页面均无整页横向溢出');

  const failedUrl='https://img10.360buyimg.com/n7/synthetic-fail.jpg';
  await collect('jd',[{...sampled(products.jd[0],74900),image_url:failedUrl},sampled(products.jd[1],126000)]);
  await waitForCount(failedUrl,1);
  const updatedItems=(await api('items')).items;
  assert.equal(updatedItems.find(item=>item.id===keyboard.id).price_fen,74900,'image failure must not discard a valid price');
  const fallback=(await api(`items/${keyboard.id}/thumbnail`)).image;
  assert.equal(fallback,firstImage,'failed replacement must continue serving the previous cached image');
  assert.equal((await downloadCounts())[failedUrl],1);
  await page.reload({waitUntil:'domcontentloaded'});
  await page.locator('#workspace').waitFor({state:'visible'});
  await markSynthetic();
  await page.locator('[data-view="all"]').click();
  const updatedKeyboard=findItem('旗舰三模机械键盘');
  await page.waitForFunction(()=>[...document.querySelectorAll('#items tr.item-row')].some(row=>row.textContent.includes('¥749.00')));
  await updatedKeyboard.locator('.product-thumbnail img').waitFor({state:'visible'});
  assert.equal(await updatedKeyboard.locator('.product-thumbnail img').evaluate(image=>image.complete&&image.naturalWidth>0),true);
  pass('图片替换下载失败时价格仍入库，并继续返回旧缓存图片');

  stateWithoutPlatform='taobao';
  await selectPlatform('taobao');
  await page.locator('[data-tab=runs]').click();
  const emptyPlatformRefresh=new Promise(resolve=>resolveEmptyState=resolve);
  await page.locator('#refresh').click();await emptyPlatformRefresh;
  await page.locator('[data-tab=products]').click();
  await page.locator('#platform-empty h2').waitFor({state:'visible'});
  assert.equal(await page.locator('#platform-empty h2').textContent(),'淘宝购物车暂无商品记录');
  assert.equal(await page.locator('#count').textContent(),'0');assert.equal(await page.locator('#watched').textContent(),'0');
  assert.equal(await page.locator('#item-result-count').textContent(),'显示 0 / 0 件');
  await page.reload({waitUntil:'domcontentloaded'});await page.locator('#workspace').waitFor({state:'visible'});await markSynthetic();
  await platformButton('taobao').waitFor({state:'visible'});
  assert.equal(await platformButton('taobao').getAttribute('aria-pressed'),'true');
  await page.locator('#platform-empty h2').waitFor({state:'visible'});
  assert.equal(await page.locator('#platform-empty h2').textContent(),'淘宝购物车暂无商品记录');
  pass('无商品的平台显示专属空状态和零计数，刷新后仍保留平台选择');

  assert.deepEqual(pageErrors,[]);
  assert.deepEqual(externalRequests,[],'browser must contact only the isolated loopback service');
  console.log(`PASS: ${passed.length} real-Chrome local HTTP/SQLite/image scenarios; screenshot directory: ${screenshotDir}`);
  await context.close();
} finally {
  if(browser)await browser.close();
  if(python.exitCode===null){
    const done=once(python,'exit');
    python.kill('SIGTERM');
    const timer=setTimeout(()=>python.kill('SIGKILL'),3000);
    await done;
    clearTimeout(timer);
  }
}
