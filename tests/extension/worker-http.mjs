// Actual service-worker module + isolated Python HTTP/SQLite. Chrome APIs are
// test doubles; every browser page and product row is synthetic.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url));
const python=process.env.CARTWATCH_TEST_PYTHON||'python3';
const fixture=String.raw`
import json,signal,tempfile
from pathlib import Path
from cartwatch.config import Config
from cartwatch.store import Store
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer
with tempfile.TemporaryDirectory() as directory:
 cfg=Config(directory);cfg.update({'scan_enabled':True,'reports':{'enabled':False}},local=True)
 store=Store(Path(directory)/'test.sqlite3',collection_limits={'min_gap_seconds':0,'global_gap_seconds':0,'daily_limit':10000})
 store.enqueue_job('jd',reason='scheduled')
 store.enqueue_job('taobao',reason='scheduled')
 scheduler=Scheduler(store,cfg);server=LocalServer(cfg,store,scheduler,port=0)
 def stop(*args):raise KeyboardInterrupt
 signal.signal(signal.SIGTERM,stop)
 print(json.dumps({'port':server.server_address[1],'token':cfg.get()['token']}),flush=True)
 try:server.serve_forever(poll_interval=.05)
 except KeyboardInterrupt:pass
 finally:scheduler.stop();server.server_close()
`;
const service=spawn(python,['-u','-c',fixture],{cwd:root,stdio:['ignore','pipe','pipe']});
let stderr='';service.stderr.on('data',b=>stderr+=b);
const event=()=>({listeners:[],addListener(fn){this.listeners.push(fn);},emit(...args){for(const fn of this.listeners)fn(...args);}});
const storage=initial=>({data:structuredClone(initial),async get(key){return typeof key==='string'?{[key]:structuredClone(this.data[key])}:structuredClone(this.data);},async set(v){Object.assign(this.data,structuredClone(v));},async remove(k){delete this.data[k];},async setAccessLevel(){}});
try{
 const ready=await new Promise((resolve,reject)=>{let data='';const timer=setTimeout(()=>reject(new Error(stderr||'Service startup timeout')),10000);service.stdout.on('data',chunk=>{data+=chunk;if(data.includes('\n')){clearTimeout(timer);resolve(JSON.parse(data.split('\n')[0]));}});service.once('error',reject);});
 const base='http://127.0.0.1:'+ready.port;
 const cfg={baseUrl:base,token:ready.token,accountKey:'synthetic',regionKey:'fixture',selectors:{jd:{},taobao:{}}};
 const local=storage({cw_config:{...cfg,token:''}}),tabs=new Map(),alarms=new Map(),sent=[],requestLog=[];let next=1;
 const nativeFetch=globalThis.fetch.bind(globalThis);
 globalThis.fetch=async(input,options={})=>{requestLog.push({url:String(input),body:options.body?JSON.parse(options.body):null});return nativeFetch(input,options);};
 globalThis.chrome={storage:{local,session:storage({})},runtime:{id:'http-fixture',getURL:p=>'chrome-extension://http-fixture/'+p,onMessage:event(),onInstalled:event(),onStartup:event()},
  alarms:{onAlarm:event(),async get(name){return structuredClone(alarms.get(name)||null);},async create(name,info){alarms.set(name,{name,...info});},async clear(name){return alarms.delete(name);}},
  webRequest:{onHeadersReceived:event()},tabs:{onUpdated:event(),onRemoved:event(),async create(args){const tab={...args,url:args.url.replace('cart.jd.com','cart.jd.hk'),id:next++,status:'complete'};tabs.set(tab.id,tab);return structuredClone(tab);},async get(id){assert(tabs.has(id));return structuredClone(tabs.get(id));},async remove(id){tabs.delete(id);},
   async sendMessage(id,message){sent.push({id,message});return message.type==='CW_FINALIZE'?{}:{accepted:true};}},scripting:{async executeScript(){}}};
 const sender={id:chrome.runtime.id,url:chrome.runtime.getURL('options.html')};
 function message(value,from=sender){return new Promise(resolve=>{const listener=chrome.runtime.onMessage.listeners.at(-1);const async=listener(value,from,resolve);if(!async)setTimeout(()=>resolve(undefined),0);});}
 async function rawApi(path,method='GET',body){const response=await nativeFetch(base+'/api/v1/'+path,{method,headers:{Authorization:'Bearer '+ready.token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:response.status,data:await response.json()};}
 async function api(path,method='GET',body){const response=await rawApi(path,method,body);assert(response.status>=200&&response.status<300,JSON.stringify(response.data));return response.data;}
 async function settle(){await new Promise(resolve=>setImmediate(resolve));await message({type:'CW_STATUS'});}
 const fullJdPayload=()=>{
  const unavailable=[25,150],items=[];
  for(let position=1;position<=217;position++){
   if(unavailable.includes(position))continue;
   const id=String(20000+position),fen=10000+position;
   items.push({product_id:id,sku_id:id,spec_text:'标准版',title:'合成京东商品 '+id,shop:'合成店铺',url:'https://item.jd.com/'+id+'.html',quantity:1,
    price_fen:fen,price_kind:'cart_display',price_text:'¥'+(fen/100).toFixed(2),promotion_text:'',region_key:'fixture',confidence:'high',cart_position:position});
  }
  const rows=unavailable.map(position=>{const id=String(20000+position);return {position,reason:'商品补货中',product_id:id,sku_id:id,
   controls:{checkbox:'disabled',quantity:'missing',price:'missing'}};});
  const frame={matched_rows:217,rows};
  return {status:'ok',coverage:'complete',expected_count:217,errors:[],items,availability_audit:{first:frame,second:structuredClone(frame)}};
 };
 async function finish(payload,url){const active=local.data.cw_active_job;assert(active);const tab=tabs.get(active.tabId);assert(tab);
  const source=url||tab.url;const result=await message({type:'CW_RESULT',jobId:active.job.id,runId:active.runId,payload},
   {id:chrome.runtime.id,tab:{id:active.tabId,url:source},url:source,frameId:0});assert.equal(result.ok,true,JSON.stringify(result));await settle();}
 const row={product_id:'90001',sku_id:'90001',spec_text:'标准版',title:'合成缺口样本',shop:'合成店铺',url:'https://item.jd.com/90001.html',quantity:1,
  price_fen:12300,price_kind:'cart_display',price_text:'¥123.00',promotion_text:'',region_key:'fixture',confidence:'high',cart_position:1};
 await import('../../extension/service-worker.mjs');await settle();
 assert.equal(tabs.size,0);assert.equal(local.data.cw_active_job,undefined);
 assert.equal(requestLog.some(request=>request.url.endsWith('/jobs/claim')),false,'an unpaired extension does not claim a preconfigured task');
 console.log('PASS: unpaired extension leaves the queued scheduled JD task untouched');

 assert.equal((await message({type:'CW_CONFIG_SAVE',config:cfg,readyPlatforms:['jd','taobao']})).ok,true);await settle();
 assert.deepEqual(local.data.cw_ready_platforms,['jd','taobao']);
 const gate=(await message({type:'CW_APPROVALS'})).platforms;
 assert.equal(gate.jd.approved,true);assert.equal(gate.jd.mode,'default');assert.equal(gate.taobao.approved,true);assert.equal(gate.taobao.mode,'default');
 const scheduled=local.data.cw_active_job;assert(scheduled);assert.equal(scheduled.job.reason,'scheduled');assert.equal(scheduled.job.platform,'jd');
 assert.equal(scheduled.defaultRules,true);assert.equal(scheduled.jobDiagnostics,true);assert.equal(tabs.get(scheduled.tabId).active,true);
 const workerId=requestLog.find(request=>request.url.endsWith('/jobs/claim')&&request.body?.worker_id)?.body.worker_id;assert(workerId);
 const ownership={phase:'first_sample',elapsed_ms:1300,visibility:'visible',rows:217,expected:217,verified:215,unavailable:2,scroller:'list',position:'bottom',loading:false};
 const staleWrite=await rawApi('jobs/'+scheduled.job.id+'/diagnostics','POST',{worker_id:'stale-extension-worker',sample:ownership});
 assert.equal(staleWrite.status,400,'a different worker cannot write into the current lease');
 const diagnostic=await message({type:'CW_DIAGNOSTICS',jobId:scheduled.job.id,runId:scheduled.runId,sample:ownership},
  {id:chrome.runtime.id,tab:{id:scheduled.tabId,url:'https://cart.jd.hk/cart_index'},url:'https://cart.jd.hk/cart_index',frameId:0});
 assert.equal(diagnostic.ok,true);
 await finish(fullJdPayload(),'https://cart.jd.hk/cart_index');
 const firstState=await api('state'),firstItems=await api('items');
 assert.equal(firstState.jobs.find(job=>job.id===scheduled.job.id).result.status,'ok');
 assert.equal(firstState.jobs.find(job=>job.id===scheduled.job.id).result.coverage,'complete');
 assert.equal(firstState.jobs.find(job=>job.id===scheduled.job.id).result.accepted,215);
 assert.equal(firstItems.items.length,215);assert.equal(firstItems.items.filter(item=>item.platform==='jd').length,215);
 assert.equal(firstState.jobs.find(job=>job.id===scheduled.job.id).result.availability_audit.first.matched_rows,217);
 assert.deepEqual(firstState.jobs.find(job=>job.id===scheduled.job.id).result.availability_audit.first,firstState.jobs.find(job=>job.id===scheduled.job.id).result.availability_audit.second);
 assert.equal(tabs.size,0,'successful owned JD tab closes after the result is uploaded');
 console.log('PASS: paired built-in rules claim an existing schedule; 217-row JD HK result is validated and 215 prices are written to SQLite');

 const nextJob=(await api('scan','POST',{platform:'jd'})).job;
 const newClaim=await api('jobs/claim','POST',{worker_id:'new-extension-worker',protocol:3,platforms:['jd']});
 assert.equal(newClaim.job.id,nextJob.id);
 const newSample={...ownership,phase:'waiting_more',elapsed_ms:42000,rows:100,expected:217,verified:98,unavailable:2,position:'middle',loading:true};
 const oldOwner=await rawApi('jobs/'+nextJob.id+'/diagnostics','POST',{worker_id:workerId,sample:newSample});
 assert.equal(oldOwner.status,400,'the previous extension owner cannot write diagnostics to a newer worker lease');
 const milestones=[
  {...newSample,phase:'first_advance',elapsed_ms:2000,rows:18,verified:18,unavailable:0,scroll_top:300,scroll_max:4000},
  {...newSample,phase:'batch_arrived',elapsed_ms:30000},
  newSample,
 ];
 for(const sample of milestones){
  assert.equal((await rawApi('jobs/'+nextJob.id+'/diagnostics','POST',{worker_id:'new-extension-worker',sample})).status,200,sample.phase);
 }
 const partial={schema_version:1,run_id:'new-worker-partial-run',platform:'jd',account_key:'synthetic',captured_at:new Date().toISOString(),source_url:'https://cart.jd.com/cart_index',
  status:'partial',coverage:'partial',expected_count:217,errors:['合成缺口：仅观察到100行'],items:[row]};
 const partialResult=await api('jobs/'+nextJob.id+'/result','POST',partial);assert.equal(partialResult.accepted,1);
 const secondState=await api('state'),secondIssue=secondState.problem_log.find(issue=>issue.job_id===nextJob.id);
 assert(secondIssue);assert.deepEqual(secondIssue.samples,milestones);
 console.log('PASS: SQLite validates and exposes first advance and batch arrival diagnostics in order, while rejecting the stale owner');

 chrome.alarms.onAlarm.emit({name:'cartwatch-poll'});await settle();
 const scheduledTaobao=local.data.cw_active_job;assert(scheduledTaobao);assert.equal(scheduledTaobao.job.reason,'scheduled');assert.equal(scheduledTaobao.job.platform,'taobao');
 assert.deepEqual(local.data.cw_ready_platforms,['jd','taobao']);
 const leaseEnd=Date.parse(scheduledTaobao.job.lease_until);
 assert.equal(scheduledTaobao.collectDeadline,leaseEnd-20000);assert.equal(scheduledTaobao.finalizeAt,leaseEnd-15000);
 assert.equal(tabs.get(scheduledTaobao.tabId).active,true);
 const collectMessage=sent.find(entry=>entry.message.type==='CW_COLLECT'&&entry.message.runId===scheduledTaobao.runId)?.message;
 assert.equal(collectMessage.deadline,leaseEnd-20000);assert.equal(collectMessage.earlyFinish,true);
 const taobaoRow={product_id:'456',sku_id:'456',spec_text:'标准版',title:'合成淘宝样本',shop:'合成商店',url:'https://item.taobao.com/item.htm?id=456',quantity:2,
  price_fen:3950,price_kind:'cart_display',price_text:'¥39.50',promotion_text:'',region_key:'fixture',confidence:'high',cart_position:1};
 const taobaoUrl='https://cart.taobao.com/cart.htm';
 const tbDiagnostic={phase:'waiting_more',elapsed_ms:120000,visibility:'hidden',rows:28,expected:265,verified:18,unavailable:8,
  scroller:'list',position:'bottom',loading:true,scroll_top:1040,scroll_max:1040,async_requests:0};
 assert.equal((await message({type:'CW_DIAGNOSTICS',jobId:scheduledTaobao.job.id,runId:scheduledTaobao.runId,sample:tbDiagnostic},
  {id:chrome.runtime.id,tab:{id:scheduledTaobao.tabId,url:taobaoUrl},url:taobaoUrl,frameId:0})).ok,true);
 assert.equal((await message({type:'CW_PROGRESS',jobId:scheduledTaobao.job.id,runId:scheduledTaobao.runId,
  payload:{status:'partial',coverage:'unknown',expected_count:null,errors:['仅加载首批，保留稳定样本'],items:[taobaoRow]}},
  {id:chrome.runtime.id,tab:{id:scheduledTaobao.tabId,url:taobaoUrl},url:taobaoUrl,frameId:0})).ok,true);
 scheduledTaobao.finalizeAt=Date.now()-1;await chrome.storage.local.set({cw_active_job:scheduledTaobao});
 chrome.alarms.onAlarm.emit({name:'cartwatch-finish:'+scheduledTaobao.runId});await settle();
 assert.equal(local.data.cw_active_job,undefined);assert.ok(sent.some(entry=>entry.message.type==='CW_FINALIZE'));
 const finalState=await api('state'),completed=finalState.jobs.find(entry=>entry.id===scheduledTaobao.job.id);
 assert.equal(completed.status,'completed');assert.equal(completed.result.status,'partial');assert.equal(completed.result.accepted,1);
 const problem=finalState.problem_log.find(entry=>entry.job_id===scheduledTaobao.job.id);
 assert(problem);assert.equal(problem.outcome,'partial');assert.equal(problem.samples[0].visibility,'hidden');
 assert.equal(problem.samples[0].rows,28);assert.equal(problem.samples[0].scroll_top,1040);
 assert.equal((await api('items')).items.length,217);
 const taobaoItem=(await api('items')).items.find(item=>item.platform==='taobao');assert(taobaoItem);
 assert.equal((await api('items/'+taobaoItem.id+'/history')).observations.length,1);
 console.log('PASS: built-in Taobao schedule still uses the existing foreground checkpoint and partial-result path');

 assert.equal((await message({type:'CW_SMART_SCAN',platform:'jd'})).mode,'scan');
 const closed=local.data.cw_active_job;
 tabs.delete(closed.tabId);
 chrome.tabs.onRemoved.emit(closed.tabId);await settle();
 const locallyCancelled=(await api('state')).jobs.find(job=>job.id===closed.job.id);
 assert.equal(locallyCancelled.result.local_cancellation,'tab_closed');
 assert.equal(locallyCancelled.result.accepted,0);
 assert.equal((await api('safety')).jd.can_scan_manually,true);
 console.log('PASS: closing an owned tab is a local cancellation and the next manual JD scan is accepted');

 assert.equal((await message({type:'CW_SCAN',platform:'jd'})).ok,true);
 await finish({status:'adapter_unmatched',coverage:'unknown',expected_count:null,items:[],errors:['未匹配京东商品行']});
 await api('config','PATCH',{scan_enabled:false});
 const held=(await api('safety')).jd;
 assert.equal(held.manual_hold,true);assert.ok(held.next_allowed_at);
 assert.equal((await message({type:'CW_SMART_SCAN',platform:'jd'})).mode,'check');
 const check=local.data.cw_active_job;
 assert.equal(check.job.reason,'check');assert.equal(check.job.platform,'jd');
 assert.equal((await message({type:'CW_APPROVALS'})).checking.phase,'collecting');
 await finish({status:'partial',coverage:'unknown',expected_count:null,items:[row],errors:[]});
 const checkState=(await message({type:'CW_APPROVALS'})).platforms.jd;
 assert.equal(checkState.preview.samples.length,1);assert.equal(checkState.preview.canApprove,true);assert.equal(checkState.approved,true);
 assert.equal(checkState.preview.needsResume,true);
 const checked=(await api('state')).jobs.find(job=>job.id===check.job.id);
 assert.equal(checked.result.checked,1);assert.equal(checked.result.accepted,0);
 assert.equal((await api('safety')).jd.manual_hold,true);
 assert.equal((await rawApi('scan','POST',{platform:'jd'})).status,429);
 assert.equal((await api('items')).items.length,217);
 assert.equal((await message({type:'CW_RESUME_REVIEWED',platform:'jd',runId:checkState.preview.runId})).ok,true);
 const resumed=(await api('safety')).jd;
 assert.equal(resumed.manual_hold,false);
 assert.equal(resumed.next_allowed_at,held.next_allowed_at);
 assert.equal((await rawApi('scan','POST',{platform:'jd'})).status,429);
 console.log('PASS: JD scan retries as a read-only check while held with scheduling off; explicit resume preserves backoff');
 console.log('PASS: service-worker + isolated real HTTP/SQLite ingestion; no real browser profile or shopping site');
}finally{
 if(service.exitCode===null){const stopped=once(service,'exit');service.kill('SIGTERM');const timer=setTimeout(()=>service.kill('SIGKILL'),3000);await stopped;clearTimeout(timer);}
}
