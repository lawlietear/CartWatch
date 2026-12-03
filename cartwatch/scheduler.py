"""Persistent, bounded scheduling. Missed runs never build a scan backlog."""
from __future__ import annotations

from datetime import datetime, timezone
import json
import math
import threading
import uuid
from zoneinfo import ZoneInfo

from .config import atomic_json
from .safety import CollectionDeferred
from .runtime import Runtime, health_snapshot
from .maintenance import Maintenance


class Scheduler:
    def __init__(self, store, config):
        self.store = store
        self.config = config
        self.stop_event = threading.Event()
        self.state_lock = threading.RLock()
        self.report_lock = threading.Lock()
        self.state_path = config.data_dir / "schedule-state.json"
        try:
            self.state = json.loads(self.state_path.read_text(encoding="utf-8"))
            if not isinstance(self.state, dict):
                raise ValueError("schedule state must be an object")
            for name in ("next_scans", "last_slots", "agent_status"):
                if not isinstance(self.state.get(name, {}), dict):
                    raise ValueError(f"invalid {name}")
            next_report = self.state.get("next_report", 0)
            if type(next_report) not in (int, float) or not math.isfinite(next_report):
                raise ValueError("invalid next report timestamp")
            for key, value in self.state.get("next_scans", {}).items():
                if key not in {"jd", "taobao"} or type(value) not in (int, float) or not math.isfinite(value):
                    raise ValueError("invalid next scan timestamp")
            if any(not isinstance(value, str) for value in self.state.get("last_slots", {}).values()):
                raise ValueError("invalid report slot")
        except FileNotFoundError:
            self.state = {"next_scans": {}, "last_slots": {}, "agent_status": {"status": "not_run"}}
        except (json.JSONDecodeError, ValueError) as exc:
            backup = self.state_path.with_name(f"schedule-state.corrupt-{uuid.uuid4().hex[:8]}.json")
            self.state_path.replace(backup)
            self.state = {"next_scans": {}, "last_slots": {}, "agent_status": {"status": "not_run"},
                          "recovery_notice": f"损坏的调度状态已保留为 {backup.name}，已重新初始化：{exc}"}
        self.thread = None
        self.report_thread = None
        self.maintenance_thread = None
        self.maintenance_lock = threading.Lock()
        self.runtime = Runtime(config)
        self.maintenance = Maintenance(store, config)
        self.started_at = datetime.now(timezone.utc).isoformat()

    def health(self):
        with self.state_lock:
            state = json.loads(json.dumps(self.state))
        return health_snapshot(self.store, self.config.get(), self.status(), state,
                               self.maintenance.public(), self.started_at)

    def request_maintenance(self) -> bool:
        if self.stop_event.is_set() or not self.maintenance_lock.acquire(blocking=False):
            return False
        def work():
            try:
                self.maintenance.run()
            except Exception:
                import logging
                logging.getLogger("cartwatch").exception("Maintenance failed")
            finally:
                self.maintenance_lock.release()
        try:
            self.maintenance_thread = threading.Thread(target=work, name="cartwatch-backup", daemon=True)
            self.maintenance_thread.start()
        except Exception:
            self.maintenance_lock.release()
            raise
        return True

    def save(self):
        with self.state_lock:
            atomic_json(self.state_path, self.state)

    def status(self):
        with self.state_lock:
            stored = dict(self.state.get("agent_status", {"status": "not_run"}))
            if stored.get("status") == "running" and self.report_lock.locked():
                return stored
            # CLI / an external local agent can generate reports while the web
            # service is running. Reflect their committed status, not stale RAM.
            try:
                latest = json.loads((self.config.data_dir / "reports/latest-status.json").read_text(encoding="utf-8"))
                if not isinstance(latest, dict):
                    raise ValueError("invalid latest report status")
                new_time = latest.get("generated_at", "")
                old_time = stored.get("finished_at", stored.get("started_at", stored.get("generated_at", "")))
                if new_time and (not old_time or datetime.fromisoformat(new_time) >= datetime.fromisoformat(old_time)):
                    return latest
            except (FileNotFoundError, json.JSONDecodeError, ValueError, TypeError):
                pass
            if stored.get("status") == "running":
                return stored | {"status": "failed", "error": "上一轮服务已中断，尚未确认汇报完成；请检查报告文件或重新运行。"}
            return stored

    def start(self):
        if self.thread is not None and self.thread.is_alive():
            return
        self.stop_event.clear()
        self.thread = threading.Thread(target=self._loop, name="cartwatch-scheduler", daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        if self.thread:
            self.thread.join(timeout=3)
        if self.maintenance_thread and self.maintenance_thread is not threading.current_thread():
            self.maintenance_thread.join(timeout=3)
        if self.report_thread and self.report_thread is not threading.current_thread():
            self.report_thread.join(timeout=5)

    def _loop(self):
        while not self.stop_event.is_set():
            try:
                self.tick()
            except Exception as exc:
                # Preserve visible failure; do not silently call a failed scan successful.
                with self.state_lock:
                    self.state["scheduler_error"] = type(exc).__name__ + ": " + str(exc)[:300]
                    try:
                        self.save()
                    except OSError:
                        # Keep the error visible in memory and retry next tick;
                        # a failed diagnostic write must not kill scheduling.
                        pass
            try:
                if self.maintenance.due():
                    self.request_maintenance()
                self.runtime.reconcile(self.health()["issues"])
            except Exception:
                import logging
                logging.getLogger("cartwatch").exception("Health monitoring failed")
            self.stop_event.wait(15)

    def tick(self, now: datetime | None = None):
        now = now or datetime.now(timezone.utc)
        if now.tzinfo is None:
            raise ValueError("scheduler time must include a timezone")
        cfg = self.config.get()
        with self.state_lock:
            settings = {key: cfg[key] for key in ("scan_enabled", "scan_interval_minutes", "platforms")}
            previous_settings = self.state.get("scan_settings")
            if previous_settings is not None and previous_settings != settings:
                self.state["next_scans"] = {}
            self.state["scan_settings"] = settings
            next_scans = self.state.setdefault("next_scans", {})
            if cfg["scan_enabled"]:
                for platform, enabled in cfg["platforms"].items():
                    if enabled and now.timestamp() >= next_scans.get(platform, 0):
                        try:
                            self.store.enqueue_job(platform, reason="scheduled")
                            next_scans[platform] = now.timestamp() + cfg["scan_interval_minutes"] * 60
                        except CollectionDeferred as exc:
                            # Only query local state on the next tick; no queued backlog.
                            wait = exc.state.get("next_allowed_at")
                            next_scans[platform] = max(now.timestamp() + 60,
                                datetime.fromisoformat(wait.replace("Z", "+00:00")).timestamp() if wait else 0)
            local = now.astimezone(ZoneInfo(cfg["reports"]["timezone"]))
            report_settings = {key: cfg["reports"][key] for key in ("enabled", "mode", "interval_minutes")}
            if report_settings != self.state.get("report_settings"):
                self.state["next_report"] = now.timestamp() + cfg["reports"]["interval_minutes"] * 60
                self.state["report_settings"] = report_settings
            if cfg["reports"]["enabled"] and cfg["reports"]["mode"] == "interval":
                due = self.state.get("next_report", 0)
                if now.timestamp() >= due:
                    busy = any(j["status"] in {"pending", "running"} for j in self.store.list_jobs())
                    # Let this interval's scan finish first, but report missing data after five minutes.
                    if (not busy or now.timestamp() - due >= 300) and self.request_report():
                        self.state["next_report"] = now.timestamp() + cfg["reports"]["interval_minutes"] * 60
            if cfg["reports"]["enabled"] and cfg["reports"]["mode"] == "daily":
                last_slots = self.state.setdefault("last_slots", {})
                for time_text in cfg["reports"]["times"]:
                    hour, minute = map(int, time_text.split(":"))
                    scheduled = local.replace(hour=hour, minute=minute, second=0, microsecond=0, fold=0)
                    # Skip nonexistent spring-forward wall times. For a
                    # repeated autumn time, only the first occurrence counts.
                    normalized = scheduled.astimezone(timezone.utc).astimezone(local.tzinfo)
                    if normalized.replace(tzinfo=None) != scheduled.replace(tzinfo=None):
                        continue
                    # At most one catch-up within 30 minutes. Never replay yesterday's tasks.
                    delta = now.timestamp() - scheduled.timestamp()
                    slot = f"{local.date().isoformat()}|{cfg['reports']['timezone']}|{time_text}"
                    already_ran = last_slots.get(time_text) in {slot, scheduled.isoformat()}
                    if 0 <= delta <= 1800 and not already_ran:
                        if self.request_report():
                            last_slots[time_text] = slot
            self.state.pop("scheduler_error", None)
            self.save()

    def reset_scans(self, platform=None):
        with self.state_lock:
            if platform is None:
                self.state["next_scans"] = {}
            else:
                self.state.setdefault("next_scans", {}).pop(platform, None)
            self.save()

    def request_report(self) -> bool:
        if self.stop_event.is_set():
            return False
        if not self.report_lock.acquire(blocking=False):
            return False
        try:
            self.report_thread = threading.Thread(target=self._report, name="cartwatch-report", daemon=True)
            self.report_thread.start()
        except Exception:
            self.report_thread = None
            self.report_lock.release()
            raise
        return True

    def _report(self):
        from .agent import run_report
        started = datetime.now(timezone.utc).isoformat()
        try:
            with self.state_lock:
                self.state["agent_status"] = {"status": "running", "started_at": started, "previous_failed": self.status().get("status") == "failed"}
                self.save()
            cfg = self.config.get()
            report = self.store.build_report(since_hours=cfg["reports"]["since_hours"], expected_interval_minutes=cfg["scan_interval_minutes"])
            result = run_report(self.config.data_dir, report, cfg["agent"], cancel_event=self.stop_event)
            if result.get("status") == "completed":
                self.store.ack_alerts(result.get("alert_ids", []))
            with self.state_lock:
                self.state["agent_status"] = result | {"started_at": started, "finished_at": datetime.now(timezone.utc).isoformat()}
                self.save()
        except Exception as exc:
            with self.state_lock:
                self.state["agent_status"] = {"status": "failed", "error": str(exc)[:400], "started_at": started,
                                              "finished_at": datetime.now(timezone.utc).isoformat()}
                try:
                    self.save()
                except OSError:
                    pass
        finally:
            self.report_lock.release()
