import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import "../../extension/extractor.js";
import "../../extension/stability.js";
import "../../extension/evidence.js";
import {acceptanceKey,previewEligible} from "../../extension/acceptance.mjs";
const p=CartWatchExtractor,s=CartWatchStability,e=CartWatchEvidence;
const cfg={baseUrl:"http://127.0.0.1:8766",token:"a".repeat(43),accountKey:"default",regionKey:"jinan",selectors:{jd:{price:[".p"]},taobao:{}}};
const row={product_id:"1",sku_id:"1",spec_text:"black",quantity:1,price_fen:10000,price_kind:"cart_display",region_key:"jinan",price_text:"¥100.00"};
const frame=items=>({items,invalidKeys:[]});
test("rule fingerprints are canonical, scoped and include identity and region",async()=>{
 const key=await acceptanceKey(cfg,"jd");
 assert.equal(await acceptanceKey({...cfg,selectors:{taobao:{},jd:{price:[".p"]}}},"jd"),key);
 assert.equal(await acceptanceKey({...cfg,selectors:{...cfg.selectors,taobao:{rows:[".other"]}}},"jd"),key);
 for(const change of [{accountKey:"other"},{regionKey:"shanghai"},{token:"b".repeat(43)},{baseUrl:"http://127.0.0.1:9999"},{selectors:{jd:{price:[".different"]},taobao:{}}}])assert.notEqual(await acceptanceKey({...cfg,...change},"jd"),key);
});
test("the JD flash-sale label invalidates just the old JD acceptance", async () => {
 const previous = {taobao: "0be2ce9fe2d98f4ff459aef4ada6c0558525976d821ed101b5cc8be43d0f4d33",
   jd: "ed257020836058250c33eb7fbd87c14ebb50788e7108cb3501dd1920100ab875"};
 for (const [platform, rules] of Object.entries(previous)) {
   const legacy = createHash("sha256").update(JSON.stringify({account: cfg.accountKey, platform, region: cfg.regionKey,
     rules, selectors: cfg.selectors[platform], service: cfg.baseUrl, token: cfg.token})).digest("hex");
   const key = await acceptanceKey(cfg, platform);
   if (platform === "jd") assert.notEqual(key, legacy);
   else assert.equal(key, legacy);
 }
});
test("two consistent observations accept even a very large real discount",()=>{
 const cheap={...row,price_fen:100,price_text:"¥1.00"};
 const result=s.compare(frame([cheap]),frame([cheap]));assert.equal(result.stable.length,1);assert.equal(result.uncertain.length,0);
});
test("single observations, changed price, SKU, quantity, raw text and condition are not stable",()=>{
 assert.equal(s.compare(frame([row]),frame([])).stable.length,0);
 for(const change of [{price_fen:9999},{sku_id:"2"},{quantity:2},{region_key:"other"},{price_kind:"coupon"},{spec_text:"white"},{price_text:"100"}]) {
  const result=s.compare(frame([row]),frame([{...row,...change}]));assert.equal(result.stable.length,0);assert.ok(result.uncertain.length);
 }
});
test("duplicate conflicting rows and explicit invalidation cannot produce confirmation",()=>{
 assert.equal(s.compare(frame([row,{...row,price_fen:1}]),frame([row])).stable.length,0);
 assert.equal(s.compare(frame([row]),{items:[row],invalidKeys:[p.identity(row)]}).stable.length,0);
});
test("expired, future, empty and wrong-key previews cannot be approved",()=>{
 const now=Date.now(),base={key:"k",canApprove:true,samples:[row],capturedAt:new Date(now).toISOString()};
 assert.equal(previewEligible(base,"k",now),true);
 for(const change of [{capturedAt:new Date(now-1800001).toISOString()},{capturedAt:new Date(now+1).toISOString()},{samples:[]},{canApprove:false},{key:"other"}])assert.equal(previewEligible({...base,...change},"k",now),false);
});
test("evidence renderer strips executable markup, resource URLs and credentials",()=>{
 const raw={tag:"div",attrs:{id:"price",onclick:"attack()",style:"background:url(https://bad.test)","data-token":"secret",href:"javascript:attack()"},children:[{tag:"script",children:[{text:"attack()"}]},{tag:"img",attrs:{src:"https://bad.test"}},{text:"token=secret"},{tag:"input",attrs:{value:"password",onfocus:"attack()"}},{tag:"span",children:[{text:"¥99.00 定金"}]}]};
 const html=e.html(raw);assert.match(html,/99.00/);assert.match(html,/定金/);
 for(const word of ["attack","secret","script","img","onfocus","https://bad","password","style="])assert.equal(html.includes(word),false,word);
});
test("evidence preserves composed price wording only in price labels",()=>{
 const label=(value,attrs={class:"trade-price-label"})=>({tag:"span",attrs,children:[{text:value}]});
 const tree={tag:"div",attrs:{},children:[label("官方立减后价"),label("88VIP会员专享价"),
  label("开门红超值到手价"),label("距加入降"),label("收件人张三官方立减后价"),
  label("官方立减后价",{class:"product-title"}),label("联系13800138000会员价"),label("券后价".repeat(9))]};
 const output=e.sanitizeTree(tree);
 assert.deepEqual(output.children.map(node=>node.children[0].text),
  ["官方立减后价","88VIP会员专享价","开门红超值到手价","距加入降","[已脱敏]","[已脱敏]","[已脱敏]","[已脱敏]"]);
 assert.deepEqual(e.priceLabels(output),["官方立减后价","88VIP会员专享价","开门红超值到手价"]);
 assert.deepEqual(e.sanitizeTree(output),output);
});
test("evidence retention enforces age, record count and byte bounds",()=>{
 const now=Date.now();const record=i=>({id:String(i),createdAt:new Date(now-i).toISOString(),data:"x".repeat(60000)});
 const records=e.prune(Array.from({length:100},(_,i)=>record(i)),now);
 assert.ok(records.length>50&&records.length<100);
 assert.ok(new TextEncoder().encode(JSON.stringify(records)).length<=4*1024*1024);
 assert.equal(e.prune(Array.from({length:140},(_,i)=>({...record(i),data:""})),now).length,128);
 assert.deepEqual(e.prune([{...record(0),createdAt:new Date(now-15*86400000).toISOString()}],now),[]);
});
test("maliciously deep or oversized imported sample stays bounded",()=>{
 let node={text:"99"};for(let i=0;i<10000;i++)node={tag:"div",children:[node]};
 assert.doesNotThrow(()=>e.sanitizeTree(node));assert.ok(e.html(node).length<1000);
 assert.equal(e.html({tag:"iframe",attrs:{src:"https://bad"}}),"");
});
test("evidence whitelists standard product data attributes and removes credential selectors",()=>{
 const tree={tag:"div",attrs:{"data-uid":"123456","data-session":"123456","data-product-id":"123","data-sku":"789"},children:[]};
 const safe=e.sanitizeTree(tree);assert.equal(safe.attrs['data-uid'],undefined);assert.equal(safe.attrs['data-session'],undefined);assert.equal(safe.attrs['data-sku'],'789');
 const selectors=e.sanitizeSelectors({rows:['.row'],price:["[data-token='secret']",'.price'],countIsDistinctLines:true});
 assert.deepEqual(selectors,{rows:['.row'],price:['.price'],countIsDistinctLines:true});
});
test("bundled ruleset digest matches all price-critical source bytes",async()=>{
 const {createHash}=await import('node:crypto'),{readFile}=await import('node:fs/promises');
 const {RULESET_DIGEST}=await import('../../extension/ruleset.mjs');
 const hash=createHash('sha256');
 for(const name of ['extractor.js','stability.js','content.js']){
  hash.update(name+'\0');hash.update(await readFile(new URL('../../extension/'+name,import.meta.url)));hash.update('\0');
 }
 assert.equal(RULESET_DIGEST,hash.digest('hex'),'Run python3 scripts/update_ruleset.py --write after reviewing collector changes.');
});
