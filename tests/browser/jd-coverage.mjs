// Isolated modern JD fixture: 217 synthetic rows, inner scroll container,
// availability classification and conservative partial coverage.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const require=createRequire(import.meta.url);let pw;
try{pw=require('playwright');}catch{pw=require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||'', 'playwright'));}
const root=fileURLToPath(new URL('../../',import.meta.url)),source=name=>readFileSync(path.join(root,'extension',name),'utf8');
const browser=await pw.chromium.launch({headless:true,executablePath:process.env.CARTWATCH_CHROMIUM||pw.chromium.executablePath()});
const page=await browser.newPage({viewport:{width:1280,height:900}});
try{
 const row=(id,unavailable=false)=>`<div class="_row_fixture_40 _good_fixture_6" data-rowgid="row-${id}" style="height:68px">
  <input type="checkbox" ${unavailable?'disabled':''}><a class="_goodTitle_fixture_1" href="https://item.jd.com/${id}.html">测试商品 ${id}</a>
  ${unavailable?'<div class="_flexPriceAndPromotion_fixture_61">商品补货中</div>':'<div class="_price-container_fixture_5"><span class="_p-price-cont_fixture_12"><span class="_price-normal_fixture_18">¥100.00</span></span></div><div class="_cart-number_fixture_1"><input value="1"></div>'}
 </div>`;
 const cart=(loaded=100)=>'<div class="_cartNum_fixture_29"><span class="number">(217)</span></div>'
  +'<div class="_infiniteScroll_center_fixture" style="height:360px;overflow-y:auto">'
  +Array.from({length:loaded},(_,i)=>row(20001+i,[24,149].includes(i))).join('')
  +'</div><footer style="height:18000px">大页脚</footer>';
 async function collect(extraRows,{budget=95000,simulatedMs=100000,triggerAppend=true,delayedThreeBatch=false}={}){
  await page.goto('about:blank');await page.setContent(cart());
  for(const file of ['extractor.js','stability.js','evidence.js'])await page.addScriptTag({path:path.join(root,'extension',file)});
  await page.clock.install();
  await page.evaluate(()=>{window.__result=null;window.__messages=[];window.chrome={runtime:{id:'fixture',onMessage:{addListener(fn){window.__listener=fn;}},async sendMessage(message){window.__messages.push(message);if(message.type==='CW_RESULT')window.__result=message.payload;return {ok:true};}}};});
  const added=triggerAppend?async page=>page.evaluate(({renderRowSource,count,delayedThreeBatch})=>{
    const list=document.querySelector('._infiniteScroll_center_fixture');let appended=false,batch=0,scheduled=false;
    const renderRow=(new Function('return ('+renderRowSource+')'))();
    const scrollWrites=[];
    const {get,set}=Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop');
    Object.defineProperty(list,'scrollTop',{get(){return get.call(this);},set(value){
      if(value>0)scrollWrites.push(list.querySelectorAll('[data-rowgid]').length);
      set.call(this,value);
    }});
    list.addEventListener('scroll',()=>{
      if(list.scrollTop+list.clientHeight<list.scrollHeight-4)return;
      if(!delayedThreeBatch){
        if(appended)return;
        appended=true;
        setTimeout(()=>list.insertAdjacentHTML('beforeend',Array.from({length:count},(_,i)=>renderRow(20101+i,i===49)).join('')),80);
        return;
      }
      if(scheduled||batch>=2)return;
      scheduled=true;
      const current=batch++,start=current===0?20101:20201,amount=current===0?100:17;
      setTimeout(()=>{
        list.insertAdjacentHTML('beforeend',Array.from({length:amount},(_,i)=>renderRow(start+i,current===0?i===49:i===8)).join(''));
        appended=true;scheduled=false;
      },current===0?18000:80);
    },{passive:true});
    window.__jdState=()=>({appended,batches:batch,scrollTop:list.scrollTop,rows:list.querySelectorAll('[data-rowgid]').length,windowY:scrollY,scrollWrites});
  },{renderRowSource:row.toString(),count:extraRows,delayedThreeBatch}):null;
  if(added)await added(page);
  await page.addScriptTag({content:'(function(location){'+source('content.js')+'})(new URL("https://cart.jd.hk/cart_index"));'});
  await page.evaluate(budget=>window.__listener({type:'CW_COLLECT',jobId:'fixture-job',runId:'fixture-run',platform:'jd',selectors:{},regionKey:'fixture',deadline:Date.now()+budget,mode:'scan'},{id:'fixture'},()=>{}),budget);
  await page.clock.runFor(simulatedMs);
  await page.waitForFunction(()=>window.__result!==null,null,{timeout:22000});
  return page.evaluate(()=>window.__result);
 }
 let result=await collect(117);
 assert.equal(result.status,'ok');assert.equal(result.coverage,'complete');assert.equal(result.expected_count,217);
 assert.equal(result.items.length,215);assert.equal(new Set(result.items.map(item=>item.product_id)).size,215);
 assert.deepEqual(result.availability_audit.first,result.availability_audit.second);
 assert.deepEqual(result.availability_audit.first.rows.map(entry=>entry.position),[25,150]);
 assert.ok(result.availability_audit.first.rows.every(entry=>entry.reason==='商品补货中'));
 const scrollState=await page.evaluate(()=>window.__jdState());
 assert.equal(scrollState.appended,true);assert.equal(scrollState.rows,217);assert.equal(scrollState.windowY,0);assert.ok(scrollState.scrollTop>0);
 console.log('PASS: 217 JD rows loaded by the inner scroller; 215 stable prices and two same-position unavailable rows are complete');

 result=await collect('three-batches',{budget:95000,simulatedMs:90000,delayedThreeBatch:true});
 const delayedState=await page.evaluate(()=>window.__jdState());
 console.log('DELAYED_BATCHES '+JSON.stringify({status:result.status,coverage:result.coverage,expected:result.expected_count,
  items:result.items.length,state:delayedState,errors:result.errors.slice(0,4)}));
 assert.equal(result.status,'ok');assert.equal(result.coverage,'complete');assert.equal(result.expected_count,217);
 assert.equal(result.items.length,214);assert.equal(delayedState.batches,2);assert.equal(delayedState.rows,217);
 assert.deepEqual(delayedState.scrollWrites,[100,200]);
 console.log('PASS: one scroll for each of the first two batches, including an 18-second wait for the second');

 result=await collect(0,{budget:16000,simulatedMs:18000,triggerAppend:false});
 assert.equal(result.status,'partial');assert.equal(result.coverage,'partial');assert.equal(result.expected_count,217);assert.equal(result.items.length,99);
 assert.ok(result.errors.length>0);
 console.log('PASS: stopping at the first 100 rows reports partial coverage and keeps the 99 two-frame prices');

 result=await collect(116);
 assert.equal(result.status,'partial');assert.equal(result.coverage,'partial');assert.equal(result.expected_count,217);assert.equal(result.items.length,214);
 assert.ok(result.errors.length>0);
 console.log('PASS: one missing appended row cannot be reported as complete');

 await page.setViewportSize({width:1280,height:360});await page.goto('about:blank');
 const documentRow=id=>row(id).replace('height:68px','height:260px');
 const documentCart='<div class="_cartNum_fixture_29"><span class="number">(3)</span></div>'
  +'<div class="_infiniteScroll_center_fixture">'+documentRow(30001)+documentRow(30002)+'<div id="load-trigger" style="height:2px"></div></div>'
  +'<footer style="height:18000px">列表后的长页脚</footer>';
 await page.setContent(documentCart);
 for(const file of ['extractor.js','stability.js','evidence.js'])await page.addScriptTag({path:path.join(root,'extension',file)});
 await page.clock.install();
 await page.evaluate(rowSource=>{
  const renderRow=(new Function('return ('+rowSource.replaceAll('height:68px','height:260px')+')'))(),list=document.querySelector('._infiniteScroll_center_fixture');
  let loaded=false,maxScrollY=0,triggerVisible=false;
  const pageScroller=document.scrollingElement;
  let owner=pageScroller,descriptor;
  while(owner&&!descriptor){descriptor=Object.getOwnPropertyDescriptor(owner,'scrollTop');owner=Object.getPrototypeOf(owner);}
  const nativeGet=descriptor.get.bind(pageScroller),nativeSet=descriptor.set.bind(pageScroller);
  Object.defineProperty(pageScroller,'scrollTop',{configurable:true,get(){return nativeGet();},set(value){maxScrollY=Math.max(maxScrollY,Number(value)||0);nativeSet(value);}});
  window.addEventListener('scroll',()=>{
   maxScrollY=Math.max(maxScrollY,window.scrollY);
   const rect=document.querySelector('#load-trigger').getBoundingClientRect();
   if(!loaded&&rect.top<innerHeight&&rect.bottom>0){loaded=true;triggerVisible=true;setTimeout(()=>list.insertAdjacentHTML('beforeend',renderRow(30003)),80);}
  },{passive:true});
  window.__documentListState=()=>({loaded,triggerVisible,rows:list.querySelectorAll('[data-rowgid]').length,maxScrollY:Math.max(maxScrollY,window.scrollY),windowY:scrollY,
   listEnd:list.getBoundingClientRect().bottom+scrollY,footerTop:document.querySelector('footer').getBoundingClientRect().top+scrollY});
  window.__result=null;window.chrome={runtime:{id:'fixture',onMessage:{addListener(fn){window.__listener=fn;}},async sendMessage(message){if(message.type==='CW_RESULT')window.__result=message.payload;return {ok:true};}}};
 },row.toString());
 await page.addScriptTag({content:'(function(location){'+source('content.js')+'})(new URL("https://cart.jd.hk/cart_index"));'});
 await page.evaluate(()=>window.__listener({type:'CW_COLLECT',jobId:'fixture-doc-job',runId:'fixture-doc-run',platform:'jd',selectors:{},regionKey:'fixture',deadline:Date.now()+45000,mode:'scan'},{id:'fixture'},()=>{}));
 await page.clock.runFor(20000);await page.waitForFunction(()=>window.__result!==null,null,{timeout:22000});
 result=await page.evaluate(()=>window.__result);const documentState=await page.evaluate(()=>window.__documentListState());
 console.log('DOC_LAYOUT '+JSON.stringify(documentState));
 assert.equal(result.status,'ok');assert.equal(result.coverage,'complete');assert.equal(result.expected_count,3);assert.equal(result.items.length,3);
 assert.equal(documentState.loaded,true);assert.equal(documentState.triggerVisible,true);assert.equal(documentState.rows,3);
 assert.ok(documentState.maxScrollY<documentState.listEnd,JSON.stringify(documentState));
 assert.ok(documentState.windowY<=documentState.listEnd,JSON.stringify(documentState));
 assert.ok(documentState.footerTop>documentState.maxScrollY);
 console.log('PASS: document scroller reveals the list-end trigger, loads three rows, and stops before moving through the long footer');
}finally{await browser.close();}
