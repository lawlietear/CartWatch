"""HTTP integration and scheduling checks for user-visible failure modes."""
import copy
from datetime import datetime, timedelta, timezone
import http.client
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
import uuid

from cartwatch.config import Config
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer
from cartwatch.store import Store


def snapshot(price=29900):
    return {"schema_version": 1, "run_id": str(uuid.uuid4()), "platform": "jd", "account_key": "test",
            "captured_at": datetime.now(timezone.utc).isoformat(), "source_url": "https://cart.jd.com/cart_index",
            "status": "ok", "coverage": "unknown", "expected_count": None, "errors": [],
            "items": [{"product_id": "100001", "sku_id": "100001", "spec_text": "256GB / 黑色", "title": "测试商品 <script>not executable</script>",
                       "shop": "测试店铺", "url": "https://item.jd.com/100001.html", "quantity": 1, "price_fen": price,
                       "price_kind": "cart_display", "price_text": f"¥{price/100:.2f}", "promotion_text": "", "region_key": "shandong", "confidence": "high"}]}


class HttpIntegration(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.cfg = Config(self.temp.name)
        self.cfg.update({"scan_enabled": False, "reports": {"enabled": False}})
        self.store = Store(Path(self.temp.name) / "test.sqlite3", collection_limits={"min_gap_seconds": 0, "global_gap_seconds": 0, "daily_limit": 10000})
        self.scheduler = Scheduler(self.store, self.cfg)
        self.server = LocalServer(self.cfg, self.store, self.scheduler, port=0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.server.server_address[1]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temp.cleanup()

    def request(self, path, method="GET", body=None, auth=True, extra=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = {"Authorization": "Bearer " + self.cfg.get()["token"]} if auth else {}
        if body is not None:
            headers["Content-Type"] = "application/json"
        headers.update(extra or {})
        connection.request(method, path, json.dumps(body) if body is not None else None, headers)
        response = connection.getresponse()
        raw = response.read()
        result = (response.status, json.loads(raw) if raw else {}, dict(response.getheaders()))
        connection.close()
        return result

    def roundtrip(self, payload):
        status, data, _ = self.request("/api/v1/scan", "POST", {"platform": "jd"})
        self.assertEqual(status, 200)
        job_id = data["job"]["id"]
        status, claimed, _ = self.request("/api/v1/jobs/claim", "POST", {"worker_id": "test-extension", "protocol": 3, "platforms": ["jd", "taobao"]})
        self.assertEqual(claimed["job"]["id"], job_id)
        status, data, _ = self.request(f"/api/v1/jobs/{job_id}/result", "POST", payload)
        self.assertEqual(status, 200, data)
        return job_id, data

    def test_connection_codes_are_local_single_use_and_expire(self):
        issue = "/api/v1/pairing/issue"
        redeem = "/api/v1/pairing/redeem"
        origin = {"Origin": "chrome-extension://" + "a" * 32}
        extension = Path(self.temp.name) / "extension"
        self.server.pairing.publish(extension)
        resource = extension / "cartwatch-pairing.local.json"
        local = json.loads(resource.read_text())["code"]
        self.assertEqual(self.request(issue, "POST", {}, auth=False)[0], 401)
        manual = self.request(issue, "POST", {})[1]["code"]
        self.assertTrue(local.startswith(f"cw_link_{self.port}_"))
        self.assertNotEqual(local, manual)
        self.assertEqual(self.request(redeem, "POST", {"code": local}, auth=False,
                                      extra={"Origin": "https://outside.example"})[0], 403)
        self.assertEqual(self.request(redeem, "POST", {"code": local}, auth=False,
                                      extra={"Host": f"outside.example:{self.port}"})[0], 403)
        status, reply, headers = self.request(redeem, "POST", {"code": local}, auth=False, extra=origin)
        self.assertEqual(status, 200)
        self.assertEqual(reply["token"], self.cfg.get()["token"])
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertFalse(resource.exists())
        self.assertEqual(self.request(redeem, "POST", {"code": local}, auth=False, extra=origin)[0], 401)
        self.assertEqual(self.request(redeem, "POST", {"code": manual}, auth=False, extra=origin)[0], 200)
        with patch("cartwatch.pairing.time.monotonic", return_value=1000):
            expired = self.request(issue, "POST", {})[1]["code"]
        with patch("cartwatch.pairing.time.monotonic", return_value=1900):
            self.assertEqual(self.request(redeem, "POST", {"code": expired}, auth=False, extra=origin)[0], 401)
        self.assertEqual(self.request("/api/v1/config")[0], 200)

    def test_trend_api_rejects_invalid_queries_and_returns_real_buckets(self):
        self.roundtrip(snapshot())
        item = self.request("/api/v1/items")[1]["items"][0]
        url = "/api/v1/items/" + item["id"] + "/trend"
        status, data, _ = self.request(url + "?hours=24&bucket_minutes=60")
        self.assertEqual(status, 200)
        self.assertEqual(data["sample_count"], 1)
        self.assertIsNone(data["change_fen"])
        self.assertTrue(any(row["sample_count"] == 0 for row in data["buckets"]))
        for query in ("hours=0", "hours=1&hours=2", "unknown=1", "bucket_minutes=1", "hours=nan", "start=2026-01-01T00:00:00"):
            self.assertEqual(self.request(url + "?" + query)[0], 400, query)
        self.assertEqual(self.request(url, auth=False)[0], 401)

    def test_http_manual_scan_skips_automatic_gap_and_keeps_risk_backoff(self):
        self.store.collection_limits = {"min_gap_seconds": 900, "global_gap_seconds": 60, "daily_limit": 32}
        first_id, _ = self.roundtrip(snapshot())
        guard = self.request("/api/v1/safety")[1]["jd"]
        self.assertFalse(guard["can_scan"])
        self.assertTrue(guard["can_scan_manually"])
        job_id, _ = self.roundtrip(snapshot())
        self.assertNotEqual(first_id, job_id)
        signal = {"job_id": job_id, "event_id": "case", "status": "verification_required"}
        self.assertEqual(self.request("/api/v1/safety/jd/signal", "POST", signal)[0], 200)
        self.assertTrue(self.request("/api/v1/state")[1]["safety"]["jd"]["manual_hold"])
        self.assertEqual(self.request("/api/v1/safety/jd/resume", "POST", {}, auth=False)[0], 401)
        self.assertEqual(self.request("/api/v1/safety/jd/resume", "POST", {})[0], 200)
        self.assertFalse(self.request("/api/v1/safety")[1]["jd"]["manual_hold"])
        status, response, _ = self.request("/api/v1/scan", "POST", {"platform": "jd"})
        self.assertEqual(status, 429)
        self.assertEqual(response["code"], "collection_deferred")
        self.assertIsNotNone(response["safety"]["next_allowed_at"])

    def test_jd_resume_preserves_taobao_schedule_and_jd_cooldown_budget(self):
        self.store.collection_limits = {"min_gap_seconds": 900, "global_gap_seconds": 60, "daily_limit": 1}
        job_id, _ = self.roundtrip(snapshot())
        self.assertEqual(self.store.safety_status()["jd"]["scans_last_24h"], 1)
        signal = {"job_id": job_id, "event_id": "resume-regression", "status": "rate_limited", "retry_after_seconds": 3600}
        self.assertEqual(self.request("/api/v1/safety/jd/signal", "POST", signal)[0], 200)
        before = self.request("/api/v1/safety")[1]["jd"]
        self.scheduler.state["next_scans"] = {"jd": 123.0, "taobao": 456.0}
        self.scheduler.save()

        self.assertEqual(self.request("/api/v1/safety/jd/resume", "POST", {})[0], 200)
        after = self.request("/api/v1/safety")[1]["jd"]
        self.assertEqual(after["scans_last_24h"], before["scans_last_24h"])
        self.assertEqual(after["next_allowed_at"], before["next_allowed_at"])
        self.assertFalse(after["can_scan"], "resume cannot clear JD retry-after or the daily budget")
        self.assertEqual(self.scheduler.state["next_scans"], {"jd": 123.0, "taobao": 456.0})
        persisted = json.loads(self.scheduler.state_path.read_text(encoding="utf-8"))
        self.assertEqual(persisted["next_scans"], {"jd": 123.0, "taobao": 456.0})
        status, response, _ = self.request("/api/v1/scan", "POST", {"platform": "jd"})
        self.assertEqual(status, 429)
        self.assertEqual(response["code"], "collection_deferred")

    def test_verified_jd_resumes_at_the_existing_hourly_slot(self):
        self.cfg.update({"scan_enabled": True, "scan_interval_minutes": 60, "platforms": {"jd": True, "taobao": False}})
        job_id, _ = self.roundtrip(snapshot())
        self.request("/api/v1/safety/jd/signal", "POST",
                     {"job_id": job_id, "event_id": "jd-verified", "status": "verification_required"})
        next_scan = datetime.now(timezone.utc) + timedelta(hours=1)
        self.scheduler.state["next_scans"] = {"jd": next_scan.timestamp()}
        worker = {"worker_id": "test-extension", "protocol": 3, "platforms": ["jd"]}
        self.assertIsNone(self.request("/api/v1/jobs/claim", "POST", worker)[1]["job"])
        self.assertEqual(self.request("/api/v1/safety/jd/resume", "POST", {})[0], 200)
        with patch("cartwatch.store._utcnow", return_value=next_scan - timedelta(seconds=1)):
            self.scheduler.tick(next_scan - timedelta(seconds=1))
            self.assertIsNone(self.request("/api/v1/jobs/claim", "POST", worker)[1]["job"])
        with patch("cartwatch.store._utcnow", return_value=next_scan):
            self.scheduler.tick(next_scan)
            job = self.request("/api/v1/jobs/claim", "POST", worker)[1]["job"]
            self.assertEqual((job["platform"], job["reason"]), ("jd", "scheduled"))
        self.assertEqual(self.scheduler.state["next_scans"]["jd"], next_scan.timestamp() + 3600)

    def test_no_cart_data_without_pairing(self):
        self.assertEqual(self.request("/health", auth=False)[0], 200)
        self.assertEqual(self.request("/api/v1/items", auth=False)[0], 401)
        self.assertEqual(self.request("/api/v1/state", auth=False)[0], 401)

    def test_foreign_origin_and_rebound_hostname_rejected(self):
        self.assertEqual(self.request("/api/v1/state", extra={"Origin": "https://untrusted.example"})[0], 403)
        self.assertEqual(self.request("/api/v1/state", extra={"Host": "untrusted.example"})[0], 403)
        status, _, headers = self.request("/api/v1/state", extra={"Origin": "chrome-extension://" + "a"*32})
        self.assertEqual(status, 200)
        self.assertEqual(headers["Access-Control-Allow-Origin"], "chrome-extension://" + "a"*32)

    def test_full_roundtrip_price_target_history_and_retry(self):
        payload = snapshot()
        job_id, result = self.roundtrip(payload)
        self.assertEqual(result["accepted"], 1)
        status, repeated, _ = self.request(f"/api/v1/jobs/{job_id}/result", "POST", payload)
        self.assertEqual(status, 200)
        self.assertTrue(repeated["duplicate"])
        item = self.request("/api/v1/items")[1]["items"][0]
        status, _, _ = self.request("/api/v1/items/" + item["id"], "PATCH", {"target_fen": 28000})
        self.assertEqual(status, 200)
        self.roundtrip(snapshot(26900))
        history = self.request("/api/v1/items/" + item["id"] + "/history")[1]["observations"]
        self.assertEqual(len(history), 2)
        report = self.request("/api/v1/report")[1]
        self.assertEqual(len(report["alerts"]), 1)
        self.assertEqual(report["alerts"][0]["type"], "target_reached")

    def test_error_scan_preserves_previous_price_and_coverage(self):
        self.roundtrip(snapshot())
        bad = snapshot()
        bad.update(status="needs_login", items=[], errors=["请重新登录"], coverage="unknown")
        self.roundtrip(bad)
        state = self.request("/api/v1/state")[1]
        self.assertEqual(state["items"][0]["price_fen"], 29900)
        self.assertEqual(state["jobs"][0]["status"], "failed")
        report = self.request("/api/v1/report")[1]
        self.assertEqual(report["collection"]["latest_by_platform"]["jd"]["status"], "needs_login")

    def test_browser_api_cannot_change_executable_or_read_secret(self):
        self.assertEqual(self.request("/api/v1/config", "PATCH", {"agent": {"command": ["bad"]}})[0], 400)
        state = self.request("/api/v1/state")[1]
        self.assertNotIn(self.cfg.get()["token"], json.dumps(state))
        self.assertNotIn("agent", state["config"])

    def test_invalid_platform_and_empty_report_dont_create_fake_items(self):
        self.assertEqual(self.request("/api/v1/scan", "POST", {"platform": "evil"})[0], 400)
        report = self.request("/api/v1/report")[1]
        self.assertEqual(report["items"], [])
        self.assertTrue(report["collection"]["extension_stale"])

    def test_disabled_scheduled_jobs_are_cancelled_but_manual_scan_runs(self):
        scheduled = self.store.enqueue_job("jd", reason="scheduled")
        manual = self.store.enqueue_job("taobao", reason="manual")
        status, data, _ = self.request("/api/v1/jobs/claim", "POST", {"worker_id": "test-extension", "protocol": 3, "platforms": ["jd", "taobao"]})
        self.assertEqual(status, 200)
        self.assertEqual(data["job"]["id"], manual["id"])
        jobs = {j["id"]: j for j in self.store.list_jobs()}
        self.assertEqual(jobs[scheduled["id"]]["status"], "failed")
        self.assertIn("禁用", jobs[scheduled["id"]]["result"]["message"])

    def test_disabling_one_platform_keeps_other_platform_schedule(self):
        self.cfg.update({"scan_enabled": True, "platforms": {"jd": False}})
        self.store.enqueue_job("jd", reason="scheduled")
        allowed = self.store.enqueue_job("taobao", reason="scheduled")
        status, data, _ = self.request("/api/v1/jobs/claim", "POST", {"worker_id": "test-extension", "protocol": 3, "platforms": ["jd", "taobao"]})
        self.assertEqual(status, 200)
        self.assertEqual(data["job"]["id"], allowed["id"])

    def test_malformed_values_and_multibyte_body_are_rejected(self):
        for value in ([], {}, None, True):
            with self.subTest(platform=value):
                self.assertEqual(self.request("/api/v1/scan", "POST", {"platform": value})[0], 400)
        self.assertEqual(self.request("/api/v1/config", "PATCH", {"reports": {"times": ["09:00", "09:00"]}})[0], 400)
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        raw = json.dumps({"platform": "京" * 710000}, ensure_ascii=False).encode("utf-8")
        # Oversized bodies are rejected from headers before they are read.
        # Do not race the server's close by continuing to send a rejected body.
        try:
            connection.putrequest("POST", "/api/v1/scan")
            connection.putheader("Authorization", "Bearer " + self.cfg.get()["token"])
            connection.putheader("Content-Type", "application/json")
            connection.putheader("Content-Length", str(len(raw)))
            connection.endheaders()
            response = connection.getresponse()
            self.assertEqual(response.status, 400)
            response.read()
        finally:
            connection.close()

    def test_target_rebinding_and_watch_state_visible_in_api(self):
        self.roundtrip(snapshot())
        item = self.store.list_items()[0]
        path = "/api/v1/items/" + item["id"]
        self.request(path, "PATCH", {"target_fen": 28000})
        changed = snapshot(25000)
        changed["items"][0]["quantity"] = 2
        self.roundtrip(changed)
        current = self.request("/api/v1/items")[1]["items"][0]
        self.assertFalse(current["target_context_matches"])
        self.assertEqual(self.request("/api/v1/report")[1]["alerts"], [])
        self.assertEqual(self.request(path, "PATCH", {"target_fen": 28000})[0], 200)
        current = self.request("/api/v1/items")[1]["items"][0]
        self.assertTrue(current["target_context_matches"])
        self.assertEqual(current["target_context"]["quantity"], 2)

    def test_disabled_agent_does_not_ack_pending_alerts(self):
        self.roundtrip(snapshot())
        self.roundtrip(snapshot(25900))
        self.assertTrue(self.store.build_report()["alerts"])
        self.assertTrue(self.scheduler.request_report())
        # Wait on the runner's completion lock, not a guessed fixed sleep.
        with self.scheduler.report_lock:
            pass
        self.assertEqual(self.scheduler.status()["status"], "awaiting_agent")
        self.assertTrue(self.store.build_report()["alerts"])
        latest = self.request("/api/v1/reports/latest")[1]
        self.assertIn("CartWatch", latest["text"])

    def test_wrong_http_methods_cannot_read_trends_or_change_config(self):
        self.roundtrip(snapshot())
        item_id = self.store.list_items()[0]["id"]
        path = f"/api/v1/items/{item_id}/trend"
        original = self.cfg.get()["scan_interval_minutes"]
        for method in ("POST", "PATCH"):
            self.assertEqual(self.request(path, method, {})[0], 404)
            self.assertEqual(self.request("/api/v1/safety", method, {})[0], 404)
        self.assertEqual(self.request("/api/v1/config", "POST", {"scan_interval_minutes": 60})[0], 404)
        self.assertEqual(self.cfg.get()["scan_interval_minutes"], original)
        self.assertEqual(self.request("/api/v1/safety/jd/resume", "PATCH", {})[0], 404)
        self.assertEqual(self.request("/api/v1/config", "PATCH", {"scan_interval_minutes": 60})[0], 200)



    def test_old_extension_protocol_and_unaccepted_platforms_do_not_claim(self):
        self.store.enqueue_job("jd")
        status, reply, _ = self.request("/api/v1/jobs/claim", "POST", {"worker_id": "old"})
        self.assertEqual(status, 200)
        self.assertIsNone(reply["job"])
        self.assertTrue(reply["upgrade_required"])
        status, reply, _ = self.request("/api/v1/jobs/claim", "POST", {"worker_id": "new", "protocol": 3, "platforms": []})
        self.assertIsNone(reply["job"])
        self.assertEqual(self.request("/api/v1/state")[1]["extension_protocol"], 3)

    def test_http_check_result_has_no_price_side_effects(self):
        status, created, _ = self.request("/api/v1/scan", "POST", {"platform": "jd", "mode": "check"})
        self.assertEqual(status, 200)
        job = created["job"]
        claim = {"worker_id": "checker", "protocol": 3, "platforms": [], "check_job_id": job["id"]}
        self.assertEqual(self.request("/api/v1/jobs/claim", "POST", claim)[1]["job"]["reason"], "check")
        data = snapshot()
        status, result, _ = self.request(f"/api/v1/jobs/{job['id']}/result", "POST", data)
        self.assertEqual(status, 200)
        self.assertEqual(result["checked"], 1)
        self.assertEqual(result["accepted"], 0)
        self.assertEqual(self.request("/api/v1/items")[1]["items"], [])
        self.assertTrue(self.request(f"/api/v1/jobs/{job['id']}/result", "POST", data)[1]["duplicate"])
        self.assertEqual(self.request("/api/v1/scan", "POST", {"platform": "jd", "mode": "invalid"})[0], 400)

    def test_jd_check_runs_with_hold_backoff_budget_and_schedule_off(self):
        self.store.collection_limits = {"min_gap_seconds": 900, "global_gap_seconds": 60, "daily_limit": 1}
        failed = snapshot() | {"status": "adapter_unmatched", "coverage": "unknown", "expected_count": None,
                               "items": [], "errors": ["未匹配京东购物车商品行"]}
        self.roundtrip(failed)
        before = self.request("/api/v1/safety")[1]["jd"]
        self.assertTrue(before["manual_hold"] and before["next_allowed_at"])
        self.assertEqual(before["scans_last_24h"], before["daily_limit"])
        self.assertFalse(self.cfg.get()["scan_enabled"])
        for payload in (failed | {"run_id": str(uuid.uuid4())}, snapshot()):
            status, queued, _ = self.request("/api/v1/scan", "POST", {"platform": "jd", "mode": "check"})
            self.assertEqual(status, 200, queued)
            job = queued["job"]
            claimed = self.request("/api/v1/jobs/claim", "POST", {"protocol": 3, "worker_id": "checker",
                                  "platforms": [], "check_job_id": job["id"]})[1]["job"]
            self.assertEqual(claimed["id"], job["id"])
            status, result, _ = self.request(f"/api/v1/jobs/{job['id']}/result", "POST", payload)
            self.assertEqual(status, 200, result)
            self.assertEqual(result["status"], payload["status"])
            self.assertEqual(result["checked"], len(payload["items"]))
            self.assertEqual(result["accepted"], 0)
        after = self.request("/api/v1/safety")[1]["jd"]
        for key in ("manual_hold", "failures", "reason"):
            self.assertEqual(after[key], before[key])
        self.assertEqual(self.request("/api/v1/items")[1]["items"], [])
        self.assertEqual(self.request("/api/v1/scan", "POST", {"platform": "jd"})[0], 429)


class SchedulesAndConfig(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.cfg = Config(self.temp.name)
        self.store = Store(Path(self.temp.name) / "test.sqlite3", collection_limits={"min_gap_seconds": 0, "global_gap_seconds": 0, "daily_limit": 10000})

    def tearDown(self):
        self.temp.cleanup()

    def test_persisted_schedule_runs_once_and_does_not_replay_old_slots(self):
        self.cfg.update({"scan_enabled": False})
        sch = Scheduler(self.store, self.cfg)
        now = datetime(2026, 11, 3, 1, 0, tzinfo=timezone.utc)
        with patch.object(sch, "request_report", return_value=True) as trigger:
            sch.tick(now)
            sch.tick(now)
            self.assertEqual(trigger.call_count, 1)
        restored = Scheduler(self.store, self.cfg)
        with patch.object(restored, "request_report", return_value=True) as trigger:
            restored.tick(now)
            restored.tick(datetime(2026, 11, 4, 3, 0, tzinfo=timezone.utc))
            self.assertEqual(trigger.call_count, 0)

    def test_repeated_scheduler_ticks_deduplicate_jobs(self):
        self.cfg.update({"reports": {"enabled": False}})
        sch = Scheduler(self.store, self.cfg)
        now = datetime.now(timezone.utc)
        sch.tick(now)
        sch.tick(now)
        self.assertEqual(len(self.store.list_jobs()), 2)

    def test_local_cli_updates_visible_and_not_lost_by_dashboard(self):
        other = Config(self.temp.name)
        other.update({"agent": {"notify_macos": False}}, local=True)
        self.cfg.update({"scan_interval_minutes": 60})
        self.assertFalse(other.get()["agent"]["notify_macos"])
        self.assertEqual(other.get()["scan_interval_minutes"], 60)
        self.assertFalse(self.cfg.get()["agent"]["notify_macos"])

    def test_private_permissions_and_invalid_schedule(self):
        self.assertEqual(self.cfg.path.stat().st_mode & 0o777, 0o600)
        with self.assertRaises(ValueError):
            self.cfg.update({"reports": {"times": ["26:70"]}})
        self.assertEqual(self.cfg.get()["reports"]["times"], ["09:00", "20:30"])

    def test_external_report_is_visible_and_crashed_running_does_not_persist(self):
        from cartwatch.agent import run_report
        sch = Scheduler(self.store, self.cfg)
        sch.state["agent_status"] = {"status": "running", "started_at": "2026-01-01T00:00:00+00:00"}
        self.assertEqual(sch.status()["status"], "failed")
        result = run_report(self.cfg.data_dir, self.store.build_report(), {"enabled": False})
        self.assertEqual(result["status"], "awaiting_agent")
        self.assertEqual(sch.status()["status"], "awaiting_agent")


if __name__ == "__main__":
    unittest.main()
