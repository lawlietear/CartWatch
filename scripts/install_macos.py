#!/usr/bin/env python3
"""Install CartWatch for the current macOS user; preserve data on upgrade."""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
from pathlib import Path
import platform
import plistlib
import shutil
import shlex
import subprocess
import sys
import tempfile
import uuid


LABEL = "local.cartwatch.service"
ROOT = Path.home() / "Library" / "Application Support" / "CartWatch"
SOURCE = Path(__file__).resolve().parent.parent
MANAGED_MARKER = ".cartwatch-managed"


def install_files(source: Path, base: Path, python: str, *, before_replace=None) -> tuple[Path, Path]:
    """Stage owned code only. Never copy over or delete the data directory."""
    source, base = source.resolve(), base.expanduser().resolve()
    app, data = base / "app", base / "data"
    if base == source or source in base.parents:
        raise ValueError("安装目录不能位于发布包内部，请选择单独的程序目录")
    if source == app or app in source.parents:
        raise ValueError("请从新解压的发布包运行更新安装器，不要覆盖正在使用的 app 目录")
    if app.is_symlink() or (app.exists() and not (app / MANAGED_MARKER).is_file()):
        raise ValueError("目标 app 目录不含 CartWatch 安装标记；为避免覆盖其他文件，已停止")
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    data.mkdir(mode=0o700, exist_ok=True)
    staging = base / f"app.staging-{uuid.uuid4().hex[:8]}"
    staging.mkdir(mode=0o700)
    try:
        for name in ("cartwatch", "dashboard", "extension", "scripts", "docs", "tests"):
            candidate = source / name
            if candidate.is_dir():
                shutil.copytree(
                    candidate, staging / name,
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "node_modules", ".DS_Store"),
                )
        for name in ("README.md", "CONTRACT.md"):
            if (source / name).is_file():
                shutil.copy2(source / name, staging / name)
        required = (staging / "cartwatch" / "__main__.py", staging / "extension" / "manifest.json")
        if not all(path.is_file() for path in required):
            raise ValueError("发布包不完整：缺少本地程序或浏览器插件")
        (staging / MANAGED_MARKER).write_text("CartWatch managed application\n", encoding="utf-8")
        # Verify Python can import the staged application without creating data.
        check = subprocess.run(
            [python, "-c", "import cartwatch; import cartwatch.agent; import cartwatch.server; import cartwatch.scheduler; import cartwatch.__main__"],
            cwd=staging, capture_output=True, text=True, timeout=15, check=False,
        )
        if check.returncode != 0:
            raise ValueError("新程序导入检查失败：" + check.stderr[-1000:])
        backup = None
        if app.exists():
            suffix = dt.datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]
            backup = base / ("app.backup-" + suffix)
        if before_replace is not None:
            # New files have already passed validation. Only now may main stop
            # the currently working service and record its rollback target.
            before_replace(backup)
        if backup is not None:
            app.rename(backup)
        try:
            staging.rename(app)
        except OSError:
            if backup is not None and not app.exists():
                backup.rename(app)
            raise
        return app, data
    finally:
        if staging.exists():
            shutil.rmtree(staging)


def launch_agent(app: Path, data: Path, python: str) -> dict:
    logs = data / "logs"
    logs.mkdir(parents=True, exist_ok=True, mode=0o700)
    for name in ("service.stdout.log", "service.stderr.log"):
        path = logs / name
        if path.is_symlink():
            raise ValueError("服务日志不能为符号链接")
        path.touch(mode=0o600, exist_ok=True)
        os.chmod(path, 0o600)
    paths = [str(Path(python).parent), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    return {
        "Label": LABEL,
        "ProgramArguments": [python, "-m", "cartwatch", "--data-dir", str(data), "serve"],
        "WorkingDirectory": str(app),
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 15,
        "ProcessType": "Background",
        "Umask": 0o077,
        "EnvironmentVariables": {"PYTHONUNBUFFERED": "1", "PATH": ":".join(dict.fromkeys(paths))},
        "StandardOutPath": str(logs / "service.stdout.log"),
        "StandardErrorPath": str(logs / "service.stderr.log"),
    }


def _write_plist(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".cartwatch-plist-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def _is_loaded(service: str) -> bool:
    return subprocess.run(["/bin/launchctl", "print", service], capture_output=True, timeout=10, check=False).returncode == 0


def _unload(service: str) -> None:
    subprocess.run(["/bin/launchctl", "bootout", service], capture_output=True, timeout=15, check=False)
    if _is_loaded(service):
        raise RuntimeError("旧服务仍在运行，未替换程序文件")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="为当前 macOS 用户安装 CartWatch，不需要 sudo")
    parser.add_argument("--root", type=Path, default=ROOT, help="程序及数据的父目录")
    parser.add_argument("--no-start", action="store_true", help="只复制程序并写入启动配置，不加载或启动服务")
    args = parser.parse_args(argv)
    if platform.system() != "Darwin":
        print("此安装器仅支持 macOS。Linux 可从项目目录运行 python3 -m cartwatch serve；Windows 尚需适配。", file=sys.stderr)
        return 2
    if sys.version_info < (3, 10):
        print("需要 Python 3.10 或以上版本。", file=sys.stderr)
        return 2
    if os.geteuid() == 0:
        print("请用普通登录用户运行，不要使用 sudo。", file=sys.stderr)
        return 2
    python = str(Path(sys.executable).resolve())
    target_plist = Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"
    service = f"gui/{os.getuid()}/{LABEL}"
    old_plist = None
    old_loaded = False
    stopped_old = False
    replaced = False
    backup = None
    app = args.root.expanduser().resolve() / "app"
    attempted_load = False
    try:
        if target_plist.exists():
            old_plist = target_plist.read_bytes()
            existing = plistlib.loads(old_plist)
            if existing.get("Label") != LABEL:
                raise ValueError("已有同名启动配置不属于 CartWatch，已停止")
        old_loaded = _is_loaded(service)
        if old_loaded and old_plist is None:
            raise ValueError("检测到同名已加载服务，但没有可恢复的启动配置；请先检查该服务")
        if args.no_start and old_loaded:
            raise ValueError("--no-start 不能覆盖正在运行的服务；请正常运行升级安装器，或先停止服务")

        def before_replace(backup_path):
            nonlocal backup, stopped_old
            backup = backup_path
            if old_loaded:
                stopped_old = True
                _unload(service)

        app, data = install_files(SOURCE, args.root, python, before_replace=before_replace)
        replaced = True
        _write_plist(target_plist, plistlib.dumps(launch_agent(app, data, python)))
        validation = subprocess.run([python, "-m", "cartwatch", "--data-dir", str(data), "doctor"], cwd=app, check=False, timeout=15)
        if validation.returncode != 0:
            raise RuntimeError("安装后的配置检查失败，已取消启动")
        if not args.no_start:
            attempted_load = True
            loaded = subprocess.run(
                ["/bin/launchctl", "bootstrap", f"gui/{os.getuid()}", str(target_plist)],
                capture_output=True, text=True, timeout=15, check=False,
            )
            if loaded.returncode != 0:
                raise RuntimeError("启动配置已写入，但 launchctl 未加载服务：" + loaded.stderr.strip())
            subprocess.run(["/bin/launchctl", "kickstart", service], check=True, timeout=15)
        print("\nCartWatch 程序已安装：", app)
        print("浏览器请加载此目录中的 extension 文件夹：", app / "extension")
        print("数据及原配置已保留：", data)
        if args.no_start:
            print("本次没有启动服务；可从 app 目录运行：")
            print(shlex.join([python, "-m", "cartwatch", "--data-dir", str(data), "serve"]))
        else:
            print("已向 macOS 提交后台服务启动请求；请用 doctor 检查服务及插件状态。")
        pairing = subprocess.run(
            [python, "-m", "cartwatch", "--data-dir", str(data), "pairing"], cwd=app, timeout=15, check=False
        )
        return pairing.returncode
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, KeyboardInterrupt) as exc:
        rollback_errors = []
        if attempted_load:
            try:
                _unload(service)
            except (OSError, RuntimeError, subprocess.SubprocessError) as rollback_exc:
                rollback_errors.append(str(rollback_exc))
        # Do not replace files while a failed new service is still running.
        if replaced and not rollback_errors:
            try:
                if backup is not None and backup.exists():
                    failed = app.with_name(f"app.failed-{uuid.uuid4().hex[:8]}")
                    app.rename(failed)
                    try:
                        backup.rename(app)
                    except OSError:
                        failed.rename(app)
                        raise
                    shutil.rmtree(failed)
                elif backup is None and (app / MANAGED_MARKER).is_file():
                    shutil.rmtree(app)
            except OSError as rollback_exc:
                rollback_errors.append(str(rollback_exc))
        if replaced and not rollback_errors:
            try:
                if old_plist is None:
                    target_plist.unlink(missing_ok=True)
                else:
                    _write_plist(target_plist, old_plist)
            except OSError as rollback_exc:
                rollback_errors.append(str(rollback_exc))
        if stopped_old and not rollback_errors:
            try:
                if not _is_loaded(service):
                    subprocess.run(["/bin/launchctl", "bootstrap", f"gui/{os.getuid()}", str(target_plist)], capture_output=True, timeout=15, check=True)
                subprocess.run(["/bin/launchctl", "kickstart", service], capture_output=True, timeout=15, check=True)
            except (OSError, subprocess.SubprocessError) as rollback_exc:
                rollback_errors.append(str(rollback_exc))
        print("安装未完成：", "安装被中断" if isinstance(exc, KeyboardInterrupt) else str(exc), file=sys.stderr)
        if rollback_errors:
            print("自动恢复未完全成功：", "；".join(rollback_errors), file=sys.stderr)
        elif stopped_old:
            print("已恢复原程序和启动配置，并请求重新启动旧服务。", file=sys.stderr)
        print("原有 data 目录未删除。请检查错误后重试。", file=sys.stderr)
        return 130 if isinstance(exc, KeyboardInterrupt) else 1


if __name__ == "__main__":
    raise SystemExit(main())
