from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from cartwatch.config import Config
from cartwatch.scheduler import Scheduler
from cartwatch.store import Store


class SchedulerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name)
        self.cfg = Config(self.data)
        self.cfg.update({"scan_enabled": False})
        self.store = Store(self.data / "test.sqlite3")

    def test_corrupt_state_is_preserved_and_does_not_prevent_start(self):
        for payload in ('{"next_scans":', "[]", '{"next_scans":{"jd":"tomorrow"}}'):
            with self.subTest(payload=payload):
                state = self.data / "schedule-state.json"
                state.write_text(payload)
                scheduler = Scheduler(self.store, self.cfg)
                self.assertEqual(scheduler.status()["status"], "not_run")
                self.assertIn("recovery_notice", scheduler.state)
                self.assertTrue(any(path.read_text() == payload for path in self.data.glob("schedule-state.corrupt-*.json")))
                scheduler.tick(datetime(2026, 11, 3, 4, tzinfo=timezone.utc))
                self.assertIsInstance(json.loads(state.read_text()), dict)

    def test_local_config_changes_apply_to_scan_interval_without_restart(self):
        self.cfg.update({"scan_enabled": True, "reports": {"enabled": False}})
        scheduler = Scheduler(self.store, self.cfg)
        start = datetime(2026, 11, 3, 1, tzinfo=timezone.utc)
        with patch.object(self.store, "enqueue_job", wraps=self.store.enqueue_job) as enqueue:
            scheduler.tick(start)
            self.assertEqual(enqueue.call_count, 2)
            another_cli = Config(self.data)
            another_cli.update({"scan_interval_minutes": 15})
            scheduler.tick(start + timedelta(minutes=16))
            self.assertEqual(enqueue.call_count, 4)
            another_cli.update({"scan_enabled": False})
            scheduler.tick(start + timedelta(hours=3))
            self.assertEqual(enqueue.call_count, 4)

    def test_report_disabled_is_honoured_on_next_tick(self):
        scheduler = Scheduler(self.store, self.cfg)
        self.cfg.update({"reports": {"enabled": False}})
        with patch.object(scheduler, "request_report", return_value=True) as run:
            scheduler.tick(datetime(2026, 11, 3, 1, tzinfo=timezone.utc))
            run.assert_not_called()

    def test_fall_back_hour_runs_once_and_persists_slot(self):
        self.cfg.update({"reports": {"timezone": "America/New_York", "times": ["01:30"]}})
        scheduler = Scheduler(self.store, self.cfg)
        first = datetime(2026, 11, 1, 5, 30, tzinfo=timezone.utc)
        with patch.object(scheduler, "request_report", return_value=True) as run:
            scheduler.tick(first)
            scheduler.tick(first + timedelta(hours=1))
            self.assertEqual(run.call_count, 1)
        restored = Scheduler(self.store, self.cfg)
        with patch.object(restored, "request_report", return_value=True) as run:
            restored.tick(first + timedelta(hours=1, minutes=5))
            run.assert_not_called()

    def test_nonexistent_spring_forward_time_does_not_create_a_fake_slot(self):
        self.cfg.update({"reports": {"timezone": "America/New_York", "times": ["02:30"]}})
        scheduler = Scheduler(self.store, self.cfg)
        with patch.object(scheduler, "request_report", return_value=True) as run:
            scheduler.tick(datetime(2026, 3, 8, 7, 0, tzinfo=timezone.utc))
            run.assert_not_called()

    def test_failed_scheduled_report_does_not_retry_every_tick_or_after_restart(self):
        scheduler = Scheduler(self.store, self.cfg)
        due = datetime(2026, 11, 3, 1, tzinfo=timezone.utc)
        with patch("cartwatch.agent.run_report", return_value={"status": "failed", "alert_ids": [], "error": "test agent failed"}) as run, patch.object(self.store, "ack_alerts") as ack:
            scheduler.tick(due)
            with scheduler.report_lock:
                pass
            scheduler.tick(due + timedelta(seconds=15))
            restored = Scheduler(self.store, self.cfg)
            restored.tick(due + timedelta(seconds=30))
            self.assertEqual(run.call_count, 1)
            ack.assert_not_called()

    def test_state_write_failure_releases_report_lock(self):
        scheduler = Scheduler(self.store, self.cfg)
        scheduler.report_lock.acquire()
        with patch.object(scheduler, "save", side_effect=OSError("disk full")):
            scheduler._report()
        self.assertFalse(scheduler.report_lock.locked())
        self.assertEqual(scheduler.status()["status"], "failed")
        self.assertIn("disk full", scheduler.status()["error"])

    def test_thread_start_failure_does_not_disable_future_reports(self):
        scheduler = Scheduler(self.store, self.cfg)
        with patch.object(threading.Thread, "start", side_effect=RuntimeError("thread limit")):
            with self.assertRaises(RuntimeError):
                scheduler.request_report()
        self.assertFalse(scheduler.report_lock.locked())
        self.assertTrue(scheduler.request_report())
        with scheduler.report_lock:
            pass
        self.assertEqual(scheduler.status()["status"], "awaiting_agent")

    def test_stop_cancels_agent_and_prevents_new_reports(self):
        ready = self.data / "agent-ready"
        self.cfg.update({"agent": {"enabled": True, "notify_macos": False,
            "command": [sys.executable, "-c", "import pathlib,sys,time; pathlib.Path(sys.argv[1]).write_text('ready'); time.sleep(20)", str(ready)],
            "timeout_seconds": 30}}, local=True)
        scheduler = Scheduler(self.store, self.cfg)
        self.assertTrue(scheduler.request_report())
        deadline = time.monotonic() + 5
        while not ready.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(ready.exists())
        scheduler.stop()
        self.assertFalse(scheduler.report_lock.locked())
        self.assertEqual(scheduler.status()["status"], "failed")
        self.assertFalse(scheduler.request_report())

    def test_ack_failure_is_visible_even_when_agent_file_was_completed(self):
        self.cfg.update({"agent": {"enabled": True, "notify_macos": False,
            "command": [sys.executable, "-c", "print('已生成本地汇报。')"]}}, local=True)
        scheduler = Scheduler(self.store, self.cfg)
        with patch.object(self.store, "ack_alerts", side_effect=OSError("ack database unavailable")):
            self.assertTrue(scheduler.request_report())
            with scheduler.report_lock:
                pass
        self.assertEqual(json.loads((self.data / "reports/latest-status.json").read_text())["status"], "completed")
        self.assertEqual(scheduler.status()["status"], "failed")
        self.assertIn("ack database unavailable", scheduler.status()["error"])

    def test_malformed_external_status_does_not_break_status_endpoint(self):
        scheduler = Scheduler(self.store, self.cfg)
        (self.data / "reports").mkdir()
        (self.data / "reports/latest-status.json").write_text("[]")
        self.assertEqual(scheduler.status()["status"], "not_run")


if __name__ == "__main__":
    unittest.main()
