"""Small local backups and bounded report retention; never deletes price history."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from .locking import acquire
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
import threading
import time
import uuid
import zipfile

from . import __version__
from .config import atomic_json, validate, with_defaults
from .trends import parse_time, stamp

BACKUP_NAME = re.compile(r"backup-\d{8}T\d{6}Z-[a-f0-9]{8}\.zip")
REPORT_NAME = re.compile(r"\d{8}T\d{6}Z-[a-f0-9]{8}")
PAYLOAD = {"cartwatch.sqlite3", "config.json", "schedule-state.json", "runtime-state.json"}
MAX_RESTORE_BYTES = 512 * 1024 * 1024


@contextmanager
def process_lock(path: Path):
    with path.open("a+") as stream:
        os.chmod(path, 0o600)
        try:
            acquire(stream)
        except BlockingIOError as exc:
            raise ValueError("已有备份或清理任务在运行，请稍后重试") from exc
        yield


def database_check(path: Path) -> dict:
    # Read-only, no execution of user SQL or extensions from a backup.
    conn = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)
    try:
        conn.execute("PRAGMA trusted_schema=OFF")
        if conn.execute("PRAGMA quick_check").fetchone()[0] != "ok" or conn.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("备份数据库完整性检查失败")
        return {name: conn.execute("SELECT COUNT(*) FROM " + name).fetchone()[0]
                for name in ("items", "observations", "jobs")}
    finally:
        conn.close()


def verify_backup(path: Path, destination: Path) -> dict:
    """Validate untrusted archive contents and fail with a readable error."""
    try:
        return _verify_backup(path, destination)
    except (zipfile.BadZipFile, UnicodeDecodeError, json.JSONDecodeError, sqlite3.Error, RuntimeError) as exc:
        raise ValueError("备份损坏或格式不受支持；未恢复数据") from exc


def _verify_backup(path: Path, destination: Path) -> dict:
    """Validate whitelist, hashes, SQLite and config into an empty scratch folder."""
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        names = [e.filename for e in entries]
        if len(names) != len(set(names)) or not {"manifest.json", "config.json", "cartwatch.sqlite3"} <= set(names) or set(names) - (PAYLOAD | {"manifest.json"}):
            raise ValueError("备份内容不符合白名单，拒绝恢复")
        if sum(e.file_size for e in entries) > MAX_RESTORE_BYTES:
            raise ValueError("备份超过512 MiB恢复上限，需人工检查")
        manifest = json.loads(archive.read("manifest.json"))
        if not isinstance(manifest, dict) or manifest.get("schema") != 1 or not isinstance(manifest.get("sha256"), dict) or set(manifest["sha256"]) != set(names) - {"manifest.json"}:
            raise ValueError("备份清单不完整")
        for name in names:
            if name == "manifest.json":
                continue
            raw = archive.read(name)
            if hashlib.sha256(raw).hexdigest() != manifest["sha256"][name]:
                raise ValueError("备份校验和不匹配：" + name)
            target = destination / name
            with target.open("xb") as stream:
                os.chmod(target, 0o600)
                stream.write(raw)
        config = with_defaults(json.loads((destination / "config.json").read_text(encoding="utf-8")))
        validate(config)
        counts = database_check(destination / "cartwatch.sqlite3")
        if counts != manifest.get("counts"):
            raise ValueError("恢复记录数与备份清单不一致")
        for name in ("schedule-state.json", "runtime-state.json"):
            if (destination / name).exists() and not isinstance(json.loads((destination / name).read_text(encoding="utf-8")), dict):
                raise ValueError("恢复状态文件格式不正确")
        return manifest


def restore_backup(archive_path: Path, destination: Path) -> dict:
    """Restore only into a NEW directory; disable automatic actions for review."""
    archive_path = archive_path.expanduser().resolve(strict=True)
    destination = destination.expanduser().absolute()
    if destination.exists() or destination.is_symlink():
        raise ValueError("恢复目录必须尚不存在；不会覆盖正在使用的数据")
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.parent.is_symlink():
        raise ValueError("恢复目录父级不能为符号链接")
    with tempfile.TemporaryDirectory(prefix=".cw-restore-", dir=destination.parent) as temporary:
        staging = Path(temporary) / "data"
        staging.mkdir(mode=0o700)
        manifest = verify_backup(archive_path, staging)
        config_path = staging / "config.json"
        cfg = with_defaults(json.loads(config_path.read_text(encoding="utf-8")))
        cfg["scan_enabled"] = False
        cfg["reports"]["enabled"] = False
        cfg["agent"]["enabled"] = False
        atomic_json(config_path, cfg)
        # A restored runtime cannot claim that an interrupted report completed.
        schedule_path = staging / "schedule-state.json"
        if schedule_path.exists():
            schedule = json.loads(schedule_path.read_text(encoding="utf-8"))
            schedule["next_scans"] = {}
            if isinstance(schedule.get("agent_status"), dict) and schedule["agent_status"].get("status") == "running":
                schedule["agent_status"] = {"status": "failed", "error": "从备份恢复；上一轮报告完成状态未知。"}
            atomic_json(schedule_path, schedule)
        # Pending work is invalid after a restore, but retain leases/budgets/holds.
        connection = sqlite3.connect(staging / "cartwatch.sqlite3")
        try:
            connection.execute("UPDATE jobs SET status='expired' WHERE status IN ('pending','running')")
            connection.commit()
        finally:
            connection.close()
        if destination.exists():
            raise ValueError("恢复目录已被其他进程创建，已停止")
        staging.rename(destination)
    return {"destination": str(destination), "counts": manifest["counts"], "automatic_actions_disabled": True,
            "detail": "原数据未覆盖；定时采集、定时汇报和Agent已关闭，安全暂停和预算仍保留。请先核对数据。"}


class Maintenance:
    def __init__(self, store, config):
        self.store, self.config = store, config
        self.root = config.data_dir
        self.path = self.root / "maintenance-state.json"
        self.lock = threading.RLock()
        try:
            self.data = json.loads(self.path.read_text(encoding="utf-8"))
            if not isinstance(self.data, dict):
                raise ValueError("invalid state")
        except (FileNotFoundError, ValueError):
            self.data = {}

    def public(self):
        with self.lock:
            try:
                persisted = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(persisted, dict):
                    self.data = persisted
            except (FileNotFoundError, ValueError):
                pass
            value = json.loads(json.dumps(self.data))
        folder = self.root / "backups"
        value["directory"] = str(folder)
        value["backups"] = []
        for path in sorted(folder.glob("backup-*.zip"), reverse=True):
            try:
                if BACKUP_NAME.fullmatch(path.name) and path.is_file() and not path.is_symlink():
                    value["backups"].append({"name": path.name, "bytes": path.stat().st_size})
            except FileNotFoundError:
                pass  # A concurrent retention pass may have just removed it.
        value["backups"] = value["backups"][:30]
        return value

    def due(self, now=None):
        now = now or datetime.now(timezone.utc)
        if not self.config.get()["maintenance"]["enabled"]:
            return False
        state = self.public()
        previous = state.get("last_attempt")
        delay = 3600 if state.get("error") else 86400
        try:
            age = (now - parse_time(previous)).total_seconds() if previous else None
        except (ValueError, TypeError):
            age = None
        return age is None or age < -300 or age >= delay

    def run(self, now=None):
        now = now or datetime.now(timezone.utc)
        with process_lock(self.root / "maintenance.lock"):
            with self.lock:
                self.data["last_attempt"] = stamp(now)
            try:
                backup = self._backup(now)
                cleaned = self._prune(now)
                with self.lock:
                    self.data.update({"last_attempt": stamp(now), "last_backup": backup, "last_cleanup": cleaned})
                    self.data.pop("error", None)
                    atomic_json(self.path, self.data)
                return backup
            except Exception as exc:
                with self.lock:
                    self.data["last_attempt"] = stamp(now)
                    self.data["error"] = type(exc).__name__ + ": " + str(exc)[:300]
                    atomic_json(self.path, self.data)
                raise

    def _backup(self, now):
        backups = self.root / "backups"
        if backups.is_symlink():
            raise ValueError("备份目录不能为符号链接")
        backups.mkdir(mode=0o700, exist_ok=True)
        os.chmod(backups, 0o700)
        name = "backup-" + now.strftime("%Y%m%dT%H%M%SZ") + "-" + uuid.uuid4().hex[:8] + ".zip"
        with tempfile.TemporaryDirectory(prefix=".cw-backup-", dir=backups) as temporary:
            staging = Path(temporary)
            target = staging / "cartwatch.sqlite3"
            deadline = time.monotonic() + 30
            def progress(*args):
                if time.monotonic() > deadline:
                    raise TimeoutError("数据库备份超过30秒，本次未发布备份")
            with self.store._connection() as source:
                dest = sqlite3.connect(target)
                try:
                    source.backup(dest, pages=256, progress=progress, sleep=0.05)
                finally:
                    dest.close()
            os.chmod(target, 0o600)
            counts = database_check(target)
            cfg = self.config.get()
            atomic_json(staging / "config.json", cfg)
            for filename in ("schedule-state.json", "runtime-state.json"):
                path = self.root / filename
                if path.is_file() and not path.is_symlink():
                    value = json.loads(path.read_text(encoding="utf-8"))
                    if not isinstance(value, dict):
                        raise ValueError("状态文件不是JSON对象")
                    atomic_json(staging / filename, value)
            payload = [p for p in staging.iterdir() if p.name in PAYLOAD]
            if sum(p.stat().st_size for p in payload) > MAX_RESTORE_BYTES - 1024*1024:
                raise ValueError("备份体积超过内置恢复上限；未生成不可恢复的备份")
            manifest = {"schema": 1, "version": __version__, "created_at": stamp(now), "counts": counts,
                        "sha256": {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in payload}}
            atomic_json(staging / "manifest.json", manifest)
            pending = staging / "bundle.zip"
            with zipfile.ZipFile(pending, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                for path in payload + [staging / "manifest.json"]:
                    archive.write(path, path.name)
            os.chmod(pending, 0o600)
            # Re-read the published representation, not just the source SQLite file.
            verify_dir = staging / "verify"
            verify_dir.mkdir(mode=0o700)
            verify_backup(pending, verify_dir)
            os.replace(pending, backups / name)
        return {"name": name, "created_at": stamp(now), "counts": counts, "verified": True}

    def _prune(self, now):
        cfg = self.config.get()["maintenance"]
        backups = sorted([p for p in (self.root / "backups").iterdir() if BACKUP_NAME.fullmatch(p.name) and p.is_file() and not p.is_symlink()], key=lambda p: p.name, reverse=True)
        removed_backups = 0
        for path in backups[cfg["backup_keep"]:]:
            path.unlink(); removed_backups += 1
        # Same lock as Agent/CLI report generation. Never delete an active bundle.
        from .agent import _report_lock
        reports = self.root / "reports"
        reports.mkdir(mode=0o700, exist_ok=True)
        removed_reports, skipped = 0, False
        try:
            with _report_lock(reports):
                bundles = sorted([p for p in reports.iterdir() if REPORT_NAME.fullmatch(p.name) and p.is_dir() and not p.is_symlink()], key=lambda p: p.name, reverse=True)
                protected = set()
                try:
                    latest = json.loads((reports / "latest-status.json").read_text(encoding="utf-8"))
                    if not isinstance(latest, dict):
                        raise ValueError("报告状态格式不正确")
                    for key in ("report_json", "output_file", "data_report", "prompt_file"):
                        if isinstance(latest.get(key), str) and latest[key]:
                            protected.add(Path(latest[key]).parent.name)
                except (FileNotFoundError, ValueError):
                    pass
                for index, path in enumerate(bundles):
                    try:
                        age = now - datetime.strptime(path.name[:16], "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
                    except ValueError:
                        continue  # A nonstandard folder is not ours to remove.
                    if path.name not in protected and (index >= cfg["report_max_count"] or age > timedelta(days=cfg["report_keep_days"])):
                        shutil.rmtree(path); removed_reports += 1
        except RuntimeError:
            skipped = True
        return {"at": stamp(now), "backups_removed": removed_backups, "reports_removed": removed_reports, "reports_busy": skipped}
