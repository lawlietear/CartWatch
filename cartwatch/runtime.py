"""Local health checks and bounded, persistent fault/recovery notices. No model calls."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
import threading
import uuid

from .config import atomic_json
from .trends import freshness_seconds, is_stale, parse_time, stamp

NAMES = {"jd": "京东", "taobao": "淘宝"}


def notify_macos(title: str, message: str) -> dict:
    if sys.platform != "darwin":
        return {"status": "unsupported", "detail": "非 macOS 环境；通知仍保留在本地控制台。"}
    # User/platform text is argv data, never interpolated into AppleScript.
    script = 'on run argv\n display notification (item 2 of argv) with title (item 1 of argv)\nend run'
    try:
        result = subprocess.run(["/usr/bin/osascript", "-e", script, title[:100], message[:500]],
                                capture_output=True, timeout=8, check=False)
        if result.returncode == 0:
            return {"status": "requested", "detail": "已请求 macOS 通知；不代表用户已看到，请检查系统通知权限与专注模式。"}
        return {"status": "failed", "detail": "macOS 通知请求失败；请查看控制台中的故障记录。"}
    except (OSError, subprocess.TimeoutExpired):
        return {"status": "failed", "detail": "无法完成 macOS 通知请求；故障记录保留在控制台。"}


def health_snapshot(store, cfg: dict, agent: dict, schedule: dict, maintenance: dict,
                    started_at: str, now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    interval = cfg["scan_interval_minutes"]
    info = store.operational_summary()
    items = store.list_items(interval)
    jobs = store.list_jobs()
    guards = store.safety_status()
    extension = info["extension"]
    last_seen = extension.get("last_seen")
    connected = bool(last_seen and 0 <= (now - parse_time(last_seen)).total_seconds() <= 600)
    checks, issues, platforms = [], [], {}

    def issue(key, title, detail):
        issues.append({"key": key, "title": title, "detail": detail})

    checks.append({"id": "service", "title": "本地服务", "state": "运行中", "tone": "good",
                   "detail": "服务可响应；启动于 " + started_at})
    checks.append({"id": "extension", "title": "浏览器插件", "state": "已连接" if connected else "未连接 / 已离线",
                   "tone": "good" if connected else "warn", "detail": "最近心跳：" + (last_seen or "尚未连接")})
    monitor_enabled = cfg["scan_enabled"] and any(cfg["platforms"].values())
    if monitor_enabled and last_seen and not connected:
        issue("extension_offline", "浏览器插件离线", "超过10分钟没有心跳；检查浏览器是否打开、插件是否启用及配对是否有效。")
    approved = extension.get("approved_platforms") if extension.get("protocol") == 3 else None
    for platform, name in NAMES.items():
        guard = guards[platform]
        enabled = cfg["scan_enabled"] and cfg["platforms"][platform]
        latest = info["latest_scans"][platform]
        success = info["last_success"][platform]
        job = next((j for j in jobs if j["platform"] == platform), None)
        accepted = (platform in approved) if approved is not None and connected else None
        outdated = [i for i in items if i["platform"] == platform and i["watch"] and is_stale(i["last_seen"], now, interval)]
        label, tone, detail = "等待首次采集", "neutral", "请在插件中选择平台开始扫描。"
        if guard["manual_hold"]:
            label, tone, detail = "已保护性暂停", "warn", guard["reason"] or "需要人工处理平台提示，再恢复并重新验收。"
            issue(platform + "_hold", name + "采集已暂停", detail)
        elif not connected:
            label, tone, detail = "等待插件连接", "warn", "请保持已配对的浏览器和插件运行。"
        elif accepted is False:
            label, tone, detail = "等待插件启用", "warn", "登录购物网站后从插件扫描该平台。若提示待验收，按提示核对样本。"
            if enabled:
                issue(platform + "_acceptance", name + "等待启用平台规则", detail)
        elif accepted is None:
            label, tone, detail = "验收状态未知", "warn", "旧插件未上报验收状态；请重新加载新版插件并检查其设置。"
        elif not enabled:
            label, tone, detail = "定时采集已关闭", "neutral", "仍可手动同步；旧记录不会自动刷新。"
        elif job and job["status"] == "running":
            label, tone, detail = "正在采集", "good", "等待插件提交；此时尚不能将旧价格视为已更新。"
        elif job and job["status"] == "pending":
            label, tone, detail = "等待执行", "neutral", "任务已排队，等待插件领取并通过采集保护。"
        elif not guard["can_scan"]:
            label, tone, detail = ("自动采集冷却中 · 可手动采集" if guard.get("can_scan_manually") else "采集受限"), "neutral", guard["reason"]
        elif outdated:
            label, tone, detail = "部分商品未更新", "warn", f"最近记录中有{len(outdated)}件关注商品超过更新阈值；未读到不代表下架。"
        elif success:
            if is_stale(success, now, interval):
                label, tone, detail = "采集已延迟", "warn", "有效采集超过当前间隔允许的延迟；检查任务记录。"
            elif latest and (latest["status"] == "partial" or latest["coverage"] != "complete"):
                label, tone, detail = "已采集 · 覆盖待核对", "neutral", "有有效记录，但不能确认已覆盖全部购物车。"
            else:
                label, tone, detail = "最近采集正常", "good", "有效记录已保存；最终价格仍以原平台结算为准。"
        if enabled and connected and accepted is True and not guard["manual_hold"]:
            if outdated:
                issue(platform + "_stale", name + "有关注商品未及时更新", f"{len(outdated)}件关注商品超过{freshness_seconds(interval)/60:g}分钟未取得有效样本；未读到不代表下架或价格不变。")
            failed_job = job and job["status"] in {"expired", "failed"} and not (job.get("result") or {}).get("cancelled")
            bad_scan = latest and latest["status"] not in {"ok", "partial"}
            if failed_job or bad_scan:
                issue(platform + "_failed", name + "最近采集未完成", "请查看采集记录；旧价格不会当作本轮有效数据。")
        platforms[platform] = {"label": label, "tone": tone, "detail": detail, "enabled": enabled,
                               "accepted": accepted, "last_success": success, "latest_scan": latest,
                               "latest_job": job, "stale_watched": len(outdated),
                               "next_scan_at": schedule.get("next_scans", {}).get(platform), "safety": guard}
    report_state = agent.get("status", "not_run")
    checks.append({"id": "report", "title": "本地汇报", "state": {"not_run": "尚未生成", "running": "生成中", "failed": "生成失败", "completed": "正文已保存", "awaiting_agent": "数据摘要已保存"}.get(report_state, report_state),
                   "tone": "warn" if report_state == "failed" else "good" if report_state in {"completed", "awaiting_agent"} else "neutral",
                   "detail": "已配置 Agent" if cfg["agent"]["enabled"] else "未启用 Agent；仍可生成本地数据摘要。"})
    if report_state == "failed" or (report_state == "running" and agent.get("previous_failed")):
        issue("report_failed", "本地汇报生成失败", "检查本地 Agent 登录、命令与超时；这条提醒不调用大模型。")
    if schedule.get("scheduler_error"):
        issue("scheduler", "任务调度异常", "请查看本机日志；不能把服务在线当作定时任务正常。")
    backup = maintenance.get("last_backup")
    checks.append({"id": "backup", "title": "本地备份", "state": "备份失败" if maintenance.get("error") else "已校验" if backup else "等待首次备份",
                   "tone": "warn" if maintenance.get("error") else "good" if backup else "neutral",
                   "detail": ("最近备份：" + backup["created_at"]) if backup else "每日备份数据库、配置与恢复状态；不含浏览器登录态和异常样本。"})
    if maintenance.get("error"):
        issue("backup_failed", "备份或归档清理失败", "价格采集继续运行，但请检查磁盘空间、目录权限与备份状态。")
    return {"generated_at": stamp(now), "checks": checks, "platforms": platforms, "issues": issues,
            "extension": extension | {"connected": connected}, "freshness_minutes": freshness_seconds(interval)/60,
            "ready_for_observation": monitor_enabled and connected and not issues and all(not cfg["platforms"][p] or (platforms[p]["accepted"] is True and bool(platforms[p]["last_success"]) and not is_stale(platforms[p]["last_success"], now, interval) and not guards[p]["manual_hold"]) for p in NAMES),
            "monitor_enabled": monitor_enabled}


class Runtime:
    def __init__(self, config):
        self.config = config
        self.path = config.data_dir / "runtime-state.json"
        self.lock = threading.RLock()
        try:
            self.data = json.loads(self.path.read_text(encoding="utf-8"))
            if not isinstance(self.data, dict) or not isinstance(self.data.get("active"), dict) or not isinstance(self.data.get("events"), list):
                raise ValueError("invalid runtime state")
        except FileNotFoundError:
            self.data = {"active": {}, "events": []}
        except (ValueError, TypeError):
            self.path.replace(self.path.with_name("runtime-state.corrupt-" + uuid.uuid4().hex[:8] + ".json"))
            self.data = {"active": {}, "events": []}

    def public(self):
        with self.lock:
            return json.loads(json.dumps(self.data))

    def reconcile(self, issues: list[dict], now: datetime | None = None):
        """Persist transitions before requesting OS notifications: no restart spam."""
        now = now or datetime.now(timezone.utc)
        with self.lock:
            current = {i["key"]: i for i in issues}
            previous = self.data["active"]
            changes = []
            for key, value in current.items():
                if key not in previous:
                    changes.append(value | {"kind": "fault"})
            for key, value in previous.items():
                if key not in current:
                    changes.append({"key": key, "title": value["title"], "kind": "resolved",
                                    "detail": "该告警条件已解除或不再适用；以控制台当前状态为准，不代表所有商品已更新。"})
            if not changes:
                return
            for event in changes:
                event.update({"id": uuid.uuid4().hex, "created_at": stamp(now), "notification": {"status": "not_requested"}})
            candidate = {**self.data, "active": current,
                         "events": (list(reversed(changes)) + self.data["events"])[:200]}
            atomic_json(self.path, candidate)
            self.data = candidate
            cfg = self.config.get()["notifications"]
            if cfg["enabled"] and cfg["notify_macos"]:
                text = "；".join(("已解除：" if e["kind"] == "resolved" else "需处理：") + e["title"] for e in changes[:3])
                result = notify_macos("CartWatch · 运行状态变化", text + "。详情见本地控制台。")
            else:
                result = {"status": "disabled", "detail": "系统故障通知已关闭；事件保留在控制台。"}
            for event in changes:
                event["notification"] = result
            atomic_json(self.path, self.data)

    def test_notification(self):
        result = notify_macos("CartWatch · 通知测试", "这是一条测试通知。看到此消息后，故障通知通道才算完成本机人工确认。")
        with self.lock:
            self.data["last_test"] = {"at": stamp(datetime.now(timezone.utc)), **result}
            atomic_json(self.path, self.data)
        return result
