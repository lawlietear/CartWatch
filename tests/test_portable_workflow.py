"""Cross-platform smoke tests using private data and temporary loopback ports."""
from __future__ import annotations

import json
import io
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from cartwatch.__main__ import service_lock
from cartwatch.config import Config
from cartwatch.maintenance import Maintenance, database_check, restore_backup
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer
from cartwatch.store import Store


ROOT = Path(__file__).resolve().parents[1]


class PortableWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="cartwatch-portable-")
        self.root = Path(self.temporary.name)
        self.data = self.root / "data with spaces"
        self.config = Config(self.data)
        self.config.update({
            "scan_enabled": False,
            "reports": {"enabled": False},
            "maintenance": {"enabled": False},
        })

    def tearDown(self):
        self.temporary.cleanup()

    def test_config_lock_keeps_one_pairing_key_across_processes(self):
        fresh_data = self.root / "newly created data directory"
        self.assertFalse(fresh_data.exists())
        code = (
            "from cartwatch.config import Config; import json,sys; "
            "print(json.dumps(Config(sys.argv[1]).get()['token']))"
        )
        processes = [
            subprocess.Popen(
                [sys.executable, "-B", "-c", code, str(fresh_data)],
                cwd=ROOT,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for _ in range(6)
        ]
        outputs = []
        for process in processes:
            stdout, stderr = process.communicate(timeout=15)
            self.assertEqual(process.returncode, 0, stderr)
            outputs.append(json.loads(stdout))
        self.assertTrue(fresh_data.is_dir())
        self.assertEqual(set(outputs), {Config(fresh_data).get()["token"]})

    def test_service_lock_rejects_a_second_process(self):
        ready = self.root / "service-lock-ready"
        code = (
            "from pathlib import Path; import sys; "
            "from cartwatch.__main__ import service_lock; "
            "with_lock = service_lock(Path(sys.argv[1])); "
            "with_lock.__enter__(); "
            "Path(sys.argv[2]).write_text('ready'); "
            "sys.stdin.readline(); with_lock.__exit__(None,None,None)"
        )
        process = subprocess.Popen(
            [sys.executable, "-B", "-c", code, str(self.data), str(ready)],
            cwd=ROOT,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            deadline = time.monotonic() + 8
            while not ready.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.025)
            self.assertTrue(ready.exists(), process.stderr.read() if process.poll() is not None else "service did not acquire lock")
            with self.assertRaisesRegex(ValueError, "已在运行"):
                with service_lock(self.data):
                    self.fail("a second service acquired the same data-directory lock")
        finally:
            if process.poll() is None:
                process.stdin.write("\n")
                process.stdin.flush()
                process.wait(timeout=8)
            stderr = process.stderr.read()
            process.stdin.close()
            process.stderr.close()
            self.assertEqual(process.returncode, 0, stderr)

    def test_loopback_service_authenticates_and_shuts_down(self):
        store = Store(self.data / "cartwatch.sqlite3")
        scheduler = Scheduler(store, self.config)
        server = LocalServer(self.config, store, scheduler, port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        origin = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            with urlopen(origin + "/health", timeout=3) as response:
                health = json.load(response)
            self.assertEqual(health["app"], "CartWatch")

            with self.assertRaises(HTTPError) as unauthorized:
                urlopen(origin + "/api/v1/state", timeout=3)
            self.assertEqual(unauthorized.exception.code, 401)

            request = Request(
                origin + "/api/v1/state",
                headers={"Authorization": "Bearer " + self.config.get()["token"]},
            )
            with urlopen(request, timeout=3) as response:
                state = json.load(response)
            self.assertEqual(state["items"], [])
            self.assertEqual(state["config"]["scan_enabled"], False)
            self.assertEqual(state["config"]["platforms"], {"jd": True, "taobao": True})
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
        self.assertFalse(thread.is_alive())

    @unittest.skipUnless(os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"), "Windows exclusive bind check")
    def test_windows_service_rejects_a_second_listener_on_the_same_port(self):
        store = Store(self.data / "cartwatch.sqlite3")
        scheduler = Scheduler(store, self.config)
        first = LocalServer(self.config, store, scheduler, port=0)
        try:
            with self.assertRaises(OSError):
                LocalServer(self.config, store, scheduler, port=first.server_address[1])
        finally:
            first.server_close()

    def test_backup_restores_a_reopenable_database_without_changing_source(self):
        store = Store(self.data / "cartwatch.sqlite3")
        before = database_check(self.data / "cartwatch.sqlite3")
        maintenance = Maintenance(store, self.config)
        result = maintenance.run()
        archive = self.data / "backups" / result["name"]
        restored = self.root / "restored data"

        summary = restore_backup(archive, restored)
        reopened = Store(restored / "cartwatch.sqlite3")

        self.assertEqual(summary["counts"], before)
        self.assertEqual(database_check(restored / "cartwatch.sqlite3"), before)
        self.assertEqual(reopened.list_items(), [])
        self.assertEqual(database_check(self.data / "cartwatch.sqlite3"), before)

    def test_pairing_helper_selects_the_existing_runtime_data_directory(self):
        from scripts import copy_pairing

        runtime = self.root / "runtime"
        app = runtime / "app"
        app.mkdir(parents=True)
        (app / ".cartwatch-managed").touch()
        self.assertEqual(copy_pairing.data_directory(app), runtime / "data")

        source = self.root / "project"
        source.mkdir()
        with patch.object(copy_pairing.os, "name", "nt"):
            self.assertEqual(copy_pairing.data_directory(source), source / "runtime" / "data")

        local_runtime = source / "runtime" / "data"
        local_runtime.mkdir(parents=True)
        (local_runtime / "config.json").write_text("{}", encoding="utf-8")
        self.assertEqual(copy_pairing.data_directory(source), local_runtime)

    def test_pairing_helper_does_not_create_missing_configuration_or_read_clipboard(self):
        from scripts import copy_pairing

        missing = self.root / "not initialized yet"
        with patch.object(copy_pairing, "data_directory", return_value=missing), patch.object(
            copy_pairing.subprocess, "run", side_effect=AssertionError("clipboard must not be touched")
        ):
            with self.assertRaisesRegex(ValueError, "请先启动 CartWatch"):
                copy_pairing.main()
        self.assertFalse(missing.exists())

    def test_pairing_helper_copies_only_a_temporary_code_and_keeps_existing_config(self):
        from scripts import copy_pairing

        data = self.root / "configured data"
        data.mkdir()
        token = "private-pairing-token-" + "x" * 43
        temporary_code = "cw_link_8766_" + "A" * 43
        config_path = data / "config.json"
        original = json.dumps({"token": token, "port": 8766}, ensure_ascii=False)
        config_path.write_text(original, encoding="utf-8")
        calls = []

        def fake_clipboard(args, **kwargs):
            calls.append((args, kwargs))
            return subprocess.CompletedProcess(args, 0)

        output = io.StringIO()
        with patch.object(copy_pairing, "data_directory", return_value=data), patch.object(
            copy_pairing, "temporary_code", return_value=temporary_code
        ) as issue, patch.object(
            copy_pairing.subprocess, "run", side_effect=fake_clipboard
        ), redirect_stdout(output):
            copy_pairing.main()

        issue.assert_called_once_with({"token": token, "port": 8766})
        self.assertEqual(len(calls), 1)
        args, kwargs = calls[0]
        self.assertEqual(kwargs["input"], temporary_code.encode("utf-16" if os.name == "nt" else "utf-8"))
        self.assertTrue(kwargs["check"])
        self.assertEqual(kwargs["timeout"], 5)
        self.assertNotIn(token, repr(args))
        self.assertNotIn(token, output.getvalue())
        self.assertEqual(config_path.read_text(encoding="utf-8"), original)

    @unittest.skipUnless(os.name == "nt", "Windows process-tree check")
    def test_agent_success_terminates_child_processes(self):
        from cartwatch.agent import run_report

        marker = self.root / "late-child-output"
        child_code = (
            "import pathlib,sys,time; time.sleep(1.5); "
            "pathlib.Path(sys.argv[1]).write_text('orphan')"
        )
        parent_code = (
            "import subprocess,sys; "
            "subprocess.Popen([sys.executable, '-c', "
            + repr(child_code)
            + ", sys.argv[2]]); "
            "print('# Portable smoke report')"
        )
        result = run_report(
            self.data,
            {
                "schema_version": 1,
                "generated_at": "2026-12-02T00:00:00+00:00",
                "period_hours": 1,
                "items": [],
                "alerts": [],
                "summary": {},
                "collection": {},
                "limitations": [],
            },
            {
                "enabled": True,
                "command": [sys.executable, "-c", parent_code, "{output_file}", str(marker)],
                "timeout_seconds": 5,
                "stdin_prompt": False,
                "notify_macos": False,
            },
        )
        self.assertEqual(result["status"], "completed")
        time.sleep(2)
        self.assertFalse(marker.exists(), "successful Agent run left a child process alive")


if __name__ == "__main__":
    unittest.main()
