"""Loopback-only authenticated API and a dependency-free local dashboard."""
from __future__ import annotations

import base64
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from pathlib import Path
import re
import secrets
import socket
import time
from urllib.parse import urlsplit, parse_qs

from . import __version__
from .pairing import LIFETIME, PairingCodes
from .safety import CollectionDeferred
from .thumbnails import ThumbnailCache

LOG = logging.getLogger("cartwatch")
ASSETS = Path(__file__).resolve().parent.parent / "dashboard"
MAX_BODY = 2 * 1024 * 1024
SESSION_SECONDS = 30 * 24 * 60 * 60


class LocalServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = not hasattr(socket, "SO_EXCLUSIVEADDRUSE")

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def __init__(self, config, store, scheduler, port=None):
        self.config = config
        self.store = store
        self.thumbnails = ThumbnailCache(config.data_dir)
        self.scheduler = scheduler
        super().__init__(("127.0.0.1", port if port is not None else config.get()["port"]), Handler)
        self.pairing = PairingCodes(self.server_address[1])

    def server_close(self):
        if hasattr(self, "pairing"):
            self.pairing.close()
        self.thumbnails.close()
        super().server_close()


class Handler(BaseHTTPRequestHandler):
    server_version = "CartWatch/" + __version__

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, fmt, *args):
        # Never print URLs, auth tokens, body, user titles or browser headers.
        LOG.debug("HTTP %s", self.command)

    def _origin_ok(self):
        port = self.server.server_address[1]
        origin = self.headers.get("Origin", "")
        return not origin or origin in {f"http://127.0.0.1:{port}", f"http://localhost:{port}"} or bool(re.fullmatch(r"chrome-extension://[a-p]{32}", origin))

    def _host_ok(self):
        port = self.server.server_address[1]
        return self.headers.get("Host", "") in {f"127.0.0.1:{port}", f"localhost:{port}"}

    def _headers(self, status, content_type="application/json; charset=utf-8", length=0):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        origin = self.headers.get("Origin")
        if origin and self._origin_ok():
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.end_headers()

    def _json(self, value, status=200):
        body = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self._headers(status, length=len(body))
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _session_mac(self, token, value):
        message = "cartwatch-dashboard\n" + self.headers["Host"] + "\n" + value
        return hmac.digest(token.encode(), message.encode(), "sha256").hex()

    def _authorize(self, *, allow_session=True):
        if not self._host_ok() or not self._origin_ok():
            self._json({"error": "只允许本机页面和已配对插件访问"}, 403)
            return False
        auth = self.headers.get("Authorization", "")
        token = self.server.config.get()["token"]
        if hmac.compare_digest(auth.encode(), ("Bearer " + token).encode()):
            return True
        path = urlsplit(self.path).path
        if allow_session and not path.startswith("/api/v1/jobs/") and not path.endswith("/signal"):
            match = re.fullmatch(r"Session (\d{10}\.[a-f0-9]{32})\.([a-f0-9]{64})", auth)
            origin = self.headers.get("Origin")
            if match and (not origin or origin == "http://" + self.headers["Host"]):
                value, signature = match.groups()
                if int(value.split(".", 1)[0]) > time.time() and hmac.compare_digest(signature, self._session_mac(token, value)):
                    return True
        self._json({"error": "需要本机配对码", "code": "unauthorized"}, 401)
        return False

    def _body(self):
        if self.headers.get("Transfer-Encoding"):
            raise ValueError("不接受分块请求")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as exc:
            raise ValueError("请求长度无效") from exc
        if not 0 < length <= MAX_BODY:
            raise ValueError("请求应为非空 JSON，且小于 2 MiB")
        if self.headers.get_content_type() != "application/json":
            raise ValueError("请求类型须为 application/json")
        value = json.loads(self.rfile.read(length).decode("utf-8"), parse_constant=lambda x: (_ for _ in ()).throw(ValueError("非有限数字")))
        if not isinstance(value, dict):
            raise ValueError("请求须为 JSON 对象")
        return value

    def do_OPTIONS(self):
        if not self._host_ok() or not self._origin_ok():
            return self._json({"error": "Origin 不允许"}, 403)
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin", ""))
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Vary", "Origin")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if not self._host_ok() or not self._origin_ok():
            return self._json({"error": "本机请求校验失败"}, 403)
        path = urlsplit(self.path).path
        if path == "/health":
            return self._json({"ok": True, "app": "CartWatch", "version": __version__})
        static = {"/": ("index.html", "text/html; charset=utf-8"), "/app.js": ("app.js", "text/javascript; charset=utf-8"), "/style.css": ("style.css", "text/css; charset=utf-8")}
        icons = {"/brand.png": ("cartwatch-128.png", "image/png"), "/ui-icons.svg": ("interface.svg", "image/svg+xml")}
        if path in icons:
            filename, mime = icons[path]
            body = (ASSETS.parent / "extension/icons" / filename).read_bytes()
            self._headers(200, mime, len(body))
            self.wfile.write(body)
            return
        if path in static:
            name, mime = static[path]
            body = (ASSETS / name).read_bytes()
            self._headers(200, mime, len(body))
            self.wfile.write(body)
            return
        if not path.startswith("/api/v1/"):
            return self._json({"error": "接口不存在"}, 404)
        if not self._authorize():
            return
        try:
            store = self.server.store
            if path == "/api/v1/timeline":
                query = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
                if "hours" not in query or set(query) - {"hours", "item_id", "end"} or any(len(v) != 1 for v in query.values()):
                    raise ValueError("时间轴参数无效")
                if "item_id" in query and not re.fullmatch(r"[a-f0-9]{32}", query["item_id"][0]):
                    raise ValueError("商品编号无效")
                if "end" in query and ("item_id" not in query or not query["end"][0]):
                    raise ValueError("结束时间仅用于核对同一批变价记录")
                return self._json(store.timeline(int(query["hours"][0]), self.server.config.get()["scan_interval_minutes"],
                    item_id=query.get("item_id", [None])[0], end=query.get("end", [None])[0]))
            match = re.fullmatch(r"/api/v1/items/([a-f0-9]{32})/thumbnail", path)
            if match:
                data = self.server.thumbnails.get(store, match.group(1))
                return self._json({"image": "data:image/png;base64," + base64.b64encode(data).decode("ascii") if data else None})
            if path == "/api/v1/items":
                return self._json({"items": store.list_items(self.server.config.get()["scan_interval_minutes"])})
            if path == "/api/v1/state":
                return self._json({"version": __version__, "extension_protocol": 3, "items": store.list_items(self.server.config.get()["scan_interval_minutes"]), "jobs": store.list_jobs(), "problem_log": store.problem_log(), "config": self.server.config.public(), "extension_last_seen": store.extension_last_seen(), "agent_status": self.server.scheduler.status(), "safety": store.safety_status(), "health": self.server.scheduler.health(), "notices": self.server.scheduler.runtime.public(), "maintenance": self.server.scheduler.maintenance.public(), "maintenance_running": self.server.scheduler.maintenance_lock.locked()})
            match = re.fullmatch(r"/api/v1/items/([\w-]+)/history", path)
            if match:
                return self._json({"observations": store.history(match.group(1))})
            match = re.fullmatch(r"/api/v1/items/([\w-]+)/trend", path)
            if match:
                query = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
                if set(query) - {"hours", "start", "end", "bucket_minutes"} or any(len(v) != 1 for v in query.values()):
                    raise ValueError("趋势查询包含重复或未知参数")
                options = {key: values[0] for key, values in query.items()}
                for key in ("hours", "bucket_minutes"):
                    if key in options:
                        options[key] = int(options[key])
                return self._json(store.trend(match.group(1), **options, expected_interval_minutes=self.server.config.get()["scan_interval_minutes"]))
            if path == "/api/v1/safety":
                return self._json(store.safety_status())
            if path == "/api/v1/health":
                return self._json(self.server.scheduler.health())
            if path == "/api/v1/maintenance":
                return self._json(self.server.scheduler.maintenance.public() | {"running": self.server.scheduler.maintenance_lock.locked()})
            if path == "/api/v1/config":
                return self._json(self.server.config.public())
            if path == "/api/v1/report":
                return self._json(store.build_report(self.server.config.get()["reports"]["since_hours"], expected_interval_minutes=self.server.config.get()["scan_interval_minutes"]))
            if path == "/api/v1/reports/latest":
                latest = self.server.config.data_dir / "reports/latest.md"
                return self._json({"text": latest.read_text(encoding="utf-8") if latest.exists() else "尚未生成汇报。", "agent_status": self.server.scheduler.status()})
            return self._json({"error": "接口不存在"}, 404)
        except (ValueError, KeyError) as exc:
            return self._json({"error": str(exc)[:400]}, 400)
        except Exception:
            LOG.exception("API read failed")
            return self._json({"error": "本地服务读取失败，请查看日志"}, 500)

    def do_POST(self):
        self._mutate()

    def do_PATCH(self):
        self._mutate()

    def _mutate(self):
        path = urlsplit(self.path).path
        if path == "/api/v1/pairing/redeem" and self.command == "POST":
            if not self._host_ok() or not self._origin_ok():
                return self._json({"error": "只允许本机连接"}, 403)
            try:
                body = self._body()
            except ValueError as exc:
                return self._json({"error": str(exc)}, 400)
            if set(body) != {"code"} or not self.server.pairing.redeem(body["code"]):
                return self._json({"error": "临时连接码已失效，请重新获取"}, 401)
            return self._json({"token": self.server.config.get()["token"]})
        if not self._authorize(allow_session=path not in {"/api/v1/session", "/api/v1/pairing/issue"}):
            return
        try:
            body = self._body()
            store = self.server.store
            if self.command == "POST":
                if path == "/api/v1/pairing/issue":
                    if body:
                        raise ValueError("临时连接码请求不接受额外字段")
                    return self._json({"code": self.server.pairing.issue(), "expires_in": LIFETIME})
                if path == "/api/v1/session":
                    if self.headers.get("Origin") != "http://" + self.headers["Host"]:
                        return self._json({"error": "请在本机控制台建立浏览器连接"}, 403)
                    if body:
                        raise ValueError("浏览器连接请求不接受额外字段")
                    value = f"{int(time.time()) + SESSION_SECONDS}.{secrets.token_hex(16)}"
                    return self._json({"session": value + "." + self._session_mac(self.headers["Authorization"][7:], value)})
                if path == "/api/v1/scan":
                    platform = body.get("platform")
                    if platform not in {"jd", "taobao"}:
                        raise ValueError("platform 须为 jd 或 taobao")
                    mode = body.get("mode", "scan")
                    if mode not in {"scan", "check"}:
                        raise ValueError("mode 须为 scan 或 check")
                    return self._json({"job": store.enqueue_job(platform, reason="check" if mode == "check" else "manual")})
                if path == "/api/v1/jobs/claim":
                    worker = body.get("worker_id")
                    if not isinstance(worker, str) or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,120}", worker):
                        raise ValueError("worker_id 无效")
                    cfg = self.server.config.get()
                    disabled = [p for p, enabled in cfg["platforms"].items()
                                if not cfg["scan_enabled"] or not enabled]
                    store.cancel_pending_scheduled(disabled)
                    store.heartbeat(worker, {"protocol": body.get("protocol"),
                                             "approved_platforms": body.get("platforms"),
                                             "platform_setup": body.get("platform_setup"),
                                             "extension_id": body.get("extension_id"),
                                             "ruleset_digest": body.get("ruleset_digest")} if body.get("protocol") == 3 else {})
                    from datetime import datetime, timezone
                    # Old extensions must be reloaded; they cannot silently
                    # collect with an unaccepted pre-upgrade rule set.
                    if body.get("protocol") != 3:
                        return self._json({"job": None, "upgrade_required": True,
                                           "message": "请重新加载0.3.0或更高版本插件，并完成采集检查"})
                    return self._json({"job": store.claim_job(worker, body.get("platforms", []), body.get("check_job_id")),
                                       "server_time": datetime.now(timezone.utc).isoformat(), "protocol": 3,
                                       "job_diagnostics": True, "tab_close_cancellation": True})
                match = re.fullmatch(r"/api/v1/jobs/([\w-]+)/diagnostics", path)
                if match:
                    if set(body) != {"worker_id", "sample"} or not isinstance(body["sample"], dict):
                        raise ValueError("采集诊断格式无效")
                    store.record_job_diagnostics(match.group(1), body["worker_id"], body["sample"])
                    return self._json({"ok": True})
                match = re.fullmatch(r"/api/v1/jobs/([\w-]+)/result", path)
                if match:
                    result = store.finish_job(match.group(1), body)
                    if result.get("accepted") and not result.get("duplicate") and any(row.get("image_url") for row in body.get("items", []) if isinstance(row, dict)):
                        self.server.thumbnails.schedule(store)
                    return self._json(result)
                match = re.fullmatch(r"/api/v1/safety/(jd|taobao)/(resume|signal)", path)
                if match:
                    if match.group(2) == "resume":
                        result = store.resume_platform(match.group(1))
                        return self._json(result)
                    return self._json(store.safety_signal(match.group(1), body.get("job_id"), body.get("event_id"),
                                                          body.get("status"), body.get("retry_after_seconds", 0)))
                if path == "/api/v1/backups/run":
                    queued = self.server.scheduler.request_maintenance()
                    return self._json({"queued": queued, **({} if queued else {"error": "已有备份任务正在运行"})}, 202 if queued else 409)
                if path == "/api/v1/notifications/test":
                    return self._json(self.server.scheduler.runtime.test_notification())
                if path == "/api/v1/reports/run":
                    queued = self.server.scheduler.request_report()
                    return self._json({"queued": queued}, 202 if queued else 409)
            if self.command == "PATCH":
                match = re.fullmatch(r"/api/v1/items/([\w-]+)", path)
                if match:
                    if set(body) - {"watch", "target_fen", "priority"}:
                        raise ValueError("只允许修改价格提醒、目标价和重点关注")
                    return self._json(store.update_item(match.group(1), body))
                if path == "/api/v1/config":
                    result = self.server.config.update(body)
                    if set(body) & {"scan_interval_minutes", "platforms", "scan_enabled"}:
                        self.server.scheduler.reset_scans()
                    return self._json(result)
            return self._json({"error": "接口不存在"}, 404)
        except CollectionDeferred as exc:
            return self._json({"error": str(exc), "code": "collection_deferred", "safety": exc.state}, 429)
        except (ValueError, TypeError, KeyError, UnicodeDecodeError) as exc:
            return self._json({"error": str(exc)[:400]}, 400)
        except Exception:
            LOG.exception("API write failed")
            return self._json({"error": "本地服务操作失败，请查看日志"}, 500)
