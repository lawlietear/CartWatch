import {ALARM_NAME, CART_URLS, DEFAULT_CONFIG, PAIRING_RESOURCE, STORAGE, MAX_SNAPSHOT_BYTES, jsonByteLength, configurationKey, validateConfig, isCartUrl, navigationStatus, makeFailure, leaseValid, safeError, retryAfterSeconds} from "./common.mjs";

import {acceptanceKey, previewEligible, RULESET_VERSION} from "./acceptance.mjs";
import {RULESET_DIGEST} from "./ruleset.mjs";
import "./evidence.js";

const RISK = new Set(["verification_required", "needs_login", "access_denied", "rate_limited", "adapter_unmatched"]);
const PRESERVE_TAB = new Set(["verification_required", "needs_login", "access_denied", "adapter_unmatched"]);
// Leave room in storage.local for the retained samples and pending price snapshot.
const MAX_PENDING_DIAGNOSTICS_BYTES = 13 * 256 * 1024;
const FINISH_ALARM_PREFIX = "cartwatch-finish:";
const PROGRESS_KEY = "cw_scan_progress";
const API_TIMEOUT_MS = 10000;
const TAB_START_TIMEOUT_MS = 5000;
const TAB_FINISH_TIMEOUT_MS = 1000;
let sequence = Promise.resolve();
const serial = task => { const next = sequence.then(task, task); sequence = next.catch(() => {}); return next; };
const read = async key => (await chrome.storage.local.get(key))[key];
const write = (key, value) => chrome.storage.local.set({[key]: value});
const last = value => write(STORAGE.last, {at: new Date().toISOString(), ...value});
async function config() { return validateConfig(await read(STORAGE.config) || DEFAULT_CONFIG); }
async function sessionId() {
  const value = (await chrome.storage.session.get("cw_session_id")).cw_session_id;
  if (value) return value;
  const created = crypto.randomUUID();
  await chrome.storage.session.set({cw_session_id: created});
  return created;
}
async function workerId() {
  let value = await read(STORAGE.worker);
  if (!value) { value = crypto.randomUUID(); await write(STORAGE.worker, value); }
  return value;
}

async function api(cfg, path, {method = "GET", body} = {}) {
  if (!/^\/api\/v1\/[a-z0-9/_-]+$/.test(path)) throw new Error("拒绝无效接口路径");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const response = await fetch(cfg.baseUrl + path, {method,
      headers: {"Authorization": `Bearer ${cfg.token}`, ...(body === undefined ? {} : {"Content-Type": "application/json"})},
      body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
      credentials: "omit", cache: "no-store", redirect: "error"});
    if (!response.ok) {
      let detail; try { detail = await response.json(); } catch { /* No useful structured error. */ }
      const e = new Error(detail?.error ? safeError(detail.error) : `本地服务返回 HTTP ${response.status}`);
      e.httpStatus = response.status; e.safety = detail?.safety; throw e;
    }
    return await response.json();
  } catch (e) {
    if (e.name === "AbortError") throw new Error("本地服务请求超时");
    throw e;
  } finally { clearTimeout(timer); }
}

async function redeemConnection(raw) {
  const code = String(raw.token || "").trim();
  if (!code.startsWith("cw_link_")) return validateConfig(raw);
  const match = /^cw_link_(\d{1,5})_[\w-]{43}$/.exec(code);
  if (!match) throw new Error("临时连接码格式无效，请重新复制");
  const target = validateConfig({...raw, baseUrl: `http://127.0.0.1:${match[1]}`, token: ""});
  const result = await api(target, "/api/v1/pairing/redeem", {method: "POST", body: {code}});
  const cfg = validateConfig({...target, token: result.token});
  if (!cfg.token) throw new Error("本机服务未返回有效连接凭证");
  return cfg;
}

async function saveConnection(cfg, readyPlatforms = []) {
  const old = await config();
  const differentInstance = old.token !== cfg.token || old.baseUrl !== cfg.baseUrl;
  if (!Array.isArray(readyPlatforms) || readyPlatforms.length > 2 || readyPlatforms.some(p => !Object.hasOwn(CART_URLS, p))) {
    throw new Error("请选择已登录的购物车平台");
  }
  const existing = await read(STORAGE.approvals) || {}, previews = await read(STORAGE.previews) || {};
  for (const platform of Object.keys(CART_URLS)) {
    const key = await acceptanceKey(cfg, platform);
    if (existing[platform] && existing[platform].key !== key) existing[platform] = {requiresReview: true, manualReview: true};
    if (previews[platform]?.key !== key) delete previews[platform];
  }
  await chrome.storage.local.set({[STORAGE.config]: cfg, [STORAGE.approvals]: existing, [STORAGE.previews]: previews,
    ...(differentInstance ? {[STORAGE.readyPlatforms]: [...new Set(readyPlatforms)]} : {})});
}

async function reconnect() {
  const saved = await config();
  if (saved.token) {
    try { await api(saved, "/api/v1/config"); return {ok: true, baseUrl: saved.baseUrl}; }
    catch (e) { if (await read(STORAGE.active)) throw e; }
  }
  let code;
  try {
    const response = await fetch(chrome.runtime.getURL(PAIRING_RESOURCE), {cache: "no-store"});
    if (response.ok) ({code} = await response.json());
  } catch { /* The connection file is optional in source-only installs. */ }
  if (typeof code !== "string" || !code.startsWith("cw_link_")) throw new Error("自动连接未找到有效凭证。请启动本机服务，或按扩展里的指引获取临时连接码。");
  const cfg = await redeemConnection({...saved, token: code});
  await saveConnection(cfg);
  return {ok: true, baseUrl: cfg.baseUrl};
}

async function openDashboard() {
  const cfg = await config();
  const url = cfg.baseUrl + "/";
  if (cfg.token) await api(cfg, "/api/v1/config");
  const tab = await chrome.tabs.create({url});
  if (!cfg.token) return;

  await new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      error ? reject(error) : resolve();
    };
    const onUpdated = (id, change) => {
      if (id === tab.id && change.status === "complete") finish();
    };
    const timer = setTimeout(() => finish(new Error("控制台页面加载超时")), 8000);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tab.id).then(current => {
      if (current.status === "complete") finish();
    }, finish);
  });

  const [frame] = await chrome.scripting.executeScript({
    target: {tabId: tab.id},
    args: [url, cfg.token],
    func: async (expectedUrl, token) => {
      if (location.href !== expectedUrl) return false;
      const form = document.getElementById("pair-form");
      const field = document.getElementById("token");
      const workspace = document.getElementById("workspace");
      const error = document.getElementById("pair-error");
      if (!(form instanceof HTMLFormElement) || !(field instanceof HTMLInputElement) || field.form !== form || !workspace) return false;
      if (!workspace.hidden) return true;
      return new Promise(resolve => {
        const finish = connected => { clearTimeout(timer); observer.disconnect(); resolve(connected); };
        const observer = new MutationObserver(() => {
          if (!workspace.hidden) finish(true);
          else if (error && !error.hidden) finish(false);
        });
        const timer = setTimeout(() => finish(false), 12000);
        observer.observe(workspace, {attributes: true, attributeFilter: ["hidden"]});
        if (error) observer.observe(error, {attributes: true, attributeFilter: ["hidden"]});
        field.value = token;
        form.requestSubmit();
        field.value = "";
      });
    }
  });
  if (!frame?.result) throw new Error("无法在本机控制台复用配对");
}

async function approvalState(cfg) {
  const approvals = await read(STORAGE.approvals) || {}, previews = await read(STORAGE.previews) || {};
  const readyPlatforms = await read(STORAGE.readyPlatforms);
  const result = {};
  for (const platform of ["jd", "taobao"]) {
    const key = await acceptanceKey(cfg, platform), preview = previews[platform];
    const entry = approvals[platform], matched = entry?.key === key;
    const builtin = Boolean(cfg.token) && !entry && !preview && !Object.keys(cfg.selectors[platform]).length;
    // Profiles paired before login confirmation was introduced already have working schedules.
    const ready = readyPlatforms === undefined || readyPlatforms.includes(platform);
    result[platform] = {key, approved: matched || builtin, ready,
      mode: matched ? entry.mode || "manual" : builtin ? "default" : null,
      canRecoverDefault: !entry?.manualReview && !Object.keys(cfg.selectors[platform]).length,
      approvedAt: matched ? entry.approvedAt : null,
      preview: preview?.key === key ? {...preview, canApprove: previewEligible(preview, key)} : null};
  }
  return result;
}
async function confirmPlatformLogin(platform) {
  const ready = await read(STORAGE.readyPlatforms);
  if (ready && !ready.includes(platform)) await write(STORAGE.readyPlatforms, [...ready, platform]);
}
async function revoke(platform, manualReview = false) {
  const approvals = await read(STORAGE.approvals) || {};
  const previews = await read(STORAGE.previews) || {};
  approvals[platform] = {requiresReview: true, manualReview: manualReview || Boolean(approvals[platform]?.manualReview)};
  delete previews[platform];
  await chrome.storage.local.set({[STORAGE.approvals]: approvals, [STORAGE.previews]: previews});
}
async function recordEvidence(active, cfg) {
  if (active.evidenceRecorded) return;
  const records = CartWatchEvidence.prune(await read(STORAGE.evidence));
  const codes = new Set(["invalid_row", "row_disappeared", "unstable_row", "changed_during_run", "adapter_unmatched", "unavailable_layout"]);
  for (const [i, sample] of (active.diagnostics || []).entries()) {
    if (!sample || !codes.has(sample.code)) continue;
    const id = `${active.runId}-${i}`;
    if (records.some(x => x.id === id)) continue;
    records.push({id, schema: 1, platform: active.job.platform, createdAt: active.snapshot.captured_at,
      code: sample.code, rulesVersion: active.rulesVersion || RULESET_VERSION, ruleKey: active.acceptanceKey,
      selectors: CartWatchEvidence.sanitizeSelectors(cfg.selectors[active.job.platform]),
      truncated: Boolean(sample.truncated) || JSON.stringify(CartWatchEvidence.sanitizeSelectors(cfg.selectors[active.job.platform])) !== JSON.stringify(cfg.selectors[active.job.platform]),
      frames: (Array.isArray(sample.frames) ? sample.frames : []).slice(0, 2).map(CartWatchEvidence.sanitizeTree)});
  }
  active.evidenceRecorded = true;
  if (active.job.reason === "check") active.hasCheckDiagnostics = Boolean(active.diagnostics?.length);
  delete active.diagnostics;
  await chrome.storage.local.set({[STORAGE.evidence]: CartWatchEvidence.prune(records), [STORAGE.active]: active});
}
async function completeCheck(active, result) {
  const previews = await read(STORAGE.previews) || {};
  const request = (await pendingChecks()).find(check => check.id === active.job.id);
  const hasSkipped = Boolean(active.snapshot.errors.length || active.hasCheckDiagnostics);
  const canReviewStableSubset = result.status === "partial";
  previews[active.job.platform] = {key: active.acceptanceKey, runId: active.runId,
    capturedAt: active.snapshot.captured_at, rulesVersion: RULESET_VERSION,
    status: result.status ?? active.snapshot.status,
    samples: active.snapshot.items.slice(0, 10), errors: [...new Set(result.errors ?? active.snapshot.errors)].slice(0, 20),
    hasSkipped, needsResume: Boolean(request?.needsResume),
    canApprove: result.check === true && result.checked > 0 && result.checked === active.snapshot.items.length
      && result.rejected === 0 && (!hasSkipped || canReviewStableSubset)
      && ["ok", "partial"].includes(result.status)};
  await write(STORAGE.previews, previews);
  const preview = previews[active.job.platform];
  const defaultConfirmed = Boolean(request?.smartDefault && preview.canApprove && !preview.hasSkipped && !preview.errors.length);
  if (defaultConfirmed) {
    const approvals = await read(STORAGE.approvals) || {};
    approvals[active.job.platform] = {key: active.acceptanceKey, mode: "default", approvedAt: preview.capturedAt};
    await write(STORAGE.approvals, approvals);
    await confirmPlatformLogin(active.job.platform);
  }
  await forgetCheck(active.job.id);
  return defaultConfirmed;
}

function requireVerificationHandled(platform, safety) {
  if (platform === "jd" && safety?.manual_hold && safety.reason?.includes("人工验证")) {
    throw new Error("京东仍在等待人工验证，请处理验证后在工作台恢复京东。");
  }
}

async function queueCheck(cfg, platform, gate, smart = false) {
  const checks = await pendingChecks();
  const health = await api(cfg, "/api/v1/state");
  if (health.extension_protocol !== 3) throw new Error("请更新本机服务，再运行采集检查");
  if (smart) requireVerificationHandled(platform, health.safety?.[platform]);
  const queued = await api(cfg, "/api/v1/scan", {method: "POST", body: {platform, mode: "check"}});
  if (queued.job?.reason !== "check") throw new Error("本地服务未创建采集检查任务，请确认已升级");
  await saveChecks([...checks.filter(check => check.platform !== platform),
    {id: queued.job.id, platform, key: gate.key, expires_at: queued.job.expires_at,
      smartDefault: smart && gate.canRecoverDefault, needsResume: Boolean(health.safety?.[platform]?.manual_hold)}]);
  if (!await read(STORAGE.active)) await tick();
  return {ok: true, mode: "check"};
}

async function pendingChecks() {
  const saved = await read(STORAGE.checkRequest);
  return Array.isArray(saved) ? saved : saved ? [saved] : [];
}
async function saveChecks(checks) {
  if (checks.length) await write(STORAGE.checkRequest, checks);
  else await chrome.storage.local.remove(STORAGE.checkRequest);
}
async function forgetCheck(id) {
  await saveChecks((await pendingChecks()).filter(check => check.id !== id));
}
async function failedCheck({platform, key, id}, message) {
  const previews = await read(STORAGE.previews) || {};
  previews[platform] = {key, capturedAt: new Date().toISOString(), samples: [], errors: [message], status: "failed", canApprove: false};
  await write(STORAGE.previews, previews);
  await forgetCheck(id);
}

async function closeOwned(active) {
  if (!active?.tabId || active.sessionId !== await sessionId()) return;
  try {
    const tab = await chrome.tabs.get(active.tabId);
    // Never close a login/challenge tab or a tab the user navigated elsewhere.
    if (isCartUrl(tab.url, active.job.platform)) await chrome.tabs.remove(active.tabId);
  } catch { /* Already closed by the user. */ }
}

async function clearActive(active, requiresReview = false) {
  if (active.finalizeAt) {
    await chrome.alarms.clear(FINISH_ALARM_PREFIX + active.runId);
    await chrome.storage.session.remove(PROGRESS_KEY);
  }
  if (requiresReview) {
    const approvals = await read(STORAGE.approvals) || {};
    approvals[active.job.platform] = {requiresReview: true};
    await chrome.storage.local.set({[STORAGE.active]: null, [STORAGE.approvals]: approvals});
  } else {
    await chrome.storage.local.remove(STORAGE.active);
  }
  if ((await pendingChecks()).length) guardedTick();
}

async function ensureFinishAlarm(active) {
  if (!active.finalizeAt) return;
  const name = FINISH_ALARM_PREFIX + active.runId;
  if (!await chrome.alarms.get(name)) await chrome.alarms.create(name, {when: active.finalizeAt});
}

async function postResult(active, cfg) {
  const path = `/api/v1/jobs/${encodeURIComponent(active.job.id)}/result`;
  const request = {method: "POST", body: active.snapshot};
  try {
    return await api(cfg, path, request);
  } catch (e) {
    if (!active.finalizeAt || (e.httpStatus && e.httpStatus < 500) ||
        !leaseValid(active.job, Date.now() + API_TIMEOUT_MS + 1000)) throw e;
    return api(cfg, path, request);
  }
}

async function upload(active, cfg) {
  if (!await configurationMatches(active, cfg)) return;
  const safetyStatus = active.stopReason || active.snapshot.status;
  if (["ok", "partial"].includes(active.snapshot.status)) {
    const gate = (await approvalState(cfg))[active.job.platform];
    if (active.acceptanceKey !== gate.key || (active.job.reason !== "check" && !gate.approved)) {
      active.snapshot = acceptanceCancellation(active, cfg);
      await write(STORAGE.active, active);
    }
  }
  // Persist the safety signal even after the price-result lease expires. An
  // offline local service must not make a captcha/429 disappear on restart.
  if (RISK.has(safetyStatus) && !active.safetyRecorded &&
      (active.job.reason !== "check" || safetyStatus !== "adapter_unmatched")) {
    try {
      await api(cfg, `/api/v1/safety/${active.job.platform}/signal`, {method: "POST", body: {
        job_id: active.job.id, event_id: active.runId, status: safetyStatus,
        retry_after_seconds: active.retryAfterSeconds || 0}});
      active.safetyRecorded = true;
      await write(STORAGE.active, active);
    } catch (e) {
      await last({status: "safety_pending", platform: active.job.platform,
        message: "安全信号尚未写入本机，停止领取新任务；保留结果等待服务恢复", error: safeError(e)});
      return;
    }
  }
  await recordEvidence(active, cfg);
  try {
    const result = await postResult(active, cfg);
    const cancellation = active.snapshot.local_cancellation;
    const tabClosed = cancellation === "tab_closed";
    const requiresReview = active.defaultRules && !cancellation && !result.accepted &&
      (active.unrecognizedRows || result.rejected > 0 || (result.status ?? active.snapshot.status) === "partial");
    const isCheck = active.job.reason === "check";
    let defaultConfirmed = false;
    if (isCheck) {
      if (tabClosed) {
        await failedCheck({...active.job, key: active.acceptanceKey}, active.snapshot.errors[0]);
      } else if (cancellation) {
        await forgetCheck(active.job.id);
      } else {
        defaultConfirmed = await completeCheck(active, result);
      }
    }
    await last({status: tabClosed ? "tab_closed" : cancellation ? "acceptance_required"
      : isCheck && result.checked > 0 ? "check_complete" : result.status ?? active.snapshot.status,
      platform: active.job.platform, coverage: result.coverage ?? active.snapshot.coverage,
      count: active.job.reason === "check" ? active.snapshot.items.length : result.accepted ?? active.snapshot.items.length,
      errors: result.errors ?? active.snapshot.errors, result, check: isCheck,
      ...(active.stopReason ? {stopReason: active.stopReason} : {}),
      message: cancellation ? active.snapshot.errors[0]
        : isCheck ? result.checked > 0 ? defaultConfirmed ? "页面读取正常。检查样本未写入价格历史。"
          : "已读取检查样本。请核对商品、规格和单价。"
          : (result.errors ?? active.snapshot.errors)[0] || "采集检查未获得可核验的商品样本"
        : active.stopReason ? "京东要求人工验证，平台已暂停。请处理验证后在工作台恢复京东。" :
        requiresReview ? "未读到可核验的商品。请检查购物车页面，再点同一个扫描按钮重试。" : "本轮采集结果已提交"});
    if (!isCheck && !requiresReview && !PRESERVE_TAB.has(safetyStatus)) await closeOwned(active);
    await clearActive(active, requiresReview);
  } catch (e) {
    // The persisted snapshot is an outbox. Retry the exact run_id after worker suspension/network failure.
    if ([400, 404, 409, 410, 422].includes(e.httpStatus) || !leaseValid(active.job)) {
      await last({status: "failed", platform: active.job.platform, message: "结果未被接受；本轮已结束，下轮会重新采集", error: safeError(e)});
      if (active.job.reason === "check") await failedCheck({...active.job, key: active.acceptanceKey}, "采集检查结果未被接受：" + safeError(e));
      if (active.job.reason !== "check" && !PRESERVE_TAB.has(safetyStatus)) await closeOwned(active);
      await clearActive(active);
    } else {
      await last({status: "retry_pending", platform: active.job.platform, message: "提交暂未成功，保留本轮结果等待重试", error: safeError(e)});
    }
  }
}

async function configurationMatches(active, cfg) {
  if (active.configurationKey === await configurationKey(cfg)) return true;
  // Do not send an old account's outbox to a changed service/token/context.
  // Keep it available during its lease so restoring the original settings can
  // resume it. Legacy jobs from 0.1.0 have no proven binding and also stop here.
  await last({status: "configuration_error", platform: active.job.platform,
    message: "本轮采集配置已变化或来自旧版，已暂停提交；恢复原配置可重试，租约结束后重新扫描"});
  if (!leaseValid(active.job)) {
    await closeOwned(active);
    await clearActive(active);
  }
  return false;
}

function acceptanceCancellation(active, cfg) {
  return {...makeFailure(active, cfg, "failed", "本轮因规则或验收状态变化取消，请重新运行采集检查并批准"),
    local_cancellation: "acceptance_changed"};
}

async function failActive(active, cfg, status, message) {
  if (active.tabId) {
    try {
      const stop = chrome.tabs.sendMessage(active.tabId, {type: "CW_STOP", runId: active.runId});
      await (active.finalizeAt ? withinTabTime(stop, TAB_FINISH_TIMEOUT_MS) : stop);
    } catch { /* Not injected yet. */ }
  }
  if (active.job.platform === "jd" && status === "verification_required" && active.job.reason !== "check") {
    return saveResult(active, cfg, makeFailure(active, cfg, status, message));
  }
  if (RISK.has(status)) await revoke(active.job.platform);
  const tabClosed = status === "tab_closed";
  active.snapshot = status === "acceptance_changed" ? acceptanceCancellation(active, cfg)
    : makeFailure(active, cfg, tabClosed ? "failed" : status, message);
  if (tabClosed && active.tabCloseCancellation) active.snapshot.local_cancellation = "tab_closed";
  active.phase = "upload";
  await write(STORAGE.active, active);
  await upload(active, cfg);
}

async function withinTabTime(operation, timeoutMs) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    return await Promise.race([operation, timeout]);
  }
  finally { clearTimeout(timer); }
}

async function finishScheduledScan(active, cfg) {
  const tab = active.tabId ? await chrome.tabs.get(active.tabId).catch(() => null) : null;
  if (!tab && active.tabId && active.tabCloseCancellation) return cancelClosedTab(active, cfg);
  if (tab?.url && !isCartUrl(tab.url, active.job.platform)) {
    const status = navigationStatus(tab.url, active.job.platform);
    return saveResult(active, cfg, makeFailure(active, cfg, status, "收尾时采集标签已离开购物车"));
  }
  const reply = tab && await withinTabTime(chrome.tabs.sendMessage(active.tabId, {
    type: "CW_FINALIZE", runId: active.runId,
  }), TAB_FINISH_TIMEOUT_MS).catch(() => null);
  if (validPayload(reply?.payload)) return savePageResult(active, cfg, reply.payload, reply.pageEpoch, tab.url);
  const progress = (await chrome.storage.session.get(PROGRESS_KEY))[PROGRESS_KEY];
  if (progress?.runId === active.runId && (progress.payload.items.length || progress.payload.unrecognized_rows === true)) {
    const note = progress.payload.items.length ? "购物车标签未及时响应，使用本轮最后一次双帧核验结果"
      : "购物车标签未及时响应，保留本轮识别异常记录";
    const payload = {...progress.payload, errors: [
      note, ...progress.payload.errors,
    ].slice(0, 100)};
    return saveResult(active, cfg, payload, progress.capturedAt, progress.sourceUrl);
  }
  return saveResult(active, cfg, makeFailure(active, cfg, "failed", "采集提前结束，本轮未取得已核验的价格"));
}

function cancelClosedTab(active, cfg) {
  return failActive(active, cfg, "tab_closed", active.tabCloseCancellation
    ? "采集标签已关闭，本轮取消。可再次点击扫描。"
    : "采集标签已关闭");
}

async function resume(active, cfg) {
  if (!await configurationMatches(active, cfg)) return;
  if (active.snapshot) { await upload(active, cfg); return; }
  // Old/changed rules cannot submit a queued success or start another navigation.
  const gate = (await approvalState(cfg))[active.job.platform];
  if (active.acceptanceKey !== gate.key || (active.job.reason !== "check" && !gate.approved)) {
    await failActive(active, cfg, "acceptance_changed"); return;
  }
  if (!leaseValid(active.job)) {
    await last({status: "failed", platform: active.job.platform, message: "本轮任务租约已过期；不会重放旧任务"});
    if (active.job.reason === "check") await failedCheck({...active.job, key: active.acceptanceKey}, "采集检查已超时，请重新试读");
    await closeOwned(active); await clearActive(active); return;
  }
  if (active.sessionId !== await sessionId()) {
    await failActive(active, cfg, "failed", "浏览器重启中断本轮采集，保留原页面，不复用旧标签编号"); return;
  }
  if (active.finalizeAt && Date.now() >= active.finalizeAt) {
    await finishScheduledScan(active, cfg); return;
  }
  await ensureFinishAlarm(active);
  if (Date.now() > active.collectDeadline) {
    if (active.finalizeAt) return; // The independent alarm allows late content wake-up before fallback.
    await failActive(active, cfg, "failed", "本轮采集超过时间上限；请检查页面加载和选择器"); return;
  }
  if (!active.tabId) {
    // Keep manual verification visible while the page loads later batches.
    let tab;
    try { tab = await chrome.tabs.create({url: CART_URLS[active.job.platform], active: true}); }
    catch (e) {
      if (active.job.reason !== "check") throw e;
      await failActive(active, cfg, "failed", "无法打开购物车标签：" + safeError(e)); return;
    }
    active.tabId = tab.id; active.phase = "navigating";
    await write(STORAGE.active, active);
  }
  let tab;
  try { tab = await chrome.tabs.get(active.tabId); }
  catch { await cancelClosedTab(active, cfg); return; }
  if (tab.status === "loading" || !tab.url || tab.url === "about:blank") return;
  if (!isCartUrl(tab.url, active.job.platform)) {
    const status = navigationStatus(tab.url, active.job.platform);
    await failActive(active, cfg, status, status === "needs_login" ? "请在保留的采集标签中完成登录，再到控制台人工恢复此平台"
      : status === "verification_required" ? "页面要求人工验证；请处理后到控制台人工恢复此平台" : "页面跳转到非购物车地址，采集已停止");
    return;
  }
  // Injection is idempotent. Both files guard repeated injection after worker restarts.
  const injection = chrome.scripting.executeScript({target: {tabId: active.tabId}, files: ["extractor.js", "stability.js", "evidence.js", "content.js"]});
  if (active.finalizeAt) {
    if (await withinTabTime(injection, TAB_START_TIMEOUT_MS) === null) return;
  } else {
    try { await injection; }
    catch (e) {
      if (active.job.reason !== "check") throw e;
      await failActive(active, cfg, "failed", "无法读取购物车页面：" + safeError(e)); return;
    }
  }
  active.phase = "collecting";
  await write(STORAGE.active, active);
  const start = chrome.tabs.sendMessage(active.tabId, {type: "CW_COLLECT", jobId: active.job.id, runId: active.runId,
    platform: active.job.platform, deadline: active.collectDeadline, selectors: cfg.selectors[active.job.platform],
    earlyFinish: Boolean(active.finalizeAt),
    jobDiagnostics: Boolean(active.jobDiagnostics),
    regionKey: cfg.regionKey, mode: active.job.reason === "check" ? "check" : "scan"});
  let accepted;
  try { accepted = await (active.finalizeAt ? withinTabTime(start, TAB_START_TIMEOUT_MS) : start); }
  catch (e) {
    if (active.job.reason !== "check") throw e;
    await failActive(active, cfg, "failed", "无法启动购物车试读：" + safeError(e)); return;
  }
  if (active.finalizeAt && accepted === null) return;
  if (!accepted?.accepted) await failActive(active, cfg, "failed", "页面采集器未接受本轮任务，请重新扫描");
}

async function tick() {
  let cfg;
  try { cfg = await config(); } catch(e) { await last({status: "configuration_error", message: safeError(e)}); return; }
  if (!cfg.token) return;
  await write(STORAGE.evidence, CartWatchEvidence.prune(await read(STORAGE.evidence)));
  let active = await read(STORAGE.active);
  if (active) { await resume(active, cfg); return; }
  const gates = await approvalState(cfg);
  const checks = await pendingChecks();
  for (const pending of checks) {
    if (pending.key !== gates[pending.platform]?.key) await forgetCheck(pending.id);
    else if (Date.parse(pending.expires_at) <= Date.now()) {
      const message = "采集检查等待超过时限，请重新试读";
      await failedCheck(pending, message);
      await last({status: "failed", platform: pending.platform, check: true, message});
    }
  }
  const [check] = await pendingChecks();
  const platforms = Object.keys(gates).filter(p => gates[p].approved && gates[p].ready);
  const platformSetup = Object.fromEntries(Object.entries(gates).filter(([p]) => !platforms.includes(p))
    .map(([p, gate]) => [p, gate.approved ? "login" : gate.preview?.canApprove ? "review" : "check"]));
  const reply = await api(cfg, "/api/v1/jobs/claim", {method: "POST", body: {worker_id: await workerId(), protocol: 3,
    platforms, platform_setup: platformSetup, extension_id: chrome.runtime.id,
    ruleset_digest: RULESET_DIGEST, ...(check ? {check_job_id: check.id} : {})}});
  if (reply.protocol !== 3) throw new Error("请先将本地服务更新到0.3.0；旧服务不支持隔离检查");
  if (!reply.job) {
    if (check) await last({status: "check_pending", platform: check.platform, message: "检查已受理，等待当前浏览器任务结束"});
    else if (!platforms.length && !(await read(STORAGE.last))?.platform) {
      if (Object.values(gates).some(gate => gate.approved && !gate.ready)) {
        await last({status: "awaiting_login_confirmation", message: "确认购物车能打开后，在插件设置中确认登录，即可按已有计划采集。"});
      } else await last({status: "acceptance_required", message: "打开插件设置，按提示核对采集检查样本。"});
    }
    return;
  }
  const job = reply.job;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(job.id || "") || !CART_URLS[job.platform] || !leaseValid(job)) throw new Error("本地服务返回无效或过期任务");
  if (job.reason === "check" ? job.id !== check?.id : !platforms.includes(job.platform)) throw new Error("任务未通过采集验收门槛");
  if (job.reason === "check") await revoke(job.platform);
  const leaseEnd = Date.parse(job.lease_until);
  const checkpointScan = job.reason === "scheduled" || (job.platform === "jd" && job.reason === "manual");
  active = {job, acceptanceKey: gates[job.platform].key, rulesVersion: RULESET_VERSION, runId: crypto.randomUUID(), sessionId: await sessionId(), configurationKey: await configurationKey(cfg), startedAt: Date.now(),
    defaultRules: job.reason !== "check" && gates[job.platform].mode === "default",
    jobDiagnostics: reply.job_diagnostics === true && job.reason !== "check",
    tabCloseCancellation: reply.tab_close_cancellation === true,
    collectDeadline: checkpointScan ? leaseEnd - 20000 :
      Math.min(Date.now() + (job.reason !== "check" ? 165000 : 110000), leaseEnd - 12000),
    ...(checkpointScan ? {finalizeAt: leaseEnd - 15000} : {}), phase: "opening", tabId: null};
  await write(STORAGE.active, active);
  await last({status: "collecting", platform: job.platform, message: "正在读取自己的购物车页面"});
  await resume(active, cfg);
}

function trustedExtension(sender) {
  return sender.id === chrome.runtime.id && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));
}

async function readActiveCollector(message, sender) {
  const active = await read(STORAGE.active);
  if (!active || sender.id !== chrome.runtime.id || sender.tab?.id !== active.tabId || sender.frameId !== 0
    || !isCartUrl(sender.url, active.job.platform) || !isCartUrl(sender.tab?.url, active.job.platform)
    || message.jobId !== active.job.id || message.runId !== active.runId) throw new Error("拒绝非当前采集标签的结果");
  return active;
}

function validPayload(payload) {
  return payload && ["ok", "partial", "needs_login", "verification_required", "adapter_unmatched", "failed", "rate_limited", "access_denied"].includes(payload.status)
    && ["complete", "partial", "unknown"].includes(payload.coverage) && Array.isArray(payload.items) && payload.items.length <= 1000
    && Array.isArray(payload.errors) && payload.errors.length <= 100
    && (!Object.hasOwn(payload, "unrecognized_rows") || typeof payload.unrecognized_rows === "boolean")
    && payload.items.every(row => row && typeof row === "object" && !Array.isArray(row));
}

async function handleProgress(message, sender) {
  const active = await readActiveCollector(message, sender);
  const payload = message.payload;
  if (!active.finalizeAt || active.snapshot || !leaseValid(active.job) ||
      !validPayload(payload) || payload.coverage !== "unknown" ||
      payload.status !== (payload.items.length ? "partial" : "failed") || jsonByteLength(payload) > MAX_SNAPSHOT_BYTES) {
    return {ok: false};
  }
  const source = new URL(sender.url);
  await chrome.storage.session.set({[PROGRESS_KEY]: {runId: active.runId, pageEpoch: message.pageEpoch, payload, sourceUrl: source.origin + source.pathname, capturedAt: new Date().toISOString()}});
  return {ok: true};
}

async function handleDiagnostics(message, sender) {
  const active = await readActiveCollector(message, sender);
  if (!active.jobDiagnostics) return;
  const cfg = await config();
  if (active.configurationKey !== await configurationKey(cfg)) return;
  await api(cfg, `/api/v1/jobs/${encodeURIComponent(active.job.id)}/diagnostics`, {
    method: "POST", body: {worker_id: await workerId(), sample: message.sample},
  });
}

async function handleResult(message, sender) {
  const active = await readActiveCollector(message, sender);
  if (active.snapshot) { await upload(active, await config()); return {ok: true}; }
  const cfg = await config();
  if (!await configurationMatches(active, cfg)) return {ok: false, error: "采集配置发生变化，本轮结果未提交"};
  return savePageResult(active, cfg, message.payload, message.pageEpoch, active.job.platform === "jd" ? sender.url : undefined);
}

async function savePageResult(active, cfg, payload, pageEpoch, sourceUrl) {
  const missingRows = payload?.noRowsObserved === true && ["adapter_unmatched", "failed"].includes(payload.status);
  const coupon = payload?.interruption === "coupon_dialog" && payload.status === "failed";
  if (active.finalizeAt && active.job.platform === "jd" && Number.isFinite(pageEpoch)
      && (missingRows || coupon) && validPayload(payload) && !payload.items.length && !payload.unrecognized_rows) {
    const saved = (await chrome.storage.session.get(PROGRESS_KEY))[PROGRESS_KEY];
    if (saved?.runId === active.runId && Number.isFinite(saved.pageEpoch) && saved.pageEpoch < pageEpoch && saved.payload.items.length) {
      const reason = coupon ? "购物车重新加载后出现优惠券弹窗" : "购物车重新加载后未读到商品行";
      return saveResult(active, cfg, {...saved.payload, errors: [reason + "，保留刷新前双帧核验的部分价格", ...saved.payload.errors].slice(0, 100)},
        saved.capturedAt, saved.sourceUrl);
    }
  }
  return saveResult(active, cfg, payload, undefined, sourceUrl);
}

async function saveResult(active, cfg, payload, capturedAt, sourceUrl) {
  if (!validPayload(payload)) throw new Error("采集结果格式不正确");
  if (active.job.platform === "jd" && active.job.reason !== "check" && payload.status === "verification_required") {
    // Keep the site hold independent of the price snapshot sent after its acknowledgement.
    active.stopReason = "verification_required";
    const saved = (await chrome.storage.session.get(PROGRESS_KEY))[PROGRESS_KEY];
    if (saved?.runId === active.runId && saved.payload.status === "partial" && saved.payload.items.length) {
      payload = {...saved.payload, coverage: "partial",
        errors: ["京东要求人工验证，采集已暂停，仅保存验证前双帧核验的价格", ...saved.payload.errors].slice(0,100)};
      capturedAt = saved.capturedAt;
      sourceUrl = saved.sourceUrl;
    } else {
      payload = {status: active.stopReason, coverage: "unknown", expected_count: null, items: [], errors: payload.errors};
    }
  }
  // Whitelist fields. No cookies, raw HTML, or arbitrary content-script fields cross the local API.
  const fields = ["product_id", "sku_id", "spec_text", "title", "shop", "url", "quantity", "price_fen", "price_kind", "price_text", "promotion_text", "region_key", "confidence"];
  const items = payload.items.map(row => ({
    ...Object.fromEntries(fields.map(key => [key, row[key]])),
    ...(row.variant_unlisted === true ? {variant_unlisted: true} : {}),
    ...(active.job.reason !== "check"
      && Number.isInteger(row.cart_position) ? {cart_position: row.cart_position} : {}),
  }));
  active.snapshot = {...makeFailure(active, cfg, payload.status, ""), coverage: payload.coverage,
    ...(capturedAt ? {captured_at: capturedAt} : {}),
    ...(sourceUrl ? {source_url: new URL(sourceUrl).origin + new URL(sourceUrl).pathname.replace(/\/$/, "")} : {}),
    expected_count: Number.isInteger(payload.expected_count) && payload.expected_count >= 0 ? payload.expected_count : null,
    errors: payload.errors.map(x => String(x).slice(0, 300)), items};
  const audit = payload.availability_audit;
  if (active.job.reason !== "check" && audit
      && [audit.first, audit.second].every(frame => Number.isInteger(frame?.matched_rows)
        && Array.isArray(frame.rows) && frame.rows.length <= 1000
        && frame.rows.every(row => Number.isInteger(row?.position) && typeof row.reason === "string"
          && typeof row.product_id === "string" && typeof row.sku_id === "string"))) {
    active.snapshot.availability_audit = Object.fromEntries(["first", "second"].map(key => [key, {
      matched_rows: audit[key].matched_rows,
      rows: audit[key].rows.map(({position, reason, product_id, sku_id, controls}) => ({
        position, reason, product_id, sku_id,
        ...(controls && ["enabled", "disabled", "missing"].includes(controls.checkbox)
          && ["editable", "readonly", "disabled", "missing"].includes(controls.quantity)
          && ["marked_invalid", "visible", "missing"].includes(controls.price)
          ? {controls: {checkbox: controls.checkbox, quantity: controls.quantity, price: controls.price}} : {}),
      })),
    }]));
  }
  const isCheck = active.job.reason === "check";
  const taobaoScan = active.job.platform === "taobao" && !isCheck;
  const diagnosticLimit = CartWatchEvidence.LIMITS[isCheck ? "check" : "scan"];
  const sourceDiagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics.filter(Boolean) : [];
  active.unrecognizedRows = active.defaultRules &&
    (payload.unrecognized_rows === true || sourceDiagnostics.some(sample => sample.code === "invalid_row"));
  const diagnostics = taobaoScan
    ? CartWatchEvidence.selectSamples(sourceDiagnostics, diagnosticLimit, true)
    : sourceDiagnostics.slice(0, diagnosticLimit);
  const labels = new Set();
  const collectPriceLabels = taobaoScan && ["ok", "partial"].includes(payload.status);
  active.diagnostics = [];
  let availableBytes = MAX_PENDING_DIAGNOSTICS_BYTES - 2;
  for (const sample of diagnostics) {
    const record = {code: sample.code, truncated: Boolean(sample.truncated),
      frames: (Array.isArray(sample.frames) ? sample.frames : []).slice(0, 2).map(CartWatchEvidence.sanitizeTree)};
    const size = jsonByteLength(record) + 1;
    if (size > availableBytes) continue;
    availableBytes -= size;
    active.diagnostics.push(record);
    if (collectPriceLabels && sample.code === "invalid_row" && sample.group === "淘宝价格标签无法确认，已跳过") {
      for (const frame of record.frames) {
        for (const label of CartWatchEvidence.priceLabels(frame)) labels.add(label);
      }
    }
  }
  if (labels.size) active.snapshot.price_label_samples = [...labels].slice(0, 16);
  // Keep the full price snapshot when optional thumbnails would exceed the limit.
  if (!isCheck) {
    let room = MAX_SNAPSHOT_BYTES - jsonByteLength(active.snapshot);
    for (const [index, row] of payload.items.entries()) {
      const url = row.image_url;
      if (typeof url !== "string" || url.length > 2048 || !url.startsWith("https://")) continue;
      const extra = jsonByteLength({image_url: url}) - 1;
      if (extra <= room) {
        items[index].image_url = url;
        room -= extra;
      }
    }
  }
  if (jsonByteLength(active.snapshot) > MAX_SNAPSHOT_BYTES) {
    // Send a bounded explicit failure instead of getting an HTTP 400 after a
    // multibyte (Chinese) payload exceeded the server's byte-based limit.
    active.snapshot = makeFailure(active, cfg, "failed", "本轮结果超过2 MiB，未写入价格；请减少单轮采集范围或缩小字段选择器");
  }
  if (RISK.has(payload.status) && !active.stopReason) await revoke(active.job.platform);
  active.phase = "upload";
  await write(STORAGE.active, active);
  await upload(active, cfg);
  return {ok: true};
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || typeof message.type !== "string") return false;
  if (message.type === "CW_DIAGNOSTICS") {
    // Diagnostics must not delay or compete in the result submission queue.
    handleDiagnostics(message, sender).then(() => respond({ok: true}), () => respond({ok: false}));
    return true;
  }
  if (message.type === "CW_RESULT" || message.type === "CW_PROGRESS") {
    const handler = message.type === "CW_RESULT" ? handleResult : handleProgress;
    serial(() => handler(message, sender)).then(respond, e => respond({ok: false, error: safeError(e)}));
    return true;
  }
  if (!trustedExtension(sender)) { respond({ok: false, error: "请求来源不允许"}); return false; }
  if (message.type === "CW_OPEN_DASHBOARD") {
    openDashboard().then(() => respond({ok: true}), e => respond({ok: false, error: safeError(e)}));
    return true;
  }
  serial(async () => {
    if (message.type === "CW_APPROVALS") {
      const active = await read(STORAGE.active);
      const recent = active?.job.reason === "check" ? await read(STORAGE.last) : null;
      const checking = active?.job.reason === "check" ? {platform: active.job.platform, phase: active.phase,
        message: ["retry_pending", "safety_pending", "configuration_error"].includes(recent?.status) ? recent.message : null} : null;
      return {ok: true, platforms: await approvalState(await config()), pending: await pendingChecks(), checking};
    }
    if (message.type === "CW_EVIDENCE") {
      const records = CartWatchEvidence.prune(await read(STORAGE.evidence));
      await write(STORAGE.evidence, records);
      return {ok: true, schema: 1, records};
    }
    if (message.type === "CW_EVIDENCE_CLEAR") { await chrome.storage.local.remove(STORAGE.evidence); return {ok: true}; }
    if (["CW_APPROVE", "CW_REVOKE", "CW_CHECK", "CW_RESUME_REVIEWED", "CW_CONFIRM_LOGIN"].includes(message.type)) {
      if (!Object.hasOwn(CART_URLS, message.platform)) throw new Error("平台无效");
      if (message.type !== "CW_CHECK" && await read(STORAGE.active)) throw new Error("请等待当前采集或结果提交结束");
      const cfg = await config();
      if (!cfg.token) throw new Error("请先保存配对设置");
      const state = (await approvalState(cfg))[message.platform];
      if (message.type === "CW_REVOKE") { await revoke(message.platform, true); return {ok: true}; }
      if (message.type === "CW_CONFIRM_LOGIN") {
        if (!state.approved) throw new Error("请先完成采集规则验收");
        await confirmPlatformLogin(message.platform);
        return {ok: true};
      }
      if (message.type === "CW_APPROVE") {
        if (message.confirmed !== true || !state.preview?.canApprove || state.preview.runId !== message.runId) throw new Error("检查结果无效、已过期或已变化，请重新检查并核对");
        const approvals = await read(STORAGE.approvals) || {};
        approvals[message.platform] = {key: state.key, approvedAt: new Date().toISOString(), runId: message.runId};
        await write(STORAGE.approvals, approvals);
        await confirmPlatformLogin(message.platform);
        return {ok: true};
      }
      if (message.type === "CW_RESUME_REVIEWED") {
        if (!state.approved || !state.preview?.needsResume || !state.preview.canApprove ||
            state.preview.runId !== message.runId) throw new Error("请重新扫描，确认购物车页面已恢复");
        await api(cfg, `/api/v1/safety/${message.platform}/resume`, {method: "POST", body: {}});
        const previews = await read(STORAGE.previews);
        previews[message.platform].needsResume = false;
        await write(STORAGE.previews, previews);
        return {ok: true};
      }
      return queueCheck(cfg, message.platform, state);
    }
    if (message.type === "CW_STATUS") {
      const cfg = await config();
      const active = await read(STORAGE.active);
      return {ok: true, configured: Boolean(cfg.token), baseUrl: cfg.baseUrl, accountKey: cfg.accountKey,
        busy: active ? {platform: active.job.platform, phase: active.phase, check: active.job.reason === "check"} : null,
        approvals: await approvalState(cfg), last: await read(STORAGE.last)};
    }
    if (message.type === "CW_TEST") {
      const cfg = validateConfig(message.config);
      if (!cfg.token) throw new Error("请先输入临时连接码");
      if (cfg.token.startsWith("cw_link_")) throw new Error("请点「保存并连接」使用临时连接码");
      await api(cfg, "/api/v1/config"); return {ok: true};
    }
    if (message.type === "CW_RECONNECT") return reconnect();
    if (message.type === "CW_CONFIG_SAVE") {
      if (await read(STORAGE.active)) throw new Error("当前有采集任务或待提交结果，请本轮结束后保存设置");
      const saved = await config();
      const cfg = await redeemConnection(message.config || {});
      if (!cfg.token) throw new Error("请先输入临时连接码");
      if (cfg.baseUrl !== saved.baseUrl || cfg.token !== saved.token) await api(cfg, "/api/v1/config");
      await saveConnection(cfg, message.readyPlatforms ?? []);
      await ensureAlarm();
      try { await tick(); return {ok: true}; }
      catch (e) {
        await last({status: "connection_error", message: safeError(e)});
        return {ok: true, warning: "设置已保存，但本地服务暂未连接：" + safeError(e)};
      }
    }
    if (["CW_SCAN", "CW_DEFAULT_SCAN", "CW_SMART_SCAN"].includes(message.type)) {
      if (!Object.hasOwn(CART_URLS, message.platform)) throw new Error("平台无效");
      const cfg = await config();
      if (!cfg.token) throw new Error("请先完成本地配对");
      const gate = (await approvalState(cfg))[message.platform];
      const smart = message.type === "CW_SMART_SCAN";
      if (smart && !gate.approved) return queueCheck(cfg, message.platform, gate, true);
      if (!gate.approved) throw new Error("请在插件设置中查看平台状态，按提示运行采集检查");
      try {
        await api(cfg, "/api/v1/scan", {method: "POST", body: {platform: message.platform}});
      } catch (e) {
        if (smart && e.httpStatus === 429 && e.safety?.manual_hold) {
          requireVerificationHandled(message.platform, e.safety);
          return queueCheck(cfg, message.platform, gate, true);
        }
        throw e;
      }
      if (!gate.ready) await confirmPlatformLogin(message.platform);
      await tick(); return {ok: true, mode: "scan"};
    }
    if (message.type === "CW_CONFIG_CHANGED") { await ensureAlarm(); await tick(); return {ok: true}; }
    throw new Error("不支持的消息");
  }).then(respond, e => respond({ok: false, error: safeError(e)}));
  return true;
});

async function ensureAlarm() {
  await chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});
  await chrome.storage.session.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});
  const alarm = await chrome.alarms.get(ALARM_NAME);
  if (!alarm) await chrome.alarms.create(ALARM_NAME, {periodInMinutes: 1});
}
const guardedTick = () => serial(tick).catch(e => last({status: "connection_error", message: safeError(e)}));
const initialize = () => serial(async () => {
  await ensureAlarm();
  if (!(await config()).token) {
    try { await reconnect(); } catch { /* Show manual fallback when the popup is opened. */ }
  }
}).then(guardedTick).catch(e => last({status: "configuration_error", message: safeError(e)}));
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM_NAME) guardedTick();
  else if (alarm.name.startsWith(FINISH_ALARM_PREFIX)) serial(async () => {
    const active = await read(STORAGE.active);
    if (active?.finalizeAt && alarm.name === FINISH_ALARM_PREFIX + active.runId) await resume(active, await config());
  }).catch(e => last({status: "failed", message: safeError(e)}));
});
chrome.runtime.onInstalled.addListener(initialize);
chrome.runtime.onStartup.addListener(initialize);
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "complete") serial(async () => {
    const active = await read(STORAGE.active);
    if (active?.tabId === tabId) await resume(active, await config());
  }).catch(e => last({status: "failed", message: safeError(e)}));
});
chrome.tabs.onRemoved?.addListener(tabId => {
  serial(async () => {
    const active = await read(STORAGE.active);
    if (!active?.tabCloseCancellation || active.tabId !== tabId || active.snapshot
        || active.sessionId !== await sessionId() || !leaseValid(active.job)) return;
    const cfg = await config();
    if (await configurationMatches(active, cfg)) await cancelClosedTab(active, cfg);
  }).catch(e => last({status: "failed", message: safeError(e)}));
});
initialize();

if (chrome.webRequest?.onHeadersReceived) {
  chrome.webRequest.onHeadersReceived.addListener(details => {
    if (![403, 429].includes(details.statusCode)) return;
    serial(async () => {
      const active = await read(STORAGE.active);
      if (!active || active.tabId !== details.tabId || active.snapshot || !isCartUrl(details.url, active.job.platform)) return;
      const retry = retryAfterSeconds(details.responseHeaders?.find(h => h.name.toLowerCase() === "retry-after")?.value || "");
      active.retryAfterSeconds = retry || 0;
      const status = retry === null ? "verification_required" : details.statusCode === 429 ? "rate_limited" : "access_denied";
      await failActive(active, await config(), status,
        retry === null ? "服务器要求超长等待，已停止自动访问，需人工检查" : `购物车主页面返回 HTTP ${details.statusCode}，停止采集并执行安全保护`);
    }).catch(e => last({status: "safety_pending", message: safeError(e)}));
  }, {urls: ["https://cart.jd.com/*", "https://cart.jd.hk/*", "https://cart.taobao.com/*"], types: ["main_frame"]}, ["responseHeaders"]);
}
