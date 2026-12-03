"""Install real fixture files; simulate launchctl only, never touch host services."""
from __future__ import annotations

import contextlib
import io
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts import install_macos as installer
from scripts import uninstall_macos as uninstaller


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "release"
        self.base = self.root / "custom installation"
        self.user_home = self.root / "user"
        self.user_home.mkdir()
        self.python = str(Path(sys.executable).resolve())
        self.make_source("v1")

    def make_source(self, version):
        package = self.source / "cartwatch"
        package.mkdir(parents=True, exist_ok=True)
        (package / "__init__.py").write_text(f"VERSION={version!r}\n")
        for name in ("agent", "server", "scheduler", "__main__"):
            (package / f"{name}.py").write_text("# fixture module\n")
        extension = self.source / "extension"
        extension.mkdir(exist_ok=True)
        (extension / "manifest.json").write_text('{"manifest_version":3}')
        (self.source / "README.md").write_text(version)

    def install_old(self):
        app, data = installer.install_files(self.source, self.base, self.python)
        (data / "keep.sqlite3").write_bytes(b"existing database content")
        (data / "config.json").write_text('{"existing":"private configuration"}')
        plist = self.user_home / "Library/LaunchAgents" / f"{installer.LABEL}.plist"
        plist.parent.mkdir(parents=True)
        payload = plistlib.dumps(installer.launch_agent(app, data, self.python))
        plist.write_bytes(payload)
        return app, data, plist, payload

    def simulate_main(self, *, loaded=True, fail_bootstrap=False, fail_doctor=False, no_start=False):
        """Use actual staging/imports; intercept service-manager commands."""
        state = {"loaded": loaded, "calls": [], "new_bootstrap_failed": False}
        real_run = subprocess.run

        def run(argv, **kwargs):
            state["calls"].append(list(argv))
            if argv[0] == "/bin/launchctl":
                action = argv[1]
                if action == "print":
                    return subprocess.CompletedProcess(argv, 0 if state["loaded"] else 113, "", "")
                if action == "bootout":
                    state["loaded"] = False
                    return subprocess.CompletedProcess(argv, 0, "", "")
                if action == "bootstrap":
                    if fail_bootstrap and not state["new_bootstrap_failed"]:
                        state["new_bootstrap_failed"] = True
                        return subprocess.CompletedProcess(argv, 5, "", "simulated bootstrap failure")
                    state["loaded"] = True
                    return subprocess.CompletedProcess(argv, 0, "", "")
                if action == "kickstart":
                    return subprocess.CompletedProcess(argv, 0, "", "")
                self.fail("unexpected launchctl action " + action)
            if "-c" in argv:
                return real_run(argv, **kwargs)
            if argv[-1] == "doctor":
                if fail_doctor == "interrupt":
                    raise KeyboardInterrupt
                return subprocess.CompletedProcess(argv, 1 if fail_doctor else 0)
            if argv[-1] == "pairing":
                return subprocess.CompletedProcess(argv, 0)
            self.fail("unexpected command: " + repr(argv))

        with patch.object(installer.platform, "system", return_value="Darwin"), \
             patch.object(installer.os, "geteuid", return_value=501), \
             patch.object(installer.os, "getuid", return_value=501), \
             patch.object(installer.Path, "home", return_value=self.user_home), \
             patch.object(installer, "SOURCE", self.source), \
             patch.object(installer.subprocess, "run", side_effect=run), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            result = installer.main(["--root", str(self.base)] + (["--no-start"] if no_start else []))
        return result, state

    def test_upgrade_preserves_data_and_retains_old_managed_app(self):
        app, data, _, _ = self.install_old()
        old_database = (data / "keep.sqlite3").read_bytes()
        self.make_source("v2")
        installer.install_files(self.source, self.base, self.python)
        self.assertEqual((app / "README.md").read_text(), "v2")
        self.assertEqual((data / "keep.sqlite3").read_bytes(), old_database)
        backups = list(self.base.glob("app.backup-*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual((backups[0] / "README.md").read_text(), "v1")

    def test_invalid_release_never_stops_or_replaces_old_service(self):
        app, _, _, _ = self.install_old()
        self.make_source("v2")
        (self.source / "cartwatch/agent.py").write_text("raise RuntimeError('broken release')\n")
        result, state = self.simulate_main()
        self.assertEqual(result, 1)
        self.assertTrue(state["loaded"])
        self.assertFalse(any(call[:2] == ["/bin/launchctl", "bootout"] for call in state["calls"]))
        self.assertEqual((app / "README.md").read_text(), "v1")
        self.assertFalse(list(self.base.glob("app.staging-*")))

    def test_bootstrap_failure_restores_old_files_plist_and_service(self):
        app, data, plist, original_plist = self.install_old()
        self.make_source("v2")
        result, state = self.simulate_main(fail_bootstrap=True)
        self.assertEqual(result, 1)
        self.assertTrue(state["loaded"], "previous service was not restored")
        self.assertEqual((app / "README.md").read_text(), "v1")
        self.assertEqual(plist.read_bytes(), original_plist)
        self.assertEqual((data / "keep.sqlite3").read_bytes(), b"existing database content")
        self.assertEqual(sum(call[:2] == ["/bin/launchctl", "bootstrap"] for call in state["calls"]), 2)

    def test_postinstall_validation_failure_restores_old_service(self):
        app, _, plist, original_plist = self.install_old()
        self.make_source("v2")
        result, state = self.simulate_main(fail_doctor=True)
        self.assertEqual(result, 1)
        self.assertTrue(state["loaded"])
        self.assertEqual((app / "README.md").read_text(), "v1")
        self.assertEqual(plist.read_bytes(), original_plist)

    def test_interrupted_upgrade_restores_old_service_and_retains_data(self):
        app, data, plist, original_plist = self.install_old()
        self.make_source("v2")
        result, state = self.simulate_main(fail_doctor="interrupt")
        self.assertEqual(result, 130)
        self.assertTrue(state["loaded"])
        self.assertEqual((app / "README.md").read_text(), "v1")
        self.assertEqual(plist.read_bytes(), original_plist)
        self.assertTrue((data / "keep.sqlite3").is_file())

    def test_no_start_refuses_to_replace_live_code(self):
        app, _, plist, original_plist = self.install_old()
        self.make_source("v2")
        result, state = self.simulate_main(no_start=True)
        self.assertEqual(result, 1)
        self.assertTrue(state["loaded"])
        self.assertEqual((app / "README.md").read_text(), "v1")
        self.assertEqual(plist.read_bytes(), original_plist)
        self.assertFalse(any(call[0] == "/bin/launchctl" and call[1] != "print" for call in state["calls"]))

    def test_no_start_installs_when_service_is_not_loaded(self):
        result, state = self.simulate_main(loaded=False, no_start=True)
        self.assertEqual(result, 0)
        self.assertFalse(state["loaded"])
        self.assertTrue((self.base / "app" / installer.MANAGED_MARKER).exists())
        self.assertFalse(any(call[0] == "/bin/launchctl" and call[1] != "print" for call in state["calls"]))
        plist = self.user_home / "Library/LaunchAgents" / f"{installer.LABEL}.plist"
        definition = plistlib.loads(plist.read_bytes())
        self.assertEqual(Path(definition["WorkingDirectory"]).resolve(), (self.base / "app").resolve())
        self.assertEqual(
            Path(definition["ProgramArguments"][definition["ProgramArguments"].index("--data-dir") + 1]).resolve(),
            (self.base / "data").resolve(),
        )
        self.assertEqual(definition["ProgramArguments"][0], self.python)
        self.assertEqual(plist.stat().st_mode & 0o777, 0o600)

    def test_unmanaged_folder_and_nested_destination_are_not_overwritten(self):
        (self.base / "app").mkdir(parents=True)
        sentinel = self.base / "app/user-file.txt"
        sentinel.write_text("not ours")
        with self.assertRaises(ValueError):
            installer.install_files(self.source, self.base, self.python)
        self.assertEqual(sentinel.read_text(), "not ours")
        with self.assertRaises(ValueError):
            installer.install_files(self.source, self.source / "cartwatch/installed", self.python)

    def test_launchagent_logs_are_private_and_umask_is_restrictive(self):
        app, data = installer.install_files(self.source, self.base, self.python)
        definition = installer.launch_agent(app, data, self.python)
        self.assertEqual(definition["Umask"], 0o077)
        for key in ("StandardOutPath", "StandardErrorPath"):
            self.assertEqual(Path(definition[key]).stat().st_mode & 0o777, 0o600)

    def test_installed_start_script_uses_its_custom_data_directory(self):
        app, data = installer.install_files(self.source, self.base, self.python)
        scripts = app / "scripts"
        scripts.mkdir()
        wrapper = scripts / "start.command"
        shutil.copyfile(Path(installer.__file__).with_name("start.command"), wrapper)
        fake_bin = self.root / "bin"
        fake_bin.mkdir()
        python = fake_bin / "python3"
        python.write_text('#!/bin/sh\nprintf "%s\\n" "$@" >> "$CARTWATCH_TEST_ARGS"\n')
        python.chmod(0o700)
        output = self.root / "arguments.txt"
        result = subprocess.run(["/bin/bash", str(wrapper)], env=dict(os.environ, PATH=str(fake_bin) + os.pathsep + os.environ.get("PATH", ""), CARTWATCH_TEST_ARGS=str(output)), capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        arguments = output.read_text().splitlines()
        self.assertEqual(arguments.count(str(data)), 2)
        self.assertIn("pairing", arguments)
        self.assertIn("serve", arguments)

    def test_uninstall_keeps_plist_when_service_cannot_be_stopped(self):
        _, data, plist, original_plist = self.install_old()
        def run(argv, **kwargs):
            return subprocess.CompletedProcess(argv, 1 if argv[1] == "bootout" else 0, "", "still running")
        with patch.object(uninstaller.platform, "system", return_value="Darwin"), \
             patch.object(uninstaller.os, "geteuid", return_value=501), \
             patch.object(uninstaller.Path, "home", return_value=self.user_home), \
             patch.object(uninstaller.subprocess, "run", side_effect=run), \
             contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(uninstaller.main(), 1)
        self.assertEqual(plist.read_bytes(), original_plist)
        self.assertTrue((data / "keep.sqlite3").exists())


if __name__ == "__main__":
    unittest.main()
