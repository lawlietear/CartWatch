"""Private local configuration. No third-party dependencies."""
from __future__ import annotations

import copy
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import threading
from zoneinfo import ZoneInfo

from .locking import acquire

DEFAULTS = {
    "version": 1, "port": 8766,
    "scan_interval_minutes": 120,
    "platforms": {"jd": True, "taobao": True}, "scan_enabled": True,
    "reports": {"enabled": True, "timezone": "Asia/Shanghai", "times": ["09:00", "20:30"], "since_hours": 24, "mode": "daily", "interval_minutes": 60},
    "notifications": {"enabled": True, "notify_macos": True},
    "maintenance": {"enabled": True, "backup_keep": 7, "report_keep_days": 30, "report_max_count": 800},
    "agent": {"enabled": False, "command": [], "timeout_seconds": 180, "stdin_prompt": True, "notify_macos": True},
}


def default_data_dir() -> Path:
    if os.name == "nt":
        root = Path(__file__).resolve().parents[1]
        if root.name == "app" and root.parent.name == "runtime":
            return root.parent / "data"
        return root / "runtime" / "data"
    if sys.platform == "darwin":
        return Path.home() / "Library/Application Support/CartWatch/data"
    return Path.home() / ".local/share/cartwatch"


def atomic_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=".cartwatch-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            if os.name != "nt":
                os.fchmod(stream.fileno(), 0o600)
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def with_defaults(value: dict) -> dict:
    """Add new schedule fields in memory; keep old tokens and user choices."""
    if isinstance(value, dict) and isinstance(value.get("reports"), dict):
        value = copy.deepcopy(value)
        value["reports"] = {**DEFAULTS["reports"], **value["reports"]}
    if isinstance(value, dict):
        value = copy.deepcopy(value)
        for name in ("notifications", "maintenance"):
            if name not in value:
                value[name] = copy.deepcopy(DEFAULTS[name])
            elif isinstance(value[name], dict):
                value[name] = {**DEFAULTS[name], **value[name]}
    return value


def validate(config: dict) -> None:
    if not isinstance(config, dict) or config.get("version") != 1:
        raise ValueError("配置须为 version=1 的 JSON 对象")
    def boolean(value, label):
        if not isinstance(value, bool):
            raise ValueError(label + " 必须是 true/false")
    port = config.get("port")
    if type(port) is not int or not 1024 <= port <= 65535:
        raise ValueError("port 必须在 1024—65535 之间")
    minutes = config.get("scan_interval_minutes")
    if type(minutes) is not int or not 15 <= minutes <= 1440:
        raise ValueError("扫描间隔必须为 15—1440 分钟")
    boolean(config.get("scan_enabled"), "scan_enabled")
    platforms = config.get("platforms")
    if not isinstance(platforms, dict) or set(platforms) != {"jd", "taobao"}:
        raise ValueError("platforms 只包含 jd 与 taobao")
    for value in platforms.values():
        boolean(value, "platform")
    reports = config.get("reports")
    if not isinstance(reports, dict):
        raise ValueError("reports 格式不正确")
    boolean(reports.get("enabled"), "reports.enabled")
    if reports.get("mode", "daily") not in ("daily", "interval"):
        raise ValueError("汇报模式须为 daily 或 interval")
    report_interval = reports.get("interval_minutes", 60)
    if type(report_interval) is not int or not 60 <= report_interval <= 1440:
        raise ValueError("循环汇报间隔须为 60—1440 分钟")
    try:
        ZoneInfo(reports.get("timezone", ""))
    except (ValueError, TypeError, KeyError) as exc:
        raise ValueError("汇报时区无效") from exc
    times = reports.get("times")
    if not isinstance(times, list) or not 1 <= len(times) <= 8:
        raise ValueError("每天须设置 1—8 个汇报时间")
    if any(not isinstance(t, str) or not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", t) for t in times):
        raise ValueError("汇报时间采用 HH:MM 格式")
    if len(set(times)) != len(times):
        raise ValueError("汇报时间不能重复")
    hours = reports.get("since_hours")
    if type(hours) is not int or not 1 <= hours <= 168:
        raise ValueError("汇报范围必须为 1—168 小时")
    token = config.get("token")
    if not isinstance(token, str) or len(token) < 32:
        raise ValueError("配对密钥缺失或过短")
    for name in ("notifications", "maintenance"):
        values = config.get(name, DEFAULTS[name])
        if not isinstance(values, dict) or set(values) != set(DEFAULTS[name]):
            raise ValueError(name + " 字段不正确")
        boolean(values["enabled"], name + ".enabled")
    boolean(config.get("notifications", DEFAULTS["notifications"])["notify_macos"], "notifications.notify_macos")
    maintenance = config.get("maintenance", DEFAULTS["maintenance"])
    for key, low, high in (("backup_keep", 1, 30), ("report_keep_days", 1, 365), ("report_max_count", 24, 10000)):
        if type(maintenance[key]) is not int or not low <= maintenance[key] <= high:
            raise ValueError(f"{key} 须为 {low}—{high} 的整数")
    agent = config.get("agent")
    if not isinstance(agent, dict):
        raise ValueError("agent 格式不正确")
    boolean(agent.get("enabled"), "agent.enabled")
    boolean(agent.get("stdin_prompt", True), "agent.stdin_prompt")
    boolean(agent.get("notify_macos", True), "agent.notify_macos")
    cmd = agent.get("command")
    if not isinstance(cmd, list) or len(cmd) > 80 or any(not isinstance(v, str) or "\0" in v for v in cmd):
        raise ValueError("agent.command 必须为参数字符串数组")
    if agent["enabled"] and (not cmd or not Path(cmd[0]).is_absolute()):
        raise ValueError("已启用的 Agent 命令必须使用可执行程序绝对路径")
    timeout = agent.get("timeout_seconds", 180)
    if type(timeout) is not int or not 5 <= timeout <= 600:
        raise ValueError("Agent 超时必须为 5—600 秒")


class Config:
    def __init__(self, data_dir: Path | str):
        self.data_dir = Path(data_dir).expanduser().resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.data_dir, 0o700)
        self.path = self.data_dir / "config.json"
        self.lock = threading.RLock()
        # The service, installer and pairing CLI may start together. Use the
        # same process lock as updates so first-run callers share one secret.
        with (self.data_dir / "config.lock").open("a+") as lock_file:
            acquire(lock_file, wait=True)
            if self.path.exists():
                value = with_defaults(json.loads(self.path.read_text(encoding="utf-8")))
            else:
                value = copy.deepcopy(DEFAULTS)
                value["token"] = secrets.token_urlsafe(32)
                validate(value)
                atomic_json(self.path, value)
        validate(value)
        os.chmod(self.path, 0o600)

    def get(self) -> dict:
        with self.lock, (self.data_dir / "config.lock").open("a+") as lock_file:
            acquire(lock_file, wait=True)
            return self._read()

    def _read(self) -> dict:
        value = with_defaults(json.loads(self.path.read_text(encoding="utf-8")))
        validate(value)
        return value

    def public(self) -> dict:
        value = self.get()
        return {k: value[k] for k in ("port", "scan_interval_minutes", "platforms", "scan_enabled", "reports", "notifications", "maintenance")} | {"agent_enabled": value["agent"]["enabled"]}

    def update(self, changes: dict, *, local: bool = False) -> dict:
        if not isinstance(changes, dict):
            raise ValueError("设置应为 JSON 对象")
        allowed = {"scan_interval_minutes", "platforms", "scan_enabled", "reports", "notifications", "maintenance"}
        if local:
            allowed |= {"agent", "port"}
        if set(changes) - allowed:
            raise ValueError("存在不允许通过此入口修改的配置项")
        with self.lock, (self.data_dir / "config.lock").open("a+") as lock_file:
            acquire(lock_file, wait=True)
            candidate = self._read()
            for key, value in changes.items():
                if key in {"platforms", "reports", "agent", "notifications", "maintenance"}:
                    if not isinstance(value, dict):
                        raise ValueError(key + " 须为对象")
                    permitted = set(DEFAULTS[key])
                    if set(value) - permitted:
                        raise ValueError(key + " 存在未知字段")
                    candidate[key].update(value)
                else:
                    candidate[key] = value
            validate(candidate)
            atomic_json(self.path, candidate)
        return self.public()
