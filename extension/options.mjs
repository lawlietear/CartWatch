import {replaySample} from "./replay-core.mjs";
import {CART_URLS, DEFAULT_CONFIG, STORAGE, validateConfig} from "./common.mjs";
const $ = id => document.getElementById(id);
const status = (text, error = false) => { $("status").textContent = text; $("status").classList.toggle("error", error); };
let cfg = validateConfig((await chrome.storage.local.get(STORAGE.config))[STORAGE.config] || DEFAULT_CONFIG);
let connected = Boolean(cfg.token);
function collect() {
  return validateConfig({baseUrl: $("base-url").value, token: $("token").value.trim() || cfg.token,
    accountKey: $("account-key").value, regionKey: $("region-key").value, selectors: cfg.selectors});
}
function renderConnection() {
  $("first-pairing-platforms").hidden = connected;
  $("connection-settings").open = !connected;
  $("base-url").value = cfg.baseUrl;
  $("token").value = "";
  $("account-key").value = cfg.accountKey;
  $("region-key").value = cfg.regionKey;
}
async function action(type) {
  const readyPlatforms = [...document.querySelectorAll('[name="ready-platform"]:checked')].map(input => input.value);
  const response = await send(type === "CW_RECONNECT" ? {type} : {type, config: collect(), readyPlatforms});
  cfg = validateConfig((await chrome.storage.local.get(STORAGE.config))[STORAGE.config]);
  connected = Boolean(cfg.token);
  renderConnection();
  await renderApprovals();
  if (response.warning) { status(response.warning, true); return; }
  status("已连接本机服务。");
}
$("settings-form").addEventListener("submit", event => { event.preventDefault(); action("CW_CONFIG_SAVE").catch(e => status(e.message, true)); });
$("reconnect").addEventListener("click", () => action("CW_RECONNECT").catch(e => status(e.message, true)));
renderConnection();

async function send(message) {
  const reply = await chrome.runtime.sendMessage(message);
  if (!reply?.ok) throw new Error(reply?.error || "插件未响应");
  return reply;
}
function cell(row, value) { const td = document.createElement("td"); td.textContent = value == null ? "—" : String(value); row.append(td); }
let approvalRenderKey = "", approvalRequest = 0;
let requestedPlatform = location.hash.slice(1);
const checkFeedback = new Map();
function showCheckFeedback(platform, text, error = false) {
  const feedback = {text, error};
  checkFeedback.set(platform, feedback);
  const node = document.querySelector(`[data-check-status="${platform}"]`);
  if (node) { node.textContent = text; node.classList.toggle("error", error); }
}
async function renderApprovals() {
  const request = ++approvalRequest, reply = await send({type: "CW_APPROVALS"});
  if (request !== approvalRequest) return;
  const key = JSON.stringify([connected, reply]);
  if (key === approvalRenderKey) return;
  approvalRenderKey = key;
  const openRules = new Set([...$("approval-platforms").querySelectorAll("article")]
    .filter(card => card.querySelector("details[open]")).map(card => card.dataset.platform));
  $("approval-platforms").replaceChildren();
  for (const platform of ["jd", "taobao"]) {
    const state = reply.platforms[platform], card = document.createElement("article");
    card.dataset.platform = platform;
    card.id = platform;
    const pending = reply.pending?.some(check => check.platform === platform);
    const checking = reply.checking?.platform === platform ? reply.checking : null;
    const heading = document.createElement("h3");
    const waitingLogin = state.approved && state.ready === false;
    const stage = !connected ? "等待连接" : waitingLogin ? "等待登录确认" : state.mode === "default" ? "可直接扫描" : state.approved ? "已验收" : "待验收";
    heading.textContent = `${platform === "jd" ? "京东" : "淘宝"} · ${stage}`; card.append(heading);
    const note = document.createElement("p");
    const reviewHint = state.preview?.hasSkipped
      ? "有商品被跳过。请核对表内稳定样本，正式扫描会重新尝试每一行。"
      : "请逐项核对后确认。";
    note.textContent = !connected ? "连接本机后可检查。"
      : waitingLogin ? "登录购物网站，确认购物车可以打开，再点击「确认已登录」。" : state.approved
      ? "可扫描一次，或等待已开启的定时采集。" : "运行采集检查，再核对商品、规格和单价。";
    card.append(note);
    const buttons = document.createElement("div"); buttons.className = "actions";
    const more = document.createElement("details");
    more.open = openRules.has(platform);
    const summary = document.createElement("summary"); summary.textContent = "规则检查与停用"; more.append(summary);
    const act = (label, type, enabled = true, parent = buttons) => {
      const button = document.createElement("button"); button.type = "button"; button.textContent = label; button.disabled = !enabled;
      button.addEventListener("click", async () => {
        button.disabled = true;
        if (type === "CW_CHECK") showCheckFeedback(platform, "正在提交采集检查…");
        try {
          if (type !== "CW_REVOKE") {
            const saved = validateConfig((await chrome.storage.local.get(STORAGE.config))[STORAGE.config] || DEFAULT_CONFIG);
            if (JSON.stringify(collect()) !== JSON.stringify(saved)) throw new Error("设置有未保存修改，请先保存后再检查或批准");
          }
          const result = await send({type, platform, runId: state.preview?.runId, confirmed: type === "CW_APPROVE"});
          if (type === "CW_APPROVE") {
            $("approval-status").textContent = state.preview.needsResume
              ? "样本已确认。可以恢复此平台采集。"
              : "样本已确认。已开启的定时采集会按原计划执行。";
          } else if (type === "CW_CHECK") showCheckFeedback(platform, "检查已受理，等待试读。");
          else $("approval-status").textContent = {
            CW_SMART_SCAN: result.mode === "check" ? "页面检查已安排。" : "扫描任务已加入。",
            CW_RESUME_REVIEWED: "平台已恢复。正式采集按原有冷却和计划执行。",
            CW_CONFIRM_LOGIN: "已确认登录。已开启的定时采集会按原计划执行。",
            CW_REVOKE: "已停用此平台规则。",
          }[type];
          await renderApprovals();
        } catch (e) {
          if (type === "CW_CHECK") showCheckFeedback(platform, e.message, true);
          else $("approval-status").textContent = e.message;
        } finally {
          button.disabled = !enabled;
        }
      }); parent.append(button);
    };
    if (state.preview?.samples.length) {
      const wrap = document.createElement("div"); wrap.className = "sample-table";
      const table = document.createElement("table"), head = document.createElement("tr");
      for (const title of ["商品 / SKU", "规格", "数量 / 地区", "价格原文", "解析单价"]) cell(head, title);
      table.append(head);
      for (const item of state.preview.samples) {
        const row = document.createElement("tr");
        for (const value of [`${item.title} (${item.product_id} / ${item.sku_id || "无SKU"})`, item.variant_unlisted ? "页面未显示规格" : item.spec_text,
          `${item.quantity} / ${item.region_key}`, item.price_text, `¥${(item.price_fen / 100).toFixed(2)}`]) cell(row, value);
        table.append(row);
      }
      wrap.append(table); (state.approved ? more : card).append(wrap);
    }
    if (connected && waitingLogin) {
      const cartLink = document.createElement("a");
      cartLink.textContent = "打开购物车";
      cartLink.href = CART_URLS[platform]; cartLink.target = "_blank"; cartLink.rel = "noopener";
      buttons.append(cartLink);
      act("确认已登录", "CW_CONFIRM_LOGIN", connected);
    } else act("扫描" + (platform === "jd" ? "京东" : "淘宝"), "CW_SMART_SCAN", connected);
    if (state.approved && state.preview?.needsResume && state.preview.canApprove) {
      act("恢复此平台采集", "CW_RESUME_REVIEWED", connected && !checking);
    }
    const hasRulesOrSample = state.approved || state.preview?.canApprove;
    act("运行采集检查", "CW_CHECK", connected && !pending && !checking, hasRulesOrSample ? more : buttons);
    if (state.approved) {
      act(state.mode === "default" ? "停用默认规则" : "撤销验收", "CW_REVOKE", connected, more);
    } else if (state.preview?.canApprove && !pending) {
      act("确认样本", "CW_APPROVE", connected && !checking);
    }
    card.append(buttons);
    if (hasRulesOrSample) card.append(more);
    const feedback = document.createElement("p");
    feedback.dataset.checkStatus = platform; feedback.setAttribute("role", "status");
    const phases = {opening: "正在打开购物车…", navigating: "等待购物车页面加载…", collecting: "正在读取商品样本…", upload: "正在保存检查结果…"};
    const preview = state.preview;
    if (pending || checking) checkFeedback.delete(platform);
    const local = checkFeedback.get(platform);
    feedback.textContent = checking ? checking.message || phases[checking.phase] : pending ? "检查已受理，等待当前采集结束。"
      : local?.error ? local.text : preview ? preview.samples.length
        ? `已取得 ${preview.samples.length} 件样本。${preview.canApprove ? reviewHint : "样本未达到批准条件。"}${preview.errors.length ? " " + preview.errors.join("；") : ""}`
        : preview.errors.join("；") || "未读到可核验的商品样本，请检查购物车页面。" : local?.text || "";
    feedback.classList.toggle("error", Boolean(!checking && !pending && (local?.error || preview && !preview.samples.length)));
    card.append(feedback);
    $("approval-platforms").append(card);
  }
  const requested = ["jd", "taobao"].includes(requestedPlatform) && $(requestedPlatform);
  if (requested) {
    requested.tabIndex = -1;
    requested.focus();
    requestedPlatform = "";
  }
}
let imported = null;
$("export-evidence").addEventListener("click", async () => {
  try {
    const {records} = await send({type: "CW_EVIDENCE"});
    if (!records.length) { $("evidence-status").textContent = "当前没有异常样本。"; return; }
    const blob = new Blob([JSON.stringify({schema: 1, records})], {type: "application/json"});
    const url = URL.createObjectURL(blob), link = document.createElement("a");
    link.href = url; link.download = "CartWatch_异常样本.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $("evidence-status").textContent = `已导出${records.length}条。分享前请检查内容。`;
  } catch (e) { $("evidence-status").textContent = e.message; }
});
$("clear-evidence").addEventListener("click", async () => {
  if (!confirm("清空当前浏览器中的异常样本？已导出的文件不会删除。")) return;
  try { await send({type: "CW_EVIDENCE_CLEAR"}); $("evidence-status").textContent = "本地样本已清空。"; }
  catch (e) { $("evidence-status").textContent = e.message; }
});
$("import-evidence").addEventListener("change", async event => {
  imported = null; $("replay-result").textContent = "";
  try {
    const file = event.target.files[0]; if (!file) return;
    if (file.size > CartWatchEvidence.LIMITS.bytes + 1024) throw new Error("样本文件超过4 MiB，拒绝导入");
    const bundle = JSON.parse(await file.text());
    if (bundle.schema !== 1 || !Array.isArray(bundle.records) || !bundle.records.length || bundle.records.length > CartWatchEvidence.LIMITS.records) throw new Error(`不是支持的样本文件（最多${CartWatchEvidence.LIMITS.records}条）`);
    imported = bundle.records; $("evidence-status").textContent = `已导入${imported.length}条，仅用于离线回放。`;
  } catch (e) { $("evidence-status").textContent = e.message; }
});
$("replay-evidence").addEventListener("click", async () => {
  const button = $("replay-evidence"); button.disabled = true;
  try {
    if (!imported) throw new Error("请先选择导出的样本JSON");
    const raw = $("replay-selectors").value.trim(), overrides = raw ? JSON.parse(raw) : null, results = [];
    for (const record of imported) {
      try { results.push(await replaySample(record, overrides)); }
      catch (e) { results.push({id: record?.id, error: e.message}); }
    }
    $("replay-result").textContent = JSON.stringify(results, null, 2);
    $("evidence-status").textContent = `回放完成：${results.length}条。未修改配置或价格历史。`;
  } catch (e) { $("evidence-status").textContent = e.message; }
  finally { button.disabled = false; }
});
renderApprovals().catch(e => { $("approval-status").textContent = e.message; });
// Poll only extension-local state; this never initiates a platform scan.
setInterval(() => renderApprovals().catch(() => {}), 4000);
