#!/usr/bin/env python3
"""Unload CartWatch's current-user service without deleting any data."""
from __future__ import annotations

import os
from pathlib import Path
import platform
import plistlib
import subprocess
import sys

LABEL = "local.cartwatch.service"


def main() -> int:
    if platform.system() != "Darwin" or os.geteuid() == 0:
        print("请在 macOS 中以普通登录用户运行，不要使用 sudo。", file=sys.stderr)
        return 2
    plist = Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"
    if not plist.exists():
        print("没有找到 CartWatch 启动配置；程序和数据均未删除。")
        return 0
    try:
        config = plistlib.loads(plist.read_bytes())
        if config.get("Label") != LABEL:
            raise ValueError("同名配置并非 CartWatch，已停止")
        completed = subprocess.run(
            ["/bin/launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}"],
            capture_output=True, text=True, timeout=15, check=False,
        )
        if completed.returncode not in (0, 3, 113):
            # Confirm it is no longer loaded before removing the startup file.
            check = subprocess.run(
                ["/bin/launchctl", "print", f"gui/{os.getuid()}/{LABEL}"], capture_output=True, timeout=10
            )
            if check.returncode == 0:
                raise RuntimeError("服务仍在运行，停止失败；启动配置保持不变")
        plist.unlink()
        print("CartWatch 后台服务已移除。程序、插件、配置、价格记录和报告均已保留。")
        return 0
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        print("卸载服务未完成：", exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
