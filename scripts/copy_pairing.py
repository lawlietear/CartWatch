"""Copy the existing local service credential on explicit user request."""
import json
import os
from pathlib import Path
import subprocess
import sys


def data_directory(app):
    if (app.name == "app" and app.parent.name == "runtime") or (app / ".cartwatch-managed").is_file():
        return app.parent / "data"
    if os.name == "nt" or (app / ".git").exists() or (app / "runtime").is_dir():
        return app / "runtime" / "data"
    return Path.home() / "Library/Application Support/CartWatch/data"


def main():
    data = data_directory(Path(__file__).resolve().parents[1])
    config_path = data / "config.json"
    if not config_path.is_file():
        raise ValueError(f"请先启动 CartWatch。此位置尚无配对配置：{config_path}")
    config = json.loads(config_path.read_text(encoding="utf-8"))
    token = config.get("token")
    if not isinstance(token, str) or len(token) < 32:
        raise ValueError("本机配置缺少有效配对码。")
    if os.name == "nt":
        command = Path(os.environ["SystemRoot"]) / "System32/clip.exe"
        # A BOM makes clip.exe recognize Unicode input even on legacy locales.
        value = token.encode("utf-16")
    else:
        command = "/usr/bin/pbcopy"
        value = token.encode("utf-8")
    subprocess.run([str(command)], input=value, check=True, timeout=5)
    print(f"配对码已复制。打开 CartWatch 插件设置，粘贴后点「保存并连接」。服务端口 {config['port']}。")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"未复制配对码。{error}")
