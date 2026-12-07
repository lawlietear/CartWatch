const $ = id => document.getElementById(id);
const platforms = {jd: "京东", taobao: "淘宝"};
const labels = {awaiting_login_confirmation: "等待登录确认", acceptance_required: "需要检查页面", check_pending: "检查等待执行",
  check_complete: "页面检查完成", ok: "采集完成", partial: "部分采集", needs_login: "需要登录",
  verification_required: "需要完成网站验证", adapter_unmatched: "未识别购物车商品", rate_limited: "网站限频，已退避",
  access_denied: "网站拒绝访问，已暂停", safety_pending: "防护信号等待本机确认", failed: "采集失败", collecting: "正在采集", tab_closed: "采集标签已关闭",
  retry_pending: "提交等待重试", connection_error: "本地服务未连接", configuration_error: "设置错误"};
const hints = {
  needs_login: "请在保留的购物车标签登录，确认购物车能打开后，再点扫描。",
  verification_required: "请在保留的购物车标签完成网站验证，再点扫描检查页面。",
  adapter_unmatched: "请确认保留的标签是购物车且商品已加载，再点扫描；若读到样本，可在这里核对。",
  acceptance_required: "再次点击该平台的扫描按钮，扩展会先检查购物车页面。",
  tab_closed: "本轮已取消。可再次点击扫描，扩展会重新打开购物车。",
};
let currentStatus, connectionFailed = null;

async function send(message) {
  const reply = await chrome.runtime.sendMessage(message);
  if (!reply?.ok) throw new Error(reply?.error || "扩展未响应");
  return reply;
}

async function refresh() {
  const reply = await send({type: "CW_STATUS"});
  currentStatus = reply;
  const lastRun = reply.last, platform = lastRun?.platform, gate = reply.approvals?.[platform];
  const connection = (connectionFailed ?? lastRun?.status === "connection_error") ? "连接异常" : "已连接";
  $("connection").textContent = reply.configured ? `${connection} ${reply.baseUrl} · ${reply.accountKey}` : "尚未连接本机";
  $("dashboard-label").textContent = reply.configured ? "打开控制台" : "连接本机";
  $("reconnect").hidden = !reply.configured;
  $("connection-help").hidden = reply.configured && !connectionFailed;
  for (const [key, name] of Object.entries(platforms)) {
    const button = $("scan-" + key);
    button.disabled = !reply.configured;
    button.textContent = key === platform && hints[lastRun?.status] ? `重试扫描${name}` : `扫描${name}`;
  }
  const review = !reply.busy && Boolean(gate?.preview?.canApprove && !gate.approved);
  const resume = !reply.busy && Boolean(gate?.approved && gate.preview?.canApprove && gate.preview.needsResume);
  const checked = lastRun?.status === "check_complete" && !reply.busy;
  $("scan-help").textContent = !reply.configured ? "请先启动 CartWatch，再点「连接本机」。"
    : platform === "jd" && (lastRun.stopReason === "verification_required" || lastRun.status === "verification_required")
      ? "请在保留的京东标签完成验证，再到控制台点击「已人工处理，恢复此平台」。"
    : resume ? "请确认购物车页面已经恢复，再点「恢复此平台采集」。"
    : review ? "打开「核对样本」，对照购物车确认商品、规格和单价。"
    : checked && gate?.approved ? `检查已通过，可点「扫描${platforms[platform]}」安排正式采集。`
    : hints[lastRun?.status] || "点平台按钮即可扫描。遇到页面问题时，同一个按钮可以重新检查。";
  $("review").hidden = !review;
  $("resume").hidden = !resume;
  $("scan-next").hidden = !reply.configured || (!review && !resume);
  const waiting = reply.busy && ["retry_pending", "connection_error", "configuration_error", "failed", "safety_pending"].includes(lastRun?.status);
  const phases = {opening: "正在打开购物车", navigating: "等待页面加载",
    collecting: reply.busy?.check ? "正在试读样本" : "正在核验商品", upload: "正在提交结果"};
  const latest = platforms[platform] ? platforms[platform] + " · " : "";
  const total = lastRun?.count == null ? "" : ` · ${lastRun.count} ${lastRun.check || lastRun.status === "check_complete" ? "件样本" : "条确认价格"}`;
  const title = document.createElement("strong");
  const detail = document.createElement("div");
  if (reply.busy && !waiting) {
    title.textContent = `${platforms[reply.busy.platform]} · ${phases[reply.busy.phase] || reply.busy.phase}`;
  } else if (lastRun) {
    title.textContent = latest + (labels[lastRun.status] || lastRun.status) + total;
    const reasons = lastRun.errors?.slice(0, 2).join("；");
    detail.textContent = [...new Set([lastRun.message, lastRun.error, reasons, lastRun.at ? new Date(lastRun.at).toLocaleString("zh-CN") : ""])]
      .filter(Boolean).join("\n");
  } else {
    title.textContent = "暂未开始采集。";
  }
  $("latest").replaceChildren(title, detail);
}
async function reconnect() {
  $("status").textContent = "正在连接本机…";
  try {
    await send({type: "CW_RECONNECT"});
    connectionFailed = false;
    $("status").textContent = "已连接本机。";
    await refresh();
  } catch (e) {
    connectionFailed = true;
    if (currentStatus?.configured) $("connection").textContent = `连接异常 ${currentStatus.baseUrl}`;
    $("status").textContent = e.message;
    $("connection-help").hidden = false;
    $("connection-help").open = true;
  }
}
for (const platform of Object.keys(platforms)) $("scan-" + platform).addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    $("status").textContent = "正在安排扫描…";
    const response = await send({type: "CW_SMART_SCAN", platform});
    $("status").textContent = response.mode === "check" ? "已安排页面检查，结果会显示在这里。" : "已安排扫描，两个平台按顺序执行。";
    await refresh();
  } catch (e) { $("status").textContent = e.message; }
  finally { button.disabled = !currentStatus?.configured; }
});
$("dashboard").addEventListener("click", async () => {
  if (!currentStatus?.configured) { await reconnect(); return; }
  try { await send({type: "CW_OPEN_DASHBOARD"}); }
  catch (e) {
    $("status").textContent = e.message + "。可尝试重新连接。";
    connectionFailed = true;
    $("connection").textContent = `连接异常 ${currentStatus.baseUrl}`;
    $("connection-help").hidden = false;
  }
});
$("resume").addEventListener("click", async () => {
  const platform = currentStatus?.last?.platform;
  try {
    const runId = currentStatus.approvals[platform].preview.runId;
    await send({type: "CW_RESUME_REVIEWED", platform, runId});
    $("status").textContent = "已恢复此平台。正式采集按原有冷却和计划执行。";
    await refresh();
  } catch (e) { $("status").textContent = e.message; }
});
$("reconnect").addEventListener("click", reconnect);
for (const id of ["options", "review", "enter-code"]) $(id).addEventListener("click", () => chrome.runtime.openOptionsPage());
refresh().catch(e => { $("connection").textContent = e.message; });
setInterval(() => refresh().catch(() => {}), 2000);
