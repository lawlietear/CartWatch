"""Subprocess checks for first-run, failed launches and service shutdown."""
from concurrent.futures import ThreadPoolExecutor
import contextlib
import http.client
import io
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from cartwatch.__main__ import main, service_lock
from cartwatch.config import Config

ROOT = Path(__file__).resolve().parents[1]


class CliIntegration(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.data = Path(self.temp.name) / "data with spaces"

    def tearDown(self):
        self.temp.cleanup()

    def run_cli(self, *args):
        return subprocess.run([sys.executable, "-m", "cartwatch", "--data-dir", str(self.data), *args],
                              cwd=ROOT, text=True, capture_output=True, timeout=12)

    def test_concurrent_first_run_keeps_one_pairing_secret(self):
        barrier = threading.Barrier(8)
        counter_lock = threading.Lock()
        count = 0

        def slow_secret(_):
            nonlocal count
            with counter_lock:
                count += 1
                value = f"pairing-{count:040d}"
            time.sleep(0.03)
            return value

        def start(_):
            barrier.wait(timeout=3)
            return Config(self.data).get()["token"]

        with patch("cartwatch.config.secrets.token_urlsafe", side_effect=slow_secret):
            with ThreadPoolExecutor(max_workers=8) as workers:
                tokens = list(workers.map(start, range(8)))
        self.assertEqual(len(set(tokens)), 1)
        self.assertEqual(count, 1)
        self.assertEqual(Config(self.data).get()["token"], tokens[0])

    def test_busy_port_does_not_change_saved_pairing_address(self):
        cfg = Config(self.data)
        original = cfg.get()["port"]
        with socket.socket() as occupied:
            occupied.bind(("127.0.0.1", 0))
            occupied.listen()
            result = self.run_cli("serve", "--port", str(occupied.getsockname()[1]))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(cfg.get()["port"], original)

    def test_second_service_cannot_change_first_service_configuration(self):
        cfg = Config(self.data)
        original = cfg.get()["port"]
        with service_lock(self.data):
            result = self.run_cli("serve", "--port", "9876")
        self.assertEqual(result.returncode, 1)
        self.assertIn("已在运行", result.stderr)
        self.assertEqual(cfg.get()["port"], original)

    def test_invalid_configuration_and_nonexecutable_agent_fail_clearly(self):
        cfg = Config(self.data)
        program = Path(self.temp.name) / "not executable"
        program.write_text("not a command", encoding="utf-8")
        program.chmod(0o600)
        result = self.run_cli("configure-agent", "--codex", str(program))
        self.assertEqual(result.returncode, 1)
        self.assertFalse(cfg.get()["agent"]["enabled"])
        cfg.path.write_text("[]", encoding="utf-8")
        result = self.run_cli("doctor")
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("Traceback", result.stderr)

    def test_windows_configure_agent_explains_that_an_exe_path_is_required(self):
        from cartwatch import __main__ as cli

        program = self.data.parent / "codex.cmd"
        program.write_text("@echo off\n", encoding="utf-8")
        program.chmod(0o700)

        class ConfigStub:
            def update(self, *args, **kwargs):
                raise AssertionError("a .cmd file must be rejected before saving")

        with patch.object(cli, "Config", return_value=ConfigStub()), patch.object(
            cli, "os", SimpleNamespace(name="nt", X_OK=os.X_OK, access=os.access)
        ):
            with contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(ValueError, r"Windows 版 codex\.exe"):
                    cli.main(["--data-dir", str(self.data), "configure-agent", "--codex", str(program)])

    def test_interrupt_during_scheduler_start_still_cleans_up(self):
        with patch("cartwatch.scheduler.Scheduler") as scheduler, patch("cartwatch.server.LocalServer") as server:
            scheduler.return_value.start.side_effect = KeyboardInterrupt
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(main(["--data-dir", str(self.data), "serve"]), 0)
            scheduler.return_value.stop.assert_called_once()
            server.return_value.server_close.assert_called_once()

    def test_doctor_rejects_another_data_directory_instance(self):
        from cartwatch.scheduler import Scheduler
        from cartwatch.server import LocalServer
        from cartwatch.store import Store
        other = Config(Path(self.temp.name) / "other")
        store = Store(other.data_dir / "cartwatch.sqlite3")
        server = LocalServer(other, store, Scheduler(store, other), port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            cfg = Config(self.data)
            cfg.update({"port": server.server_address[1]}, local=True)
            result = self.run_cli("doctor")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("不匹配", json.loads(result.stdout)["service"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_sigterm_stops_running_agent_and_preserves_failure_status(self):
        cfg = Config(self.data)
        marker = Path(self.temp.name) / "agent.pid"
        code = "import os,pathlib,sys,time;pathlib.Path(sys.argv[1]).write_text(str(os.getpid()));time.sleep(60)"
        cfg.update({"scan_enabled": False, "reports": {"enabled": False},
                    "agent": {"enabled": True, "command": [sys.executable, "-c", code, str(marker)],
                              "stdin_prompt": False, "notify_macos": False}}, local=True)
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        process = subprocess.Popen([sys.executable, "-m", "cartwatch", "--data-dir", str(self.data),
                                    "serve", "--port", str(port)], cwd=ROOT, text=True,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline = time.monotonic() + 6
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    self.fail("Service exited before becoming ready: " + process.communicate()[1])
                try:
                    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=0.3)
                    connection.request("GET", "/health")
                    response = connection.getresponse()
                    response.read()
                    connection.close()
                    if response.status == 200:
                        break
                except OSError:
                    time.sleep(0.03)
            else:
                self.fail("Service did not become ready")
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
            connection.request("POST", "/api/v1/reports/run", "{}",
                               {"Authorization": "Bearer " + cfg.get()["token"], "Content-Type": "application/json"})
            response = connection.getresponse()
            response.read()
            connection.close()
            self.assertEqual(response.status, 202)
            deadline = time.monotonic() + 5
            while not marker.exists() and time.monotonic() < deadline:
                time.sleep(0.03)
            self.assertTrue(marker.exists(), "Agent never started")
            agent_pid = int(marker.read_text())
            process.send_signal(signal.SIGTERM)
            _, error = process.communicate(timeout=8)
            self.assertEqual(process.returncode, 0, error)
            with self.assertRaises(ProcessLookupError):
                os.kill(agent_pid, 0)
            status = json.loads((self.data / "reports/latest-status.json").read_text())
            self.assertEqual(status["status"], "failed")
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate(timeout=3)


if __name__ == "__main__":
    unittest.main()
