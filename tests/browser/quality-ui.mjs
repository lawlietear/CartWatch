// Real layout/DOM, synthetic carts, isolated options UI. No platform or account access.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const require=createRequire(import.meta.url);let pw;
try{pw=require('playwright');}catch{pw=require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||'', 'playwright'));}
const root=fileURLToPath(new URL('../../',import.meta.url)),src=n=>readFileSync(path.join(root,'extension',n),'utf8');
const iconData='data:image/png;base64,'+readFileSync(path.join(root,'extension/icons/cartwatch-48.png')).toString('base64');
const browser=await pw.chromium.launch({headless:true,executablePath:process.env.CARTWATCH_CHROMIUM||pw.chromium.executablePath()});
const done=[],pass=x=>{done.push(x);console.log('PASS: '+x);};
try{
 const page=await browser.newPage({viewport:{width:1200,height:1000}}),pageErrors=[];
 page.on('pageerror',error=>pageErrors.push(error.message));
 let requests=[];await page.route('**/*',route=>{requests.push(route.request().url());return route.abort();});
 async function libraries(replay=false){
  for(const file of ['extractor.js','stability.js','evidence.js'])await page.addScriptTag({path:path.join(root,'extension',file)});
  if(replay){await page.addScriptTag({content:src('common.mjs').replace(/^export /gm,'')});await page.addScriptTag({content:src('replay-core.mjs').replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'')});}
 }
 const cart=(price='¥123.00',id='123')=>`<div class="cart-item-list"><div class="item-item" data-sku="${id}" data-token="super-secret-token"><div class="p-name"><a onclick="window.__attack=1" href="https://item.jd.com/${id}.html?cookie=secret">收件人张三 13800138000 private@example.test</a></div><div class="p-props">私人刻字</div><div class="p-price"><strong>${price}</strong><span class="new-price">¥123.00</span></div><div class="p-quantity"><input value="1"></div><input type="password" hidden value="secret-password"><img data-secret="image-secret"></div></div>`;
 await page.setContent(cart('¥99—199'));await libraries(true);
 const sample=await page.evaluate(()=>{
  const parsed=CartWatchExtractor.extractPage(document,'jd',{price:['.p-price strong'],priceContext:['.p-price strong']},'default',true);
  const tree=Object.values(parsed.rowSamples)[0].tree;
  return {schema:1,id:'fixture',platform:'jd',code:'invalid_row',createdAt:new Date().toISOString(),selectors:{price:['.p-price strong'],priceContext:['.p-price strong']},frames:[tree,tree],truncated:false};
 });
 const serialized=JSON.stringify(sample);
 for(const privateText of ['super-secret-token','secret-password','image-secret','13800138000','private@example','收件人张三','私人刻字','onclick','?cookie=secret'])assert.equal(serialized.includes(privateText),false,privateText);
 pass('异常样本去掉私人名称、号码、邮箱、口令、追踪参数和可执行属性');
 requests=[];
 const original=await page.evaluate(async sample=>replaySample(sample),sample);
 assert.equal(original.frames[0].items.length,0);assert.ok(original.frames[0].errors.length);
 pass('原提取规则离线重现区间价格拒绝');
 const fixed=await page.evaluate(async sample=>replaySample(sample,{price:['.new-price'],priceContext:['.new-price']}),sample);
 assert.equal(fixed.frames[0].items[0].price_fen,12300);assert.equal(fixed.stableItems.length,1);
 assert.deepEqual(requests,[]);assert.equal(await page.evaluate(()=>window.__attack),undefined);
 pass('候选规则离线修复并通过双观察，无网络请求或脚本执行');
 const malicious={...sample,frames:[{tag:'div',attrs:{onclick:'window.__attack=1',style:'background:url(https://bad.test)'},children:[{tag:'img',attrs:{src:'https://bad.test'}},{tag:'script',children:[{text:'window.__attack=1'}]}]},null]};
 await page.evaluate(async sample=>replaySample(sample),malicious);assert.deepEqual(requests,[]);assert.equal(await page.evaluate(()=>window.__attack),undefined);
 pass('导入恶意样本不能执行脚本、加载外部资源或跳转');
 async function collect(html,setup,mode='scan',{platform='jd',budget=18000,overrides={},simulatedMs=0,earlyFinish=false,finalizeAtMs=0,jdModern=false,jobDiagnostics=false}={}){
  await page.goto('about:blank');await page.setContent(html);await libraries();
  await page.evaluate(()=>{window.__result=null;window.__progress=null;window.__progresses=[];window.__messages=[];window.chrome={runtime:{id:'fixture',onMessage:{addListener(fn){window.__listener=fn;}},async sendMessage(m){window.__messages.push(m);if(m.type==='CW_PROGRESS'){window.__progress=structuredClone(m.payload);window.__progresses.push(structuredClone(m.payload));}if(m.type==='CW_RESULT')window.__result=m.payload;return {ok:true};}}};});
  const cartUrl=platform==='taobao'?'https://cart.taobao.com/cart.htm':jdModern?'https://cart.jd.hk/cart_index':'https://cart.jd.com/cart_index';
  await page.addScriptTag({content:'(function(location){'+src('content.js')+'})(new URL('+JSON.stringify(cartUrl)+'));'});
  if(setup)await setup(page);
  await page.evaluate(({mode,platform,budget,overrides,earlyFinish,jdModern,jobDiagnostics})=>{
    const selectors=platform==='jd'&&!jdModern?{price:['.p-price strong'],priceContext:['.p-price strong']}:overrides;
    window.__listener({type:'CW_COLLECT',jobId:'test',runId:'test',platform,selectors,regionKey:'default',deadline:Date.now()+budget,mode,earlyFinish,jobDiagnostics},{id:'fixture'},()=>{});
  },{mode,platform,budget,overrides,earlyFinish,jdModern,jobDiagnostics});
  if(finalizeAtMs){
    await page.clock.runFor(finalizeAtMs);
    const finalized=await page.evaluate(()=>new Promise(resolve=>window.__listener({type:'CW_FINALIZE',runId:'test'},{id:'fixture'},resolve)));
    return {finalized:finalized?.payload,progress:await page.evaluate(()=>window.__progress),progresses:await page.evaluate(()=>window.__progresses),messages:await page.evaluate(()=>window.__messages.map(message=>message.type))};
  }
  if(simulatedMs)await page.clock.runFor(simulatedMs);
  await page.waitForFunction(()=>window.__result!==null,null,{timeout:22000});return page.evaluate(()=>window.__result);
 }
 let data=await collect(cart('¥100.00'),async page=>{await page.evaluate(()=>{
  setTimeout(()=>document.querySelector('.p-price strong').textContent='¥90.00',1400);
  setTimeout(()=>document.querySelector('.p-price strong').textContent='¥100.00',2600);
 });});
 assert.equal(data.items.length,0);assert.ok(data.diagnostics.some(x=>x.code==='unstable_row'));assert.ok(data.diagnostics[0].frames.every(Boolean));
 pass('两次观察间价格变化被隔离，后来恢复原价也不会在同轮重新放行');
 data=await collect(cart('¥1.00'),null,'check');assert.equal(data.items.length,1);assert.equal(data.items[0].price_fen,100);assert.deepEqual(data.errors,[]);
 pass('稳定的大幅降价不会按降幅被误删');
 data=await collect(Array.from({length:14},(_,i)=>cart('¥123.00',String(i+1))).join(''),null,'check');
 assert.equal(data.items.length,10);assert.equal(data.expected_count,null);assert.equal(data.coverage,'unknown');
 pass('采集检查最多十件，且不声称完整购物车覆盖');
 const header='<div id="J_SiteNav">'+ '<div class="nav-item">导航</div>'.repeat(45)+'</div>';
 const newCart='<main><section class="revised-cart"><div class="revised-cart-row" data-item-id="987654321"><div class="description"><a href="https://item.taobao.com/item.htm?id=987654321">私人商品名</a></div><strong class="new-unit-price">¥456.78</strong><input class="new-quantity" value="18"></div></section></main>';
 data=await collect(header+newCart,null,'check',{platform:'taobao',budget:1500});
 assert.equal(data.status,'adapter_unmatched');assert.deepEqual(data.items,[]);
 assert.equal(data.errors.length,1);assert.match(data.errors[0],/未匹配购物车商品行/);
 const unmatched=data.diagnostics.find(x=>x.code==='adapter_unmatched');
 assert.equal(unmatched.truncated,true);
 assert.equal(unmatched.frames[1],null);
 const markup=await page.evaluate(tree=>CartWatchEvidence.html(tree),unmatched.frames[0]);
 assert.match(markup,/<section class="revised-cart"><div class="revised-cart-row">/);
 assert.match(markup,/<strong class="new-unit-price"><\/strong>/);
 assert.match(markup,/<input type="text" readonly class="new-quantity">/);
 assert.doesNotMatch(markup,/J_SiteNav|nav-item|私人商品名|987654321|456\.78|value=|href=/);
 await libraries(true);
 const structuralReplay=await page.evaluate(frames=>replaySample({schema:1,platform:'taobao',code:'adapter_unmatched',frames},{rows:['.revised-cart-row']}),unmatched.frames);
 assert.equal(structuralReplay.frames[0].rows,1);
 assert.deepEqual(structuralReplay.frames[0].items,[]);
 assert.equal(structuralReplay.pairAvailable,false);
 assert.match(structuralReplay.note,/仅保留部分页面结构/);
 pass('淘宝未匹配时跳过导航，保留候选商品嵌套结构和字段样式，空匹配超时只提示适配错误');
 data=await collect(cart(),null,'check',{budget:1500});
 assert.equal(data.items.length,0);assert.ok(data.errors.includes('剩余时间不足以稳定核验'));
 pass('已匹配商品行但来不及复读时保留稳定核验提示');
 const taobaoRow='<div class="trade-cart-item-info"><div class="trade-cart-item-detail"><a href="https://item.taobao.com/item.htm?id=123">合成样品</a></div><div class="trade-cart-item-sku-old">颜色：蓝色</div><div class="trade-cart-item-quantity"><input value="2"></div><div class="trade-cart-item-price"><div class="trade-price-container">¥39.50</div></div></div>';
 data=await collect(taobaoRow,null,'check',{platform:'taobao'});
 assert.deepEqual(data.items.map(item=>[item.product_id,item.quantity,item.price_fen]),[['123',2,3950]]);
 pass('淘宝新布局使用内置选择器取得两次一致的商品和单价');
 const diagnosisRows=[
   taobaoRow.replace('id=123','id=124').replace('¥39.50','券后 ¥39.50'),
   taobaoRow.replace('id=123','id=125').replace('¥39.50</div>','¥39.50</div><div class="trade-price-container">¥59.00</div>'),
   taobaoRow.replace('id=123','id=126').replace('<input value="2">',''),
   taobaoRow.replace('id=123','id=127').replace('<input value="2">','<input value="2"><input value="3">'),
 ];
 data=await collect(taobaoRow+diagnosisRows.join(''),null,'check',{platform:'taobao'});
 assert.deepEqual(data.items.map(item=>item.product_id),['123']);
 for(const reason of ['价格区域含促销','多个不同的现价','未匹配到可见的商品数量','商品数量字段给出不同数值']){
   assert.ok(data.errors.some(error=>error.includes(reason)),reason);
 }
 pass('淘宝检查区分价格条件、金额冲突、数量缺失和数量冲突');
 const couponPrice='<span class="trade-price-label">券后价</span><span class="trade-price-symbol">￥</span><span class="trade-price-integer">36</span><span class="trade-price-point">.</span><span class="trade-price-decimal">9</span>';
 const couponRow=taobaoRow.replace('¥39.50</div>',couponPrice+'</div><div>距加入降 ￥1</div><div class="trade-price-container">￥42</div>');
 data=await collect(couponRow,null,'check',{platform:'taobao'});
 assert.deepEqual(data.items.map(item=>[item.price_fen,item.price_kind,item.price_text,item.promotion_text]),[[3690,'coupon_estimate','券后价 ￥36.9','购物车券后价']]);
 assert.deepEqual(data.errors,[]);
 pass('淘宝按明确券后价标签采集 ¥36.90，忽略同一价格区内的 ¥42 和降幅提示');
 const rangeCoupon=couponRow.replace('id=123','id=128').replace('>9</span>','>9–42</span>');
 const conflictingCoupon=couponRow.replace('id=123','id=129').replace('>￥42</div>','><span class="trade-price-label">券后价</span>￥42</div>');
 data=await collect(rangeCoupon+conflictingCoupon,null,'check',{platform:'taobao'});
 assert.deepEqual(data.items,[]);
 assert.ok(data.errors.some(error=>error.includes('含促销、区间、定金')));
 assert.ok(data.errors.some(error=>error.includes('多个不同的券后价')));
 pass('券后价为区间或存在不同券后金额时拒绝入库');
 const labeledCheckout = (...prices) => prices.map(([label,amount])=>
   `<div class="trade-price-container"><span class="trade-price-label">${label}</span> ￥${amount}</div>`).join('');
 const taggedPrice = (id,...prices) => taobaoRow.replace('id=123','id='+id)
   .replace('<div class="trade-price-container">¥39.50</div>',labeledCheckout(...prices));
 const unavailablePrice = taobaoRow.replace('id=123','id=230')
   .replace('class="trade-cart-item-price"','class="trade-cart-item-price cartPriceInfo--example priceInvalid--example"')
   .replace('<input value="2">','<div class="quantityNumWrapper--example">数量 2</div>');
 data=await collect(
   taggedPrice(231,['到手价',369],['优惠金额',100],['原价',469])
     +taggedPrice(232,['券后价',439],['优惠价',299],['距加入降',140])
     +unavailablePrice,null,'check',{platform:'taobao'});
 assert.deepEqual(data.items.map(item=>[item.product_id,item.price_fen,item.price_text]),
   [['231',36900,'到手价 ￥369'],['232',29900,'优惠价 ￥299']]);
 assert.deepEqual(data.errors,[]);
 assert.equal(await page.evaluate(()=>CartWatchExtractor.extractPage(document,'taobao').unavailable),1);
 assert.equal(await page.evaluate(()=>JSON.stringify(CartWatchEvidence.capture(document.querySelector('.trade-cart-item-info'),CartWatchExtractor.DEFAULTS.taobao,'taobao').tree).includes('到手价')),true);
 pass('淘宝保存有标签的到手价及优惠价，优惠金额不参与比较，无效价格加只读数量归为不可用');
 const ambiguousPrices = taggedPrice(233,['未识别活动标签',299],['',439]);
 data=await collect(ambiguousPrices+taggedPrice(234,['现价',369],['优惠金额',100],['',469]),null,'check',{platform:'taobao'});
 assert.deepEqual(data.items.map(item=>[item.product_id,item.price_fen,item.price_kind]),[['234',36900,'cart_display']]);
 assert.ok(data.errors.includes('淘宝价格标签无法确认，已跳过'));
 pass('淘宝未知标签旁的无标签金额不会落库，明确现价仍可采集');
 data=await collect(taggedPrice(239,['开门红超值到手价',369],['距加入降',100],['',469]),null,'check',{platform:'taobao'});
 assert.equal(data.items.length,0);
 assert.equal(data.diagnostics.length,1);
 assert.equal(data.diagnostics[0].group,'淘宝价格标签无法确认，已跳过');
 assert.ok(data.diagnostics[0].frames.every(frame=>JSON.stringify(frame).includes('开门红超值到手价')));
 pass('淘宝未确认价格仍不入库，异常样本保留组合式价格标签供回放核对');
 data=await collect(taggedPrice(235,['',258],['距加入降',40])
   +taggedPrice(236,['补贴券后',35.5],['距加入降',3],['',38.5])
   +taggedPrice(237,['',29],['距加入降','1—3'])
   +taggedPrice(238,['秒杀券后',369],['距加入降',100],['',469])
   +taggedPrice(248,['秒杀券后','29.9—39.9'],['',59]),null,'check',{platform:'taobao'});
 assert.deepEqual(data.items.map(item=>[item.product_id,item.price_fen,item.price_text]),
   [['235',25800,'￥258'],['236',3550,'补贴券后 ￥35.5'],['238',36900,'秒杀券后 ￥369']]);
 assert.equal(data.items.find(item=>item.product_id==='238').price_kind,'coupon_estimate');
 assert.ok(data.errors.includes('淘宝价格标签无法确认，已跳过'));
 pass('淘宝读取补贴券后、秒杀券后及独立现价，排除降幅、区间和旁边的无标签金额');
 const subsidized = (id,coupon,subsidy) => taobaoRow.replace('id=123','id='+id)
   .replace('¥39.50</div>',`<span class="trade-price-label">券后价</span> ￥${coupon}</div><del>￥1299</del>
      <div><span>领政府补贴后约</span> <button>领取</button><br><span>￥${subsidy}</span></div>`);
 data=await collect([
   subsidized(201,598.7,478.96),
   subsidized(202,420,399),
   subsidized(202,377.9,359).replace('颜色：蓝色','颜色：基础款'),
   subsidized(203,29.9,'19.9—39.9'),
   subsidized(204,29.9,35.2),
   subsidized(205,29.9,2).replace('<div><span>领政府','<div hidden><span>领政府'),
 ].join(''),null,'check',{platform:'taobao'});
 assert.deepEqual(data.items.map(row=>row.price_fen),[47896,39900,35900,2990,2990,2990]);
 assert.equal(data.items[0].price_text,'政府补贴后约 ￥478.96');
 assert.match(data.items[0].promotion_text,/适用时/);
 assert.equal(data.items[3].price_text,'券后价 ￥29.9');
 pass('淘宝取商品行里可确认的券后价或补贴后价的最低值，排除区间、划线价和隐藏补贴');
 const noSpec=taobaoRow.replace('<div class="trade-cart-item-sku-old">颜色：蓝色</div>','')
   .replace('<input value="2">','<span role="spinbutton" aria-valuenow="2">2</span>');
 data=await collect([
   noSpec.replace('id=123','id=206'),
   noSpec.replace('id=123','id=207&skuId=4321').replace('合成样品','链接带SKU'),
   noSpec.replace('id=123','id=208'),
   taobaoRow.replace('id=123','id=208'),
   taobaoRow.replace('id=123','id=209').replace('颜色：蓝色','请选择规格'),
   taobaoRow.replace('id=123','id=210').replace('<div class="trade-cart-item-detail">','<span class="trade-cart-item-status">已售罄</span><div class="trade-cart-item-detail">'),
 ].join(''),null,'check',{platform:'taobao'});
 assert.deepEqual(data.items.map(row=>[row.product_id,row.sku_id,row.variant_unlisted,row.quantity]),
   [['206','',true,2],['207','4321',undefined,2],['208','',undefined,2]]);
 assert.ok(data.errors.some(error=>error.includes('无法区分未显示规格')));
 assert.ok(data.errors.some(error=>error.includes('未能确认具体规格')));
 pass('淘宝保存单行未显示规格的商品及链接SKU，保留明确变体并跳过重复无规格和不可用行');
 data=await collect('<div aria-busy="true">加载中</div>'+taobaoRow,null,'check',{platform:'taobao',budget:1500});
 assert.deepEqual(data.items,[]);assert.equal(data.status,'adapter_unmatched');
 assert.match(data.errors.join(' '),/匹配 1 条商品行.*加载标记/);
 assert.doesNotMatch(data.errors.join(' '),/未匹配购物车商品行/);
 pass('持续加载时保留匹配行数，拒绝写入未核验价格');
 // Options UI uses its production HTML/CSS/JS; Chrome APIs are simulated.
 await page.goto('about:blank');await page.setContent(src('options.html').replaceAll('icons/cartwatch-48.png',iconData).replace(/<script[^>]*>[\s\S]*?<\/script>/g,'').replace(/<link[^>]*>/g,''));
 await page.addStyleTag({path:path.join(root,'extension/ui.css')});await libraries(true);
 await page.locator('.extension-brand img').waitFor({state:'visible'});
 assert.equal(await page.locator('.extension-brand img').evaluate(image=>image.complete&&image.naturalWidth===48),true);
 assert.equal(await page.locator('html').evaluate(node=>getComputedStyle(node).getPropertyValue('--nav').trim()),'#1e2140');
 const fixtureItem={product_id:'123',sku_id:'123',title:'测试耳机 <img src=x onerror="window.__attack=1">',spec_text:'黑色 / 标准版',quantity:1,region_key:'jinan',price_fen:12300,price_text:'¥123.00'};
 await page.evaluate(({sample,item})=>{
  const cfg={baseUrl:'http://127.0.0.1:8766',token:'t'.repeat(43),accountKey:'personal',regionKey:'jinan',selectors:{jd:{},taobao:{}}};
  window.__cfg=cfg;window.__checks=0;window.__messages=[];
  window.__gates={jd:{key:'key',approved:false,mode:null,preview:{key:'key',runId:'run',capturedAt:new Date().toISOString(),samples:[item],errors:[],canApprove:true}},taobao:{key:'other',approved:true,mode:'default',preview:null}};
  window.__pending=[];window.__checking=null;
  window.chrome={storage:{local:{async get(){return {cw_config:window.__cfg};}}},runtime:{async sendMessage(m){
   window.__messages.push(m);
   if(m.type==='CW_APPROVALS')return {ok:true,platforms:structuredClone(window.__gates),pending:window.__pending,checking:window.__checking};
   if(m.type==='CW_APPROVE'){window.__gates[m.platform].approved=true;return {ok:true};}
   if(m.type==='CW_CONFIRM_LOGIN'){window.__gates[m.platform].ready=true;return {ok:true};}
   if(m.type==='CW_DEFAULT_SCAN'){window.__gates[m.platform]={...window.__gates[m.platform],approved:true,mode:'default'};return {ok:true};}
   if(m.type==='CW_REVOKE'){window.__gates[m.platform].approved=false;return {ok:true};}
   if(m.type==='CW_CHECK'){window.__checks++;window.__pending=[{id:'check',platform:m.platform}];return {ok:true};}
   if(m.type==='CW_SMART_SCAN')return {ok:true,mode:'scan'};
   if(m.type==='CW_EVIDENCE')return {ok:true,records:[sample]};
   if(m.type==='CW_CONFIG_SAVE'){
    if(window.__rejectConnection)return {ok:false,error:'配对码无效'};
    window.__cfg=m.config;return {ok:true};
   }
   if(m.type==='CW_EVIDENCE_CLEAR'||m.type==='CW_TEST')return {ok:true};
   return {ok:false,error:'unsupported'};
  }}};
 },{sample,item:fixtureItem});
 await page.addScriptTag({content:'(async()=>{'+src('options.mjs').replace(/^import .*;\s*$/gm,'')+'})().catch(e=>{window.__initError=e.message;});'});
 await page.getByText('京东 · 待验收',{exact:true}).waitFor();
 await page.getByText('淘宝 · 可直接扫描',{exact:true}).waitFor();
 assert.equal(await page.getByRole('button',{name:'扫描京东',exact:true}).count(),1);
 assert.equal(await page.getByRole('button',{name:'扫描淘宝',exact:true}).count(),1);
 assert.equal(await page.locator('#jd-selectors,#taobao-selectors').count(),0);
 assert.equal(await page.locator('#approval-platforms article').nth(1).locator('details[open]').count(),0);
 assert.equal(await page.evaluate(()=>window.__messages.some(message=>message.type==='CW_DEFAULT_SCAN')),false);
 pass('配对后内置规则显示可直接扫描；规则检查与停用收在折叠项中');
 await page.evaluate(()=>window.__gates.taobao.ready=false);
 const loginCard=page.locator('#taobao');
 await loginCard.getByText('淘宝 · 等待登录确认',{exact:true}).waitFor();
 assert.equal(await loginCard.getByRole('link',{name:'打开购物车'}).getAttribute('href'),'https://cart.taobao.com/cart.htm');
 await loginCard.getByRole('button',{name:'确认已登录'}).click();
 await loginCard.getByText('淘宝 · 可直接扫描',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>window.__messages.filter(m=>m.type!=='CW_APPROVALS').map(m=>m.type)),['CW_CONFIRM_LOGIN']);
 pass('登录确认有独立入口，确认时不触发手动扫描');
 await page.getByRole('button',{name:'扫描淘宝',exact:true}).click();
 await page.getByText('扫描任务已加入。',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>window.__messages.filter(message=>message.type==='CW_SMART_SCAN').length),1);
 assert.equal(await page.getByRole('button',{name:'扫描淘宝',exact:true}).isEnabled(),true);
 await page.getByRole('button',{name:'扫描淘宝',exact:true}).click();
 await page.waitForFunction(()=>window.__messages.filter(message=>message.type==='CW_SMART_SCAN').length===2);
 const ruleDetails=page.locator('#approval-platforms article').nth(1).locator('details');
 await ruleDetails.locator('summary').click();
 await page.getByRole('button',{name:'停用默认规则'}).waitFor({state:'visible'});
 await page.getByRole('button',{name:'运行采集检查'}).waitFor({state:'visible'});
 await page.evaluate(()=>window.__messages=[]);
 assert.equal(await page.locator('#approval-platforms img').count(),0);assert.equal(await page.evaluate(()=>window.__attack),undefined);
 assert.match(await page.locator('#approval-platforms table').textContent(),/123.00/);
 pass('验收表正确展示商品/SKU/规格/数量/原文/解析价，文本不能注入HTML');
 page.on('dialog',dialog=>dialog.accept());
 await page.getByRole('button',{name:'确认样本'}).first().click();await page.getByText('京东 · 已验收',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>window.__messages.filter(m=>m.type==='CW_APPROVE'||m.type==='CW_SMART_SCAN').map(m=>[m.type,m.platform])),[['CW_APPROVE','jd']]);
 await page.evaluate(()=>window.__messages=[]);
 await page.locator('#approval-platforms article').first().locator('details summary').click();
 await page.getByRole('button',{name:'撤销验收'}).first().click();await page.getByText('京东 · 待验收',{exact:true}).waitFor();
 pass('确认样本后可另行正式扫描，撤销按钮清除验收状态');
 await page.getByText('本机连接设置',{exact:true}).click();
 await page.getByText('服务地址、账号与地区',{exact:true}).click();
 await page.evaluate(()=>{window.__rejectConnection=true;});
 await page.getByRole('button',{name:'保存并连接'}).click();
 await page.getByText('配对码无效',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>window.__cfg.accountKey),'personal');
 pass('配对校验失败时保留当前设置');
 const jdSettings=page.locator('[data-platform=jd]');
 if(!await jdSettings.locator('details[open]').count())await jdSettings.locator('details summary').click();
 await page.locator('#region-key').fill('unsaved');await jdSettings.getByRole('button',{name:'运行采集检查'}).click();
 await page.getByText('设置有未保存修改，请先保存后再检查或批准').waitFor();
 assert.equal(await page.evaluate(()=>window.__checks),0);await page.locator('#region-key').fill('jinan');
 pass('未保存配置不能错误地运行旧配置检查');
 const checkFeedback=page.locator('[data-check-status=jd]');
 await page.locator('[data-platform=jd]').getByRole('button',{name:'运行采集检查'}).click();
 await checkFeedback.getByText('检查已受理，等待当前采集结束。',{exact:true}).waitFor();
 await page.evaluate(()=>window.__checking={platform:'jd',phase:'collecting'});
 await checkFeedback.getByText('正在读取商品样本…',{exact:true}).waitFor();
 await page.evaluate(()=>{
  window.__pending=[];window.__checking=null;
  window.__gates.jd.preview={status:'verification_required',samples:[],errors:['页面要求人工验证，请在保留的标签处理'],canApprove:false};
 });
 await checkFeedback.getByText('页面要求人工验证，请在保留的标签处理',{exact:true}).waitFor();
 assert.equal(await page.locator('[data-platform=jd]').getByRole('button',{name:'运行采集检查'}).isEnabled(),true);
 assert.equal(await page.locator('[data-platform=jd]').getByRole('button',{name:'确认样本'}).count(),0);
 pass('京东检查按钮旁显示立即受理、读取中和验证失败，并可再次检查');
 await page.locator('#evidence summary').click();
 await page.locator('#import-evidence').setInputFiles({name:'fixture.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({schema:1,records:[sample]}))});
 await page.waitForFunction(()=>document.querySelector('#evidence-status').textContent.includes('已导入1条'));
 await page.locator('#replay-selectors').fill('{"price":[".new-price"],"priceContext":[".new-price"]}');await page.locator('#replay-evidence').click();
 await page.waitForFunction(()=>document.querySelector('#evidence-status').textContent.includes('回放完成'));
 const replayed=JSON.parse(await page.locator('#replay-result').textContent());assert.equal(replayed[0].stableItems[0].price_fen,12300);
 assert.equal(await page.evaluate(()=>window.__messages.some(m=>m.type==='CW_SMART_SCAN')),false);
 pass('设置页完成JSON导入和候选选择器回放，不保存配置或触发采集');
 await page.locator('#replay-result').evaluate(node=>node.textContent='离线回放成功：两帧均提取到 ¥123.00；结果仅供核验，不写入价格历史。');
 const screenshot=process.env.CARTWATCH_SCREENSHOT;
 if(screenshot)await page.screenshot({path:screenshot,fullPage:true});
 await page.setViewportSize({width:390,height:900});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 pass('设置与验收界面在390px宽度下无整页溢出');
 assert.deepEqual(pageErrors,[]);assert.equal(await page.evaluate(()=>window.__initError),undefined);
 await page.clock.install();
 const modernRow=id=>`<div class="_row_fixture_40 _good_fixture_6" data-rowgid="${id}">
   <a class="_goodTitle_fixture_1" href="https://item.jd.com/${id}.html">测试商品 ${id}</a>
   <div class="_price-container_fixture_5"><span class="_p-price-cont_fixture_12"><span class="_price-normal_fixture_18">¥100.00</span></span></div>
   <div class="_cart-number_fixture_1"><input value="1"></div></div>`;
 const levelPriceRow=(id,label)=>modernRow(id).replace('¥100.00</span></span>',
   '¥144</span><span class="_price-icon_fixture_46">'+label+'</span></span>'
   +'<span class="_project-price_fixture_31"><span class="_price-prim_fixture_36">¥149</span></span>');
 const levelPrice=levelPriceRow('321','Lv1会员到手价');
 await page.setContent(levelPrice);
 await libraries();
 const memberEvidence=await page.evaluate(()=>CartWatchEvidence.capture(document.querySelector('[data-rowgid]'),CartWatchExtractor.DEFAULTS.jd,'jd'));
 data=await collect(levelPrice+levelPriceRow('322','Lv2会员到手价'),null,'check',{jdModern:true,simulatedMs:6000});
 assert.deepEqual(data.items.map(item=>[item.product_id,item.price_fen,item.price_kind,item.price_text]),
   [['321',14400,'jd_lv1_member_estimate','Lv1会员到手价 ¥144']]);
 assert.ok(data.errors.includes('京东价格标签或币种无法确认，已跳过'));
 assert.match(JSON.stringify(memberEvidence),/Lv1会员到手价/);
 pass('京东按两帧确认明确的 Lv1 会员价，排除旁边的参考价和未验收的会员等级');
 const flashPrice=levelPriceRow('329','秒杀价').replace('¥144','￥329.00').replace('¥149','¥399');
 const flashCart='<div class="_cartNum_fixture_29"><span class="number">(2)</span></div>'
   +'<div class="_infiniteScroll_center_fixture">'+modernRow('123')+flashPrice+'</div>';
 data=await collect(flashCart,null,'scan',{jdModern:true,simulatedMs:6000});
 assert.equal(data.coverage,'complete');assert.deepEqual(data.errors,[]);
 assert.deepEqual(data.items.map(item=>[item.product_id,item.price_fen,item.price_kind]),
   [['123',10000,'cart_display'],['329',32900,'jd_flash_sale_display']]);
 pass('京东双帧核验秒杀价，正常价和活动价同轮完成覆盖');
 const modernCart='<div class="_cartNum_fixture_29"><span class="number">(2)</span></div>'
   +'<div class="_infiniteScroll_center_fixture" style="min-height:1800px">'+modernRow('123')+'</div>';
 data=await collect(modernCart,async page=>{
   await page.evaluate(next=>setTimeout(()=>document.querySelector('._infiniteScroll_center_fixture').insertAdjacentHTML('beforeend',next),1400),modernRow('456'));
 },'scan',{jdModern:true,jobDiagnostics:true,simulatedMs:10000});
 assert.deepEqual(data.items.map(row=>row.product_id),['123','456']);
 assert.equal(data.coverage,'complete');assert.deepEqual(data.errors,[]);
 const earlyJdPhases=await page.evaluate(()=>window.__messages.filter(m=>m.type==='CW_DIAGNOSTICS').map(m=>m.sample));
 const earlyGrowth=earlyJdPhases.findIndex(sample=>sample.phase==='batch_arrived');
 const earlyAdvance=earlyJdPhases.findIndex(sample=>sample.phase==='first_advance');
 assert.equal(earlyJdPhases[earlyGrowth]?.rows,2);
 assert.ok(earlyAdvance<0||earlyGrowth<earlyAdvance,'record rows that arrive before the first actual scroll');
 pass('京东第二帧新增行等待下一对观察，完整覆盖时保留两个稳定价格');
 const couponModal='<dialog aria-label="购物车优惠券"><button>领取优惠券</button></dialog>';
 for(const persistent of [false,true]){
   data=await collect(modernCart+couponModal,async page=>{
     await page.evaluate(({persistent,next})=>{
       const modal=document.querySelector('dialog');window.__couponClicks=0;
       modal.addEventListener('click',()=>window.__couponClicks++);
       setTimeout(()=>modal.showModal(),2100);
       if(!persistent)setTimeout(()=>{
         modal.close();document.querySelector('._infiniteScroll_center_fixture').insertAdjacentHTML('beforeend',next);
       },5200);
     },{persistent,next:modernRow('456')});
   },'scan',{jdModern:true,earlyFinish:true,budget:22000,simulatedMs:24000});
   assert.equal(data.coverage,persistent?'unknown':'complete');
   assert.equal(data.items.length,persistent?1:2);
   if(persistent)assert.match(data.errors.join(' '),/优惠券弹窗/);
   assert.equal(await page.evaluate(()=>window.__couponClicks),0);
 }
 pass('京东优惠券弹窗短暂出现后继续读取，持续遮挡时返回具体原因与已核验价格');
 const modernJdRow=(id,unavailable=false)=>'<div class="_row_fixture_40 _good_fixture_6" data-rowgid="row-'+id+'" style="height:68px">'
   +'<input type="checkbox" '+(unavailable?'disabled':'')+'><a class="_goodTitle_fixture_1" href="https://item.jd.com/'+id+'.html">测试商品 '+id+'</a>'
   +(unavailable?'<div class="_flexPriceAndPromotion_fixture_61">商品补货中</div>':
     '<div class="_price-container_fixture_5"><span class="_p-price-cont_fixture_12"><span class="_price-normal_fixture_18">¥100.00</span></span></div><div class="_cart-number_fixture_1"><input value="1"></div>')
   +'</div>';
 const modernJdCart=(loaded=100)=>'<div class="_cartNum_fixture_29"><span class="number">(217)</span></div>'
   +'<div class="_infiniteScroll_center_fixture" style="height:360px;overflow-y:auto;scroll-behavior:smooth">'
   +Array.from({length:loaded},(_,i)=>modernJdRow(20001+i,[24,149].includes(i))).join('')
   +'</div><footer style="height:18000px">大页脚</footer>';
 data=await collect(modernJdCart(),async page=>{
   await page.evaluate(renderRow=>{
     const list=document.querySelector('._infiniteScroll_center_fixture');
     const makeRow=(new Function('return ('+renderRow+')'))();
     let appended=false;
     list.addEventListener('scroll',()=>{
       if(appended||list.scrollTop+list.clientHeight<list.scrollHeight-4)return;
       appended=true;
       setTimeout(()=>list.insertAdjacentHTML('beforeend',Array.from({length:117},(_,i)=>
         makeRow(20101+i,i===49)).join('')),80);
     },{passive:true});
     window.__jdAppendState=()=>({appended,scrollTop:list.scrollTop,rows:list.querySelectorAll('[data-rowgid]').length,windowY:scrollY});
   },modernJdRow.toString());
 },'scan',{jdModern:true,budget:95000,simulatedMs:100000});
 assert.equal(data.coverage,'complete');
 assert.equal(data.status,'ok');assert.equal(data.expected_count,217);
 assert.equal(data.items.length,215);
 assert.equal(new Set(data.items.map(item=>item.product_id)).size,215);
 assert.deepEqual(data.availability_audit.first,data.availability_audit.second);
 assert.deepEqual(data.availability_audit.first.rows.map(row=>row.position),[25,150]);
 assert.ok(data.availability_audit.first.rows.every(row=>row.reason==='商品补货中'));
 const scrollState=await page.evaluate(()=>window.__jdAppendState());
 assert.equal(scrollState.appended,true);assert.equal(scrollState.rows,217);assert.equal(scrollState.windowY,0);assert.ok(scrollState.scrollTop>0);
 pass('京东现代购物车触发内层滚动加载，并以双帧同位核对217行及2条补货中商品');

 const delayedLayout='<style>.compact > [data-rowgid]{height:20px!important}</style>'
  +'<div class="_cartNum_fixture_29"><span class="number">(217)</span></div>'
  +'<div class="compact _infiniteScroll_center_fixture">'
  +Array.from({length:18},(_,i)=>modernJdRow(20001+i)).join('')
  +'</div><footer style="height:4000px">大页脚</footer>';
 data=await collect(delayedLayout,async page=>{
   await page.evaluate(renderRow=>{
     const list=document.querySelector('._infiniteScroll_center_fixture');
     const makeRow=(new Function('return ('+renderRow+')'))();
     let advanceCount=0;
     window.addEventListener('scroll',()=>{
       if(!scrollY)return;
       advanceCount++;
       if(advanceCount!==1||list.getBoundingClientRect().bottom>innerHeight)return;
       setTimeout(()=>list.insertAdjacentHTML('beforeend',Array.from({length:199},(_,i)=>
         makeRow(20019+i,[6,131].includes(i))).join('')),3000);
     },{passive:true});
     setTimeout(()=>list.classList.remove('compact'),2650);
     window.__advanceCount=()=>advanceCount;
   },modernJdRow.toString());
 },'scan',{jdModern:true,jobDiagnostics:true,budget:26000,simulatedMs:28000});
 assert.equal(data.coverage,'complete','a first geometry check with no scroll must not consume the batch advance');
 assert.equal(data.items.length,215);
 assert.equal(await page.evaluate(()=>window.__advanceCount()),1,'one actual advance while waiting for the next batch');
 const jdPhases=await page.evaluate(()=>window.__messages.filter(m=>m.type==='CW_DIAGNOSTICS').map(m=>m.sample));
 const movement=jdPhases.find(sample=>sample.phase==='first_advance');
 const growth=jdPhases.find(sample=>sample.phase==='batch_arrived');
 assert.deepEqual(jdPhases.filter(sample=>['first_sample','first_advance','batch_arrived'].includes(sample.phase)).map(sample=>sample.phase),
  ['first_sample','first_advance','batch_arrived']);
 assert.equal(movement.rows,18);assert.ok(movement.scroll_top>0);
 assert.equal(growth.rows,217);assert.ok(growth.elapsed_ms>movement.elapsed_ms);
 pass('京东首批布局延迟展开后仅推进一次，补齐217行并保留首次推进及新增批次诊断');

 const growingList='<div class="_cartNum_fixture_29"><span class="number">(216)</span></div>'
   +'<div class="_infiniteScroll_center_fixture">'
   +Array.from({length:47},(_,i)=>modernJdRow(30001+i,i<7)).join('')
   +'</div><footer style="height:4000px">列表后的推荐区域</footer>';
 data=await collect(growingList,async page=>{
   await page.evaluate(nextRows=>{
     const list=document.querySelector('._infiniteScroll_center_fixture');
     let advances=0;
     window.addEventListener('scroll',()=>{
       if(!scrollY)return;
       advances++;
       if(advances===1){
         list.lastElementChild.style.height='1000px';
       } else if(list.getBoundingClientRect().bottom<=innerHeight && list.children.length===47){
         setTimeout(()=>list.insertAdjacentHTML('beforeend',nextRows),4000);
       }
     });
     window.__advances=()=>advances;
   },Array.from({length:169},(_,i)=>modernJdRow(30048+i,i<54)).join(''));
 },'scan',{jdModern:true,earlyFinish:true,budget:22000,simulatedMs:24000});
 assert.equal(data.coverage,'complete','the same 47 rows became taller after the first successful scroll');
 assert.equal(data.items.length,155);
 assert.deepEqual(data.availability_audit.first,data.availability_audit.second);
 assert.equal(data.availability_audit.first.rows.length,61);
 assert.equal(await page.evaluate(()=>window.__advances()),2);
 pass('京东同批47行已推进后变高，重新对齐列表末端并完整核对216行');

 data=await collect(modernJdCart(),null,'scan',{jdModern:true,budget:16000,simulatedMs:18000});
 assert.equal(data.status,'partial');assert.equal(data.coverage,'partial');
 assert.equal(data.expected_count,217);assert.equal(data.items.length,99);
 assert.ok(data.errors.length>0);
 pass('京东仅加载首批时报告部分覆盖，保留99条双帧价格且不误报完成');
 data=await collect(modernJdCart(),async page=>{
   await page.evaluate(renderRow=>{
     const list=document.querySelector('._infiniteScroll_center_fixture');let appended=false;
     const makeRow=(new Function('return ('+renderRow+')'))();
     list.addEventListener('scroll',()=>{
       if(appended||list.scrollTop+list.clientHeight<list.scrollHeight-4)return;
       appended=true;setTimeout(()=>list.insertAdjacentHTML('beforeend',Array.from({length:116},(_,i)=>makeRow(20101+i,i===49)).join('')),80);
     },{passive:true});
   },modernJdRow.toString());
 },'scan',{jdModern:true,budget:95000,simulatedMs:100000});
 assert.equal(data.status,'partial');assert.equal(data.coverage,'partial');
 assert.equal(data.expected_count,217);assert.equal(data.items.length,214);
 assert.ok(data.errors.some(error=>error.includes('217')));
 pass('京东内层滚动若仍缺一行，保留已核验价格并报告部分覆盖');
 data=await collect('<div data-cart-total-items="268">全部商品（268）</div><main></main>',async page=>{
   await page.evaluate(rowHtml=>{
     const scroller=document.scrollingElement, list=document.querySelector('main');
     let top=0;
     const render=()=>{
       const first=Math.min(264,Math.floor(top/75)*4);
       list.innerHTML=Array.from({length:4},(_,i)=>rowHtml.replace('id=123','id='+(10001+first+i))).join('');
     };
     Object.defineProperties(scroller,{
       clientHeight:{value:100},
       scrollHeight:{value:66*75+100},
       scrollTop:{get:()=>top,set:value=>{top=Math.max(0,Math.min(66*75,value));render();}},
     });
     render();
   },taobaoRow);
 },'scan',{platform:'taobao',budget:165000,overrides:{countIsDistinctLines:true},simulatedMs:150000});
 assert.equal(data.expected_count,268);
 assert.equal(new Set(data.items.map(item=>item.product_id)).size,268);
 assert.equal(data.coverage,'complete');
 assert.deepEqual(pageErrors,[]);
 pass('淘宝正式扫描在有限租约内遍历 268 行分批渲染的合成购物车');
 const innerCart = '<div data-cart-total-items="6">全部商品（6）</div>'
   + '<div id="listContainer_1" style="max-height:90px;overflow-y:auto"><div id="first" style="min-height:280px"></div></div><main></main>';
 data=await collect(innerCart,async page=>{
   await page.evaluate(rowHtml=>{
     const rows=(start,count)=>Array.from({length:count},(_,i)=>rowHtml.replace('id=123','id='+(start+i))).join('');
     const scroller=document.scrollingElement, following=document.querySelector('main');
     document.querySelector('#first').innerHTML=rows(300,2);
     let top=0;
     Object.defineProperties(scroller,{
       clientHeight:{value:100},scrollHeight:{value:325},
       scrollTop:{get:()=>top,set:value=>{
         top=Math.max(0,Math.min(225,value));
         if(top>=150) following.innerHTML=rows(302,4);
       }},
     });
   },taobaoRow);
 },'scan',{platform:'taobao',budget:45000,overrides:{countIsDistinctLines:true},simulatedMs:40000});
 assert.equal(data.coverage,'complete');
 assert.deepEqual(data.items.map(row=>row.product_id),['300','301','302','303','304','305']);
 pass('淘宝内层到底且少于页面标示时继续滚动外层，补齐后续商品');
 data=await collect('<div data-cart-total-items="6">全部商品（6）</div><main>'+taobaoRow+'</main>',async page=>{
   await page.evaluate(rowHtml=>{
     Math.random=()=>0.5;
     setTimeout(()=>{
       document.querySelector('main').insertAdjacentHTML('beforeend',
         Array.from({length:5},(_,i)=>rowHtml.replace('id=123','id='+(340+i))).join(''));
     },27000);
   },taobaoRow);
 },'scan',{platform:'taobao',budget:50000,overrides:{countIsDistinctLines:true},simulatedMs:54000});
 assert.equal(data.coverage,'complete');
 assert.deepEqual(data.items.map(row=>row.product_id),['123','340','341','342','343','344']);
 pass('淘宝当前列表到底后仍等候较慢的下一批商品，最终收齐 6 行');
 const stableFirstBatch=taobaoRow.replace('id=123','id=401');
 const unstableLaterRow=taobaoRow.replace('id=123','id=402').replace('¥39.50','¥10.00');
 const early=await collect('<div data-cart-total-items="265">全部商品（265）</div>'+stableFirstBatch+unstableLaterRow,async page=>{
   await page.evaluate(()=>{
     Math.random=()=>0.5;
     const price=document.querySelector('a[href*="id=402"]').closest('.trade-cart-item-info').querySelector('.trade-price-container');
     setTimeout(()=>price.textContent='¥9.00',2200);
   });
 },'scan',{platform:'taobao',budget:60000,earlyFinish:true,finalizeAtMs:9000});
 assert.ok(early.progress,'a stable pair in the first loaded batch should be checkpointed');
 assert.deepEqual(early.progresses[0].items.map(row=>row.product_id),['401','402'],'the first stable pair should be checkpointed before the later conflict');
 assert.deepEqual(early.progress.items.map(row=>row.product_id),['401']);
 assert.deepEqual(early.finalized.items.map(row=>row.product_id),['401']);
 assert.equal(early.finalized.coverage,'unknown');
 assert.ok(early.finalized.errors.some(error=>error.includes('连续两次稳定核验')));
 assert.ok(early.messages.includes('CW_PROGRESS'));
 assert.equal(early.messages.filter(type=>type==='CW_FINALIZE').length,0,'finalize is a request to the collector listener, not a runtime message from content');
 pass('淘宝仅加载首批时收尾保留最后双帧稳定行，后续价格冲突行不入库');
 const visibilityCart='<div data-cart-total-items="6">全部商品（6）</div><main>'
   +Array.from({length:2},(_,i)=>taobaoRow.replace('id=123','id='+(500+i))).join('')
   +'<div style="height:5000px"></div></main>';
 async function visibilityGate(page,state){
   await page.evaluate(({rowHtml,state})=>{
     const list=document.querySelector('main'),scroller=document.scrollingElement;let top=0,loaded=false;
     Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>state});
     window.addEventListener('scroll',()=>{
       if(document.visibilityState==='visible'&&!loaded){
         loaded=true;
         list.insertAdjacentHTML('afterbegin',Array.from({length:4},(_,i)=>rowHtml.replace('id=123','id='+(502+i))).join(''));
       }
     },{passive:true});
     Object.defineProperties(scroller,{clientHeight:{configurable:true,value:100},scrollHeight:{configurable:true,value:6000},
       scrollTop:{configurable:true,get:()=>top,set:value=>{top=Math.max(0,Math.min(5900,value));window.dispatchEvent(new Event('scroll'));}}});
   },{rowHtml:taobaoRow,state});
 }
 const hidden=await collect(visibilityCart,page=>visibilityGate(page,'hidden'),'scan',
   {platform:'taobao',budget:10000,overrides:{countIsDistinctLines:true},earlyFinish:true,simulatedMs:12000});
 assert.equal(hidden.items.length,2);
 assert.equal(hidden.coverage,'unknown');
 assert.ok(hidden.errors.some(error=>error.includes('到达收尾时间')));
 const visible=await collect(visibilityCart,page=>visibilityGate(page,'visible'),'scan',
   {platform:'taobao',budget:10000,overrides:{countIsDistinctLines:true},earlyFinish:true,simulatedMs:12000});
 assert.equal(visible.coverage,'complete');
 assert.deepEqual(visible.items.map(row=>row.product_id).sort(),['500','501','502','503','504','505']);
 pass('隔离的可见性门控样本显示：隐藏时只保留首批并软截止，允许可见后滚动加载则补齐 6 行');
 data=await collect('<div>全部商品（268）</div>'+taobaoRow,null,'scan',{platform:'taobao',budget:20000,simulatedMs:23000});
 assert.equal(data.expected_count,null);
 assert.equal(data.coverage,'unknown');
 assert.match(data.errors[0],/全部商品 268.*匹配 1 行.*通过 1 行/);
 assert.match(data.errors.join("\n"),/未确认滚动结束/);
 assert.match(data.errors.join("\n"),/等待至采集时限/);
 pass('淘宝页面徽标与实际核验行数一并报告，不以徽标直接证明覆盖');
 const explicitlySoldOut=taobaoRow.replace('id=123','id=240&skuId=4321')
   .replace('<div class="trade-cart-item-detail">','<span class="trade-cart-item-status">已售罄</span><div class="trade-cart-item-detail">');
 data=await collect(taobaoRow+explicitlySoldOut+unavailablePrice,null,'scan',{platform:'taobao',budget:20000,simulatedMs:22000});
 const auditedFrame={matched_rows:3,rows:[
   {position:2,reason:'已售罄',product_id:'240',sku_id:'4321',controls:{checkbox:'missing',quantity:'editable',price:'visible'}},
   {position:3,reason:'invalid_price_read_only',product_id:'230',sku_id:'',controls:{checkbox:'missing',quantity:'readonly',price:'marked_invalid'}},
 ]};
 assert.deepEqual(data.availability_audit,{first:auditedFrame,second:auditedFrame});
 assert.deepEqual(data.items.map(row=>row.product_id),['123']);
 pass('淘宝正式扫描记录同一对观察中明确售罄和结构推断的逐行依据');
 const longScroll = page => page.evaluate(() => {
   Object.defineProperties(document.scrollingElement, {
     clientHeight: {value: 100}, scrollHeight: {value: 10000},
   });
 });
 const completeCart='<div>全部商品（3）</div>'+taobaoRow+explicitlySoldOut+unavailablePrice;
 const coverageScan={platform:'taobao',budget:3500,simulatedMs:5500};
 data=await collect(completeCart,longScroll,'scan',coverageScan);
 assert.equal(data.status,'ok');
 assert.equal(data.coverage,'complete');
 assert.equal(data.expected_count,3);
 assert.deepEqual(data.errors,[]);
 assert.deepEqual(data.items.map(row=>[row.product_id,row.cart_position]),[['123',1]]);
 assert.deepEqual(data.availability_audit,{first:auditedFrame,second:auditedFrame});
 assert.equal(await page.evaluate(()=>document.scrollingElement.scrollTop),0);
 pass('淘宝默认总数与同一对观察的价格和不可用位置全部对齐时无需滚到底');
 const missingQuantity=taobaoRow.replace('id=123','id=249').replace('<input value="2">','');
 data=await collect(completeCart.replace('（3）','（4）')+missingQuantity,longScroll,'scan',coverageScan);
 assert.notEqual(data.coverage,'complete');
 assert.equal(data.items.length,1);
 assert.ok(data.errors.some(error=>error.includes('未匹配到可见的商品数量')));
 data=await collect(completeCart,async page=>{
   await longScroll(page);
   await page.evaluate(() => {
     setTimeout(() => { document.querySelector('.trade-cart-item-status').textContent='已下架'; },1400);
   });
 },'scan',{...coverageScan,budget:2400});
 assert.notEqual(data.coverage,'complete');
 assert.notEqual(data.availability_audit.first.rows[0].reason,data.availability_audit.second.rows[0].reason);
 pass('淘宝总数相同但有一行未取价或不可用标记在两次观察之间变化时保留覆盖提示');
 const recommendation=taobaoRow.replace('id=123','id=990');
 const recommendationFooter='<section><h2>猜你喜欢</h2>'+recommendation+'<div style="height:6000px"></div></section>';
 data=await collect('<div>全部商品（4）</div>'+taobaoRow+explicitlySoldOut+unavailablePrice+missingQuantity+recommendationFooter,
  null,'scan',{platform:'taobao',budget:16000,simulatedMs:18000});
 assert.equal(data.expected_count,4,'stop at the documented cart size with one unverified row');
 assert.equal(data.coverage,'partial');
 assert.deepEqual(data.items.map(row=>row.product_id),['123']);
 assert.equal(await page.evaluate(()=>scrollY),0);
 pass('淘宝已读齐购物车行时立即收尾，保留缺价提示并排除匹配商品选择器的推荐卡片');
 data=await collect('<div class="cart-empty">购物车还是空的</div>'+recommendationFooter,
  null,'scan',{platform:'taobao',budget:16000,simulatedMs:18000});
 assert.equal(data.coverage,'complete','an explicit empty cart must not count recommendation cards');
 assert.equal(data.expected_count,0);
 assert.deepEqual(data.items,[]);
 assert.equal(await page.evaluate(()=>scrollY),0);
 pass('淘宝空购物车与推荐卡片同时显示时，只确认空车且不滚入推荐区');

 const growingCart='<div>全部商品（2）</div><main style="min-height:1500px">'+taobaoRow+'</main>'+recommendationFooter;
 data=await collect(growingCart,async page=>{
   await page.evaluate(row=>setTimeout(()=>document.querySelector('main').insertAdjacentHTML('beforeend',row),1400),
     taobaoRow.replace('id=123','id=701'));
 },'scan',{platform:'taobao',budget:20000,simulatedMs:22000});
 assert.equal(data.coverage,'complete');
 assert.deepEqual(data.items.map(row=>[row.product_id,row.cart_position]),[['123',1],['701',2]]);
 pass('淘宝在双帧间新加载的购物车行等待下一对核验，推荐商品不参与双帧');

 data=await collect(growingCart,async page=>{
   await page.evaluate(row=>setTimeout(()=>{
     document.querySelector('.trade-cart-item-sku-old').textContent='颜色：红色';
     document.querySelector('main').insertAdjacentHTML('beforeend',row);
   },2200),taobaoRow.replace('id=123','id=702'));
 },'scan',{platform:'taobao',budget:20000,simulatedMs:22000});
 assert.equal(data.coverage,'complete');
 assert.deepEqual(data.items.map(row=>[row.product_id,row.spec_text,row.cart_position]),[['123','颜色：红色',1],['702','颜色：蓝色',2]]);
 pass('淘宝收尾只提交最终双帧同位置的价格，及时移除此前编号相同的旧规格记录');

 data=await collect('<div>全部商品（3）</div><main style="min-height:2100px">'+taobaoRow+'</main>'+recommendationFooter,
  null,'scan',{platform:'taobao',budget:13000,simulatedMs:15000});
 assert.notEqual(data.coverage,'complete');
 assert.deepEqual(data.items.map(row=>row.product_id),['123']);
 assert.equal(await page.evaluate(()=>document.querySelector('h2').getBoundingClientRect().top>=innerHeight-5),true);
 pass('淘宝未读到后续批次时停在推荐区边界等待，保留已核验的部分结果');

 const oldLayout=taobaoRow.replace('id=123','id=302')
   .replace('class="trade-cart-item-info"','class="cart-item" data-item-id="302"');
 data=await collect('<div>全部商品（4）</div>'+taobaoRow+explicitlySoldOut+oldLayout
   +taobaoRow.replace('id=123','id=301'),null,'scan',{platform:'taobao',budget:15000,simulatedMs:18000});
 assert.deepEqual(data.items.map(row=>[row.product_id,row.cart_position]),[['123',1],['302',3],['301',4]]);
 pass('淘宝多种商品行结构按页面顺序记录位置，跳过未入库商品仍保留原行号');
 const manyMissing=Array.from({length:40},(_,i)=>taobaoRow.replace('id=123','id='+(400+i)).replace('<input value="2">','')).join('');
 const manyFailures=taobaoRow+manyMissing+unavailablePrice+ambiguousPrices;
 data=await collect(manyFailures,null,'scan',{platform:'taobao',budget:30000,simulatedMs:32000});
 assert.equal(data.diagnostics.length,33);
 assert.ok(data.diagnostics.some(sample=>sample.code==='unavailable_layout'&&sample.frames.every(Boolean)));
 assert.ok(data.diagnostics.some(sample=>sample.group==='淘宝价格标签无法确认，已跳过'));
 data=await collect(manyFailures,null,'check',{platform:'taobao',simulatedMs:7000});
 assert.equal(data.diagnostics.length,8);
 pass('正式扫描的不可用样本单独计数，价格失败仍保留32条容量，采集检查最多8条');
 const unavailableRows=Array.from({length:82},(_,i)=>unavailablePrice.replace('id=230','id='+(500+i))
   .replace('quantityNumWrapper--example','quantityNumWrapper--example quantityNumDisabled--example')
   .replace('<div class="trade-cart-item-detail">','<label class="ant-checkbox-wrapper ant-checkbox-wrapper-disabled"><input type="checkbox" disabled></label><div class="trade-cart-item-detail">')).join('');
 data=await collect('<div>全部商品（83）</div>'+taobaoRow+unavailableRows,null,'scan',{platform:'taobao',budget:10000,simulatedMs:13000});
 assert.equal(data.coverage,'complete');
 assert.equal(data.items.length,1);
 assert.equal(data.diagnostics.filter(sample=>sample.code==='unavailable_layout'&&sample.frames.every(Boolean)).length,82);
 assert.deepEqual(data.availability_audit.first,data.availability_audit.second);
 assert.equal(data.availability_audit.first.rows.length,82);
 for(const row of data.availability_audit.first.rows) assert.deepEqual(row.controls,{checkbox:'disabled',quantity:'disabled',price:'marked_invalid'});
 pass('淘宝一次保留82条不可用双帧样本和完整的勾选框、数量、价格状态');

 const manifest=JSON.parse(src('manifest.json'));
 const iconAssets=[];
 for(const [size,asset] of Object.entries(manifest.action.default_icon)){
   const png=readFileSync(path.join(root,'extension',asset));
   assert.equal(png.readUInt32BE(16),Number(size));
   assert.equal(png.readUInt32BE(20),Number(size));
   iconAssets.push({size:Number(size),data:'data:image/png;base64,'+png.toString('base64')});
 }
 await page.goto('about:blank');
 await page.setContent(iconAssets.map(icon=>`<img data-size="${icon.size}" width="${icon.size}" height="${icon.size}" src="${icon.data}" alt="">`).join(''));
 const decodedIcons=await page.locator('img').evaluateAll(async images=>{
  await Promise.all(images.map(image=>image.decode()));
  return images.map(image=>[Number(image.dataset.size),image.naturalWidth,image.naturalHeight]);
 });
 assert.deepEqual(decodedIcons,iconAssets.map(icon=>[icon.size,icon.size,icon.size]));
 const iconSprite=src('icons/interface.svg');
 for(const symbol of ['shopping-cart','chart-bar','bell','gear-six','arrow-right'])
   assert.ok(iconSprite.includes('id="'+symbol+'"'),'missing shared UI icon '+symbol);
 pass('16/32/48/128四档扩展图标通过PNG尺寸与Chrome解码检查，共用精灵包含导航和操作图标');

 const sprite=src('icons/interface.svg').replace(/^<svg[^>]*>/,'').replace(/<\/svg>\s*$/,'');
 const popupHtml=src('popup.html')
   .replaceAll('icons/cartwatch-48.png',iconData)
   .replace(/<link[^>]*>/g,'')
   .replace(/<script[^>]*>[\s\S]*?<\/script>/g,'')
   .replace(/href="icons\/interface\.svg#([^"]+)"/g,'href="#$1"')
   .replace('<body class="popup">','<body class="popup"><svg aria-hidden="true" style="position:absolute;width:0;height:0;overflow:hidden">'+sprite+'</svg>');
 await page.goto('about:blank');
 await page.setContent(popupHtml);
 await page.addStyleTag({path:path.join(root,'extension/ui.css')});
 await page.locator('.extension-brand img').waitFor({state:'visible'});
 assert.equal(await page.locator('.extension-brand img').evaluate(image=>image.complete&&image.naturalWidth===48),true);
 assert.ok(await page.locator('#dashboard .ui-icon').count()>=2);
 assert.ok(await page.locator('#dashboard .ui-icon').first().evaluate(icon=>icon.getBoundingClientRect().width>0));
 assert.ok(await page.locator('#scan-jd').isVisible());
 assert.ok(await page.locator('#scan-taobao').isVisible());
 assert.equal(await page.locator('.popup').evaluate(node=>getComputedStyle(node).getPropertyValue('--nav').trim()),'#1e2140');
 pass('插件弹出面板使用新品牌图标和深靛蓝导航，核心按钮保持可见');
 await page.evaluate(()=>{
  window.__popupMessages=[];
  window.setInterval=()=>0;
  window.chrome={runtime:{async sendMessage(message){
   window.__popupMessages.push(message);
   if(message.type==='CW_STATUS')return {ok:true,configured:!window.__popupUnpaired,baseUrl:'http://127.0.0.1:8766',accountKey:'fixture',
    approvals:{jd:{approved:true},taobao:{approved:true,mode:'default'}},
    last:{status:'partial',count:124,message:'本轮读取 134 个不同商品编号，核验通过 124 行。',
     errors:['价格条件有变化 <b>需复核</b>','旧版无效凭据','此项不应展示'],at:'2026-12-01T02:03:04.000Z'}};
   if(message.type==='CW_OPEN_DASHBOARD')return {ok:true};
   if(message.type==='CW_SMART_SCAN')return {ok:true,mode:'scan'};
   if(message.type==='CW_RECONNECT')return {ok:false,error:'未找到自动连接凭证'};
   return {ok:false,error:'unexpected popup message'};
  },openOptionsPage(){window.__optionsOpened=true;}}};
 });
 await page.addScriptTag({content:src('popup.mjs')});
 await page.locator('#latest strong').waitFor({state:'visible'});
 await page.waitForFunction(()=>document.querySelector('#scan-taobao').textContent.includes('扫描淘宝'));
 assert.match(await page.locator('#scan-help').innerText(),/点平台按钮即可扫描/);
 assert.equal(await page.locator('#scan-taobao').textContent(),'扫描淘宝');
 assert.equal((await page.locator('#latest strong').textContent()).trim(),'部分采集 · 124 条确认价格');
 const popupDetails=await page.locator('#latest > div').textContent();
 assert.match(popupDetails,/本轮读取 134 个不同商品编号，核验通过 124 行。/);
 assert.match(popupDetails,/价格条件有变化 <b>需复核<\/b>/);
 assert.match(popupDetails,/旧版无效凭据/);
 assert.doesNotMatch(popupDetails,/此项不应展示/);
 assert.equal(await page.locator('#latest b, #latest img').count(),0);
 await page.locator('#dashboard').click();
 await page.waitForFunction(()=>window.__popupMessages.some(message=>message.type==='CW_OPEN_DASHBOARD'));
 assert.deepEqual(await page.evaluate(()=>window.__popupMessages.map(message=>message.type)),['CW_STATUS','CW_OPEN_DASHBOARD']);
 await page.locator('#scan-taobao').click();
 await page.waitForFunction(()=>window.__popupMessages.some(message=>message.type==='CW_SMART_SCAN'));
 assert.equal(await page.evaluate(()=>window.__popupMessages.find(message=>message.type==='CW_SMART_SCAN').platform),'taobao');
 await page.locator('#reconnect').click();
 await page.getByText('未找到自动连接凭证',{exact:true}).waitFor();
 await page.getByText('Copy Pairing Code.cmd',{exact:true}).waitFor();
 await page.getByRole('button',{name:'输入临时连接码'}).click();
 await page.locator('#options').click();
 assert.equal(await page.evaluate(()=>window.__optionsOpened),true);
 pass('执行真实 popup.mjs 后按状态、件数、正文及两条问题显示摘要，打开控制台发送 CW_OPEN_DASHBOARD');
 console.log(`PASS: ${done.length} quality DOM/replay/options scenarios; no uncaught page errors.`);
}finally{await browser.close();}
