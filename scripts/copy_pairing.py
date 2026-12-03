"""Request a short-lived connection code and copy it to the clipboard."""
import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def data_directory(app):
    if (app.name == "app" and app.parent.name == "runtime") or (app / ".cartwatch-managed").is_file():
        return app.parent / "data"
    if os.name == "nt" or (app / ".git").exists() or (app / "runtime").is_dir():
        return app / "runtime" / "data"
    return Path.home() / "Library/Application Support/CartWatch/data"


def temporary_code(config):
    port = config.get("port")
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("本机服务端口无效")
    request = Request(f"http://127.0.0.1:{port}/api/v1/pairing/issue", data=b"{}",
                      headers={"Authorization": "Bearer " + config["token"], "Content-Type": "application/json"})
    try:
        with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=4) as response:
            result = json.load(response)
    except OSError as error:
        raise ValueError("请确认本机 CartWatch 已启动并更新，再重新获取临时连接码。") from error
    code = result.get("code") if isinstance(result, dict) else None
    if not isinstance(code, str) or not code.startswith(f"cw_link_{port}_"):
        raise ValueError("本机服务未返回临时连接码")
    return code


def main():
    data = data_directory(Path(__file__).resolve().parents[1])
    config_path = data / "config.json"
    if not config_path.is_file():
        raise ValueError(f"请先启动 CartWatch。此位置尚无配对配置：{config_path}")
    config = json.loads(config_path.read_text(encoding="utf-8"))
    token = config.get("token")
    if not isinstance(token, str) or len(token) < 32:
        raise ValueError("本机配置缺少有效配对码。")
    code = temporary_code(config)
    if os.name == "nt":
        command = Path(os.environ["SystemRoot"]) / "System32/clip.exe"
        # A BOM makes clip.exe recognize Unicode input even on legacy locales.
        value = code.encode("utf-16")
    else:
        command = "/usr/bin/pbcopy"
        value = code.encode("utf-8")
    subprocess.run([str(command)], input=value, check=True, timeout=5)
    print(f"临时连接码已复制，15 分钟内可用一次。打开 CartWatch 扩展，粘贴后点「保存并连接」。服务端口 {config['port']}。")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"未复制配对码。{error}")
