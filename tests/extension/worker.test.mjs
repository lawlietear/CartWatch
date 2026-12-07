import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {configurationKey, jsonByteLength, MAX_SNAPSHOT_BYTES, retryAfterSeconds} from "../../extension/common.mjs";

import {acceptanceKey} from "../../extension/acceptance.mjs";
const TOKEN = "a".repeat(43);
const CFG = {baseUrl: "http://127.0.0.1:8766", token: TOKEN, accountKey: "default", regionKey: "default", selectors: {jd: {}, taobao: {}}};
const ownUrl = "https://cart.jd.com/cart_index";
const clone = x => structuredClone(x);
function event() { const listeners = []; return {listeners, addListener(fn) { listeners.push(fn); }, removeListener(fn) { const index = listeners.indexOf(fn); if (index >= 0) listeners.splice(index, 1); }, emit(...args) { listeners.forEach(fn => fn(...args)); }}; }
function store(initial = {}) {
  const data = clone(initial);
  return {data, accessLevel: null, async get(key) { if (typeof key === "string") return {[key]: clone(data[key])}; return clone(data); },
    async set(value) { Object.assign(data, clone(value)); }, async remove(key) { delete data[key]; },
    async setAccessLevel({accessLevel}) { this.accessLevel = accessLevel; }};
}
function model({jobs = [], seed = {}, session = "session-1", resultFailures = 0, resultStatuses = [], preapproved = true} = {}) {
  const m = {requests: [], injections: [], sent: [], closed: [], created: [], alarmsCreated: [], alarmsCleared: [],
    alarms: new Map(), finalizeResponse: undefined, finalizeDelay: 0, jobs: clone(jobs), resultFailures,
    resultStatuses: clone(resultStatuses), preapproved};
  const tabs = new Map([[1, {id: 1, url: ownUrl, status: "complete"}]]); let nextTab = 100;
  m.tabs = tabs;
  m.chrome = {storage: {local: store({cw_config: CFG, ...seed}), session: store({cw_session_id: session})},
    runtime: {id: "cartwatch-test", getURL: path => "chrome-extension://cartwatch-test/" + path, onMessage: event(), onInstalled: event(), onStartup: event(), async openOptionsPage() {}},
    webRequest: {onHeadersReceived:event()},
    alarms: {onAlarm: event(),
      async get(name) { return clone(m.alarms.get(name) || null); },
      async create(name, info) { const alarm = {name, ...clone(info)}; m.alarms.set(name, alarm); m.alarmsCreated.push(alarm); },
      async clear(name) { m.alarmsCleared.push(name); return m.alarms.delete(name); }},
    tabs: {onUpdated: event(), onRemoved: event(), async create({url, active}) { const t = {id: nextTab++, url, status: "complete", active}; tabs.set(t.id, t); m.created.push(clone(t)); return clone(t); },
      async get(id) { if (!tabs.has(id)) throw new Error("No tab"); return clone(tabs.get(id)); },
      async remove(id) { m.closed.push(id); tabs.delete(id); },
      async sendMessage(id, message) {
        m.sent.push({id, message: clone(message)});
        if (message.type === "CW_FINALIZE") {
          if (m.finalizeDelay) await new Promise(resolve => setTimeout(resolve, m.finalizeDelay));
          return m.finalizeResponse === undefined ? {payload: m.chrome.storage.session.data.cw_scan_progress?.payload}
            : clone(m.finalizeResponse);
        }
        return {accepted: true};
      }},
    scripting: {async executeScript(args) { m.injections.push(clone(args)); }}};
  m.fetch = async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : null;
    m.requests.push({url, body, options: clone({...options, signal: undefined})});
    if (url.endsWith("/jobs/claim")) {
      const index = m.jobs.findIndex(job => job.reason === "check" ? body.check_job_id === job.id : !body.check_job_id && body.platforms?.includes(job.platform));
      const selected = index < 0 ? null : m.jobs.splice(index, 1)[0];
      return {ok: true, json: async () => ({job: selected, protocol: 3})};
    }
    if (url.endsWith("/state")) return {ok: true, json: async () => ({version: "0.3.0", extension_protocol: 3})};
    if (url.endsWith("/scan")) {
      const created = {...job(), id: randomUUID(), platform: body.platform, reason: body.mode === "check" ? "check" : "manual", expires_at: new Date(Date.now() + 900000).toISOString()};
      m.jobs.push(created); return {ok: true, json: async () => ({job: created})};
    }
    if (url.endsWith("/result")) {
      if (m.resultFailures-- > 0) throw new TypeError("Temporary network failure");
      if (m.resultStatuses.length) {
        const status = m.resultStatuses.shift();
        if (status >= 400) return {ok: false, status, json: async () => ({error: "synthetic HTTP " + status})};
      }
      return {ok: true, json: async () => m.chrome.storage.local.data.cw_active_job?.job.reason === "check"
        ? {check: true, checked: body.items.length, rejected: 0, errors: body.errors.map(error=>error.normalize("NFKC")), status: body.status}
        : {accepted: body.items.length}};
    }
    return {ok: true, json: async () => ({ok: true})};
  };
  return m;
}
const job = () => ({id: "job-1", platform: "jd", lease_until: new Date(Date.now() + 180000).toISOString()});
async function boot(m) {
  globalThis.chrome = m.chrome; globalThis.fetch = m.fetch;
  // Old scenarios start from explicit accepted fixtures. New gate scenarios
  // opt out; a worker restart never creates an acceptance record on its own.
  if (!m.initialized && m.preapproved) {
    const approvals = {};
    for (const platform of ["jd", "taobao"]) approvals[platform] = {key: await acceptanceKey(CFG, platform), approvedAt: new Date().toISOString()};
    m.chrome.storage.local.data.cw_approvals = approvals;
  }
  m.initialized = true;
  await import(new URL(`../../extension/service-worker.mjs?case=${randomUUID()}`, import.meta.url));
  await settle(m);
}
const extensionSender = {id: "cartwatch-test", url: "chrome-extension://cartwatch-test/popup.html"};
function message(m, value, sender = extensionSender) {
  return new Promise(resolve => {
    const listener = m.chrome.runtime.onMessage.listeners.at(-1);
    const asyncResult = listener(value, sender, resolve);
    if (!asyncResult) setTimeout(() => resolve(undefined), 1);
  });
}
// Await the worker's serialized queue, not a CPU-load-dependent 15ms sleep.
// The initial macrotask lets startup continuation enqueue its first tick.
async function settle(m) {
  await new Promise(resolve => setImmediate(resolve));
  await message(m, {type: "CW_STATUS"});
}
async function alarm(m) { m.chrome.alarms.onAlarm.emit({name: "cartwatch-poll"}); await settle(m); }
async function deadlineAlarm(m, active = m.chrome.storage.local.data.cw_active_job) {
  const name = "cartwatch-finish:" + active.runId;
  m.chrome.alarms.onAlarm.emit({name});
  await settle(m);
}
async function progress(m, data, active = m.chrome.storage.local.data.cw_active_job) {
  return message(m, {type: "CW_PROGRESS", jobId: active.job.id, runId: active.runId, payload: clone(data)}, {
    id: "cartwatch-test", url: active.job.platform === "taobao" ? "https://cart.taobao.com/cart.htm" : ownUrl,
    tab: {id: active.tabId, url: active.job.platform === "taobao" ? "https://cart.taobao.com/cart.htm" : ownUrl}, frameId: 0,
  });
}
const payload = () => ({status: "partial", coverage: "unknown", expected_count: null, errors: ["total unknown"], items: [{product_id: "123", sku_id: "123", spec_text: "黑色", title: "商品", shop: "店铺", url: "https://item.jd.com/123.html", quantity: 1, price_fen: 12300, price_kind: "cart_display", price_text: "¥123.00", promotion_text: "", region_key: "default", confidence: "high"}]});
async function result(m, overrides = {}, url = ownUrl) {
  const a = m.chrome.storage.local.data.cw_active_job;
  return message(m, {type: "CW_RESULT", jobId: a.job.id, runId: a.runId, payload: payload(), ...overrides},
    {id: "cartwatch-test", tab: {id: a.tabId, url}, url, frameId: 0});
}

test("collector receives no token; page sender cannot read status/configuration", async () => {
  const m = model({jobs: [job()]}); await boot(m);
  assert.equal(m.created.length, 1); assert.equal(m.created[0].active, true);
  assert.equal(m.chrome.storage.local.accessLevel, "TRUSTED_CONTEXTS");
  assert.equal(JSON.stringify(m.sent).includes(TOKEN), false);
  assert.equal(JSON.stringify(m.sent).includes(CFG.baseUrl), false);
  const reply = await message(m, {type: "CW_STATUS"}, {id: "cartwatch-test", url: ownUrl, tab: {id: 1}, frameId: 0});
  assert.equal(reply.ok, false); assert.equal(JSON.stringify(reply).includes(TOKEN), false);
  const wrong = await message(m, {type: "CW_RESULT", jobId: "job-1", runId: "wrong", payload: payload()}, {id: "cartwatch-test", url: ownUrl, tab: {id: 1, url: ownUrl}, frameId: 0});
  assert.equal(wrong.ok, false); assert.equal(m.requests.filter(x => x.url.endsWith("/result")).length, 0);
});

test("manual and scheduled JD scans use a foreground tab while scheduled Taobao remains visible", async () => {
  for (const [reason, platform, active] of [["manual", "taobao", true], ["scheduled", "taobao", true], ["manual", "jd", true], ["scheduled", "jd", true]]) {
    const m = model({jobs: [{...job(), reason, platform}]});
    await boot(m);
    assert.equal(m.created.length, 1);
    assert.equal(m.created[0].active, active);
    assert.equal(m.sent.at(-1).message.mode, "scan");
    assert.equal(Boolean(m.sent.at(-1).message.earlyFinish), reason === "scheduled" || platform === "jd");
    assert.equal(m.alarmsCreated.some(alarm => alarm.name.startsWith("cartwatch-finish:")), reason === "scheduled" || platform === "jd");
  }
});

test("JD manual scan preserves verified rows only when a later cart document is interrupted", async()=>{
  for(const [status,epoch,recover,interruption] of [
    ["adapter_unmatched",200,true],["adapter_unmatched",100,false],["failed",200,true,"coupon_dialog"],
    ["ok",200,false],["needs_login",200,false],
  ]){
    const m=model({jobs:[{...job(),reason:"manual"}]});await boot(m);
    const active=m.chrome.storage.local.data.cw_active_job;
    const send=(type,pageEpoch,data)=>message(m,{type,pageEpoch,payload:data,jobId:active.job.id,runId:active.runId},
      {id:"cartwatch-test",url:ownUrl,tab:{id:active.tabId,url:ownUrl},frameId:0});
    assert.equal((await send("CW_PROGRESS",100,payload())).ok,true);
    const saved=m.chrome.storage.session.data.cw_scan_progress;
    await send("CW_RESULT",epoch,{...payload(),items:[],status,noRowsObserved:!interruption,interruption});
    const posted=m.requests.find(r=>r.url.endsWith("/result")).body;
    assert.equal(posted.status,recover?"partial":status);
    assert.equal(posted.items.length,recover?1:0);
    if(recover){
      assert.equal(posted.captured_at,saved.capturedAt);assert.equal(posted.coverage,"unknown");
      assert.match(posted.errors.join(" "),/刷新前双帧核验/);
    }
  }
});

test("JD verification saves only this run's checkpoint after the hold signal, keeping the tab open", async()=>{
  for(const via of ["page","redirect","deadline","wrong-run"]){
    const m=model({jobs:[{...job(),reason:"scheduled"}]});await boot(m);
    const active=m.chrome.storage.local.data.cw_active_job;
    const data={...payload(),expected_count:216};
    assert.equal((await progress(m,data)).ok,true);
    const saved=m.chrome.storage.session.data.cw_scan_progress;
    if(via==="wrong-run")saved.runId="older-job";
    const risk={status:"verification_required",coverage:"unknown",expected_count:null,items:[],errors:["请验证"]};
    if(via==="redirect"){
      m.tabs.get(active.tabId).url="https://cfe.m.jd.com/privatedomain/risk_handler/03101900/";
      m.chrome.tabs.onUpdated.emit(active.tabId,{status:"complete"});await settle(m);
    }else if(via==="deadline"){
      active.finalizeAt=Date.now()-1;await m.chrome.storage.local.set({cw_active_job:active});
      m.finalizeResponse={payload:risk};await deadlineAlarm(m,active);
    }else await result(m,{payload:risk});
    const signals=m.requests.filter(r=>r.url.endsWith("/signal"));
    assert.equal(signals.length,1);assert.equal(signals[0].body.status,"verification_required");
    const posted=m.requests.find(r=>r.url.endsWith("/result"));
    assert.ok(m.requests.indexOf(signals[0])<m.requests.indexOf(posted));
    assert.equal(posted.body.status,via==="wrong-run"?"verification_required":"partial");
    if(via!=="wrong-run"){
      assert.equal(posted.body.coverage,"partial");assert.deepEqual(posted.body.items,data.items);
      assert.equal(posted.body.captured_at,saved.capturedAt);
    }else assert.equal(posted.body.items.length,0);
    assert.deepEqual(m.closed,[]);
    assert.equal((await message(m,{type:"CW_APPROVALS"})).platforms.jd.approved,true);
    const fetch=m.fetch;globalThis.fetch=(url,args)=>url.endsWith("/scan")
      ? {ok:false,status:429,json:async()=>({error:"已暂停",safety:{manual_hold:true,reason:"网站要求人工验证"}})} : fetch(url,args);
    const retry=await message(m,{type:"CW_SMART_SCAN",platform:"jd"});
    assert.equal(retry.ok,false);assert.match(retry.error,/工作台恢复/);
    assert.equal(m.created.length,1);
  }
});

test("smart scan on a previously revoked JD rule waits for manual verification without opening a check",async()=>{
  const m=model({preapproved:false,seed:{cw_approvals:{jd:{requiresReview:true}}}});
  const fetch=m.fetch;
  m.fetch=(url,options)=>url.endsWith("/state")
    ? {ok:true,json:async()=>({extension_protocol:3,safety:{jd:{manual_hold:true,reason:"网站要求人工验证"}}})}
    :fetch(url,options);
  await boot(m);
  const retry=await message(m,{type:"CW_SMART_SCAN",platform:"jd"});
  assert.equal(retry.ok,false);assert.match(retry.error,/工作台恢复/);
  assert.equal(m.requests.some(r=>r.url.endsWith("/scan")),false);assert.equal(m.created.length,0);
});

test("scheduled JD keeps a login or verification tab and closes an owned cart tab after success", async () => {
  for (const [redirect, status] of [
    ["https://passport.jd.com/new/login.aspx", "needs_login"],
    ["https://sec.jd.com/verify", "verification_required"],
    ["https://cfe.m.jd.com/privatedomain/risk_handler/03101900/", "verification_required"],
    [null, "ok"],
  ]) {
    const m = model({jobs: [{...job(), platform: "jd", reason: "scheduled"}]});
    await boot(m);
    const active = m.chrome.storage.local.data.cw_active_job;
    assert.equal(m.created[0].active, true);
    const tab = m.tabs.get(active.tabId);
    if (redirect) {
      tab.url = redirect;
      m.chrome.tabs.onUpdated.emit(tab.id, {status: "complete"});
      await settle(m);
      assert.equal(m.requests.find(request => request.url.endsWith("/result")).body.status, status);
      assert.equal(m.tabs.has(tab.id), true, "authentication and verification tabs stay open for the user");
      assert.deepEqual(m.closed, []);
    } else {
      const data = {...payload(), status: "ok", coverage: "complete", expected_count: 1, errors: []};
      await result(m, {payload: data});
      assert.equal(m.tabs.has(tab.id), false, "successful owned cart tabs close after upload");
      assert.deepEqual(m.closed, [tab.id]);
    }
  }
});

test("scheduled Taobao stages collection 20 seconds and fallback 15 seconds before lease expiry", async () => {
  const scheduled = {...job(), platform: "taobao", reason: "scheduled"};
  const leaseEnd = Date.parse(scheduled.lease_until);
  const m = model({jobs: [scheduled]}); await boot(m);
  const active = m.chrome.storage.local.data.cw_active_job;
  const finish = m.alarmsCreated.find(alarm => alarm.name === "cartwatch-finish:" + active.runId);
  assert.equal(active.collectDeadline, leaseEnd - 20000);
  assert.equal(active.finalizeAt, leaseEnd - 15000);
  assert.equal(active.finalizeAt - active.collectDeadline, 5000);
  assert.deepEqual(finish, {name: "cartwatch-finish:" + active.runId, when: leaseEnd - 15000});
  const collect = m.sent.find(entry => entry.message.type === "CW_COLLECT").message;
  assert.equal(collect.deadline, leaseEnd - 20000);
  assert.equal(collect.earlyFinish, true);
  assert.equal(m.created[0].active, true);
});

test("only a current scheduled Taobao tab can replace its validated progress checkpoint", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "scheduled"}]}); await boot(m);
  const active = m.chrome.storage.local.data.cw_active_job;
  const verified = {...payload(), items: [{...payload().items[0], url: "https://item.taobao.com/item.htm?id=123"}]};
  assert.deepEqual(await progress(m, verified), {ok: true});
  const saved = clone(m.chrome.storage.session.data.cw_scan_progress);
  assert.equal(saved.runId, active.runId);
  assert.deepEqual(saved.payload, verified);

  const otherTab = await message(m, {type: "CW_PROGRESS", jobId: active.job.id, runId: active.runId, payload: {...verified, items: []}}, {
    id: "cartwatch-test", url: "https://cart.taobao.com/cart.htm",
    tab: {id: active.tabId + 1, url: "https://cart.taobao.com/cart.htm"}, frameId: 0,
  });
  assert.equal(otherTab.ok, false);
  const completeCoverage = await progress(m, {...verified, coverage: "complete"});
  assert.equal(completeCoverage.ok, false);
  const noRowsButPartial = await progress(m, {...verified, items: []});
  assert.equal(noRowsButPartial.ok, false);
  assert.deepEqual(m.chrome.storage.session.data.cw_scan_progress, saved);
});

test("scheduled Taobao alarm finalizes without a minute poll and preserves the last stable rows", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "scheduled"}]});
  const preexistingTaobaoTab = {id: 2, url: "https://cart.taobao.com/cart.htm", status: "complete"};
  m.tabs.set(preexistingTaobaoTab.id, preexistingTaobaoTab);
  await boot(m);
  const active = m.chrome.storage.local.data.cw_active_job;
  const verified = {...payload(), items: [{...payload().items[0], url: "https://item.taobao.com/item.htm?id=123", cart_position: 4}]};
  assert.equal((await progress(m, verified)).ok, true);
  active.finalizeAt = Date.now() - 1;
  await m.chrome.storage.local.set({cw_active_job: active});
  m.finalizeResponse = {};
  m.finalizeDelay = 1300;

  await deadlineAlarm(m, active);
  const posted = m.requests.find(request => request.url.endsWith("/result"))?.body;
  assert.ok(m.sent.some(entry => entry.message.type === "CW_FINALIZE" && entry.message.runId === active.runId));
  assert.equal(m.requests.filter(request => request.url.endsWith("/jobs/claim")).length, 1,
    "the finish alarm must not require the periodic claim/poll alarm");
  assert.deepEqual(posted.items.map(row => [row.product_id, row.price_fen, row.cart_position]), [["123", 12300, 4]]);
  assert.equal(posted.status, "partial");
  assert.match(posted.errors[0], /最后一次双帧核验结果/);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  assert.equal(m.chrome.storage.session.data.cw_scan_progress, undefined);
  assert.ok(m.alarmsCleared.includes("cartwatch-finish:" + active.runId));
  assert.deepEqual(m.closed, [active.tabId]);
  assert.equal(m.tabs.has(active.tabId), false);
  assert.deepEqual(m.tabs.get(preexistingTaobaoTab.id), preexistingTaobaoTab);
});

test("scheduled Taobao with no stable checkpoint reports an explicit failure before expiry", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "scheduled"}]}); await boot(m);
  const active = m.chrome.storage.local.data.cw_active_job;
  active.finalizeAt = Date.now() - 1;
  await m.chrome.storage.local.set({cw_active_job: active});
  m.finalizeResponse = {payload: {status: "partial", coverage: "unknown", expected_count: null, items: [], errors: []}};
  m.finalizeDelay = 1300;

  await deadlineAlarm(m, active);
  const posted = m.requests.find(request => request.url.endsWith("/result"))?.body;
  assert.equal(posted.status, "failed");
  assert.deepEqual(posted.items, []);
  assert.match(posted.errors[0], /未取得已核验/);
  assert.ok(Date.parse(active.job.lease_until) > Date.now());
});

test("scheduled fallback keeps verified prices without disabling a working default rule", async () => {
  const m=model({
    jobs:[{...job(),platform:"jd",reason:"scheduled"}],
    preapproved:false,
    seed:{cw_ready_platforms:["jd"]},
  });
  await boot(m);
  const active=m.chrome.storage.local.data.cw_active_job;
  assert.equal(active.defaultRules,true);
  const checkpoint={...payload(),status:"partial",coverage:"unknown",expected_count:217,
    errors:["商品行未通过连续两次稳定核验，价格无效"],unrecognized_rows:true};
  assert.equal((await progress(m,checkpoint,active)).ok,true);
  active.finalizeAt=Date.now()-1;
  await m.chrome.storage.local.set({cw_active_job:active});
  m.finalizeResponse={};

  await deadlineAlarm(m,active);
  const submitted=m.requests.find(request=>request.url.endsWith("/result")).body;
  assert.equal(submitted.items.length,1,"verified prices survive the deadline fallback");
  assert.equal(submitted.status,"partial");
  assert.equal(m.chrome.storage.local.data.cw_last_status.result.accepted,1);
  const gate=(await message(m,{type:"CW_APPROVALS"})).platforms.jd;
  assert.equal(gate.approved,true);
  assert.match(m.chrome.storage.local.data.cw_last_status.message,/采集结果已提交/);
});

test("a full scheduled result cancels its one-shot finish alarm and removes progress state", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "scheduled"}]});
  const preexistingTaobaoTab = {id: 2, url: "https://cart.taobao.com/cart.htm", status: "complete"};
  m.tabs.set(preexistingTaobaoTab.id, preexistingTaobaoTab);
  await boot(m);
  const active = m.chrome.storage.local.data.cw_active_job;
  const checkpoint = {...payload(), items: [{...payload().items[0], url: "https://item.taobao.com/item.htm?id=123"}]};
  assert.equal((await progress(m, checkpoint)).ok, true);
  const complete = {...checkpoint, status: "ok", coverage: "complete", errors: [], expected_count: 1};
  assert.equal((await result(m, {payload: complete}, "https://cart.taobao.com/cart.htm")).ok, true);
  assert.ok(m.alarmsCleared.includes("cartwatch-finish:" + active.runId));
  assert.equal(m.chrome.storage.session.data.cw_scan_progress, undefined);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  assert.equal(m.requests.find(request => request.url.endsWith("/result")).body.coverage, "complete");
  assert.deepEqual(m.closed, [active.tabId]);
  assert.equal(m.tabs.has(active.tabId), false);
  assert.deepEqual(m.tabs.get(preexistingTaobaoTab.id), preexistingTaobaoTab);
});

test("scheduled Taobao retries one transient 503 with the exact outbox before lease expiry", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "scheduled"}], resultStatuses: [503]}); await boot(m);
  const active = m.chrome.storage.local.data.cw_active_job;
  const data = {...payload(), items: [{...payload().items[0], url: "https://item.taobao.com/item.htm?id=123"}]};
  assert.equal((await result(m, {payload: data}, "https://cart.taobao.com/cart.htm")).ok, true);
  const attempts = m.requests.filter(request => request.url.endsWith("/result"));
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0].body, attempts[1].body);
  assert.ok(Date.parse(active.job.lease_until) > Date.now());
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
});

test("dashboard opens with a clean URL and only trusted callers can reuse pairing", async () => {
  const m = model(); await boot(m);
  const calls = [];
  m.chrome.scripting.executeScript = async request => { calls.push(request); return [{result: true}]; };
  const blocked = await message(m, {type: "CW_OPEN_DASHBOARD"}, {id: "cartwatch-test", url: ownUrl});
  assert.equal(blocked.ok, false);
  assert.equal(m.created.length, 0);
  const reply = await message(m, {type: "CW_OPEN_DASHBOARD", baseUrl: "https://example.test"});
  assert.deepEqual(reply, {ok: true});
  assert.equal(m.created[0].url, CFG.baseUrl + "/");
  assert.deepEqual(calls[0].target, {tabId: m.created[0].id});
  assert.deepEqual(calls[0].args, [CFG.baseUrl + "/", TOKEN]);
  assert.equal(m.chrome.tabs.onUpdated.listeners.length, 1);
});

test("dashboard launch reports failure when pairing injection does not succeed", async () => {
  const m = model(); await boot(m);
  m.chrome.scripting.executeScript = async () => [{result: false}];
  const reply = await message(m, {type: "CW_OPEN_DASHBOARD"});
  assert.equal(reply.ok, false);
  assert.equal(m.created[0].url, CFG.baseUrl + "/");
});

test("unpaired extension opens the setup page without injecting credentials", async () => {
  const m = model({seed: {cw_config: {...CFG, token: ""}}}); await boot(m);
  assert.deepEqual(await message(m, {type: "CW_OPEN_DASHBOARD"}), {ok:true});
  assert.equal(m.created[0].url, CFG.baseUrl + "/");
  assert.equal(m.injections.length, 0);
});

test("suspended worker resumes existing tab and same run_id without duplicate claim", async () => {
  const m = model({jobs: [job()]}); await boot(m);
  const first = clone(m.chrome.storage.local.data.cw_active_job);
  // A fresh worker has no JS globals/event registrations, but durable storage and tabs remain.
  for (const e of [m.chrome.runtime.onMessage, m.chrome.runtime.onInstalled, m.chrome.runtime.onStartup, m.chrome.alarms.onAlarm, m.chrome.tabs.onUpdated]) e.listeners.length = 0;
  await boot(m);
  assert.equal(m.created.length, 1);
  assert.equal(m.sent.at(-1).message.runId, first.runId);
  assert.equal(m.requests.filter(x => x.url.endsWith("/jobs/claim")).length, 1);
  assert.equal((await result(m)).ok, true);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  assert.deepEqual(m.closed, [100]); assert.equal(m.tabs.has(1), true);
});

test("network retry preserves exact snapshot/run_id and does not mark success early", async () => {
  const m = model({jobs: [job()], resultFailures: 1}); await boot(m);
  await result(m);
  assert.ok(m.chrome.storage.local.data.cw_active_job.snapshot);
  assert.equal(m.chrome.storage.local.data.cw_last_status.status, "retry_pending");
  assert.deepEqual(m.closed, []);
  await alarm(m);
  const submitted = m.requests.filter(x => x.url.endsWith("/result"));
  assert.equal(submitted.length, 2); assert.deepEqual(submitted[0].body, submitted[1].body);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  assert.deepEqual(m.closed, [100]);
});

test("an accepted cart row carries its allowlisted image URL alongside the valid price", async () => {
  const m = model({jobs: [job()]}); await boot(m);
  const data = payload();
  data.items[0].image_url = "https://img10.360buyimg.com/n7/synthetic.jpg";
  assert.equal((await result(m, {payload: data})).ok, true);
  const posted = m.requests.find(x => x.url.endsWith("/result")).body;
  assert.equal(posted.items.length, 1);
  assert.equal(posted.items[0].image_url, data.items[0].image_url);
  assert.equal(posted.items[0].price_fen, 12300);
});

test("optional image URLs are dropped before valid prices when a snapshot nears 2 MiB", async () => {
  const m = model({jobs: [job()]}); await boot(m);
  const data = payload();
  const imageUrl = "https://img10.360buyimg.com/" + "x".repeat(1850);
  data.items = Array.from({length: 900}, (_, index) => ({...data.items[0],
    product_id: String(index + 1), sku_id: String(index + 1), title: "合成商品".repeat(70), image_url: imageUrl}));
  const withoutImages = {...data, items: data.items.map(({image_url, ...row}) => row)};
  assert.ok(jsonByteLength(withoutImages) < MAX_SNAPSHOT_BYTES, "price rows must fit without optional images");
  assert.ok(jsonByteLength(data) > MAX_SNAPSHOT_BYTES, "fixture must exercise the byte limit");
  assert.equal((await result(m, {payload: data})).ok, true);
  const posted = m.requests.find(x => x.url.endsWith("/result")).body;
  assert.notEqual(posted.status, "failed");
  assert.equal(posted.items.length, 900);
  assert.ok(posted.items.every(row => row.price_fen === 12300));
  assert.ok(posted.items.some(row => row.image_url));
  assert.ok(posted.items.some(row => !row.image_url));
  assert.ok(jsonByteLength(posted) <= MAX_SNAPSHOT_BYTES);
});

test("expired lease exits busy state; arbitrary existing tab is never closed after browser restart", async () => {
  const expired = {...job(), lease_until: new Date(Date.now() - 1000).toISOString()};
  const stale = {job: expired, runId: randomUUID(), sessionId: "old-browser", startedAt: Date.now() - 200000, collectDeadline: Date.now() - 90000, phase: "collecting", tabId: 1};
  const m = model({seed: {cw_active_job: stale}, session: "new-browser"}); await boot(m);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  assert.equal((await message(m, {type: "CW_STATUS"})).busy, null);
  assert.deepEqual(m.closed, []); assert.equal(m.tabs.has(1), true);
});

test("live interrupted job from previous browser session reports failure without closing reused tab id", async () => {
  const stale = {job: job(), runId: randomUUID(), sessionId: "old-browser", configurationKey: await configurationKey(CFG), startedAt: Date.now(), collectDeadline: Date.now() + 90000, phase: "collecting", tabId: 1};
  const m = model({seed: {cw_active_job: stale}, session: "new-browser"}); await boot(m);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  assert.deepEqual(m.closed, []); assert.equal(m.tabs.has(1), true);
  assert.equal(m.requests.find(x => x.url.endsWith("/result")).body.status, "failed");
});

test("login redirect is reported and left for manual handling", async () => {
  const m = model({jobs: [job()]}); await boot(m);
  m.tabs.get(100).url = "https://passport.jd.com/new/login.aspx";
  m.chrome.tabs.onUpdated.emit(100, {status: "complete"}); await settle(m);
  const posted = m.requests.find(x => x.url.endsWith("/result"));
  assert.equal(posted.body.status, "needs_login");
  assert.equal(posted.body.items.length, 0);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  assert.deepEqual(m.closed, []); assert.equal(m.tabs.has(100), true);
});

test("invalid or stale claimed task never creates a tab or leaves permanent busy state", async () => {
  const m = model({jobs: [{id: "../../evil", platform: "jd", lease_until: new Date(Date.now() + 180000).toISOString()}]}); await boot(m);
  assert.equal(m.created.length, 0);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  assert.equal((await message(m, {type: "CW_STATUS"})).busy, null);
});

test("changing pairing/account during a scan is rejected to prevent cross-account ingestion", async () => {
  const m = model({jobs: [job()]}); await boot(m);
  const reply = await message(m, {type: "CW_CONFIG_SAVE", config: {...CFG, accountKey: "different"}});
  assert.equal(reply.ok, false);
  assert.equal(m.chrome.storage.local.data.cw_config.accountKey, "default");
});

test("a saved setting remains reported as saved when the service is offline", async () => {
  const m = model(); m.fetch = async () => { throw new TypeError("Failed to fetch"); };
  await boot(m);
  const changed = {...CFG, accountKey: "personal"};
  const reply = await message(m, {type: "CW_CONFIG_SAVE", config: changed});
  assert.equal(reply.ok, true);
  assert.match(reply.warning, /设置已保存/);
  assert.equal(m.chrome.storage.local.data.cw_config.accountKey, "personal");
});

test("a retained outbox cannot cross service, token, account or region settings", async () => {
  const m = model({jobs: [job()], resultFailures: 1}); await boot(m);
  await result(m);
  const first = clone(m.chrome.storage.local.data.cw_active_job.snapshot);
  const attempts = () => m.requests.filter(x => x.url.endsWith("/result"));
  for (const changed of [{baseUrl: "http://127.0.0.1:9000"}, {token: "b".repeat(43)}, {accountKey: "other"}, {regionKey: "shanghai"}]) {
    m.chrome.storage.local.data.cw_config = {...CFG, ...changed};
    await alarm(m);
    assert.equal(attempts().length, 1);
    assert.deepEqual(m.chrome.storage.local.data.cw_active_job.snapshot, first);
  }
  m.chrome.storage.local.data.cw_config = clone(CFG);
  await alarm(m);
  assert.equal(attempts().length, 2);
  assert.deepEqual(attempts()[1].body, first);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
});

test("an oversized Chinese result becomes one explicit bounded failure, not a stuck outbox", async () => {
  const m = model({jobs: [job()]}); await boot(m);
  const data = payload();
  data.items = Array.from({length: 800}, (_, i) => ({...data.items[0], product_id: String(i + 1), sku_id: String(i + 1), title: "商".repeat(500), spec_text: "色".repeat(500)}));
  assert.ok(JSON.stringify(data).length < 1500000, "would pass the old character-based check");
  assert.ok(jsonByteLength(data) > MAX_SNAPSHOT_BYTES);
  assert.equal((await result(m, {payload: data})).ok, true);
  const posted = m.requests.find(x => x.url.endsWith("/result")).body;
  assert.equal(posted.status, "failed"); assert.deepEqual(posted.items, []);
  assert.match(posted.errors[0], /2 MiB/);
  assert.ok(jsonByteLength(posted) < MAX_SNAPSHOT_BYTES);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
});

test("a content collector rejection ends the task with an explicit failure", async () => {
  const m = model({jobs: [job()]});
  m.chrome.tabs.sendMessage = async () => ({accepted: false, busy: true});
  await boot(m);
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  const posted = m.requests.find(x => x.url.endsWith("/result")).body;
  assert.equal(posted.status, "failed"); assert.match(posted.errors[0], /未接受/);
});


test("Retry-After supports integer seconds, HTTP-date and safe handling of invalid or extreme waits", () => {
  const now=Date.parse("2026-11-14T12:00:00Z");
  assert.equal(retryAfterSeconds("7200",now),7200);
  assert.equal(retryAfterSeconds("Sat, 14 Nov 2026 14:00:00 GMT",now),7200);
  assert.equal(retryAfterSeconds("Sat, 14 Nov 2026 10:00:00 GMT",now),0);
  for(const value of ["-1","1.5","tomorrow","",undefined])assert.equal(retryAfterSeconds(value,now),0);
  assert.equal(retryAfterSeconds("9999999999999999999999999999999999999999999",now),null);
});

test("HTTP 429 of owned main page signals cooldown, cancels collector and stores no raw headers", async () => {
  const m=model({jobs:[job()]});await boot(m);
  m.chrome.webRequest.onHeadersReceived.emit({tabId:100,url:ownUrl,statusCode:429,responseHeaders:[{name:"Retry-After",value:"7200"},{name:"Set-Cookie",value:"secret-cookie"}]});
  await settle(m);await settle(m);
  const signal=m.requests.find(x=>x.url.endsWith("/safety/jd/signal"));
  assert.equal(signal.body.retry_after_seconds,7200);assert.equal(signal.body.status,"rate_limited");
  assert.equal(JSON.stringify(m.chrome.storage.local.data).includes("secret-cookie"),false);
  assert.equal(JSON.stringify(m.requests).includes("secret-cookie"),false);
  assert.equal(m.sent.some(x=>x.message.type==="CW_STOP"),true);
  assert.equal(m.requests.find(x=>x.url.endsWith("/result")).body.status,"rate_limited");
});

test("HTTP 403 is preserved for manual inspection and unrelated tabs are ignored", async () => {
  const m=model({jobs:[job()]});await boot(m);
  m.chrome.webRequest.onHeadersReceived.emit({tabId:1,url:ownUrl,statusCode:403});await settle(m);
  assert.equal(m.requests.some(x=>x.url.endsWith("/signal")),false);
  m.chrome.webRequest.onHeadersReceived.emit({tabId:100,url:ownUrl,statusCode:403});await settle(m);await settle(m);
  assert.equal(m.requests.find(x=>x.url.endsWith("/signal")).body.status,"access_denied");
  assert.equal(m.closed.length,0);assert.equal(m.tabs.has(100),true);
});

test("offline safety signal remains durable after lease expiry and blocks new claims", async () => {
  const m=model({jobs:[job()]});await boot(m);
  const original=m.fetch;let offline=true;
  globalThis.fetch=async(url,options)=>{
    if(url.endsWith("/signal")&&offline)throw new Error("offline");
    if(url.endsWith("/result"))return {ok:false,status:400,json:async()=>({error:"expired lease"})};
    return original(url,options);
  };
  await result(m,{payload:{status:"verification_required",coverage:"unknown",expected_count:null,items:[],errors:[]}});
  assert.equal(m.chrome.storage.local.data.cw_last_status.status,"safety_pending");
  m.chrome.storage.local.data.cw_active_job.job.lease_until=new Date(Date.now()-10000).toISOString();
  await alarm(m);
  assert.ok(m.chrome.storage.local.data.cw_active_job);
  assert.equal(m.requests.filter(x=>x.url.endsWith("/jobs/claim")).length,1);
  offline=false;await alarm(m);
  assert.ok(m.requests.find(x=>x.url.endsWith("/signal")));
  assert.equal(m.chrome.storage.local.data.cw_active_job,undefined);
  assert.equal(m.closed.length,0);
});

test("risk outbox survives worker restart with the same run and cannot silently resume collection", async () => {
  const m=model({jobs:[job()]});await boot(m);
  const original=m.fetch;
  globalThis.fetch=async(url,options)=>url.endsWith("/signal")?Promise.reject(new Error("offline")):original(url,options);
  await result(m,{payload:{status:"needs_login",coverage:"unknown",expected_count:null,items:[],errors:[]}});
  const run=m.chrome.storage.local.data.cw_active_job.runId;
  for(const e of [m.chrome.runtime.onMessage,m.chrome.alarms.onAlarm,m.chrome.tabs.onUpdated])e.listeners.length=0;
  await boot(m);
  assert.equal(m.requests.find(x=>x.url.endsWith("/signal")).body.event_id,run);
  assert.equal(m.created.length,1);
});


test("unpaired extensions cannot claim scheduled work or open a shopping tab", async () => {
  const m=model({jobs:[{...job(),reason:"scheduled"}],preapproved:false,seed:{cw_config:{...CFG,token:""}}});await boot(m);
  assert.equal(m.created.length,0);
  assert.equal(m.requests.some(x=>x.url.endsWith("/claim")),false);
  assert.equal((await message(m,{type:"CW_APPROVALS"})).platforms.jd.approved,false);
  assert.equal((await message(m,{type:"CW_SCAN",platform:"jd"})).ok,false);
  assert.equal((await message(m,{type:"CW_DEFAULT_SCAN",platform:"jd"})).ok,false);
});

test("first pairing waits for platform readiness; manual scan readies only that platform", async () => {
  const m=model({
    jobs:[
      {...job(),platform:"jd",reason:"scheduled"},
      {...job(),id:"taobao-job",platform:"taobao",reason:"scheduled"},
    ],
    preapproved:false,
    seed:{cw_config:{...CFG,token:""}},
  });
  await boot(m);
  assert.equal(m.requests.some(request=>request.url.endsWith("/jobs/claim")),false);
  assert.equal(m.created.length,0);

  assert.equal((await message(m,{type:"CW_CONFIG_SAVE",config:CFG,readyPlatforms:[]})).ok,true);
  const firstClaim=m.requests.filter(request=>request.url.endsWith("/jobs/claim")).at(-1);
  assert.deepEqual(firstClaim.body.platforms,[]);
  assert.equal(m.created.length,0,"pairing without a logged-in platform must not open a cart");
  assert.deepEqual(m.chrome.storage.local.data.cw_ready_platforms,[]);

  assert.equal((await message(m,{type:"CW_SCAN",platform:"jd"})).ok,true);
  assert.deepEqual(m.chrome.storage.local.data.cw_ready_platforms,["jd"]);
  const jdClaim=m.requests.filter(request=>request.url.endsWith("/jobs/claim")).at(-1);
  assert.deepEqual(jdClaim.body.platforms,["jd"]);
  assert.equal(m.chrome.storage.local.data.cw_active_job.job.platform,"jd");
  assert.equal(m.created.length,1);
  assert.equal(m.created[0].active,true);
});

test("confirming login enables the next scheduled claim without requesting a manual scan", async () => {
  const m=model({jobs:[{...job(),reason:"scheduled"}],seed:{cw_ready_platforms:["taobao"]}});
  await boot(m);
  const claims=()=>m.requests.filter(r=>r.url.endsWith("/jobs/claim"));
  assert.deepEqual(claims().at(-1).body.platform_setup,{jd:"login"});
  assert.equal(m.created.length,0);

  assert.equal((await message(m,{type:"CW_CONFIRM_LOGIN",platform:"jd"})).ok,true);
  assert.equal(m.created.length,0);
  await boot(m);
  assert.deepEqual(claims().at(-1).body.platforms,["jd","taobao"]);
  assert.equal(m.chrome.storage.local.data.cw_active_job.job.reason,"scheduled");
  assert.equal(m.requests.some(r=>r.url.endsWith("/scan")),false);
});

test("first pairing with one ready platform claims only it; legacy pairing still readies both", async () => {
  const ready=model({
    jobs:[
      {...job(),platform:"jd",reason:"scheduled"},
      {...job(),id:"taobao-job",platform:"taobao",reason:"scheduled"},
    ],
    preapproved:false,
    seed:{cw_config:{...CFG,token:""}},
  });
  await boot(ready);
  assert.equal((await message(ready,{type:"CW_CONFIG_SAVE",config:CFG,readyPlatforms:["jd"]})).ok,true);
  const jdClaim=ready.requests.filter(request=>request.url.endsWith("/jobs/claim")).at(-1);
  assert.deepEqual(jdClaim.body.platforms,["jd"]);
  assert.equal(ready.chrome.storage.local.data.cw_active_job.job.platform,"jd");
  assert.equal((await message(ready,{type:"CW_APPROVALS"})).platforms.taobao.ready,false);

  const legacy=model({
    jobs:[
      {...job(),platform:"jd",reason:"scheduled"},
      {...job(),id:"taobao-job",platform:"taobao",reason:"scheduled"},
    ],
    preapproved:false,
  });
  await boot(legacy);
  const legacyGates=(await message(legacy,{type:"CW_APPROVALS"})).platforms;
  assert.equal(legacyGates.jd.ready,true);
  assert.equal(legacyGates.taobao.ready,true);
  const legacyClaim=legacy.requests.filter(request=>request.url.endsWith("/jobs/claim")).at(-1);
  assert.deepEqual(legacyClaim.body.platforms,["jd","taobao"]);
  assert.equal(legacy.chrome.storage.local.data.cw_active_job.job.platform,"jd");
});

test("paired built-in rules are directly approved; only an explicit scan or queued schedule opens JD", async () => {
  const idle = model({preapproved: false});
  await boot(idle);
  const gates = (await message(idle, {type: "CW_APPROVALS"})).platforms;
  assert.equal(gates.jd.approved, true);
  assert.equal(gates.jd.mode, "default");
  assert.equal(Object.hasOwn(gates.jd, "canUseDefault"), false);
  assert.equal(idle.created.length, 0, "a paired idle extension does not visit a site");
  assert.equal(idle.requests.some(request => request.url.endsWith("/scan")), false);
  assert.equal((await message(idle, {type: "CW_SCAN", platform: "jd"})).ok, true,
    "the settings and popup action can enqueue one explicitly requested scan");
  assert.equal(idle.requests.filter(request => request.url.endsWith("/scan")).length, 1);
  assert.equal(idle.created.length, 1);
  assert.equal(idle.chrome.storage.local.data.cw_active_job.defaultRules, true);

  const scheduled = model({preapproved: false, jobs: [{...job(), platform: "jd", reason: "scheduled"}]});
  await boot(scheduled);
  const active = scheduled.chrome.storage.local.data.cw_active_job;
  assert.equal(scheduled.created.length, 1, "an already queued schedule uses eligible built-in rules");
  assert.equal(scheduled.created[0].active, true);
  assert.equal(active.defaultRules, true);
  assert.ok(scheduled.requests.some(request => request.url.endsWith("/claim") && request.body.platforms.includes("jd")));
  assert.equal(scheduled.requests.some(request => request.url.endsWith("/scan")), false,
    "the scheduled path does not need a separate enable call");

  const legacy = model({preapproved:false});await boot(legacy);
  assert.equal((await message(legacy,{type:"CW_DEFAULT_SCAN",platform:"jd"})).ok,true,
    "legacy messages remain supported behind the same approval gate");
  assert.equal(legacy.requests.filter(request=>request.url.endsWith("/scan")).length,1);
});

test("custom selectors, revoked rules and a prior safety issue block scheduled and manual scans", async () => {
  const cases = [
    {seed: {cw_config: {...CFG, selectors: {jd: {rows: [".custom-row"]}, taobao: {}}}}},
    {seed: {cw_approvals: {jd: {requiresReview: true}}}},
    {seed: {cw_approvals: {jd: {requiresReview: true}}, cw_last_status: {platform: "jd", status: "verification_required"}}},
  ];
  for (const entry of cases) {
    const m = model({preapproved: false, jobs: [{...job(), platform: "jd", reason: "scheduled"}], ...entry});
    await boot(m);
    const gate = (await message(m, {type: "CW_APPROVALS"})).platforms.jd;
    assert.equal(gate.approved, false);
    assert.equal(Object.hasOwn(gate, "canUseDefault"), false);
    assert.equal((await message(m, {type: "CW_DEFAULT_SCAN", platform: "jd"})).ok, false);
    assert.equal((await message(m, {type: "CW_SCAN", platform: "jd"})).ok, false);
    assert.equal(m.requests.some(request => request.url.endsWith("/scan")), false);
    assert.equal(m.requests.find(request => request.url.endsWith("/claim")).body.platforms.includes("jd"), false);
    assert.equal(m.created.length, 0);
  }
});
test("partially recognized carts keep stable prices and the built-in rule remains enabled", async () => {
  const m=model({preapproved:false});await boot(m);
  assert.equal((await message(m,{type:"CW_DEFAULT_SCAN",platform:"jd"})).ok,true);
  const data={...payload(),status:"partial",coverage:"partial",errors:["一行商品无法识别"],diagnostics:[{code:"invalid_row",frames:[]}]};
  assert.equal((await result(m,{payload:data})).ok,true);
  const posted=m.requests.find(x=>x.url.endsWith("/result")).body;
  assert.equal(posted.status,"partial");
  assert.equal(posted.items.length,1);
  assert.equal(posted.items[0].product_id,"123");
  const gate=(await message(m,{type:"CW_APPROVALS"})).platforms.jd;
  assert.equal(gate.approved,true);
  const latest=(await message(m,{type:"CW_STATUS"})).last;
  assert.equal(latest.platform,"jd");
  assert.equal(latest.status,"partial");
  assert.match(latest.message,/采集结果已提交/);
});
test("first-run pairing uses only the installed extension resource and existing pairing survives reconnect", async () => {
  const m = model({preapproved: false, seed: {cw_config: undefined}});
  const code = "cw_link_9876_" + "b".repeat(43);
  const fetch = m.fetch;
  let exchanges = 0;
  m.fetch = async (url, options) => {
    if (url === "chrome-extension://cartwatch-test/cartwatch-pairing.local.json") return {ok: true, json: async () => ({code})};
    if (url === "http://127.0.0.1:9876/api/v1/pairing/redeem") {
      exchanges++;
      assert.deepEqual(JSON.parse(options.body), {code});
      return {ok: true, json: async () => ({token: TOKEN})};
    }
    return fetch(url, options);
  };
  await boot(m);
  const saved = m.chrome.storage.local.data.cw_config;
  assert.equal(saved.baseUrl, "http://127.0.0.1:9876");
  assert.equal(saved.token, TOKEN);
  assert.deepEqual(m.chrome.storage.local.data.cw_ready_platforms, []);
  assert.equal((await message(m, {type:"CW_RECONNECT"})).ok, true);
  assert.equal(exchanges, 1);
  assert.equal(m.created.length, 0);
});
test("one scan action retries login failure as a read-only check and requires a click to resume", async () => {
  const m = model({preapproved: false});
  const fetch = m.fetch;
  let held = false;
  m.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (url.endsWith("/state")) return {ok: true, json: async () => ({extension_protocol: 3, safety: {jd: {manual_hold: held}}})};
    return response;
  };
  await boot(m);
  const scan = {type: "CW_SMART_SCAN", platform: "jd"};
  assert.equal((await message(m, scan)).mode, "scan");
  assert.equal((await result(m, {payload:{status:"needs_login",coverage:"unknown",expected_count:null,items:[],errors:["请先登录"]}})).ok, true);
  held = true;
  assert.equal((await message(m, {type:"CW_STATUS"})).last.status, "needs_login");
  assert.equal(m.closed.length, 0);
  assert.equal((await message(m, scan)).mode, "check");
  assert.equal(m.sent.at(-1).message.mode, "check");
  assert.equal((await result(m, {payload: {...payload(), errors: []}})).ok, true);
  const gate = (await message(m, {type:"CW_STATUS"})).approvals.jd;
  assert.equal(gate.approved, true);
  assert.equal(gate.preview.needsResume, true);
  assert.equal(m.requests.some(request => request.url.endsWith("/resume")), false);
  const resume = {type:"CW_RESUME_REVIEWED", platform:"jd", runId:gate.preview.runId};
  assert.equal((await message(m, resume)).ok, true);
  assert.equal((await message(m, resume)).ok, false);
  assert.equal(m.requests.filter(request => request.url.endsWith("/resume")).length, 1);
  assert.equal(m.requests.filter(request => request.url.endsWith("/scan")).length, 2);
});
test("risk results after default scanning require review and cannot re-enable default scanning", async () => {
  for(const status of ["needs_login","adapter_unmatched"]){
    const m=model({preapproved:false});await boot(m);
    assert.equal((await message(m,{type:"CW_DEFAULT_SCAN",platform:"jd"})).ok,true,status);
    assert.equal((await result(m,{payload:{status,coverage:"unknown",expected_count:null,items:[],errors:[status]}})).ok,true,status);
    const gate=(await message(m,{type:"CW_APPROVALS"})).platforms.jd;
    assert.equal(gate.approved,false,status);
    assert.equal(Object.hasOwn(gate,"canUseDefault"),false,status);
    const scans=m.requests.filter(x=>x.url.endsWith("/scan")).length;
    assert.equal((await message(m,{type:"CW_DEFAULT_SCAN",platform:"jd"})).ok,false,status);
    assert.equal(m.requests.filter(x=>x.url.endsWith("/scan")).length,scans,status);
  }
});
test("changing account or region invalidates existing approval and cannot silently fall back to default", async () => {
  for(const changed of [{accountKey:"shopping-account"},{regionKey:"jinan"}]){
    const m=model();await boot(m);
    assert.equal((await message(m,{type:"CW_APPROVALS"})).platforms.jd.approved,true);
    const saved={...CFG,...changed};
    assert.equal((await message(m,{type:"CW_CONFIG_SAVE",config:saved})).ok,true);
    const gates=(await message(m,{type:"CW_APPROVALS"})).platforms;
    assert.equal(gates.jd.approved,false);
    assert.equal(gates.taobao.approved,false);
    assert.equal(Object.hasOwn(gates.jd,"canUseDefault"),false);
    assert.equal(Object.hasOwn(gates.taobao,"canUseDefault"),false);
    assert.equal((await message(m,{type:"CW_DEFAULT_SCAN",platform:"jd"})).ok,false);
    assert.equal(m.requests.some(x=>x.url.endsWith("/scan")),false);
  }
});
test("explicit small check is isolated, reviewed then approved before normal collection", async () => {
  const m=model({preapproved:false});await boot(m);
  assert.equal((await message(m,{type:"CW_CHECK",platform:"jd"})).ok,true);
  assert.equal(m.sent.at(-1).message.mode,"check");
  assert.equal(m.chrome.storage.local.data.cw_active_job.job.reason,"check");
  const data={...payload(),errors:[]};await result(m,{payload:data});
  assert.equal(m.chrome.storage.local.data.cw_check_request,undefined);
  const state=(await message(m,{type:"CW_APPROVALS"})).platforms.jd;
  assert.equal(state.approved,false);assert.equal(state.preview.canApprove,true);
  const req={type:"CW_APPROVE",platform:"jd",runId:state.preview.runId,confirmed:true};
  assert.equal((await message(m,{...req,confirmed:false})).ok,false);
  assert.equal((await message(m,{...req,runId:"stale-ui"})).ok,false);
  assert.equal((await message(m,req)).ok,true);
  assert.equal((await message(m,{type:"CW_STATUS"})).approvals.jd.approved,true);
  assert.equal(m.created.length,1,"approval itself never makes a website visit");
  assert.equal(m.created[0].active,true);assert.deepEqual(m.closed,[],"retain check page for human comparison");
});
test("checks with no stable samples cannot be approved", async () => {
  for(const data of [{...payload(),items:[],errors:[]},{...payload(),items:[],errors:["不确定价格；无法核验"]}]){
    const m=model({preapproved:false});await boot(m);await message(m,{type:"CW_CHECK",platform:"jd"});
    await result(m,{payload:data});const state=(await message(m,{type:"CW_APPROVALS"})).platforms.jd;
    assert.equal(state.preview.canApprove,false);assert.equal(state.approved,false);
    assert.deepEqual(state.preview.errors,data.errors.map(error=>error.normalize("NFKC")));
  }
});

test("check queues while a normal scan is active without invalidating it and reports verification", async () => {
  const m = model({jobs:[job()]});
  await boot(m);
  assert.equal((await message(m, {type:"CW_CHECK", platform:"jd"})).ok, true);
  const queued = await message(m, {type:"CW_APPROVALS"});
  assert.equal(queued.pending[0].platform, "jd");
  assert.equal(queued.platforms.jd.approved, true);
  assert.equal(m.created.length, 1);
  await result(m);
  await settle(m);
  assert.equal(m.created.length, 2);
  assert.equal((await message(m, {type:"CW_APPROVALS"})).checking.phase, "collecting");
  const active = m.chrome.storage.local.data.cw_active_job;
  const tab = m.tabs.get(active.tabId);
  tab.url = "https://cfe.m.jd.com/privatedomain/risk_handler/03101900/";
  m.chrome.tabs.onUpdated.emit(tab.id, {status:"complete"});
  await settle(m);
  const state = await message(m, {type:"CW_APPROVALS"});
  assert.deepEqual(state.pending, []);
  assert.equal(state.platforms.jd.preview.status, "verification_required");
  assert.match(state.platforms.jd.preview.errors[0], /人工验证/);
  assert.equal(state.platforms.jd.preview.canApprove, false);
  assert.equal(m.tabs.has(tab.id), true);
});

test("a queued check that expires reports failure to both popup and settings", async () => {
  const m = model({seed:{cw_check_request:{id:"expired-check", platform:"jd",
    key:await acceptanceKey(CFG,"jd"), expires_at:new Date(Date.now()-1000).toISOString()},
    cw_last_status:{status:"check_pending", platform:"jd", message:"检查已受理，等待当前浏览器任务结束"}}});
  await boot(m);
  const {last} = await message(m, {type:"CW_STATUS"});
  const {pending, platforms} = await message(m, {type:"CW_APPROVALS"});
  assert.deepEqual(pending, []);
  assert.equal(last.platform, "jd");
  assert.equal(last.status, "failed");
  assert.equal(last.check, true);
  assert.match(last.message, /等待超过时限/);
  assert.deepEqual(platforms.jd.preview.errors, [last.message]);
  assert.equal(m.created.length, 0);
});

test("Taobao stable sample can be reviewed even when other products were skipped", async () => {
  const url = "https://cart.taobao.com/cart.htm";
  for (const rejected of [0, 1]) {
    const m = model({preapproved: false});
    const fetch = m.fetch;
    m.fetch = async (url, options) => {
      const response = await fetch(url, options);
      if (!url.endsWith("/result")) return response;
      const data = await response.json();
      return {...response, json: async () => ({...data, rejected})};
    };
    await boot(m);
    await message(m, {type: "CW_CHECK", platform: "taobao"});
    const data = payload();
    data.items[0].url = "https://item.taobao.com/item.htm?id=123";
    data.errors = ["未匹配到其他商品的数量字段"];
    assert.equal((await result(m, {payload: data}, url)).ok, true);
    const preview = (await message(m, {type: "CW_APPROVALS"})).platforms.taobao.preview;
    assert.equal(preview.hasSkipped, true);
    assert.equal(preview.canApprove, rejected === 0);
    const approval = await message(m, {type: "CW_APPROVE", platform: "taobao", runId: preview.runId, confirmed: true});
    assert.equal(approval.ok, rejected === 0);
    assert.equal(m.created.length, 1, "review does not start a second website visit");
  }
});

test("Taobao formal scan sends only whitelisted availability evidence", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "manual"}]});
  await boot(m);
  const controls = {checkbox: "disabled", quantity: "readonly", price: "marked_invalid"};
  const row = {position: 2, reason: "已售罄", product_id: "778", sku_id: "", raw_html: "<ignored>",
    controls: {...controls, raw_html: "<ignored>"}};
  const frame = {matched_rows: 2, rows: [row]};
  const data = {...payload(), availability_audit: {first: frame, second: frame}};
  assert.equal((await result(m, {payload: data}, "https://cart.taobao.com/cart.htm")).ok, true);
  const body = m.requests.find(x => x.url.endsWith("/result")).body;
  const expected = {matched_rows: 2, rows: [{position: 2, reason: "已售罄", product_id: "778", sku_id: "", controls}]};
  assert.deepEqual(body.availability_audit, {first: expected, second: expected});
});

test("formal scan displays the coverage confirmed by the service", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "manual"}]});
  const fetch = m.fetch;
  m.fetch = async (url, options) => {
    const response = await fetch(url, options);
    return url.endsWith("/result") ? {...response, json: async () => ({
      status: "partial", coverage: "partial", accepted: 0, errors: ["本机未确认覆盖"],
    })} : response;
  };
  await boot(m);
  const data = {...payload(), status: "ok", coverage: "complete", expected_count: 1, errors: []};
  assert.equal((await result(m, {payload: data}, "https://cart.taobao.com/cart.htm")).ok, true);
  const status = m.chrome.storage.local.data.cw_last_status;
  assert.deepEqual([status.status, status.coverage, status.count, status.errors],
    ["partial", "partial", 0, ["本机未确认覆盖"]]);
});

test("revoked acceptance cancels the active local job and prompts a fresh check", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "manual"}]});
  await boot(m);
  assert.equal(m.created.length, 1);
  m.chrome.storage.local.data.cw_approvals.taobao = {requiresReview: true};
  await alarm(m);
  const body = m.requests.find(x => x.url.endsWith("/result")).body;
  assert.equal(body.local_cancellation, "acceptance_changed");
  assert.deepEqual(body.items, []);
  assert.equal(m.chrome.storage.local.data.cw_last_status.status, "acceptance_required");
  assert.match(m.chrome.storage.local.data.cw_last_status.message, /重新运行采集检查并批准/);
  assert.equal(m.created.length, 1);
});

test("closing the active JD tab cancels immediately and leaves smart scan available", async () => {
  const m = model({jobs: [{...job(), reason: "scheduled"}]});
  const fetch = m.fetch;
  m.fetch = async (...args) => {
    const response = await fetch(...args);
    return args[0].endsWith("/jobs/claim") ? {...response, json: async () => ({
      ...await response.json(), tab_close_cancellation: true,
    })} : response;
  };
  await boot(m);
  m.chrome.tabs.onRemoved.emit(567);
  await settle(m);
  assert.equal(m.requests.filter(x => x.url.endsWith("/result")).length, 0);
  const {tabId}=m.chrome.storage.local.data.cw_active_job;
  m.tabs.delete(tabId);
  m.chrome.tabs.onRemoved.emit(tabId);
  await settle(m);
  const cancelled=m.requests.find(x => x.url.endsWith("/result")).body;
  assert.equal(cancelled.local_cancellation, "tab_closed");
  assert.deepEqual(cancelled.items, []);
  assert.equal(m.chrome.storage.local.data.cw_last_status.status, "tab_closed");
  assert.equal(m.chrome.storage.local.data.cw_active_job, undefined);
  assert.equal((await message(m, {type:"CW_SMART_SCAN",platform:"jd"})).mode,"scan");
  assert.equal(m.created.length,2);
});

test("formal Taobao scans retain 82 unavailable samples alongside up to 32 other samples", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "manual"}]});
  await boot(m);
  const frame = {tag: "div", attrs: {}, children: []};
  const diagnostics = Array.from({length: 122}, (_, i) => ({
    code: i < 40 ? "invalid_row" : "unavailable_layout", frames: [frame, frame],
  }));
  assert.equal((await result(m, {payload: {...payload(), diagnostics}}, "https://cart.taobao.com/cart.htm")).ok, true);
  const records = m.chrome.storage.local.data.cw_evidence;
  assert.equal(records.length, 114);
  assert.equal(records.filter(record => record.code === "unavailable_layout").length, 82);
  assert.ok(!m.requests.find(x => x.url.endsWith("/result")).body.diagnostics);
});
test("Taobao sends only sanitized labels from unconfirmed price samples to the local service", async () => {
  const m = model({jobs: [{...job(), platform: "taobao", reason: "manual"}]});
  await boot(m);
  const labels = (...values) => ({
    tag: "div", attrs: {}, children: values.map(text => ({
      tag: "span", attrs: {class: "trade-price-label"}, children: [{text}],
    })),
  });
  const frame = labels("开门红超值到手价", "距加入降", "领取请联系13800138000");
  const diagnostics = [
    {code: "invalid_row", group: "淘宝价格标签无法确认，已跳过", frames: [frame, frame]},
    {code: "invalid_row", group: "缺少 SKU", frames: [labels("另一档优惠价")]},
  ];
  const data = {...payload(), diagnostics};
  assert.equal((await result(m, {payload: data}, "https://cart.taobao.com/cart.htm")).ok, true);
  const body = m.requests.find(x => x.url.endsWith("/result")).body;
  assert.deepEqual(body.price_label_samples, ["开门红超值到手价"]);
  assert.deepEqual(body.errors, data.errors);
  assert.ok(!Object.hasOwn(body, "diagnostics"));
});
test("preview expires after 30 minutes and cannot approve changed account or selectors", async () => {
  const m=model({preapproved:false});await boot(m);await message(m,{type:"CW_CHECK",platform:"jd"});
  await result(m,{payload:{...payload(),errors:[]}});
  const preview=m.chrome.storage.local.data.cw_previews.jd;
  preview.capturedAt=new Date(Date.now()-31*60000).toISOString();
  assert.equal((await message(m,{type:"CW_APPROVE",platform:"jd",runId:preview.runId,confirmed:true})).ok,false);
  preview.capturedAt=new Date().toISOString();m.chrome.storage.local.data.cw_config={...CFG,accountKey:"new-account"};
  assert.equal((await message(m,{type:"CW_APPROVALS"})).platforms.jd.preview,null);
});
test("changing one platform's selectors invalidates only that acceptance", async () => {
  const m=model();await boot(m);
  await message(m,{type:"CW_CONFIG_SAVE",config:{...CFG,selectors:{jd:{price:[".new-price"]},taobao:{}}}});
  const gates=(await message(m,{type:"CW_APPROVALS"})).platforms;
  assert.equal(gates.jd.approved,false);assert.equal(gates.taobao.approved,true);
  await message(m,{type:"CW_CONFIG_SAVE",config:CFG});
  assert.equal((await message(m,{type:"CW_APPROVALS"})).platforms.jd.approved,false,"restoring settings is not reapproval");
});
test("risk results revoke acceptance while preserving the persistent safety outbox", async () => {
  const m=model({jobs:[job()]});await boot(m);
  await result(m,{payload:{status:"needs_login",coverage:"unknown",items:[],errors:[]}});
  assert.equal((await message(m,{type:"CW_APPROVALS"})).platforms.jd.approved,false);
  assert.ok(m.requests.find(x=>x.url.endsWith("/signal")));
});
test("evidence is bounded, sanitized, local-only and does not enter API snapshots", async () => {
  const m=model({jobs:[job()]});await boot(m);
  const tree={tag:"div",attrs:{onclick:"evil()",cookie:"secret",class:"price"},children:[{text:"￥50.00"},{tag:"script",children:[{text:"evil()"}]}]};
  await result(m,{payload:{...payload(),diagnostics:[{code:"unstable_row",frames:[tree,tree]}]}});
  const bundle=await message(m,{type:"CW_EVIDENCE"});assert.equal(bundle.records.length,1);
  const encoded=JSON.stringify(bundle);assert.equal(encoded.includes(TOKEN),false);assert.equal(encoded.includes("evil"),false);assert.equal(encoded.includes("secret"),false);
  for(const req of m.requests)assert.equal(JSON.stringify(req.body).includes("frames"),false);
  await message(m,{type:"CW_EVIDENCE_CLEAR"});assert.deepEqual((await message(m,{type:"CW_EVIDENCE"})).records,[]);
});
test("old local service cannot run an isolated check", async () => {
  const m=model({preapproved:false});const original=m.fetch;
  m.fetch=(url,options)=>url.endsWith("/state")?Promise.resolve({ok:true,json:async()=>({version:"0.2.0"})}):original(url,options);
  await boot(m);assert.equal((await message(m,{type:"CW_CHECK",platform:"jd"})).ok,false);
  assert.equal(m.created.length,0);assert.equal(m.requests.some(x=>x.url.endsWith("/scan")),false);
});
test("risk revocation cannot reuse a still-fresh check preview", async()=>{
 const m=model({jobs:[job()]});await boot(m);
 m.chrome.storage.local.data.cw_previews={jd:{key:await acceptanceKey(CFG,'jd'),runId:'old-check',capturedAt:new Date().toISOString(),canApprove:true,samples:payload().items,errors:[]}};
 await result(m,{payload:{status:'needs_login',coverage:'unknown',items:[],errors:[]}});
 assert.equal((await message(m,{type:'CW_APPROVALS'})).platforms.jd.preview,null);
 assert.equal((await message(m,{type:'CW_APPROVE',platform:'jd',runId:'old-check',confirmed:true})).ok,false);
});
test("revoked or upgraded success outboxes cannot enter the price API", async()=>{
 const m=model({jobs:[job()],resultFailures:1});await boot(m);await result(m);
 m.chrome.storage.local.data.cw_approvals.jd={requiresReview:true};await alarm(m);
 const latest=m.requests.filter(x=>x.url.endsWith('/result')).at(-1).body;
 assert.equal(latest.status,'failed');assert.deepEqual(latest.items,[]);
});
