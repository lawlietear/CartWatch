from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import shutil
import signal
import sys

from .config import Config, default_data_dir, validate
from .locking import acquire


@contextmanager
def service_lock(data_dir: Path):
    with (data_dir / "service.lock").open("a+") as stream:
        try:
            acquire(stream)
        except BlockingIOError as exc:
            raise ValueError("同一数据目录的 CartWatch 服务已在运行") from exc
        yield


@contextmanager
def graceful_termination():
    """Let launchctl SIGTERM use the same cleanup path as Ctrl-C."""
    def interrupt(signum, frame):
        raise KeyboardInterrupt
    previous = signal.signal(signal.SIGTERM, interrupt)
    try:
        yield
    finally:
        signal.signal(signal.SIGTERM, previous)


def parser():
    p = argparse.ArgumentParser(description="CartWatch 本地购物车价格监控")
    p.add_argument("--data-dir", type=Path, default=default_data_dir())
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("pairing", help="显示本机配对信息")
    serve = sub.add_parser("serve", help="启动本地服务")
    serve.add_argument("--port", type=int)
    serve.add_argument("--pair-extension", action="store_true", help="为同目录的解压扩展生成一次性连接文件")
    report = sub.add_parser("report", help="读取结构化报告，不调用模型")
    report.add_argument("--json", action="store_true")
    report.add_argument("--hours", type=int, default=24)
    sub.add_parser("run-report", help="生成报告并调用已配置的本地 Agent")
    scan = sub.add_parser("scan", help="为插件安排一次采集")
    scan.add_argument("--platform", required=True, choices=["jd", "taobao"])
    agent = sub.add_parser("configure-agent", help="配置本地 Agent")
    group = agent.add_mutually_exclusive_group(required=True)
    group.add_argument("--codex", metavar="PATH", nargs="?", const="auto")
    group.add_argument("--disable", action="store_true")
    sub.add_parser("backup", help="立即创建并校验本地备份")
    restore = sub.add_parser("restore", help="将备份恢复到新的数据目录，不覆盖原数据")
    restore.add_argument("archive", type=Path)
    restore.add_argument("--to", type=Path, required=True)
    sub.add_parser("doctor", help="检查配置和本机连接状态")
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    if args.command == "restore":
        from .maintenance import restore_backup
        print(json.dumps(restore_backup(args.archive, args.to), ensure_ascii=False, indent=2))
        return 0
    cfg = Config(args.data_dir)
    if args.command == "pairing":
        c = cfg.get()
        print("管理页面：")
        print(f"http://127.0.0.1:{c['port']}/#token={c['token']}")
        print("插件服务地址：", f"http://127.0.0.1:{c['port']}")
        print("插件配对码：", c["token"])
        return 0
    if args.command == "configure-agent":
        if args.disable:
            cfg.update({"agent": {"enabled": False}}, local=True)
        else:
            executable = shutil.which("codex") if args.codex == "auto" else str(Path(args.codex).expanduser().resolve())
            if not executable or not Path(executable).is_file() or not os.access(executable, os.X_OK):
                raise ValueError("未找到 Codex CLI，请用 --codex 指定已安装的可执行程序绝对路径")
            if os.name == "nt" and Path(executable).suffix.lower() != ".exe":
                raise ValueError("请用 --codex 指向 Windows 版 codex.exe 的绝对路径")
            cmd = [executable, "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--output-last-message", "{output_file}", "-"]
            cfg.update({"agent": {"enabled": True, "command": cmd, "stdin_prompt": True}}, local=True)
        print("Agent 配置已保存，下次汇报时生效。")
        return 0
    from .store import Store
    store = Store(cfg.data_dir / "cartwatch.sqlite3")
    if args.command == "backup":
        from .maintenance import Maintenance
        result = Maintenance(store, cfg).run()
        print(json.dumps(result, ensure_ascii=False, indent=2))
    elif args.command == "scan":
        print(json.dumps(store.enqueue_job(args.platform, reason="manual"), ensure_ascii=False, indent=2))
    elif args.command == "report":
        if not 1 <= args.hours <= 168:
            raise ValueError("汇报范围应为 1—168 小时")
        report = store.build_report(args.hours, expected_interval_minutes=cfg.get()["scan_interval_minutes"])
        if args.json:
            print(json.dumps(report, ensure_ascii=False, indent=2))
        else:
            from .reporting import render_markdown
            print(render_markdown(report))
    elif args.command == "run-report":
        from .agent import run_report
        report = store.build_report(cfg.get()["reports"]["since_hours"], expected_interval_minutes=cfg.get()["scan_interval_minutes"])
        with graceful_termination():
            result = run_report(cfg.data_dir, report, cfg.get()["agent"])
        if result.get("status") == "completed":
            store.ack_alerts(result.get("alert_ids", []))
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1 if result.get("status") == "failed" else 0
    elif args.command == "doctor":
        from urllib.request import Request, ProxyHandler, build_opener
        from urllib.error import HTTPError
        port = cfg.get()["port"]
        service = "未运行"
        health = None
        try:
            opener = build_opener(ProxyHandler({}))
            with opener.open(f"http://127.0.0.1:{port}/health", timeout=2) as response:
                info = json.load(response)
            if not isinstance(info, dict) or info.get("app") != "CartWatch":
                service = "端口被其他服务占用"
            else:
                request = Request(f"http://127.0.0.1:{port}/api/v1/health",
                                  headers={"Authorization": "Bearer " + cfg.get()["token"]})
                try:
                    with opener.open(request, timeout=2) as response:
                        health = json.load(response)
                    service = "运行中"
                except HTTPError as exc:
                    service = "端口上是其他 CartWatch 实例，配对信息不匹配" if exc.code == 401 else f"服务响应异常（HTTP {exc.code}）"
        except Exception:
            pass
        print(json.dumps({"service": service, "health": health, "python": sys.version.split()[0], "data_dir": str(cfg.data_dir), "extension_last_seen": store.extension_last_seen(), "agent_enabled": cfg.get()["agent"]["enabled"], "schedules": cfg.public(), "live_cart_verified": False}, ensure_ascii=False, indent=2))
    elif args.command == "serve":
        from .scheduler import Scheduler
        from .server import LocalServer
        logs = cfg.data_dir / "logs"
        logs.mkdir(exist_ok=True)
        handler = RotatingFileHandler(logs / "service.log", maxBytes=2_000_000, backupCount=3, encoding="utf-8")
        logging.basicConfig(level=logging.INFO, handlers=[handler], format="%(asctime)s %(levelname)s %(message)s")
        with service_lock(cfg.data_dir):
            if args.port is not None:
                candidate = cfg.get() | {"port": args.port}
                validate(candidate)
            scheduler = Scheduler(store, cfg)
            server = LocalServer(cfg, store, scheduler, port=args.port)
            try:
                # Persist only after both the data-directory lock and the port
                # are acquired; a failed second launch must not break pairing.
                if args.port is not None:
                    cfg.update({"port": args.port}, local=True)
                app = Path(__file__).resolve().parents[1]
                if args.pair_extension or (app.name == "app" and app.parent.name == "runtime") or (app / ".cartwatch-managed").is_file():
                    try:
                        server.pairing.publish(app / "extension")
                    except OSError:
                        logging.warning("无法写入扩展临时连接文件；请从扩展使用手动连接")
                print(f"CartWatch 已启动：http://127.0.0.1:{cfg.get()['port']} （从扩展连接本机）", flush=True)
                with graceful_termination():
                    try:
                        scheduler.start()
                        server.serve_forever(poll_interval=0.5)
                    except KeyboardInterrupt:
                        pass
                    finally:
                        scheduler.stop()
            finally:
                server.server_close()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, json.JSONDecodeError) as exc:
        print("CartWatch：" + str(exc), file=sys.stderr)
        raise SystemExit(1)
    except KeyboardInterrupt:
        raise SystemExit(130)
