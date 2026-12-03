"""Persistent collection budgets and fail-closed circuit breakers. No evasion."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json

DEFAULT_LIMITS = {"min_gap_seconds": 900, "global_gap_seconds": 60, "daily_limit": 32}
RISK_STATUSES = {"verification_required", "needs_login", "access_denied", "rate_limited", "adapter_unmatched"}
CHECK_SITE_SIGNALS = RISK_STATUSES - {"adapter_unmatched"}
SCHEMA = """
CREATE TABLE IF NOT EXISTS collection_safety (
 platform TEXT PRIMARY KEY, manual_hold INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '',
 next_allowed_at TEXT, updated_at TEXT NOT NULL, manual_next_allowed_at TEXT
);
CREATE TABLE IF NOT EXISTS safety_events (
 id TEXT PRIMARY KEY, platform TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_platform_lease ON jobs(platform,lease_until);
"""


def iso(value):
    return value.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


class CollectionDeferred(ValueError):
    def __init__(self, state):
        super().__init__(state["reason"] or "采集暂缓")
        self.state = state


def state(conn, platform, now, limits, *, job_reason="scheduled"):
    row = conn.execute("SELECT * FROM collection_safety WHERE platform=?", (platform,)).fetchone()
    value = dict(row) if row else {"platform": platform, "manual_hold": 0, "failures": 0, "reason": "", "next_allowed_at": None}
    value["manual_hold"] = bool(value["manual_hold"])
    # lease_until is fixed at claim time + 180s and is retained after finishing.
    leases = [datetime.fromisoformat(r[0].replace("Z", "+00:00")) - timedelta(seconds=180)
              for r in conn.execute("SELECT lease_until FROM jobs WHERE platform=? AND lease_until>? ORDER BY lease_until",
                                    (platform, iso(now - timedelta(hours=24) + timedelta(seconds=180))))]
    now_iso = iso(now)
    automatic_until = value["next_allowed_at"]
    manual_until = value.pop("manual_next_allowed_at", None)
    if platform != "taobao":
        manual_until = automatic_until
    reason = value["reason"]
    candidates = []
    if len(leases) >= limits["daily_limit"]:
        candidates.append((iso(leases[-limits["daily_limit"]] + timedelta(hours=24)), "已达到此平台滚动 24 小时采集上限"))
    can_scan_manually = not value["manual_hold"] and not candidates and not (manual_until and manual_until > now_iso)
    until = manual_until if job_reason == "manual" else automatic_until
    if until and until > now_iso:
        note = reason if until == automatic_until else "采集保护冷却中"
        candidates.append((until, note or "异常退避冷却中"))
    if job_reason not in {"manual", "check"}:
        if leases:
            candidates.append((iso(leases[-1] + timedelta(seconds=limits["min_gap_seconds"])), "自动采集距离上次采集不足最低间隔"))
        latest = conn.execute("SELECT MAX(lease_until) FROM jobs").fetchone()[0]
        if latest:
            last = datetime.fromisoformat(latest.replace("Z", "+00:00")) - timedelta(seconds=180)
            candidates.append((iso(last + timedelta(seconds=limits["global_gap_seconds"])), "自动采集错峰等待中"))
    future = [(time, note) for time, note in candidates if time > now_iso]
    wait, note = max(future, default=(None, ""))
    value.update({"next_allowed_at": wait, "reason": reason if value["manual_hold"] else note,
                  "can_scan": not value["manual_hold"] and not wait,
                  "can_scan_manually": can_scan_manually,
                  "scans_last_24h": len(leases), "daily_limit": limits["daily_limit"],
                  "min_gap_minutes": limits["min_gap_seconds"] / 60})
    return value


def record(conn, platform, event_id, status, now, retry_after_seconds=0):
    """Idempotent, transaction-owned. A retry cannot extend cooldown forever."""
    existing = conn.execute("SELECT status FROM safety_events WHERE id=?", (event_id,)).fetchone()
    severity = {"ok": 0, "partial": 0, "failed": 1, "lease_expired": 1, "rate_limited": 2, "adapter_unmatched": 3,
                "needs_login": 3, "verification_required": 4, "access_denied": 4}
    if existing:
        if severity.get(status, 1) <= severity.get(existing["status"], 1):
            return
        conn.execute("UPDATE safety_events SET status=? WHERE id=?", (status, event_id))
    else:
        conn.execute("INSERT INTO safety_events VALUES (?,?,?,?)", (event_id, platform, iso(now), status))
    conn.execute("INSERT OR IGNORE INTO collection_safety(platform,updated_at) VALUES (?,?)", (platform, iso(now)))
    current = dict(conn.execute("SELECT * FROM collection_safety WHERE platform=?", (platform,)).fetchone())
    if status in {"ok", "partial"}:
        # A late successful response must never undo an explicit/manual hold.
        conn.execute("UPDATE collection_safety SET failures=0,updated_at=? WHERE platform=?", (iso(now), platform))
        return
    failures = max(1, current["failures"] + (0 if existing else 1))
    hold = status in {"needs_login", "verification_required", "access_denied", "adapter_unmatched"} or failures >= 3
    notes = {"lease_expired": "上轮采集未在租约内回传，已延长自动采集间隔",
             "needs_login": "请在浏览器完成登录后，手动恢复此平台",
             "verification_required": "网站要求人工验证；已暂停，处理后再手动恢复",
             "access_denied": "网站拒绝访问（HTTP 403）；已暂停，请人工检查",
             "adapter_unmatched": "页面适配未匹配；已暂停，请校准选择器后恢复",
             "rate_limited": "网站提示请求过频（HTTP 429 或页面提示）；正在退避"}
    reason = notes.get(status, "采集失败，已延长下次访问间隔")
    if failures >= 3:
        reason += "；连续异常达到 3 次，需人工恢复"
    delay = max(retry_after_seconds, min(43200, (3600 if status == "rate_limited" else 1800) * (2 ** min(failures - 1, 5))))
    deadline = iso(now + timedelta(seconds=delay))
    until = max(current["next_allowed_at"] or "", deadline)
    manual_until = current["manual_next_allowed_at"]
    if status != "lease_expired":
        manual_until = max(manual_until or "", deadline)
    conn.execute("""UPDATE collection_safety
                    SET manual_hold=?,failures=?,reason=?,next_allowed_at=?,updated_at=?,manual_next_allowed_at=?
                    WHERE platform=?""",
                 (bool(current["manual_hold"]) or hold, failures, reason, until, iso(now), manual_until, platform))
    result = json.dumps({"status": "failed", "cancelled": True, "message": "安全防护取消待领取任务：" + reason}, ensure_ascii=False)
    conn.execute("UPDATE jobs SET status='failed',finished_at=?,result_json=? WHERE platform=? AND status='pending' AND reason<>'check'", (iso(now), result, platform))
