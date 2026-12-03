"""Short-lived pairing codes owned by a single running service."""
import hmac
import json
import secrets
import threading
import time

from .config import atomic_json


RESOURCE = "cartwatch-pairing.local.json"
LIFETIME = 15 * 60


class PairingCodes:
    def __init__(self, port):
        self.port = port
        self.lock = threading.Lock()
        self.codes = {}
        self.resource = None

    def _new(self):
        return f"cw_link_{self.port}_{secrets.token_urlsafe(32)}", time.monotonic() + LIFETIME

    def publish(self, extension):
        with self.lock:
            path = extension / RESOURCE
            ticket = self._new()
            atomic_json(path, {"code": ticket[0]})
            self.resource = path
            self.codes["extension"] = ticket

    def issue(self):
        with self.lock:
            ticket = self._new()
            self.codes["manual"] = ticket
            return ticket[0]

    def redeem(self, supplied):
        if not isinstance(supplied, str) or not supplied.isascii() or len(supplied) > 80:
            return False
        with self.lock:
            for kind, (code, deadline) in self.codes.items():
                if time.monotonic() < deadline and hmac.compare_digest(supplied, code):
                    if kind == "extension":
                        self._remove_resource()
                    del self.codes[kind]
                    return True
        return False

    def _remove_resource(self):
        if self.resource is not None:
            try:
                if json.loads(self.resource.read_text(encoding="utf-8")).get("code") == self.codes["extension"][0]:
                    self.resource.unlink()
            except (OSError, ValueError, AttributeError):
                pass  # The in-memory code is still single-use.
            self.resource = None

    def close(self):
        with self.lock:
            self._remove_resource()
            self.codes.clear()
