"""Package a committed revision, excluding all local data and configuration."""
import io
from pathlib import Path
import subprocess
import zipfile


def main():
    root = Path(__file__).resolve().parents[1]
    revision = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], cwd=root, text=True).strip()
    launchers = ("scripts/Start CartWatch.cmd", "scripts/Copy Pairing Code.cmd")
    paths = ["cartwatch", "dashboard", "extension", *launchers, "scripts/windows_launch.py",
             "scripts/copy_pairing.py", "scripts/example_agent.py", "tests/test_portable_workflow.py", "docs/WINDOWS.md"]
    archive = subprocess.check_output(["git", "archive", "--format=zip", revision, "--", *paths], cwd=root)
    output = root / "releases" / f"CartWatch-Windows-{revision}.zip"
    output.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(archive)) as source, zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as target:
        for item in source.infolist():
            if item.is_dir():
                continue
            path = item.filename
            data = source.read(item)
            if path in launchers:
                dest = Path(path).name
                data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            elif path == "docs/WINDOWS.md":
                dest = "使用说明.md"
            else:
                dest = "runtime/app/" + path
            target.writestr("CartWatch/" + dest, data)
    print(output)


if __name__ == "__main__":
    main()
