// Real browser + real HTTP/SQLite integration. Uses disposable synthetic data.
// No JD/Taobao account, payment, remote agent or personal browser profile is used.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {once} from 'node:events';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require('playwright');}
catch {try {playwright=require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||'', 'playwright'));}
catch {console.error('NOT RUN: Playwright is unavailable.');process.exit(2);}}
const executablePath=process.env.CARTWATCH_CHROMIUM||playwright.chromium.executablePath();
if(!existsSync(executablePath)){console.error('NOT RUN: Set CARTWATCH_CHROMIUM to an installed browser.');process.exit(2);}
const root=fileURLToPath(new URL('../../',import.meta.url));
const fixture=String.raw`
import json,signal,tempfile
from pathlib import Path
from cartwatch.config import Config
from cartwatch.store import Store
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer
with tempfile.TemporaryDirectory(prefix='cartwatch-browser-') as directory:
    cfg=Config(directory)
    cfg.update({'scan_enabled':False,'reports':{'enabled':False},'agent':{'notify_macos':False}},local=True)
    store=Store(Path(directory)/'cartwatch.sqlite3',collection_limits={'min_gap_seconds':0,'global_gap_seconds':0,'daily_limit':10000})
    store.enqueue_job('taobao',reason='scheduled')
    scheduler=Scheduler(store,cfg)
    server=LocalServer(cfg,store,scheduler,port=0)
    def stop(signum,frame):raise KeyboardInterrupt
    signal.signal(signal.SIGTERM,stop)
    print(json.dumps({'port':server.server_address[1],'token':cfg.get()['token']}),flush=True)
    try:server.serve_forever(poll_interval=0.05)
    except KeyboardInterrupt:pass
    finally:scheduler.stop();server.server_close()
`;
const service=spawn(process.env.CARTWATCH_PYTHON||'python3',['-u','-c',fixture],{cwd:root,stdio:['ignore','pipe','pipe']});
let errors='';service.stderr.on('data',chunk=>errors+=chunk);
let browser;
let completed=0;
const pass=name=>{completed++;console.log('PASS: '+name);};
try{
  const ready=await new Promise((resolve,reject)=>{
    let text='';const timer=setTimeout(()=>reject(new Error('Fixture service startup timeout: '+errors)),10000);
    service.stdout.on('data',chunk=>{text+=chunk;if(text.includes('\n')){clearTimeout(timer);try{resolve(JSON.parse(text.split('\n')[0]));}catch(e){reject(e);}}});
    service.once('exit',code=>{clearTimeout(timer);reject(new Error('Fixture service exited: '+code+' '+errors));});
    service.once('error',reject);
  });
  const base='http://127.0.0.1:'+ready.port;
  async function api(endpoint,method='GET',body){
    const response=await fetch(base+'/api/v1/'+endpoint,{method,headers:{Authorization:'Bearer '+ready.token,...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
    const data=await response.json();assert(response.ok,JSON.stringify(data));return data;
  }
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
  const title='<img src=x onerror="window.__cartwatchXss=1"> 商品测试';
  async function collect(price,quantity=1){
    const {job}=await api('scan','POST',{platform:'jd'});
    const lease=await api('jobs/claim','POST',{worker_id:'browser-fixture',protocol:3,platforms:['jd','taobao']});assert.equal(lease.job.id,job.id);
    const snapshot={schema_version:1,run_id:crypto.randomUUID(),platform:'jd',account_key:'browser-fixture',
      captured_at:new Date().toISOString(),source_url:'https://cart.jd.com/cart_index',status:'ok',coverage:'unknown',expected_count:null,errors:[],
      items:[{product_id:'100001',sku_id:'100001',spec_text:'黑色 / 256GB',title,shop:'示例店铺',url:'https://item.jd.com/100001.html',quantity,
      price_fen:price,price_kind:'cart_display',price_text:'¥'+(price/100).toFixed(2),promotion_text:'',region_key:'test-region',confidence:'high'}]};
    const result=await api('jobs/'+job.id+'/result','POST',snapshot);assert.equal(result.accepted,1);
  }
  await collect(12000);
  const item=(await api('items')).items[0];
  await api('items/'+item.id,'PATCH',{target_fen:10000});
  await collect(9000);
  assert.equal((await api('report')).alerts[0].type,'target_reached');
  await collect(7000,2);
  await collect(6800,2);
  assert.equal((await api('items')).items[0].target_context_matches,false);
  pass('采集 → 任务领取 → SQLite → 目标价事件与条件隔离');

  browser=await playwright.chromium.launch({headless:true,executablePath});
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  const page=await context.newPage();
  const pageErrors=[];page.on('pageerror',error=>pageErrors.push(error.message));
  await page.goto(base);
  assert.equal(await page.locator('#workspace-nav').isVisible(),false);
  assert.equal(await page.locator('#workspace-settings').isVisible(),false);
  assert.equal(await page.locator('#remember-browser').isChecked(),true);
  await page.locator('#token').fill('invalid-pairing-code');
  await page.locator('#pair-form button').click();
  await page.waitForFunction(()=>document.querySelector('#connection').textContent.includes('失效'));
  assert.equal(await page.locator('#workspace').isVisible(),false);
  assert.equal(await page.locator('#workspace-nav').isVisible(),false);
  assert.equal(await page.locator('#pair-error').isVisible(),true);
  assert.ok((await page.locator('#pair-error').textContent()).includes('配对码'));
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('cartwatch-token')),null);
  assert.equal(await page.evaluate(()=>localStorage.getItem('cartwatch-browser-session')),null);
  pass('错误配对码被拒绝，失效会话回到配对页');

  await page.goto(base+'/#token='+ready.token);
  await page.locator('#workspace').waitFor({state:'visible'});
  await page.waitForFunction(()=>Boolean(localStorage.getItem('cartwatch-browser-session')));
  assert.equal(new URL(page.url()).hash,'');
  assert.equal(await page.evaluate(token=>sessionStorage.getItem('cartwatch-token')===token,ready.token),true);
  assert.equal(await page.evaluate(token=>Boolean(localStorage.getItem('cartwatch-browser-session'))&&localStorage.getItem('cartwatch-browser-session')!==token,ready.token),true);
  assert.equal(await page.locator('#count').textContent(),'1');
  assert.equal(await page.locator('[data-view=timeline]').getAttribute('aria-pressed'),'true');
  await page.locator('[data-view=review]').click();
  assert.equal(await page.locator('[data-view=review]').getAttribute('aria-pressed'),'true');
  await page.locator('#buying-desk').waitFor({state:'visible'});
  assert.equal(await page.locator('#desk-card').isVisible(),true);
  await page.locator('[data-view=changes]').click();
  assert.equal(await page.locator('[data-view=changes]').getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('#change-count').textContent(),'1');
  assert.equal(await page.locator('#watched').textContent(),'0');
  assert.equal(await page.locator('#targets').textContent(),'0');
  assert.equal(await page.locator('#missing').count(),1);
  assert.equal(await page.locator('.sidebar').count(),0);
  assert.equal(await page.locator('#overview-chart, #overview-item, #history-dialog').count(),0);
  assert.equal(await page.locator('#count').evaluate(node=>node.closest('[data-view=all]')!==null),true);
  assert.equal(await page.locator('#watched').evaluate(node=>node.closest('[data-view=focus]')!==null),true);
  assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase()),'#5147cc');
  const sharedTab=await context.newPage(),sharedAuth=[];
  sharedTab.on('request',request=>{if(request.url().endsWith('/api/v1/state'))sharedAuth.push((request.headers()['authorization']||'').split(' ')[0]);});
  await sharedTab.goto(base);
  await sharedTab.locator('#workspace').waitFor({state:'visible'});
  assert.ok(sharedAuth.includes('Session'));
  assert.equal(await sharedTab.evaluate(()=>sessionStorage.getItem('cartwatch-token')),null);
  pass('勾选记住后同源新标签复用签名 Session，原配对码仍只在原标签 sessionStorage');
  await sharedTab.close();

  const unrememberedContext=await browser.newContext({viewport:{width:1280,height:900}});
  const unremembered=await unrememberedContext.newPage();
  await unremembered.goto(base);
  await unremembered.locator('#remember-browser').uncheck();
  await unremembered.locator('#token').fill(ready.token);
  await unremembered.locator('#pair-form button').click();
  await unremembered.locator('#workspace').waitFor({state:'visible'});
  assert.equal(await unremembered.evaluate(()=>localStorage.getItem('cartwatch-browser-session')),null);
  const unrememberedTab=await unrememberedContext.newPage();
  await unrememberedTab.goto(base);
  assert.equal(await unrememberedTab.locator('#pairing').isVisible(),true);
  assert.equal(await unrememberedTab.locator('#workspace-nav').isVisible(),false);
  pass('未勾选记住时不写入长期 Session，新同源标签仍停留在配对页');
  await unrememberedContext.close();
  for(const width of [1440,1280,390,360]){
    await page.setViewportSize({width,height:900});
    const nav=await page.evaluate(()=>{
      const header=document.querySelector('header.app-nav'),inner=header?.querySelector('.app-nav-inner');
      const buttons=[...header.querySelectorAll('[data-tab]')];
      const rect=node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width};};
      return {header:header&&rect(header),inner:inner&&rect(inner),buttons:buttons.map(rect),scrollWidth:document.documentElement.scrollWidth};
    });
    assert.ok(nav.header&&Math.abs(nav.header.left)<1&&Math.abs(nav.header.width-width)<1,`full-width navigation at ${width}px: ${JSON.stringify(nav)}`);
    assert.ok(nav.buttons.length>=4&&nav.buttons.every(button=>button.width>0&&button.left>=0&&button.right<=width),`navigation controls fit at ${width}px: ${JSON.stringify(nav)}`);
    assert.ok(nav.scrollWidth<=width,`page overflow at ${width}px: ${JSON.stringify(nav)}`);
  }
  await page.setViewportSize({width:1280,height:900});
  await page.locator('[data-view=all]').click();
  assert.equal(await itemRows().count(),1);
  assert.equal(await page.locator('.product-title').textContent(),title);
  assert.equal(await page.locator('#items img').count(),0);
  assert.equal(await page.evaluate(()=>window.__cartwatchXss),undefined);
  const itemRow=findItem('商品测试');
  const itemDetailRow=await itemDetail(itemRow);
  await itemDetailRow.getByText('购买条件已变，目标价暂停',{exact:true}).waitFor();
  assert.equal(await page.locator('#collection-health').isVisible(),false);
  assert.equal(await page.locator('#jobs').textContent().then(text=>text.includes('计划已取消')),true);
  assert.equal(await page.locator('#jobs').textContent().then(text=>text.includes('配置已禁用')),true);
  pass('真实页面配对、敏感 URL 清理、商品文字转义与目标口径提示');
  pass('主动取消的计划显示原因，不显示采集失败报警');
  await itemRow.locator('.priority-button').click();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent==='已加入重点关注');
  assert.equal(await page.locator('#watched').textContent(),'1');

  await (await itemDetail(findItem('商品测试'))).getByRole('button',{name:'按当前条件使用'}).click();
  await page.waitForFunction(()=>document.querySelector('#targets').textContent==='1');
  assert.equal((await api('items')).items[0].target_context.quantity,2);
  pass('目标价显式重新绑定当前数量与地区');

  await page.route('**/api/v1/items/*',async route=>{
    if(route.request().method()==='PATCH')await route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:'模拟保存失败'})});
    else await route.continue();
  });
  await (await itemDetail(findItem('商品测试'))).locator('.target-input').fill('42.35');
  await (await itemDetail(findItem('商品测试'))).locator('.target-input').press('Tab');
  await page.waitForFunction(()=>document.querySelector('.target-input').value==='100.00');
  assert.equal((await api('items')).items[0].target_fen,10000);
  await (await itemDetail(findItem('商品测试'))).locator('input[type=checkbox]').uncheck();
  await page.waitForFunction(()=>document.querySelector('#items .item-detail input[type=checkbox]').checked);
  assert.equal((await api('items')).items[0].watch,true);
  await page.unroute('**/api/v1/items/*');
  pass('目标价和关注状态保存失败会恢复已保存值');

  await page.route('**/api/v1/state',route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'模拟刷新失败'})}));
  await (await itemDetail(findItem('商品测试'))).locator('.target-input').fill('88.80');
  await (await itemDetail(findItem('商品测试'))).locator('.target-input').press('Tab');
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('页面刷新失败'));
  assert.equal(await (await itemDetail(findItem('商品测试'))).locator('.target-input').inputValue(),'88.80');
  assert.equal((await api('items')).items[0].target_fen,8880);
  await (await itemDetail(findItem('商品测试'))).locator('input[type=checkbox]').uncheck();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('关注状态已保存；页面刷新失败'));
  assert.equal(await (await itemDetail(findItem('商品测试'))).locator('input[type=checkbox]').isChecked(),false);
  assert.equal((await api('items')).items[0].watch,false);
  await page.unroute('**/api/v1/state');
  await (await itemDetail(findItem('商品测试'))).locator('input[type=checkbox]').check();
  await page.waitForFunction(()=>document.querySelector('#connection').textContent==='本地服务已连接');
  pass('写入成功后的刷新失败不会撤销已保存的目标价或关注状态');

  await (await itemDetail(findItem('商品测试'))).locator('.target-input').fill('65.99');
  await (await itemDetail(findItem('商品测试'))).locator('.target-input').press('Tab');
  await page.waitForFunction(()=>document.querySelector('#targets').textContent==='0');
  assert.equal((await api('items')).items[0].target_fen,6599);
  await (await itemDetail(findItem('商品测试'))).locator('input[type=checkbox]').uncheck();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent==='关注状态已保存');
  assert.deepEqual((await api('report')).alerts,[]);
  pass('价格精确到分，取消关注后待汇报事件被移除');

  await (await itemDetail(findItem('商品测试'))).locator('.history-button').click();
  await page.locator('#history-panel').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelectorAll('#history-table tr').length===5);
  assert.equal(await page.locator('#items > tr.trend-row').count(),1);
  assert.equal(await page.locator('#items > tr.trend-row').evaluate(row=>row.previousElementSibling.matches('tr.item-detail')),true);
  assert.equal(await page.locator('#items > tr.trend-row #history-panel').count(),1);
  assert.equal(await page.locator('#history-panel').evaluate(panel=>panel.closest('dialog')),null);
  assert.equal(await page.locator('#history-table tr').count(),5);
  assert.equal(await page.locator('#chart circle').count(),1);
  assert.match(await page.locator('#trend-summary').textContent(),/2次有效采样/);
  const buckets=page.locator('#history-panel details').filter({hasText:'分段价格明细'});
  assert.equal(await buckets.locator('#trend-table').isVisible(),false);
  await buckets.locator('summary').click();
  await page.locator('#trend-range').selectOption('1');
  await page.locator('#trend-form button').click();
  await page.waitForFunction(()=>document.querySelector('#trend-summary').textContent.includes('2次有效采样'));
  assert.equal(await page.locator('#trend-table tr').count()>=2,true);
  pass('按小时趋势、样本计数及缺失分段正确展示');
  await page.locator('#close-history').click();
  await page.locator('#items > tr.trend-row').waitFor({state:'detached'});
  await page.locator('#search').fill('不存在的商品');
  await page.getByText('没有符合筛选条件的商品。',{exact:true}).waitFor();
  await page.locator('#search').fill('');
  pass('历史图仅比较当前条件，完整历史与商品搜索可用');

  await page.locator('[data-tab=settings]').click();
  await page.locator('#interval').fill('60');
  await page.locator('#jd-enabled').uncheck();
  await page.locator('#report-times').fill('10:15，21:00');
  await page.locator('#report-mode').selectOption('interval');
  await page.locator('#report-interval').fill('60');
  await page.locator('#report-hours').fill('1');
  await page.locator('#settings-form button[type=submit]').click();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent==='计划已保存');
  const config=await api('config');
  assert.equal(config.scan_interval_minutes,60);assert.equal(config.platforms.jd,false);
  assert.deepEqual(config.reports.times,['10:15','21:00']);
  assert.equal(config.reports.mode,'interval');assert.equal(config.reports.since_hours,1);assert.equal(config.reports.interval_minutes,60);
  pass('计划设置经真实 API 保存，中文逗号可用');

  await page.locator('[data-tab=reports]').click();
  await page.locator('#run-report').click();
  await page.waitForFunction(()=>document.querySelector('#agent-status').textContent.includes('等待配置 Agent'),{},{timeout:7000});
  await page.waitForFunction(()=>document.querySelector('#report-content').textContent.includes('CartWatch'));
  assert.equal((await api('reports/latest')).agent_status.status,'awaiting_agent');
  pass('未配置 Agent 时生成真实数据摘要，并显示准确状态');

  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-tab=products]').click();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  pass('窄屏管理页面无整页横向溢出');

  const issueJob=(await api('scan','POST',{platform:'taobao'})).job;
  const issueWorker='dashboard-problem-log';
  const issueClaim=await api('jobs/claim','POST',{worker_id:issueWorker,protocol:3,platforms:['taobao']});
  assert.equal(issueClaim.job.id,issueJob.id);
  const issueSample={phase:'waiting_more',elapsed_ms:95000,visibility:'hidden',rows:28,expected:265,verified:1,unavailable:8,
    scroller:'list',position:'bottom',loading:true,scroll_top:1040,scroll_max:1040,async_requests:2};
  await api('jobs/'+issueJob.id+'/diagnostics','POST',{worker_id:issueWorker,sample:issueSample});
  const issueRow={product_id:'987654321',sku_id:'987654321',spec_text:'标准版',title:'合成诊断样本',shop:'合成商店',
    url:'https://item.taobao.com/item.htm?id=987654321',quantity:1,price_fen:45600,price_kind:'cart_display',price_text:'¥456.00',
    promotion_text:'',region_key:'test-region',confidence:'high'};
  await api('jobs/'+issueJob.id+'/result','POST',{schema_version:1,run_id:crypto.randomUUID(),platform:'taobao',account_key:'browser-fixture',
    captured_at:new Date().toISOString(),source_url:'https://cart.taobao.com/cart.htm',status:'partial',coverage:'unknown',expected_count:null,
    errors:['合成首批不足'],items:[issueRow]});
  await page.locator('[data-tab=runs]').click();
  await page.locator('#refresh').click();
  await page.locator('#problem-log').getByText('淘宝 · 覆盖不足',{exact:true}).waitFor();
  const problemLog=page.locator('#problem-log');
  assert.ok((await problemLog.textContent()).includes('已核验 1 行'));
  await problemLog.locator('details summary').click();
  const problemText=await problemLog.textContent();
  assert.ok(problemText.includes('页面隐藏'));
  assert.ok(problemText.includes('匹配 28 / 265 行'));
  assert.ok(problemText.includes('等待后续商品'));
  pass('问题日志展示 partial 与结构化淘宝后台诊断，不带商品原始内容');

  await api('jobs/claim','POST',{worker_id:'browser-health',protocol:2,platforms:[]});
  assert.equal((await api('state')).health.platforms.jd.accepted,null);
  await page.locator('[data-tab=products]').click();
  await page.locator('#sync-menu summary').click();
  await page.locator('[data-scan=jd]').click();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('打开已配对的浏览器插件'));
  await api('jobs/claim','POST',{worker_id:'browser-health',protocol:3,platforms:[]});
  await page.locator('#sync-menu summary').click();
  await page.locator('[data-scan=taobao]').click();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('打开插件启用这个平台'));
  await api('jobs/claim','POST',{worker_id:'browser-health',protocol:3,platforms:['taobao']});
  assert.equal((await api('state')).health.platforms.taobao.accepted,true);
  await page.locator('#sync-menu summary').click();
  await page.locator('[data-scan=taobao]').click();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent==='已安排采集，请保持浏览器和插件运行');
  pass('手动同步入队后按健康状态分别提示打开已配对插件、启用平台或继续运行');

  let release;
  const delayed=new Promise(resolve=>release=resolve);
  let received;
  const requested=new Promise(resolve=>received=resolve);
  const state=await api('state');
  await page.route('**/api/v1/state',async route=>{received();await delayed;await route.fulfill({json:state});});
  await page.locator('[data-tab=runs]').click();
  await page.locator('#refresh').click();
  await requested;
  await page.locator('[data-tab=settings]').click();
  await page.locator('#disconnect').click();
  const response=page.waitForResponse('**/api/v1/state');release();await response;
  await page.waitForFunction(()=>document.querySelector('#items').childElementCount===0);
  assert.equal(await page.locator('#workspace').isVisible(),false);
  assert.equal(await page.locator('#pairing').isVisible(),true);
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('cartwatch-token')),null);
  assert.equal(await page.evaluate(()=>localStorage.getItem('cartwatch-browser-session')),null);
  pass('断开连接后，迟到的刷新请求不会恢复会话');

  assert.deepEqual(pageErrors,[]);
  console.log(`PASS: ${completed} browser integration scenarios; no uncaught page errors.`);
} finally{
  if(browser)await browser.close();
  if(service.exitCode===null){const exited=once(service,'exit');service.kill('SIGTERM');await exited;}
}
