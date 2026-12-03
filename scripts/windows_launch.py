"""Bootstrap the project-local Windows runtime using an installed Python."""
from pathlib import Path
import subprocess
import sys
import venv


def main():
    if sys.version_info < (3, 10):
        sys.exit("CartWatch requires Python 3.10 or newer.")
    app = Path(__file__).resolve().parents[1]
    runtime = app.parent if app.name == "app" and app.parent.name == "runtime" else app / "runtime"
    python = runtime / "venv" / "Scripts" / "python.exe"
    if not python.is_file():
        print("正在创建 CartWatch 专用 Python 环境…", flush=True)
        venv.create(runtime / "venv", with_pip=True)
    check = subprocess.run([str(python), "-c", "import tzdata, PIL, win32job"], capture_output=True)
    if check.returncode:
        print("首次启动需要联网安装时区、缩略图和进程管理组件。", flush=True)
        subprocess.run([str(python), "-m", "pip", "install", "tzdata", "Pillow", "pywin32"], check=True)
    print(f"插件目录  {app / 'extension'}\n数据目录  {runtime / 'data'}\n保持此窗口运行，按 Ctrl+C 停止。", flush=True)
    return subprocess.call([str(python), "-B", "-m", "cartwatch", "--data-dir", str(runtime / "data"), "serve", "--pair-extension"], cwd=app)


if __name__ == "__main__":
    sys.exit(main())
