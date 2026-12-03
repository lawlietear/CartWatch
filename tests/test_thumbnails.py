"""Isolated thumbnail-cache behavior and local API security checks."""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
from email.message import Message
import http.client
import json
from pathlib import Path
import stat
import tempfile
import threading
import time
import unittest
from urllib.request import Request
from unittest.mock import patch
import uuid
from datetime import datetime, timedelta, timezone

from cartwatch.config import Config
from cartwatch.scheduler import Scheduler
from cartwatch.server import LocalServer
from cartwatch.store import Store
from cartwatch.thumbnails import (
    MAX_BYTES,
    NoRedirect,
    ThumbnailCache,
    cache_key,
    download,
    valid_source,
)


FIXTURES = Path(__file__).parent / "fixtures" / "products"
OLD_IMAGE_URL = "https://img12.360buyimg.com/n0/old.jpg"
CURRENT_IMAGE_URL = "https://img12.360buyimg.com/n0/current.jpg"
TAOBAO_IMAGE_URL = "https://img.alicdn.com/imgextra/current.jpg"


class ThumbnailTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.temp.name) / "instance"
        self.store = Store(
            self.data_dir / "cartwatch.sqlite3",
            collection_limits={"min_gap_seconds": 0, "global_gap_seconds": 0, "daily_limit": 10000},
        )
        self.cache = ThumbnailCache(self.data_dir)
        self.sequence = 0

    def tearDown(self):
        self.cache.close()
        self.temp.cleanup()

    def row(self, product_id="123456", *, price=12000, image_url=None):
        return {
            "product_id": product_id,
            "sku_id": product_id,
            "spec_text": "黑色 256GB",
            "title": "测试商品",
            "shop": "测试店铺",
            "url": f"https://item.jd.com/{product_id}.html",
            "quantity": 1,
            "price_fen": price,
            "price_kind": "cart_display",
            "price_text": f"¥{price // 100}.{price % 100:02d}",
            "promotion_text": "",
            "region_key": "济南",
            "confidence": "high",
            "image_url": image_url,
        }

    def ingest(self, rows):
        self.sequence += 1
        captured = (datetime.now(timezone.utc) + timedelta(seconds=self.sequence)).isoformat().replace("+00:00", "Z")
        snapshot = {
            "schema_version": 1,
            "run_id": str(uuid.uuid4()),
            "platform": "jd",
            "account_key": "test",
            "captured_at": captured,
            "source_url": "https://cart.jd.com/cart_index",
            "status": "ok",
            "coverage": "complete",
            "expected_count": len(rows),
            "errors": [],
            "items": rows,
        }
        return self.store.ingest(snapshot)

    def fixture(self, name="bottle.jpg"):
        return (FIXTURES / name).read_bytes()

    def item(self, product_id="123456"):
        return next(item for item in self.store.list_items() if item["product_id"] == product_id)

    def seed_old_image(self, *, product_id="123456"):
        self.ingest([self.row(product_id, price=12000, image_url=OLD_IMAGE_URL)])
        item_id = self.item(product_id)["id"]
        with patch("cartwatch.thumbnails.download", return_value=self.fixture("coffee.jpg")) as mocked:
            old_png = self.cache.get(self.store, item_id)
        mocked.assert_called_once_with(OLD_IMAGE_URL)
        self.assertTrue(old_png.startswith(b"\x89PNG\r\n\x1a\n"))
        return item_id, old_png

    def test_current_image_can_be_added_to_an_existing_record_without_changing_price(self):
        self.ingest([self.row()])
        item_id = self.item()["id"]
        self.assertIsNone(self.store.image_source(item_id)[0])

        result = self.ingest([self.row(image_url=CURRENT_IMAGE_URL)])
        self.assertEqual(result["accepted"], 1)
        self.assertEqual(self.store.image_source(item_id)[0], CURRENT_IMAGE_URL)
        self.assertEqual(self.item()["price_fen"], 12000)

        with patch("cartwatch.thumbnails.download", return_value=self.fixture()) as mocked:
            preview = self.cache.get(self.store, item_id)
        mocked.assert_called_once_with(CURRENT_IMAGE_URL)
        key = cache_key(CURRENT_IMAGE_URL)
        self.assertEqual(self.store.image_source(item_id)[1], key)
        self.assertEqual(self.cache.directory, self.data_dir / "thumbnails")
        self.assertTrue((self.cache.directory / (key + ".png")).is_file())
        self.assertTrue(preview.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertEqual(self.item()["price_fen"], 12000)
        self.assertEqual(len(self.store.history(item_id)), 2)

    def test_invalid_url_keeps_the_previous_image_and_price(self):
        item_id, old_png = self.seed_old_image()
        self.ingest([self.row(price=11900, image_url="https://img12.360buyimg.com.evil.example/attack.jpg")])
        price_before = self.item()["price_fen"]
        with patch("cartwatch.thumbnails.download") as mocked:
            result = self.cache.get(self.store, item_id)
        mocked.assert_not_called()
        self.assertEqual(result, old_png)
        self.assertEqual(self.item()["price_fen"], price_before)
        self.assertEqual(self.store.image_source(item_id)[0], OLD_IMAGE_URL)

    def test_unavailable_replacement_keeps_previous_image_and_price(self):
        item_id, old_png = self.seed_old_image()
        self.ingest([self.row(price=11700, image_url=CURRENT_IMAGE_URL)])
        price_before = self.item()["price_fen"]
        with patch("cartwatch.thumbnails.download", side_effect=OSError("controlled unavailable response")):
            result = self.cache.get(self.store, item_id)
        self.assertEqual(result, old_png)
        self.assertEqual(self.item()["price_fen"], price_before)
        self.assertEqual(self.store.image_source(item_id)[0], CURRENT_IMAGE_URL)
        self.assertEqual(self.store.image_source(item_id)[1], cache_key(OLD_IMAGE_URL))

    def test_corrupt_replacement_keeps_previous_image_and_price(self):
        item_id, old_png = self.seed_old_image()
        self.ingest([self.row(price=11600, image_url=CURRENT_IMAGE_URL)])
        price_before = self.item()["price_fen"]
        with patch("cartwatch.thumbnails.download", return_value=b"\xff\xd8\xffnot-a-complete-jpeg"):
            result = self.cache.get(self.store, item_id)
        self.assertEqual(result, old_png)
        self.assertEqual(self.item()["price_fen"], price_before)
        self.assertEqual(self.store.image_source(item_id)[0], CURRENT_IMAGE_URL)
        self.assertEqual(self.store.image_source(item_id)[1], cache_key(OLD_IMAGE_URL))

    def test_shared_source_is_downloaded_once_across_concurrent_products(self):
        self.ingest([
            self.row("123456", image_url=CURRENT_IMAGE_URL),
            self.row("654321", image_url=CURRENT_IMAGE_URL),
        ])
        item_ids = [item["id"] for item in self.store.list_items()]
        self.assertEqual(len(item_ids), 2)
        calls = 0
        calls_lock = threading.Lock()

        def controlled_download(url):
            nonlocal calls
            self.assertEqual(url, CURRENT_IMAGE_URL)
            with calls_lock:
                calls += 1
            time.sleep(0.05)
            return self.fixture("headphones.jpg")

        with patch("cartwatch.thumbnails.download", side_effect=controlled_download):
            with ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(lambda item_id: self.cache.get(self.store, item_id), item_ids * 4))

        self.assertEqual(calls, 1)
        self.assertTrue(all(result == results[0] for result in results))
        self.assertTrue(results[0].startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertTrue(all(self.store.image_source(item_id)[1] == cache_key(CURRENT_IMAGE_URL) for item_id in item_ids))

    def test_background_warm_and_repeated_scan_reuse_the_existing_cache(self):
        self.ingest([
            self.row("123456", image_url=CURRENT_IMAGE_URL),
            self.row("654321", image_url=CURRENT_IMAGE_URL),
        ])
        original_get = self.cache.get
        warmed = set()
        warmed_lock = threading.Lock()
        warm_done = threading.Event()

        def tracked_get(store, item_id):
            result = original_get(store, item_id)
            with warmed_lock:
                warmed.add(item_id)
                if len(warmed) == 2:
                    warm_done.set()
            return result

        with patch.object(self.cache, "get", side_effect=tracked_get), \
                patch("cartwatch.thumbnails.download", return_value=self.fixture("keyboard.jpg")) as mocked:
            self.cache.schedule(self.store)
            self.cache.schedule(self.store)
            worker = self.cache.worker
            self.assertTrue(warm_done.wait(timeout=15), "background thumbnail warm did not finish")

            # A later accepted scan wakes the worker again, but must reuse the file.
            self.ingest([
                self.row("123456", image_url=CURRENT_IMAGE_URL),
                self.row("654321", image_url=CURRENT_IMAGE_URL),
            ])
            self.cache.schedule(self.store)
            self.assertIs(self.cache.worker, worker)
            for item in self.store.list_items():
                self.assertTrue(original_get(self.store, item["id"]).startswith(b"\x89PNG\r\n\x1a\n"))
            self.cache.close()

        mocked.assert_called_once_with(CURRENT_IMAGE_URL)
        self.assertTrue(all(self.store.image_source(item["id"])[1] == cache_key(CURRENT_IMAGE_URL)
                            for item in self.store.list_items()))

    def test_cache_files_stay_in_private_temporary_instance_directory(self):
        item_id, _ = self.seed_old_image()
        self.assertEqual(self.cache.directory, self.data_dir / "thumbnails")
        self.assertTrue(self.cache.directory.is_relative_to(self.data_dir))
        self.assertEqual(stat.S_IMODE(self.cache.directory.stat().st_mode), 0o700)
        files = list(self.cache.directory.iterdir())
        self.assertEqual(len(files), 1)
        self.assertTrue(files[0].is_relative_to(self.data_dir))
        self.assertEqual(stat.S_IMODE(files[0].stat().st_mode), 0o600)
        self.assertEqual(self.item()["id"], item_id)

    def test_image_api_requires_pairing_and_serves_a_local_png(self):
        self.ingest([self.row(image_url=CURRENT_IMAGE_URL)])
        item_id = self.item()["id"]
        config = Config(self.data_dir)
        config.update({"scan_enabled": False, "reports": {"enabled": False}})
        scheduler = Scheduler(self.store, config)
        server = LocalServer(config, self.store, scheduler, port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            path = f"/api/v1/items/{item_id}/thumbnail"
            connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
            try:
                connection.request("GET", path)
                response = connection.getresponse()
                self.assertEqual(response.status, 401)
                response.read()
            finally:
                connection.close()

            connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
            try:
                with patch("cartwatch.thumbnails.download", return_value=self.fixture("coffee.jpg")) as mocked:
                    connection.request("GET", path, headers={"Authorization": "Bearer " + config.get()["token"]})
                    response = connection.getresponse()
                    payload = json.loads(response.read())
                self.assertEqual(response.status, 200)
                mocked.assert_called_once_with(CURRENT_IMAGE_URL)
            finally:
                connection.close()
            self.assertTrue(payload["image"].startswith("data:image/png;base64,"))
            image = base64.b64decode(payload["image"].split(",", 1)[1])
            self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n"))
            self.assertEqual(server.thumbnails.directory.resolve(), (self.data_dir / "thumbnails").resolve())
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_source_allowlist_and_download_limits(self):
        accepted = (
            ("jd", "https://img12.360buyimg.com/product.jpg"),
            ("taobao", TAOBAO_IMAGE_URL),
        )
        for platform, source in accepted:
            with self.subTest(accepted=source):
                self.assertEqual(valid_source(source, platform), source)

        rejected = (
            ("jd", "http://img12.360buyimg.com/product.jpg"),
            ("jd", "https://img12.360buyimg.com.evil.example/product.jpg"),
            ("jd", "https://user@img12.360buyimg.com/product.jpg"),
            ("jd", "https://img12.360buyimg.com:443/product.jpg"),
            ("jd", "https://img12.360buyimg.com/product.jpg#fragment"),
            ("taobao", "https://img12.360buyimg.com/product.jpg"),
            ("taobao", "https://img.alicdn.com/white space.jpg"),
        )
        for platform, source in rejected:
            with self.subTest(rejected=source):
                self.assertIsNone(valid_source(source, platform))
        self.assertIsNone(valid_source("https://img.alicdn.com/" + "x" * 2050, "taobao"))

        redirect = NoRedirect()
        self.assertIsNone(redirect.redirect_request(Request(CURRENT_IMAGE_URL), None, 302, "Found", {}, "https://evil.example/image"))

        class Response:
            def __init__(self, body, content_type):
                self.body = body
                self.offset = 0
                self.headers = Message()
                self.headers["Content-Type"] = content_type

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read1(self, size):
                chunk = self.body[self.offset:self.offset + size]
                self.offset += len(chunk)
                return chunk

        opener = type("Opener", (), {"open": lambda self, request, timeout: Response(b"jpeg", "image/jpeg")})()
        with patch("cartwatch.thumbnails.build_opener", return_value=opener) as mocked:
            self.assertEqual(download(CURRENT_IMAGE_URL), b"jpeg")
        self.assertIsInstance(mocked.call_args.args[0], NoRedirect)

        for body, content_type in ((b"data", "application/octet-stream"), (b"x" * (MAX_BYTES + 1), "image/jpeg")):
            opener = type("Opener", (), {"open": lambda self, request, timeout, response=Response(body, content_type): response})()
            with patch("cartwatch.thumbnails.build_opener", return_value=opener):
                with self.subTest(content_type=content_type, length=len(body)):
                    with self.assertRaises(ValueError):
                        download(CURRENT_IMAGE_URL)


if __name__ == "__main__":
    unittest.main()
