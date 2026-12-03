"""On-demand local thumbnails from the two cart image CDNs."""
from __future__ import annotations

import hashlib
import io
import logging
from http.client import HTTPException
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request

MAX_BYTES = 2 * 1024 * 1024
HOSTS = {"taobao": r"(?:img|gw|imgextra)\.alicdn\.com", "jd": r"img[0-9]{1,2}\.360buyimg\.com"}


def valid_source(value, platform):
    if not isinstance(value, str) or len(value) > 2048 or re.search(r"[\s\\\x00-\x1f]", value):
        return None
    try:
        url = urlsplit(value)
        if url.scheme == "https" and re.fullmatch(HOSTS[platform], url.netloc.lower()) and url.path.startswith("/") and not url.fragment:
            return value
    except ValueError:
        pass
    return None


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def download(url):
    request = Request(url, headers={"Accept": "image/jpeg,image/png,image/webp", "User-Agent": "CartWatch/1"})
    with build_opener(NoRedirect()).open(request, timeout=5) as response:
        if response.headers.get_content_type() not in {"image/jpeg", "image/png", "image/webp"}:
            raise ValueError("unsupported image")
        end = time.monotonic() + 8
        body = bytearray()
        while len(body) <= MAX_BYTES and time.monotonic() < end:
            chunk = response.read1(65536)
            if not chunk:
                return bytes(body)
            body.extend(chunk)
    raise ValueError("image exceeds download limit")


def make_preview(body, directory):
    if not (body.startswith(b"\xff\xd8\xff") or body.startswith(b"\x89PNG\r\n\x1a\n")
            or body[:4] == b"RIFF" and body[8:12] == b"WEBP"):
        raise ValueError("invalid image")
    if sys.platform == "darwin":
        with tempfile.TemporaryDirectory(dir=directory) as scratch:
            source, preview = Path(scratch, "image"), Path(scratch, "preview.png")
            source.write_bytes(body)
            def sips(*args):
                return subprocess.run(["/usr/bin/sips", *args], capture_output=True, check=True, timeout=8)
            info = sips("-g", "pixelWidth", "-g", "pixelHeight", str(source)).stdout
            dims = re.findall(rb"pixel(?:Width|Height):\s*(\d+)", info)
            if len(dims) != 2 or not 0 < int(dims[0]) * int(dims[1]) <= 32000000:
                raise ValueError("invalid dimensions")
            sips("-Z", "192", "-s", "format", "png", str(source), "--out", str(preview))
            return preview.read_bytes()
    from PIL import Image
    try:
        with Image.open(io.BytesIO(body)) as image:
            if image.width * image.height > 32000000:
                raise ValueError("image too large")
            image.thumbnail((192, 192))
            output = io.BytesIO()
            image.convert("RGBA").save(output, "PNG")
            return output.getvalue()
    except Image.DecompressionBombError as exc:
        raise ValueError("image too large") from exc


def cache_key(source):
    return hashlib.sha256(source.encode()).hexdigest()


class ThumbnailCache:
    def __init__(self, directory):
        self.directory = Path(directory) / "thumbnails"
        self.locks = [threading.Lock() for _ in range(4)]
        self.retry_after = {}
        self.wake = threading.Event()
        self.closed = threading.Event()
        self.worker = None
        self.worker_lock = threading.Lock()

    def schedule(self, store):
        """A scan only wakes the worker. Network and decoding stay off the price path."""
        with self.worker_lock:
            if self.closed.is_set():
                return
            self.wake.set()
            if self.worker is None or not self.worker.is_alive():
                self.worker = threading.Thread(target=self._warm, args=(store,), daemon=True)
                try:
                    self.worker.start()
                except RuntimeError:
                    self.worker = None
                    logging.getLogger("cartwatch").warning("缩略图将在查看时加载")

    def _warm(self, store):
        while self.wake.wait():
            self.wake.clear()
            if self.closed.is_set():
                return
            try:
                for item_id, source, cached in store.image_candidates():
                    if self.closed.is_set():
                        return
                    key = cache_key(source)
                    if key != cached or not (self.directory / (key + ".png")).is_file():
                        self.get(store, item_id)
            except Exception:
                logging.getLogger("cartwatch").warning("本轮缩略图缓存未完成")

    def close(self):
        with self.worker_lock:
            self.closed.set()
            self.wake.set()
        if self.worker is not None:
            self.worker.join(timeout=30)

    def get(self, store, item_id):
        source, old_key, platform = store.image_source(item_id)
        if not valid_source(source, platform):
            return None
        key = cache_key(source)
        path = self.directory / (key + ".png")
        with self.locks[int(key[:2], 16) % len(self.locks)]:
            if not path.exists() and time.monotonic() >= self.retry_after.get(key, 0):
                try:
                    self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
                    preview = make_preview(download(source), self.directory)
                    with tempfile.TemporaryDirectory(dir=self.directory) as scratch:
                        tmp = Path(scratch, "preview")
                        tmp.write_bytes(preview)
                        tmp.chmod(0o600)
                        os.replace(tmp, path)
                    self.retry_after.pop(key, None)
                except (OSError, ValueError, HTTPException, subprocess.SubprocessError, ImportError):
                    self.retry_after[key] = time.monotonic() + 300
            if path.is_file():
                if old_key != key:
                    store.image_cached(item_id, source, key)
                return path.read_bytes()
            if old_key and re.fullmatch("[0-9a-f]{64}", old_key):
                old = self.directory / (old_key + ".png")
                if old.is_file():
                    return old.read_bytes()
            return None
