const $ = id => document.getElementById(id);
const platforms = {jd: "京东", taobao: "淘宝"};
let currentStatus;
const labels = {awaiting_login_confirmation: "等待登录确认", acceptance_required: "等待启用平台规则", check_pending: "检查等待执行", check_complete: "采集检查完成", ok: "采集完成", partial: "部分采集", needs_login: "等待登录", verification_required: "等待人工验证",
  adapter_unmatched: "页面适配待调整", rate_limited: "网站限频，已退避", access_denied: "网站拒绝访问，已暂停", safety_pending: "防护信号等待本机确认", failed: "采集失败", collecting: "正在采集", retry_pending: "提交等待重试", connection_error: "本地服务未连接", configuration_error: "设置错误"};
async function refresh() {
  const reply = await chrome.runtime.sendMessage({type: "CW_STATUS"});
  if (!reply?.ok) throw new Error(reply?.error || "无法读取扩展状态");
  currentStatus = reply;
  $("connection").textContent = reply.configured ? `已配对 ${reply.baseUrl} · ${reply.accountKey}` : "尚未配对，请先打开设置。";
  $("dashboard-label").textContent = reply.configured ? "打开控制台" : "连接本机";
  $("scan-help").textContent = !reply.configured ? "首次连接只需粘贴一次配对码。「连接本机」里有获取方法。"
    : "点平台按钮可立即扫描，定时扫描按工作台计划执行。遇到识别问题时，这里会提示核对样本。";
  for (const [platform, name] of Object.entries(platforms)) {
    const button = $("scan-" + platform);
    button.disabled = !reply.configured;
    const gate = reply.approvals?.[platform];
    const action = gate?.approved || !reply.configured ? (gate?.ready === false ? "登录后扫描" : "扫描") : "检查";
    button.textContent = action + name;
  }
  const s = reply.last;
  const waiting = reply.busy && ["retry_pending", "connection_error", "configuration_error", "failed", "safety_pending"].includes(s?.status);
  const phases = {opening: "正在打开购物车", navigating: "等待页面加载", collecting: "正在读取商品", upload: "正在提交结果"};
  const summary = waiting ? `${labels[s.status] || s.status}\n${s.message || ""}${s.error ? "\n" + s.error : ""}`
    : reply.busy ? `${reply.busy.platform === "jd" ? "京东" : "淘宝"} · ${phases[reply.busy.phase] || reply.busy.phase}`
    : s ? `${labels[s.status] || s.status}${s.count != null ? ` · ${s.count} 条确认价格` : ""}\n${s.message || ""}${s.error ? "\n" + s.error : ""}${s.errors?.length ? "\n" + s.errors.slice(0, 2).join("；") : ""}\n${new Date(s.at).toLocaleString("zh-CN")}` : "暂未开始采集。";
  const [heading, ...lines] = summary.split("\n");
  const title = document.createElement("strong");
  title.textContent = heading;
  const detail = document.createElement("div");
  detail.textContent = lines.filter(Boolean).join("\n");
  $("latest").replaceChildren(title, detail);
}
for (const platform of Object.keys(platforms)) $("scan-" + platform).addEventListener("click", async () => {
  try {
    const gate = currentStatus?.approvals?.[platform];
    if (!currentStatus?.configured || !gate?.approved) {
      await chrome.runtime.openOptionsPage();
      return;
    }
    $("status").textContent = "正在排入任务…";
    const response = await chrome.runtime.sendMessage({type: "CW_SCAN", platform});
    if (!response?.ok) throw new Error(response?.error || "无法排入任务");
    $("status").textContent = "任务已加入；扩展串行读取两个平台。"; await refresh();
  } catch (e) { $("status").textContent = e.message; }
});
$("dashboard").addEventListener("click", async () => {
  try {
    if (currentStatus?.configured === false) {
      await chrome.runtime.openOptionsPage();
      return;
    }
    const reply = await chrome.runtime.sendMessage({type: "CW_OPEN_DASHBOARD"});
    if (!reply?.ok) throw new Error(reply?.error || "无法打开本地控制台");
  } catch (e) { $("status").textContent = e.message; }
});
$("options").addEventListener("click", () => chrome.runtime.openOptionsPage());
refresh().catch(e => { $("connection").textContent = e.message; });
setInterval(() => refresh().catch(() => {}), 2000);
