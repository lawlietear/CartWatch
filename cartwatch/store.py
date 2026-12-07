"""Transactional local cart observations, alerts and short-lived collection jobs.

All monetary values are integer fen.  A successful HTTP request does not imply
that a cart was completely scanned, and an absent row never implies deletion.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import unicodedata
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit


from . import safety, trends, thumbnails

UTC = timezone.utc
PLATFORMS = {"jd", "taobao"}
STATUSES = {"ok", "partial", "needs_login", "verification_required", "adapter_unmatched", "failed", "rate_limited", "access_denied"}
COVERAGES = {"complete", "partial", "unknown"}
PRICE_KINDS = {"cart_display", "product_display", "app_display", "member_display", "coupon_estimate"}
JD_PRICE_LABELS = {
    "jd_plus_estimate": "PLUS到手价", "jd_government_estimate": "政府补贴价",
    "jd_newcomer_estimate": "新人到手价", "jd_subsidy_estimate": "补贴到手价",
    "jd_claimed_subsidy_estimate": "补贴领后价",
    "jd_subsidized_display": "补贴价", "jd_member_estimate": "会员到手价",
    "jd_lv1_member_estimate": "Lv1会员到手价",
    "jd_flash_sale_display": "秒杀价",
    "jd_bundle_display": "套装价", "jd_bundle_estimate": "套装到手价",
}
MAX_FEN = 10_000_000_000
MAX_ITEMS = 1000
MAX_BODY = 2 * 1024 * 1024
HEARTBEAT_STALE_MINUTES = 10
JOB_LEASE_SECONDS = 180
TIMELINE_HOURS = {168, 336, 720, 2160, 4320, 8760}


def _utcnow() -> datetime:
    return datetime.now(UTC)


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _datetime(value: Any, field: str = "captured_at") -> datetime:
    if not isinstance(value, str) or len(value) > 64:
        raise ValueError(f"{field}: expected ISO timestamp with timezone")
    try:
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (ValueError, TypeError) as exc:
        raise ValueError(f"{field}: invalid ISO timestamp") from exc
    if result.tzinfo is None:
        raise ValueError(f"{field}: timezone is required")
    return result.astimezone(UTC)


def _integer(value: Any, field: str, minimum: int, maximum: int) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{field}: expected integer in [{minimum}, {maximum}]")
    return value


def _plain(value: Any, field: str, maximum: int = 512, empty: bool = False) -> str:
    if not isinstance(value, str) or len(value) > maximum:
        raise ValueError(f"{field}: expected plain text up to {maximum} characters")
    if any(ord(c) < 32 and c not in "\t\n\r" for c in value):
        raise ValueError(f"{field}: control characters are not allowed")
    result = " ".join(unicodedata.normalize("NFKC", value).split())
    if not result and not empty:
        raise ValueError(f"{field}: must not be empty")
    return result


def _identifier(value: Any, field: str, empty: bool = False) -> str:
    if empty and value == "":
        return ""
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,32}", value):
        raise ValueError(f"{field}: expected a numeric platform identifier")
    if int(value) <= 0:
        raise ValueError(f"{field}: must be positive")
    return value


def _safe_url(value: Any, platform: str, *, product_id: str | None = None,
              sku_id: str = "") -> str:
    if not isinstance(value, str) or len(value) > 2048 or any(ord(c) < 33 for c in value):
        raise ValueError("url: expected an HTTPS platform URL")
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError as exc:
        raise ValueError("url: malformed URL") from exc
    if parts.scheme != "https" or parts.username or parts.password or port not in (None, 443):
        raise ValueError("url: HTTPS with no credentials or nonstandard port required")
    if product_id is None:
        if platform == "jd" and parts.hostname == "cart.jd.hk" and parts.path == "/cart_index":
            return "https://cart.jd.hk/cart_index"
        hosts_paths = {
            "jd": ("cart.jd.com", {"/cart_index", "/cart_index.action", "/cart.action"}),
            "taobao": ("cart.taobao.com", {"/cart.htm"}),
        }
        host, paths = hosts_paths[platform]
        if parts.hostname != host or parts.path not in paths:
            raise ValueError("source_url: cart URL does not match platform")
        return f"https://{host}{parts.path}"
    if platform == "jd":
        if parts.hostname != "item.jd.com" or parts.path != f"/{product_id}.html":
            raise ValueError("url: JD item URL and product_id must match")
        if sku_id and sku_id != product_id:
            raise ValueError("sku_id: JD SKU must match the product URL identifier")
        return f"https://item.jd.com/{product_id}.html"
    if parts.hostname not in {"item.taobao.com", "detail.tmall.com"} or parts.path != "/item.htm":
        raise ValueError("url: unsupported Taobao/Tmall product URL")
    query = parse_qs(parts.query, keep_blank_values=True)
    if query.get("id") != [product_id]:
        raise ValueError("url: Taobao/Tmall product id does not match")
    for key in ("skuId", "sku_id"):
        url_skus = query.get(key)
        if url_skus is not None and (len(url_skus) != 1 or not sku_id or url_skus[0] != sku_id):
            raise ValueError("url: SKU query does not match the observed SKU")
    canonical = {"id": product_id}
    if sku_id:
        canonical["skuId"] = sku_id
    return f"https://{parts.hostname}/item.htm?{urlencode(canonical)}"


_PRICE = re.compile(
    r"(?:(?:单价|价格|售价|现价|券后价|到手价|优惠价|补贴券后|秒杀券后|(?:政府|国家|平台)?补贴后(?:价|约)?)\s*[:：]?\s*)?"
    r"(?:[¥￥]|(?:CNY|RMB)\s*)?\s*"
    r"((?:[1-9]\d{0,2}(?:,\d{3})+)|(?:0|[1-9]\d*))"
    r"(?:\.(\d{1,2}))?\s*(?:元)?",
    re.IGNORECASE,
)


def _price_text(value: Any, fen: int) -> str:
    text = _plain(value, "price_text", 128)
    # Parse the whole string. Extracting the first number would turn ranges,
    # instalments, deposits and totals into apparently cheap unit prices.
    match = _PRICE.fullmatch(text)
    if not match:
        raise ValueError("price_text: not an unambiguous single CNY unit price")
    fraction = (match.group(2) or "").ljust(2, "0")
    parsed = int(match.group(1).replace(",", "")) * 100 + int(fraction or "0")
    if parsed != fen:
        raise ValueError("price_text: displayed amount does not match price_fen")
    return text


def _specific_variant(spec: str) -> bool:
    if not spec or re.search(r"请选择|未选择|默认规格", spec):
        return False
    generic = {"默认", "规格", "商品规格", "颜色", "尺码", "多规格", "sku", "unknown", "未知", "无", "暂无", "-", "--"}
    values = re.sub(r"(?:颜色分类|商品规格|规格分类|颜色|色号|尺码|尺寸|型号|款式|版本|容量|套装|套餐|规格)\s*[:：]\s*", "", spec)
    values = re.sub(r"[\s;；,，|/：:]+", "", values)
    return bool(values) and values.casefold() not in generic


def _context(row: Any) -> dict:
    return {key: row[key] for key in ("quantity", "region_key", "price_kind")}


def _target_context(row: Any) -> dict | None:
    raw = row["target_context_json"]
    return _context(json.loads(raw)) if raw else None


def _target_set_at(row: Any) -> str | None:
    raw = row["target_context_json"]
    return json.loads(raw).get("set_at") if raw else None


def _prepare_row(raw: Any, platform: str, account: str) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("item: expected object")
    allowed = {"product_id", "sku_id", "spec_text", "variant_unlisted", "title", "shop", "url", "quantity",
               "price_fen", "price_kind", "price_text", "promotion_text", "region_key", "confidence", "cart_position", "image_url"}
    if set(raw) - allowed:
        raise ValueError("item: unknown fields are not accepted")
    if raw.get("confidence") != "high":
        raise ValueError("confidence: only high-confidence identities and prices are accepted")
    product = _identifier(raw.get("product_id"), "product_id")
    sku = _identifier(raw.get("sku_id", ""), "sku_id", empty=True)
    spec = _plain(raw.get("spec_text", ""), "spec_text", 512, empty=True)
    unlisted = raw.get("variant_unlisted", False)
    if type(unlisted) is not bool or (unlisted and (platform != "taobao" or sku or spec)):
        raise ValueError("variant_unlisted: requires a Taobao row with no displayed variant")
    if platform == "jd":
        sku = sku or product
    elif not unlisted and not sku and not _specific_variant(spec):
        raise ValueError("spec_text: Taobao needs a trusted SKU or a specific variant")
    kind = raw.get("price_kind")
    if not isinstance(kind, str) or (kind not in PRICE_KINDS and (platform != "jd" or kind not in JD_PRICE_LABELS)):
        raise ValueError("price_kind: unsupported unit-price kind")
    fen = _integer(raw.get("price_fen"), "price_fen", 1, MAX_FEN)
    price_text = raw.get("price_text")
    if kind in JD_PRICE_LABELS:
        prefix = JD_PRICE_LABELS[kind] + " "
        price_text = _plain(price_text, "price_text", 128)
        if not price_text.startswith((prefix + "¥", prefix + "￥")):
            raise ValueError("price_text: displayed JD label must match the price kind")
        price_text = prefix + _price_text(price_text[len(prefix):], fen)
    else:
        price_text = _price_text(price_text, fen)
    position = raw.get("cart_position")
    if position is not None:
        position = _integer(position, "cart_position", 1, MAX_ITEMS)
    variant = "unlisted" if unlisted else f"sku:{sku}" if sku else f"spec:{spec.casefold()}"
    identity = json.dumps([platform, account, product, variant], ensure_ascii=False, separators=(",", ":"))
    return {
        "id": hashlib.sha256(identity.encode()).hexdigest()[:32], "identity": identity,
        "platform": platform, "account_key": account, "product_id": product,
        "sku_id": sku, "spec_text": spec,
        "title": _plain(raw.get("title"), "title", 1024),
        "shop": _plain(raw.get("shop", ""), "shop", 256, empty=True),
        "url": _safe_url(raw.get("url"), platform, product_id=product, sku_id=sku),
        "quantity": _integer(raw.get("quantity"), "quantity", 1, 9999),
        "price_fen": fen, "price_kind": kind, "price_text": price_text,
        "cart_position": position, "image_url": thumbnails.valid_source(raw.get("image_url"), platform),
        "promotion_text": _plain(raw.get("promotion_text", ""), "promotion_text", 1024, empty=True),
        "region_key": _plain(raw.get("region_key", "default"), "region_key", 128),
    }


def _prepare_availability_audit(value: Any, platform: str) -> dict:
    if not isinstance(value, dict) or set(value) != {"first", "second"}:
        raise ValueError("availability_audit: two observation frames are required")
    base_fields = {"position", "reason", "product_id", "sku_id"}
    control_values = {"checkbox": ("enabled", "disabled", "missing"), "quantity": ("editable", "readonly", "disabled", "missing"),
                      "price": ("marked_invalid", "visible", "missing")}
    for frame in value.values():
        if not isinstance(frame, dict) or set(frame) != {"matched_rows", "rows"}:
            raise ValueError("availability_audit: invalid observation frame")
        matched = _integer(frame["matched_rows"], "matched_rows", 0, 1_000_000)
        rows = frame["rows"]
        if not isinstance(rows, list) or len(rows) > min(matched, MAX_ITEMS):
            raise ValueError("availability_audit: invalid row list")
        positions = set()
        for row in rows:
            if not isinstance(row, dict) or set(row) - {"controls"} != base_fields:
                raise ValueError("availability_audit: invalid row")
            if "controls" in row:
                controls = row["controls"]
                if (not isinstance(controls, dict) or set(controls) != set(control_values)
                        or any(controls[name] not in values for name, values in control_values.items())):
                    raise ValueError("availability_audit: invalid control states")
            position = _integer(row["position"], "position", 1, min(matched, MAX_ITEMS))
            if position in positions:
                raise ValueError("availability_audit: duplicate row position")
            positions.add(position)
            reason = row["reason"]
            if platform == "jd":
                valid = reason in ("暂不支持购买", "商品补货中") and row.get("controls") == {
                    "checkbox": "disabled", "quantity": "missing", "price": "missing",
                }
            else:
                valid = isinstance(reason, str) and re.fullmatch(
                    r"invalid_price_read_only|(?:商品)?(?:已失效|失效|已下架|已售罄|售罄|已售完|暂时缺货|无货)", reason
                )
            if not valid:
                raise ValueError("availability_audit: invalid reason")
            product = _identifier(row["product_id"], "product_id", empty=True)
            sku = _identifier(row["sku_id"], "sku_id", empty=True)
            if sku and not product:
                raise ValueError("availability_audit: SKU requires a product")
    return value


def _prepare_snapshot(snapshot: Any, now: datetime) -> dict:
    if not isinstance(snapshot, dict):
        raise ValueError("snapshot: expected object")
    allowed = {"schema_version", "run_id", "platform", "account_key", "captured_at", "source_url",
               "status", "coverage", "expected_count", "errors", "items", "availability_audit", "local_cancellation", "price_label_samples"}
    if set(snapshot) - allowed:
        raise ValueError("snapshot: unknown fields are not accepted")
    if type(snapshot.get("schema_version")) is not int or snapshot["schema_version"] != 1:
        raise ValueError("schema_version: only version 1 is supported")
    try:
        encoded = json.dumps(snapshot, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    except (TypeError, ValueError) as exc:
        raise ValueError("snapshot: must be valid JSON") from exc
    if len(encoded) > MAX_BODY:
        raise ValueError("snapshot: exceeds 2 MiB")
    run_id = _plain(snapshot.get("run_id"), "run_id", 128)
    if not re.fullmatch(r"[A-Za-z0-9_.:-]+", run_id):
        raise ValueError("run_id: invalid characters")
    platform = snapshot.get("platform")
    if not isinstance(platform, str) or platform not in PLATFORMS:
        raise ValueError("platform: expected jd or taobao")
    account = _plain(snapshot.get("account_key", "default"), "account_key", 128)
    captured = _datetime(snapshot.get("captured_at"))
    if captured > now + timedelta(minutes=5):
        raise ValueError("captured_at: more than five minutes in the future")
    status = snapshot.get("status")
    coverage = snapshot.get("coverage")
    if not isinstance(status, str) or not isinstance(coverage, str) or status not in STATUSES or coverage not in COVERAGES:
        raise ValueError("status/coverage: unsupported value")
    availability_audit = None
    if "availability_audit" in snapshot:
        if status not in {"ok", "partial"}:
            raise ValueError("availability_audit: requires a successful cart observation")
        availability_audit = _prepare_availability_audit(snapshot["availability_audit"], platform)
    price_label_samples = []
    if "price_label_samples" in snapshot:
        labels = snapshot["price_label_samples"]
        if (platform != "taobao" or status not in {"ok", "partial"} or not isinstance(labels, list)
                or not 1 <= len(labels) <= 16):
            raise ValueError("price_label_samples: expected at most 16 labels from a Taobao observation")
        price_label_samples = list(dict.fromkeys(_plain(label, "price_label", 24) for label in labels))
    expected = snapshot.get("expected_count")
    if expected is not None:
        expected = _integer(expected, "expected_count", 0, 1_000_000)
    source = _safe_url(snapshot.get("source_url"), platform)
    errors = snapshot.get("errors", [])
    if not isinstance(errors, list) or len(errors) > 200:
        raise ValueError("errors: expected at most 200 short messages")
    errors = [_plain(error, "errors", 512) for error in errors]
    raw_items = snapshot.get("items")
    if not isinstance(raw_items, list) or len(raw_items) > MAX_ITEMS:
        raise ValueError("items: expected a list of at most 1000 products")
    local_cancellation = snapshot.get("local_cancellation")
    if "local_cancellation" in snapshot and (local_cancellation not in ("acceptance_changed", "tab_closed")
            or status != "failed" or coverage != "unknown" or raw_items or expected is not None):
        raise ValueError("local_cancellation: expected a known local cancellation without a price result")
    rows_by_id = {}
    row_counts = {}
    conflicting_ids = set()
    rejected = 0
    seen_products = set()
    repeated_products = set()
    for index, raw in enumerate(raw_items):
        try:
            if status not in {"ok", "partial"}:
                raise ValueError(f"scan status {status}: row is not trusted")
            row = _prepare_row(raw, platform, account)
            if platform == "taobao":
                product = row["product_id"]
                if product in seen_products:
                    repeated_products.add(product)
                seen_products.add(product)
            item_id = row["id"]
            if item_id in conflicting_ids:
                raise ValueError("conflicting duplicate product/variant; entire group is rejected")
            if item_id in rows_by_id:
                row_counts[item_id] += 1
                if (row | {"image_url": None}) == (rows_by_id[item_id] | {"image_url": None}):
                    if row["image_url"]:
                        rows_by_id[item_id]["image_url"] = row["image_url"]
                    # Repeated rendering while scrolling can produce exactly
                    # the same observation. It is one row, not extra evidence.
                    continue
                rejected += row_counts[item_id]
                rows_by_id.pop(item_id)
                conflicting_ids.add(item_id)
                errors.append(f"item[{index}]: conflicting duplicate product/variant; entire group is rejected")
                continue
            rows_by_id[item_id] = row
            row_counts[item_id] = 1
        except ValueError as exc:
            rejected += 1
            errors.append(f"item[{index}]: {exc}")
    rows = []
    for item_id, row in rows_by_id.items():
        if platform == "taobao" and not row["sku_id"] and not row["spec_text"] and row["product_id"] in repeated_products:
            rejected += row_counts[item_id]
            errors.append("同一淘宝商品出现多行，无法区分未显示规格的行")
        else:
            rows.append(row)
    count_matches = expected is None or expected == len(rows)
    if source == "https://cart.jd.hk/cart_index" and coverage == "complete" and expected != 0:
        count_matches = False
    if not count_matches and coverage == "complete" and availability_audit:
        first = availability_audit["first"]
        price_positions = {row["cart_position"] for row in rows}
        unavailable_positions = {row["position"] for row in first["rows"]}
        count_matches = (
            first == availability_audit["second"] and first["matched_rows"] == expected
            and len(price_positions) == len(rows)
            and all(position is not None and 1 <= position <= expected for position in price_positions)
            and price_positions.isdisjoint(unavailable_positions)
            and len(price_positions) + len(unavailable_positions) == expected
        )
    if status not in {"ok", "partial"}:
        coverage = "unknown"
    elif rejected or coverage == "partial" or not count_matches:
        if not count_matches:
            errors.append("expected_count does not match accepted product rows; coverage is partial")
        status, coverage = "partial", "partial"
    return {
        "run_id": run_id, "snapshot_hash": hashlib.sha256(encoded).hexdigest(),
        "platform": platform, "account_key": account, "captured_at": _iso(captured),
        "source_url": source, "status": status, "coverage": coverage, "expected_count": expected,
        "local_cancellation": local_cancellation,
        "availability_audit": availability_audit,
        "price_label_samples": price_label_samples,
        "rows": rows, "rejected": rejected, "errors": errors, "received_at": _iso(now),
    }


_SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
 id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, platform TEXT NOT NULL,
 account_key TEXT NOT NULL, product_id TEXT NOT NULL, sku_id TEXT NOT NULL,
 spec_text TEXT NOT NULL, title TEXT NOT NULL, shop TEXT NOT NULL, url TEXT NOT NULL,
 quantity INTEGER NOT NULL, price_fen INTEGER NOT NULL CHECK(price_fen > 0),
 price_kind TEXT NOT NULL, promotion_text TEXT NOT NULL, region_key TEXT NOT NULL,
 watch INTEGER NOT NULL DEFAULT 1, target_fen INTEGER, target_context_json TEXT,
 last_seen TEXT NOT NULL, first_seen TEXT NOT NULL, cart_position INTEGER, cart_order_at TEXT,
 priority INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS item_images (
 item_id TEXT PRIMARY KEY REFERENCES items(id), source TEXT NOT NULL, cached_key TEXT
);
CREATE TABLE IF NOT EXISTS scans (
 run_id TEXT PRIMARY KEY, snapshot_hash TEXT NOT NULL, platform TEXT NOT NULL,
 account_key TEXT NOT NULL, captured_at TEXT NOT NULL, received_at TEXT NOT NULL,
 source_url TEXT NOT NULL, status TEXT NOT NULL, coverage TEXT NOT NULL,
 expected_count INTEGER, accepted INTEGER NOT NULL, rejected INTEGER NOT NULL,
 errors_json TEXT NOT NULL, result_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS scans_platform_time ON scans(platform, captured_at DESC);
CREATE TABLE IF NOT EXISTS observations (
 id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL REFERENCES items(id),
 run_id TEXT NOT NULL REFERENCES scans(run_id), captured_at TEXT NOT NULL,
 price_fen INTEGER NOT NULL CHECK(price_fen > 0), quantity INTEGER NOT NULL,
 region_key TEXT NOT NULL, price_kind TEXT NOT NULL, price_text TEXT NOT NULL,
 UNIQUE(run_id, item_id)
);
CREATE INDEX IF NOT EXISTS observations_context_time
 ON observations(item_id, quantity, region_key, price_kind, captured_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS contexts (
 item_id TEXT NOT NULL REFERENCES items(id), quantity INTEGER NOT NULL,
 region_key TEXT NOT NULL, price_kind TEXT NOT NULL, price_fen INTEGER NOT NULL,
 captured_at TEXT NOT NULL, monitor_low_fen INTEGER NOT NULL,
 previous_price_fen INTEGER, target_active INTEGER NOT NULL DEFAULT 0,
 last_target_fen INTEGER,
 PRIMARY KEY(item_id, quantity, region_key, price_kind)
);
CREATE TABLE IF NOT EXISTS events (
 id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), run_id TEXT NOT NULL,
 type TEXT NOT NULL, title TEXT NOT NULL, platform TEXT NOT NULL, price_fen INTEGER NOT NULL,
 previous_price_fen INTEGER, target_fen INTEGER, created_at TEXT NOT NULL,
 quantity INTEGER NOT NULL, region_key TEXT NOT NULL, price_kind TEXT NOT NULL,
 acknowledged_at TEXT, UNIQUE(item_id, run_id)
);
CREATE INDEX IF NOT EXISTS events_pending ON events(acknowledged_at, created_at DESC);
CREATE TABLE IF NOT EXISTS jobs (
 id TEXT PRIMARY KEY, platform TEXT NOT NULL, reason TEXT NOT NULL,
 status TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
 worker_id TEXT, lease_until TEXT, finished_at TEXT, result_run_id TEXT,
 result_json TEXT
);
CREATE INDEX IF NOT EXISTS jobs_active ON jobs(status, created_at);
CREATE TABLE IF NOT EXISTS job_diagnostics (
 job_id TEXT NOT NULL REFERENCES jobs(id), phase TEXT NOT NULL, observed_at TEXT NOT NULL,
 elapsed_ms INTEGER NOT NULL, metrics_json TEXT NOT NULL, PRIMARY KEY(job_id, phase)
);
CREATE TABLE IF NOT EXISTS heartbeats (worker_id TEXT PRIMARY KEY, last_seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS heartbeat_info (worker_id TEXT PRIMARY KEY, info_json TEXT NOT NULL);
"""


class Store:
    def __init__(self, db_path: Path | str, *, collection_limits: dict | None = None):
        self.collection_limits = dict(safety.DEFAULT_LIMITS if collection_limits is None else collection_limits)
        self.db_path = str(db_path)
        self._anchor = None
        self._uri = self.db_path == ":memory:"
        if self._uri:
            self.db_path = f"file:cartwatch-{uuid.uuid4().hex}?mode=memory&cache=shared"
            self._anchor = self._connect()
        else:
            Path(self.db_path).expanduser().resolve().parent.mkdir(parents=True, exist_ok=True)
            self.db_path = str(Path(self.db_path).expanduser())
        with self._connection() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(_SCHEMA + safety.SCHEMA)
            # Serialize additive migrations so simultaneous initializers cannot
            # both attempt to add the same column.
            conn.execute("BEGIN IMMEDIATE")
            columns = {row["name"] for row in conn.execute("PRAGMA table_info(items)")}
            if "target_context_json" not in columns:
                conn.execute("ALTER TABLE items ADD COLUMN target_context_json TEXT")
            if "cart_position" not in columns:
                conn.execute("ALTER TABLE items ADD COLUMN cart_position INTEGER")
            if "cart_order_at" not in columns:
                conn.execute("ALTER TABLE items ADD COLUMN cart_order_at TEXT")
            if "priority" not in columns:
                conn.execute("ALTER TABLE items ADD COLUMN priority INTEGER NOT NULL DEFAULT 0")
            safety_columns = {row["name"] for row in conn.execute("PRAGMA table_info(collection_safety)")}
            if "manual_next_allowed_at" not in safety_columns:
                conn.execute("ALTER TABLE collection_safety ADD COLUMN manual_next_allowed_at TEXT")
                # The old deadline may include an earlier Retry-After. Keep it
                # until it expires rather than guessing which event set it.
                conn.execute("UPDATE collection_safety SET manual_next_allowed_at=next_allowed_at")
            # On upgrade, honour a last known login/challenge/adapter failure
            # instead of treating a fresh safety table as permission to retry.
            for platform in sorted(PLATFORMS):
                if conn.execute("SELECT 1 FROM collection_safety WHERE platform=?", (platform,)).fetchone():
                    continue
                previous = conn.execute("SELECT id,result_json FROM jobs WHERE platform=? AND result_json IS NOT NULL ORDER BY created_at DESC,rowid DESC LIMIT 1", (platform,)).fetchone()
                if previous:
                    outcome = json.loads(previous["result_json"]).get("status")
                    if outcome in safety.RISK_STATUSES:
                        safety.record(conn, platform, "job:" + previous["id"], outcome, _utcnow())
            for row in conn.execute("SELECT * FROM items WHERE target_fen IS NOT NULL AND target_context_json IS NULL").fetchall():
                conn.execute("UPDATE items SET target_context_json=? WHERE id=?", (
                    json.dumps(_context(row), ensure_ascii=False, sort_keys=True), row["id"]))

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=15, isolation_level=None, uri=self._uri)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=15000")
        return conn

    @contextmanager
    def _connection(self, write: bool = False):
        conn = self._connect()
        try:
            if write:
                conn.execute("BEGIN IMMEDIATE")
            yield conn
            if conn.in_transaction:
                conn.commit()
        except Exception:
            if conn.in_transaction:
                conn.rollback()
            raise
        finally:
            conn.close()

    def ingest(self, snapshot: dict) -> dict:
        prepared = _prepare_snapshot(snapshot, _utcnow())
        if prepared["local_cancellation"]:
            raise ValueError("local_cancellation: requires a leased job")
        with self._connection(write=True) as conn:
            return self._ingest(conn, prepared)

    def _ingest(self, conn: sqlite3.Connection, data: dict) -> dict:
        existing = conn.execute("SELECT snapshot_hash,result_json FROM scans WHERE run_id=?", (data["run_id"],)).fetchone()
        if existing:
            if existing["snapshot_hash"] != data["snapshot_hash"]:
                raise ValueError("run_id already exists with a different payload")
            result = json.loads(existing["result_json"])
            result["duplicate"] = True
            return result
        result = {"run_id": data["run_id"], "duplicate": False, "accepted": 0,
                  "rejected": data["rejected"], "alerts_created": 0,
                  "errors": list(data["errors"]), "status": data["status"], "coverage": data["coverage"]}
        if data["availability_audit"] is not None:
            result["availability_audit"] = data["availability_audit"]
        if data["price_label_samples"]:
            result["price_label_samples"] = data["price_label_samples"]
        # Insert the parent scan first; the transaction rolls it back if any
        # database operation fails. Observations cannot outlive their evidence.
        conn.execute("INSERT INTO scans VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
            data["run_id"], data["snapshot_hash"], data["platform"], data["account_key"],
            data["captured_at"], data["received_at"], data["source_url"], data["status"],
            data["coverage"], data["expected_count"], 0, data["rejected"],
            json.dumps(data["errors"], ensure_ascii=False), "{}"))
        for row in data["rows"]:
            item = conn.execute("SELECT * FROM items WHERE id=?", (row["id"],)).fetchone()
            context_key = (row["id"], row["quantity"], row["region_key"], row["price_kind"])
            context = conn.execute("SELECT * FROM contexts WHERE item_id=? AND quantity=? AND region_key=? AND price_kind=?", context_key).fetchone()
            captured = data["captured_at"]
            conflicting = conn.execute("""SELECT 1 FROM observations
                WHERE item_id=? AND quantity=? AND region_key=? AND price_kind=?
                  AND captured_at=? AND price_fen<>? LIMIT 1""",
                (*context_key, captured, row["price_fen"])).fetchone()
            if conflicting:
                result["rejected"] += 1
                result["errors"].append(f"item {row['product_id']}: conflicting price at the same captured_at")
                result["status"], result["coverage"] = "partial", "partial"
                continue
            if item is None:
                conn.execute("""INSERT INTO items
                    (id,identity,platform,account_key,product_id,sku_id,spec_text,title,shop,url,
                     quantity,price_fen,price_kind,promotion_text,region_key,last_seen,first_seen)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
                    row["id"], row["identity"], row["platform"], row["account_key"], row["product_id"],
                    row["sku_id"], row["spec_text"], row["title"], row["shop"], row["url"],
                    row["quantity"], row["price_fen"], row["price_kind"], row["promotion_text"],
                    row["region_key"], captured, captured))
                item = conn.execute("SELECT * FROM items WHERE id=?", (row["id"],)).fetchone()
            latest_for_item = captured >= item["last_seen"]
            latest_for_context = context is None or captured > context["captured_at"]
            previous = context["price_fen"] if context else None
            old_low = context["monitor_low_fen"] if context else None
            conn.execute("""INSERT INTO observations
                (item_id,run_id,captured_at,price_fen,quantity,region_key,price_kind,price_text)
                VALUES (?,?,?,?,?,?,?,?)""", (row["id"], data["run_id"], captured, row["price_fen"],
                    row["quantity"], row["region_key"], row["price_kind"], row["price_text"]))
            result["accepted"] += 1
            target = item["target_fen"]
            target_matches = target is not None and _target_context(item) == _context(row)
            target_set_at = _target_set_at(item)
            target_applies = target_matches and (target_set_at is None or captured >= target_set_at)
            target_met = bool(item["watch"] and target_applies and row["price_fen"] <= target)
            if latest_for_item and latest_for_context and item["watch"]:
                target_new = target_met and (context is None or not context["target_active"]
                            or context["last_target_fen"] != target or previous > target)
                event_type = None
                if target_new:
                    event_type = "target_reached"
                elif old_low is not None and row["price_fen"] < old_low:
                    event_type = "new_low"
                elif previous is not None and row["price_fen"] < previous:
                    event_type = "price_drop"
                if event_type:
                    event_id = hashlib.sha256(f"{row['id']}:{data['run_id']}".encode()).hexdigest()[:32]
                    conn.execute("""INSERT INTO events
                        (id,item_id,run_id,type,title,platform,price_fen,previous_price_fen,target_fen,
                         created_at,quantity,region_key,price_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
                        event_id, row["id"], data["run_id"], event_type, row["title"], row["platform"],
                        row["price_fen"], previous, target if target_applies else None, captured, row["quantity"],
                        row["region_key"], row["price_kind"]))
                    result["alerts_created"] += 1
            # Recalculate chronology after a delayed observation, without
            # emitting an alert or replacing the most recent displayed price.
            chronological = conn.execute("""SELECT price_fen,captured_at FROM observations
                WHERE item_id=? AND quantity=? AND region_key=? AND price_kind=?
                ORDER BY captured_at DESC,id DESC LIMIT 2""", context_key).fetchall()
            minimum = conn.execute("""SELECT MIN(price_fen) FROM observations
                WHERE item_id=? AND quantity=? AND region_key=? AND price_kind=?""", context_key).fetchone()[0]
            if latest_for_context and latest_for_item:
                active, announced_target = int(target_met), target
            else:
                active = context["target_active"] if context else 0
                announced_target = context["last_target_fen"] if context else None
            conn.execute("""INSERT INTO contexts
                (item_id,quantity,region_key,price_kind,price_fen,captured_at,monitor_low_fen,
                 previous_price_fen,target_active,last_target_fen) VALUES (?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(item_id,quantity,region_key,price_kind) DO UPDATE SET
                  price_fen=excluded.price_fen,captured_at=excluded.captured_at,
                  monitor_low_fen=excluded.monitor_low_fen,previous_price_fen=excluded.previous_price_fen,
                  target_active=excluded.target_active,last_target_fen=excluded.last_target_fen""", (
                *context_key, chronological[0]["price_fen"], chronological[0]["captured_at"], minimum,
                chronological[1]["price_fen"] if len(chronological) > 1 else None, active, announced_target))
            if latest_for_item:
                if row["image_url"]:
                    conn.execute("""INSERT INTO item_images(item_id,source) VALUES (?,?)
                        ON CONFLICT(item_id) DO UPDATE SET source=excluded.source""", (row["id"], row["image_url"]))
                conn.execute("""UPDATE items SET spec_text=?,title=?,shop=?,url=?,quantity=?,price_fen=?,
                    price_kind=?,promotion_text=?,region_key=?,last_seen=? WHERE id=?""", (
                    row["spec_text"], row["title"], row["shop"], row["url"], row["quantity"], row["price_fen"],
                    row["price_kind"], row["promotion_text"], row["region_key"], captured, row["id"]))
                if row["cart_position"] is not None:
                    conn.execute("UPDATE items SET cart_position=?,cart_order_at=? WHERE id=?",
                                 (row["cart_position"], captured, row["id"]))
            if captured < item["first_seen"]:
                conn.execute("UPDATE items SET first_seen=? WHERE id=?", (captured, row["id"]))
        conn.execute("UPDATE scans SET accepted=?,rejected=?,status=?,coverage=?,errors_json=?,result_json=? WHERE run_id=?", (
            result["accepted"], result["rejected"], result["status"], result["coverage"],
            json.dumps(result["errors"], ensure_ascii=False), json.dumps(result, ensure_ascii=False), data["run_id"]))
        return result

    @staticmethod
    def _items(conn: sqlite3.Connection) -> list[dict]:
        rows = conn.execute("""SELECT i.*,c.monitor_low_fen,c.previous_price_fen FROM items i
            LEFT JOIN contexts c ON c.item_id=i.id AND c.quantity=i.quantity
              AND c.region_key=i.region_key AND c.price_kind=i.price_kind
            ORDER BY i.watch DESC,i.last_seen DESC,i.id""").fetchall()
        output = []
        for row in rows:
            item = dict(row)
            item.pop("identity")
            item["watch"] = bool(item["watch"])
            item["priority"] = bool(item["priority"])
            item["target_context"] = _target_context(item)
            item.pop("target_context_json")
            item["target_context_matches"] = item["target_fen"] is None or item["target_context"] == _context(item)
            output.append(item)
        return output

    def list_items(self, expected_interval_minutes: int = 120) -> list[dict]:
        tolerance = trends.freshness_seconds(expected_interval_minutes)
        now = _utcnow()
        window_starts = {hours: now - timedelta(hours=hours) for hours in (24, 48)}
        with self._connection() as conn:
            conn.execute("BEGIN")
            items = self._items(conn)
            images = {row["item_id"]: thumbnails.cache_key(row["source"]) for row in conn.execute("SELECT item_id,source FROM item_images")}
            for item in items:
                item["image_key"] = images.get(item["id"])
                item["stale"] = trends.is_stale(item["last_seen"], now, expected_interval_minutes)
                item["stale_after_minutes"] = tolerance / 60
                if item["priority"]:
                    item["last_change"] = self._last_change(conn, item, tolerance)
                item["seen_in_latest_scan"] = self._seen_in_latest_scan(conn, item)
                changes, windows, trace = self._item_activity(conn, item, window_starts, now, expected_interval_minutes)
                item["recent_changes"] = changes
                item["price_windows"] = windows
                if trace:
                    item["price_trace"] = trace
            return items

    def image_source(self, item_id):
        with self._connection() as conn:
            row = conn.execute("""SELECT source,cached_key,platform FROM item_images
                JOIN items ON items.id=item_images.item_id WHERE item_id=?""", (item_id,)).fetchone()
            return tuple(row) if row else (None, None, None)

    def image_candidates(self):
        with self._connection() as conn:
            return conn.execute("""SELECT item_id,source,cached_key FROM item_images
                JOIN items ON items.id=item_images.item_id ORDER BY priority DESC,last_seen DESC""").fetchall()

    def image_cached(self, item_id, source, key):
        with self._connection(write=True) as conn:
            conn.execute("UPDATE item_images SET cached_key=? WHERE item_id=? AND source=?", (key, item_id, source))

    @staticmethod
    def _seen_in_latest_scan(conn, item):
        return conn.execute("""SELECT 1 FROM observations WHERE item_id=? AND run_id=(
            SELECT run_id FROM scans WHERE platform=? AND account_key=?
            ORDER BY captured_at DESC,received_at DESC,rowid DESC LIMIT 1)""",
            (item["id"], item["platform"], item["account_key"])).fetchone() is not None

    @staticmethod
    def _last_change(conn, item, tolerance):
        key = (item["id"], item["quantity"], item["region_key"], item["price_kind"])
        scope = "item_id=? AND quantity=? AND region_key=? AND price_kind=?"
        previous = conn.execute("SELECT captured_at,price_fen FROM observations WHERE " + scope +
                                " AND captured_at<? AND price_fen<>? ORDER BY captured_at DESC,id DESC LIMIT 1",
                                (*key, item["last_seen"], item["price_fen"])).fetchone()
        if previous is None:
            return None
        first = conn.execute("SELECT MIN(captured_at) FROM observations WHERE " + scope +
                             " AND captured_at>? AND captured_at<=?", (*key, previous["captured_at"], item["last_seen"])).fetchone()[0]
        prior_low = Store._price_low_before(conn, key, first)
        return {
            "at": first, "previous_at": previous["captured_at"], "previous_fen": previous["price_fen"],
            "price_fen": item["price_fen"], "new_low": item["price_fen"] < prior_low,
            "after_gap": (trends.parse_time(first) - trends.parse_time(previous["captured_at"])).total_seconds() > tolerance,
        }

    def operational_summary(self) -> dict:
        """Small read-only operational snapshot; never opens a shopping page."""
        with self._connection() as conn:
            conn.execute("BEGIN")
            heartbeat = conn.execute("SELECT h.last_seen,i.info_json FROM heartbeats h LEFT JOIN heartbeat_info i ON h.worker_id=i.worker_id ORDER BY h.last_seen DESC LIMIT 1").fetchone()
            latest, successes = {}, {}
            for platform in sorted(PLATFORMS):
                row = conn.execute("""SELECT status,coverage,captured_at,received_at,accepted,rejected,expected_count,result_json
                    FROM scans WHERE platform=? ORDER BY captured_at DESC,received_at DESC LIMIT 1""", (platform,)).fetchone()
                latest[platform] = self._scan_evidence(row) if row else None
                successes[platform] = conn.execute("SELECT MAX(captured_at) FROM scans WHERE platform=? AND status IN ('ok','partial')", (platform,)).fetchone()[0]
            return {"latest_scans": latest, "last_success": successes,
                    "extension": {"last_seen": heartbeat["last_seen"], **(json.loads(heartbeat["info_json"] or "{}"))} if heartbeat else {}}

    @staticmethod
    def _scan_evidence(row):
        scan = dict(row)
        audit = json.loads(scan.pop("result_json")).get("availability_audit")
        scan["covered_rows"] = scan["expected_count"] if scan["coverage"] == "complete" else None
        scan["confirmed_unavailable"] = None
        if (audit and audit["first"] == audit["second"] and scan["covered_rows"] is not None
                and scan["accepted"] + len(audit["first"]["rows"]) == scan["covered_rows"]):
            scan["confirmed_unavailable"] = len(audit["first"]["rows"])
        return scan

    def update_item(self, item_id: str, fields: dict) -> dict:
        if not isinstance(fields, dict) or not fields or set(fields) - {"watch", "target_fen", "priority"}:
            raise ValueError("item update: only watch, target_fen and priority are allowed")
        for key in ("watch", "priority"):
            if key in fields and type(fields[key]) is not bool:
                raise ValueError(f"{key}: expected boolean")
        if "target_fen" in fields and fields["target_fen"] is not None:
            _integer(fields["target_fen"], "target_fen", 1, MAX_FEN)
        with self._connection(write=True) as conn:
            before = conn.execute("SELECT * FROM items WHERE id=?", (item_id,)).fetchone()
            if before is None:
                raise ValueError("item not found")
            watch_changed = "watch" in fields and fields["watch"] != bool(before["watch"])
            target_changed = False
            if "target_fen" in fields:
                target_context = _context(before) if fields["target_fen"] is not None else None
                target_changed = fields["target_fen"] != before["target_fen"] or target_context != _target_context(before)
                if target_changed:
                    binding = {**target_context, "set_at": _iso(_utcnow())} if target_context else None
                    conn.execute("UPDATE items SET target_context_json=? WHERE id=?", (
                        json.dumps(binding, ensure_ascii=False, sort_keys=True) if binding else None, item_id))
            if watch_changed and fields["watch"] and not target_changed and before["target_fen"] is not None:
                binding = {**_target_context(before), "set_at": _iso(_utcnow())}
                conn.execute("UPDATE items SET target_context_json=? WHERE id=?", (json.dumps(binding, ensure_ascii=False, sort_keys=True), item_id))
            for key, value in fields.items():
                conn.execute(f"UPDATE items SET {key}=? WHERE id=?", (value, item_id))
            if watch_changed or fields.get("watch") is False:
                # A user cancelling a watch cancels its undelivered queue;
                # this is not a claim that an agent processed those events.
                conn.execute("DELETE FROM events WHERE item_id=? AND acknowledged_at IS NULL", (item_id,))
            elif target_changed:
                conn.execute("DELETE FROM events WHERE item_id=? AND type='target_reached' AND acknowledged_at IS NULL", (item_id,))
            if watch_changed or target_changed:
                conn.execute("UPDATE contexts SET target_active=0,last_target_fen=NULL WHERE item_id=?", (item_id,))
            return next(item for item in self._items(conn) if item["id"] == item_id)

    def history(self, item_id: str, limit: int = 200) -> list[dict]:
        _integer(limit, "limit", 1, 5000)
        with self._connection() as conn:
            return [dict(row) for row in conn.execute("""SELECT captured_at,price_fen,quantity,region_key,price_kind,run_id
                FROM observations WHERE item_id=? ORDER BY captured_at DESC,id DESC LIMIT ?""", (item_id, limit))]

    @staticmethod
    def _expire_jobs(conn: sqlite3.Connection, now: str) -> None:
        for row in conn.execute("SELECT id,platform FROM jobs WHERE status='running' AND reason<>'check' AND lease_until<=?", (now,)).fetchall():
            status = "lease_expired" if row["platform"] == "taobao" else "failed"
            safety.record(conn, row["platform"], "job:" + row["id"], status, _datetime(now))
        conn.execute("""UPDATE jobs SET status='expired',finished_at=?
            WHERE (status='pending' AND expires_at<=?) OR (status='running' AND lease_until<=?)""", (now, now, now))

    @staticmethod
    def _job(row: sqlite3.Row | None) -> dict | None:
        if row is None:
            return None
        result = dict(row)
        raw = result.pop("result_json", None)
        result["result"] = json.loads(raw) if raw else None
        return result

    def enqueue_job(self, platform: str, reason: str = "manual") -> dict:
        if not isinstance(platform, str) or platform not in PLATFORMS:
            raise ValueError("platform: expected jd or taobao")
        reason = _plain(reason, "reason", 128)
        with self._connection(write=True) as conn:
            now_dt = _utcnow()
            now = _iso(now_dt)
            self._expire_jobs(conn, now)
            row = conn.execute("""SELECT * FROM jobs WHERE platform=? AND (reason='check')=?
                AND status IN ('pending','running') ORDER BY created_at LIMIT 1""", (platform, reason == "check")).fetchone()
            if row:
                if reason == "manual" and row["status"] == "pending" and row["reason"] == "scheduled":
                    conn.execute("UPDATE jobs SET reason='manual' WHERE id=?", (row["id"],))
                    row = conn.execute("SELECT * FROM jobs WHERE id=?", (row["id"],)).fetchone()
                return self._job(row)
            if reason != "check":
                guard = safety.state(conn, platform, now_dt, self.collection_limits, job_reason=reason)
                if not guard["can_scan"]:
                    conn.commit()  # Preserve expiry/safety updates before reporting deferral.
                    raise safety.CollectionDeferred(guard)
            job_id = str(uuid.uuid4())
            conn.execute("INSERT INTO jobs(id,platform,reason,status,created_at,expires_at) VALUES (?,?,?,'pending',?,?)", (
                job_id, platform, reason, now, _iso(now_dt + timedelta(minutes=15))))
            return self._job(conn.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone())

    def cancel_pending_scheduled(self, platforms: list[str]) -> int:
        """Cancel queued scheduled work for the disabled platforms supplied.

        Manual work and already-running leases are intentionally unaffected.
        """
        if not isinstance(platforms, list) or any(not isinstance(value, str) or value not in PLATFORMS for value in platforms):
            raise ValueError("platforms: expected a list containing jd and/or taobao")
        if not platforms:
            return 0
        platforms = sorted(set(platforms))
        with self._connection(write=True) as conn:
            now = _iso(_utcnow())
            self._expire_jobs(conn, now)
            result = json.dumps({"status": "failed", "cancelled": True, "message": "配置已禁用此平台的计划扫描，待领取任务已取消。"}, ensure_ascii=False)
            placeholders = ",".join("?" for _ in platforms)
            cursor = conn.execute(f"""UPDATE jobs SET status='failed',finished_at=?,result_json=?
                WHERE status='pending' AND reason='scheduled' AND platform IN ({placeholders})""", (now, result, *platforms))
            return cursor.rowcount

    def claim_job(self, worker_id: str, platforms: list[str] | None = None,
                  check_job_id: str | None = None) -> dict | None:
        worker_id = _plain(worker_id, "worker_id", 128)
        if platforms is None:
            platforms = sorted(PLATFORMS)
        if not isinstance(platforms, list) or any(not isinstance(p, str) or p not in PLATFORMS for p in platforms):
            raise ValueError("platforms 须为 jd/taobao 数组")
        if check_job_id is not None:
            check_job_id = _plain(check_job_id, "check_job_id", 128)
        def permitted(candidate):
            if candidate["reason"] == "check":
                return candidate["id"] == check_job_id
            return check_job_id is None and candidate["platform"] in platforms
        with self._connection(write=True) as conn:
            now_dt = _utcnow()
            now = _iso(now_dt)
            self._expire_jobs(conn, now)
            conn.execute("INSERT INTO heartbeats(worker_id,last_seen) VALUES (?,?) ON CONFLICT(worker_id) DO UPDATE SET last_seen=excluded.last_seen", (worker_id, now))
            # A retry by the same worker returns its current lease rather than
            # consuming another job or silently extending its deadline.
            row = conn.execute("SELECT * FROM jobs WHERE status='running' AND worker_id=? ORDER BY created_at LIMIT 1", (worker_id,)).fetchone()
            if row:
                return self._job(row) if permitted(row) else None
            # One browser collection globally, including multiple profiles/workers.
            if conn.execute("SELECT 1 FROM jobs WHERE status='running'").fetchone():
                return None
            row = next((candidate for candidate in conn.execute("SELECT * FROM jobs WHERE status='pending' ORDER BY created_at,rowid")
                        if permitted(candidate) and (candidate["reason"] == "check" or safety.state(
                            conn, candidate["platform"], now_dt, self.collection_limits,
                            job_reason=candidate["reason"])["can_scan"])), None)
            if row is None:
                return None
            conn.execute("UPDATE jobs SET status='running',worker_id=?,lease_until=? WHERE id=?", (
                worker_id, _iso(now_dt + timedelta(seconds=JOB_LEASE_SECONDS)), row["id"]))
            return self._job(conn.execute("SELECT * FROM jobs WHERE id=?", (row["id"],)).fetchone())

    def finish_job(self, job_id: str, snapshot: dict) -> dict:
        prepared = _prepare_snapshot(snapshot, _utcnow())
        with self._connection(write=True) as conn:
            now = _iso(_utcnow())
            row = conn.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise ValueError("job not found")
            if row["platform"] != prepared["platform"]:
                raise ValueError("job and snapshot platforms do not match")
            if row["result_run_id"] is not None:
                if row["result_run_id"] != prepared["run_id"]:
                    raise ValueError("job already finished with a different run_id")
                previous = json.loads(row["result_json"])
                if row["reason"] == "check" or previous.get("cancelled"):
                    if previous.get("snapshot_hash") != prepared["snapshot_hash"]:
                        raise ValueError("任务不能用不同内容重复提交")
                    return {**previous, "duplicate": True}
                if prepared["local_cancellation"]:
                    raise ValueError("已完成采集不能改为取消")
                return self._ingest(conn, prepared)
            if row["status"] != "running" or row["lease_until"] is None or row["lease_until"] <= now:
                raise ValueError("job has no live lease; expired results are rejected")
            claimed_at = _datetime(row["lease_until"]) - timedelta(seconds=JOB_LEASE_SECONDS)
            if _datetime(prepared["captured_at"]) < claimed_at - timedelta(seconds=5):
                raise ValueError("snapshot predates this collection lease; old results cannot fulfil a new job")
            if conn.execute("SELECT 1 FROM jobs WHERE result_run_id=? AND id<>? LIMIT 1", (prepared["run_id"], job_id)).fetchone():
                raise ValueError("run_id already completed another job; a new job requires a new observation")
            if prepared["local_cancellation"]:
                cancellation = prepared["local_cancellation"]
                fallback = "本轮采集标签已关闭" if cancellation == "tab_closed" else "本轮因采集验收变化取消"
                result = {"run_id": prepared["run_id"], "duplicate": False, "cancelled": True,
                          "local_cancellation": cancellation,
                          "snapshot_hash": prepared["snapshot_hash"], "accepted": 0, "rejected": 0,
                          "alerts_created": 0, "status": "failed", "coverage": "unknown",
                          "errors": prepared["errors"], "message": prepared["errors"][0] if prepared["errors"] else fallback}
            elif row["reason"] == "check":
                # Checks exercise the same validators without creating price history or alerts.
                if len(prepared["rows"]) > 10:
                    raise ValueError("采集检查最多允许10件商品")
                result = {"run_id": prepared["run_id"], "duplicate": False, "check": True,
                          "snapshot_hash": prepared["snapshot_hash"], "accepted": 0,
                          "checked": len(prepared["rows"]), "rejected": prepared["rejected"],
                          "alerts_created": 0, "status": prepared["status"],
                          "coverage": prepared["coverage"], "errors": prepared["errors"]}
            else:
                result = self._ingest(conn, prepared)
            status = "completed" if result["status"] in {"ok", "partial"} else "failed"
            conn.execute("UPDATE jobs SET status=?,finished_at=?,result_run_id=?,result_json=? WHERE id=?", (
                status, now, prepared["run_id"], json.dumps(result, ensure_ascii=False), job_id))
            outcome = result["status"]
            if outcome == "partial" and result.get("checked", result["accepted"]) == 0:
                outcome = "failed"
            if not result.get("cancelled") and (row["reason"] != "check" or outcome in safety.CHECK_SITE_SIGNALS):
                safety.record(conn, row["platform"], "job:" + job_id, outcome, _datetime(now))
            return result

    def list_jobs(self, limit: int = 30) -> list[dict]:
        _integer(limit, "limit", 1, 1000)
        with self._connection(write=True) as conn:
            self._expire_jobs(conn, _iso(_utcnow()))
            return [self._job(row) for row in conn.execute("SELECT * FROM jobs ORDER BY created_at DESC,rowid DESC LIMIT ?", (limit,))]

    def record_job_diagnostics(self, job_id: str, worker_id: str, sample: dict) -> None:
        keys = {"phase", "elapsed_ms", "visibility", "rows", "expected", "verified", "unavailable", "scroller", "position", "loading"}
        extra_metrics = {"scroll_top", "scroll_max", "async_requests"}
        phases = ("first_sample", "first_advance", "batch_arrived", "waiting_more", "deadline", "complete")
        if not keys <= set(sample) <= keys | extra_metrics or sample["phase"] not in phases:
            raise ValueError("采集诊断字段或阶段无效")
        elapsed = _integer(sample["elapsed_ms"], "elapsed_ms", 0, 180_000)
        for field in ("rows", "verified", "unavailable"):
            _integer(sample[field], field, 0, 100_000)
        if sample["expected"] is not None:
            _integer(sample["expected"], "expected", 0, 100_000)
        for field in extra_metrics & sample.keys():
            _integer(sample[field], field, 0, 100_000_000)
        if (sample["visibility"] not in ("visible", "hidden", "prerender")
                or sample["scroller"] not in ("document", "list", "ancestor", "unknown")
                or sample["position"] not in ("top", "middle", "bottom", "unknown")
                or type(sample["loading"]) is not bool):
            raise ValueError("采集诊断状态无效")
        with self._connection(write=True) as conn:
            job = conn.execute("SELECT worker_id,platform,lease_until FROM jobs WHERE id=?", (job_id,)).fetchone()
            if not job or job["worker_id"] != worker_id or not job["lease_until"]:
                raise ValueError("诊断只接受本轮采集插件的记录")
            conn.execute("""INSERT INTO job_diagnostics VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(job_id,phase) DO UPDATE SET observed_at=excluded.observed_at,
                elapsed_ms=excluded.elapsed_ms, metrics_json=excluded.metrics_json
                WHERE excluded.elapsed_ms>job_diagnostics.elapsed_ms""",
                (job_id, sample["phase"], _iso(_utcnow()), elapsed, json.dumps(sample, ensure_ascii=False)))

    def problem_log(self) -> list[dict]:
        with self._connection() as conn:
            rows = conn.execute("""SELECT id,platform,reason,status,finished_at,lease_until,result_json
                FROM jobs WHERE (status IN ('expired','failed') OR
                    (status='completed' AND reason!='check' AND (json_extract(result_json,'$.status')='partial'
                        OR json_extract(result_json,'$.coverage') IN ('partial','unknown'))))
                AND COALESCE(json_extract(result_json,'$.cancelled'),0)=0
                ORDER BY finished_at DESC,rowid DESC LIMIT 100""").fetchall()
            if not rows:
                return []
            ids = [row["id"] for row in rows]
            samples = {}
            placeholders = ",".join("?" for _ in ids)
            for row in conn.execute(f"""SELECT job_id,metrics_json FROM job_diagnostics
                WHERE job_id IN ({placeholders}) ORDER BY elapsed_ms,
                CASE phase WHEN 'first_sample' THEN 0 WHEN 'first_advance' THEN 1 WHEN 'batch_arrived' THEN 2 ELSE 3 END""", ids):
                samples.setdefault(row["job_id"], []).append(json.loads(row["metrics_json"]))
        result = []
        for row in rows:
            details = json.loads(row["result_json"]) if row["result_json"] else {}
            outcome = details.get("status") if row["status"] == "failed" else (
                "partial" if row["status"] == "completed" else "lease_expired" if row["lease_until"] else "unclaimed")
            result.append({"job_id": row["id"], "platform": row["platform"], "reason": row["reason"],
                           "at": row["finished_at"], "outcome": outcome or "failed", "coverage": details.get("coverage"),
                           "verified": details.get("checked") if row["reason"] == "check" else details.get("accepted"),
                           "samples": samples.get(row["id"], [])})
        return result

    def safety_status(self) -> dict:
        with self._connection(write=True) as conn:
            now = _utcnow()
            self._expire_jobs(conn, _iso(now))
            return {p: safety.state(conn, p, now, self.collection_limits) for p in sorted(PLATFORMS)}

    def safety_signal(self, platform: str, job_id: str, event_id: str, status: str, retry_after_seconds: int = 0) -> dict:
        if platform not in PLATFORMS or status not in safety.RISK_STATUSES:
            raise ValueError("安全信号的平台或状态无效")
        job_id = _plain(job_id, "job_id", 128)
        event_id = _plain(event_id, "event_id", 128)
        _integer(retry_after_seconds, "retry_after_seconds", 0, 31536000)
        with self._connection(write=True) as conn:
            job = conn.execute("SELECT * FROM jobs WHERE id=? AND platform=?", (job_id, platform)).fetchone()
            if job is None or job["lease_until"] is None:
                raise ValueError("安全信号必须来自已领取的真实任务")
            if job["reason"] != "check" or status in safety.CHECK_SITE_SIGNALS:
                safety.record(conn, platform, "job:" + job_id, status, _utcnow(), retry_after_seconds)
            return safety.state(conn, platform, _utcnow(), self.collection_limits)

    def resume_platform(self, platform: str) -> dict:
        if platform not in PLATFORMS:
            raise ValueError("平台无效")
        with self._connection(write=True) as conn:
            # Explicit acknowledgement never resets time budgets or Retry-After.
            conn.execute("UPDATE collection_safety SET manual_hold=0,failures=0,updated_at=? WHERE platform=?", (_iso(_utcnow()), platform))
            return safety.state(conn, platform, _utcnow(), self.collection_limits)

    @staticmethod
    def _item_activity(conn, item, starts, end, expected_interval_minutes):
        key = (item["id"], item["quantity"], item["region_key"], item["price_kind"])
        start = _iso(starts[48])
        rows, baseline = Store._price_window(conn, key, start, _iso(end))
        changes = []
        if rows and any(row["price_fen"] != (baseline or rows[0])["price_fen"] for row in rows):
            prior_low = Store._price_low_before(conn, key, start)
            changes = trends.focus_activity(rows, baseline, prior_low, None, None, expected_interval_minutes)["changes"]

        cutoff = _iso(starts[24])
        split = next((i for i, row in enumerate(rows) if row["captured_at"] >= cutoff), len(rows))
        windows = {}
        for hours, samples, prior in ((48, rows, baseline), (24, rows[split:], rows[split-1] if split else baseline)):
            summary = trends.summarize(samples, prior, starts[hours], end, 60, expected_interval_minutes, include_buckets=False)
            windows[str(hours)] = {k: summary[k] for k in (
                "start", "end", "reference_fen", "reference_at", "last_fen", "last_at", "change_fen",
                "sample_count", "low_fen", "high_fen", "has_sampling_gap")}
        trace = []
        if changes or item["priority"] or item["target_fen"] is not None:
            for row in rows:
                if not trace or trace[-1][0] != row["captured_at"]:
                    trace.append([row["captured_at"], row["price_fen"]])
        return changes, windows, trace

    @staticmethod
    def _price_window(conn, key, start, end):
        clause = "item_id=? AND quantity=? AND region_key=? AND price_kind=?"
        baseline = conn.execute("SELECT captured_at,price_fen FROM observations WHERE " + clause +
                                " AND captured_at<? ORDER BY captured_at DESC,id DESC LIMIT 1", (*key, start)).fetchone()
        rows = [dict(row) for row in conn.execute("SELECT captured_at,price_fen FROM observations WHERE " + clause +
                " AND captured_at>=? AND captured_at<=? ORDER BY captured_at,id", (*key, start, end))]
        return rows, dict(baseline) if baseline else None

    def timeline(self, hours: int, interval: int, *, item_id=None, end=None) -> dict:
        """Long windows are read on demand. The overview bounds the points per continuous series."""
        if hours not in TIMELINE_HOURS:
            raise ValueError("不支持的时间轴周期")
        now = _utcnow()
        stop = trends.parse_time(end) if end else now
        if stop > now or (end and not item_id):
            raise ValueError("无效的时间轴结束时间")
        start = stop - timedelta(hours=hours)
        left, right = _iso(start), _iso(stop)
        output = {}
        with self._connection() as conn:
            conn.execute("BEGIN")
            items = self._items(conn)
            if item_id is not None:
                items = [item for item in items if item["id"] == item_id]
                if not items:
                    raise ValueError("商品不存在")
            for item in items:
                key = (item["id"], item["quantity"], item["region_key"], item["price_kind"])
                rows, prior = self._price_window(conn, key, left, right)
                if not rows:
                    if item_id:
                        return {"end": right, "context": _context(item), "events": []}
                    continue
                summary = trends.summarize(rows, prior, start, stop, 60, interval, include_buckets=False)
                events = trends.focus_activity(rows, prior, None, None, None, interval)["changes"]
                for event in events:
                    del event["new_low"]  # This query establishes only the selected window's extrema.
                if item_id:
                    return {"end": right, "context": _context(item), "events": events}
                count = len(events)
                if count > 120:
                    # Keep the latest real event of each direction per time bin for the overview.
                    previews = {}
                    for event in events:
                        elapsed = (trends.parse_time(event["at"]) - start).total_seconds()
                        previews[(int(elapsed * 60 / (hours * 3600)), event["price_fen"] < event["previous_fen"])] = event
                    events = sorted(previews.values(), key=lambda event: event["at"])
                window = {k: summary[k] for k in ("start", "end", "first_at", "reference_fen", "reference_at",
                          "last_fen", "last_at", "change_fen", "sample_count", "low_fen", "high_fen", "has_sampling_gap")}
                # Flat unstarred items can be included later by a watch/target edit without another full query.
                output[item["id"]] = {"window": window, "recent_changes": events, "count": count,
                                      "context": _context(item), "segments": trends.trace_segments(rows, interval)}
        return {"hours": hours, "start": left, "end": right, "items": output}

    @staticmethod
    def _price_low_before(conn, key, start):
        return conn.execute("""SELECT MIN(price_fen) FROM observations
            WHERE item_id=? AND quantity=? AND region_key=? AND price_kind=? AND captured_at<?""",
            (*key, start)).fetchone()[0]

    @staticmethod
    def _trend(conn, item, start, end, bucket_minutes, expected_interval_minutes, include_buckets=True, *, focus=False):
        key = (item["id"], item["quantity"], item["region_key"], item["price_kind"])
        rows, baseline = Store._price_window(conn, key, _iso(start), _iso(end))
        result = {"item_id": item["id"], "title": item["title"], "platform": item["platform"], "context": _context(item),
                **trends.summarize(rows, baseline, start, end, bucket_minutes,
                                   expected_interval_minutes, include_buckets)}
        if not focus:
            return result
        target = item["target_fen"] if item["target_context_matches"] else None
        target_set_at = _target_set_at(conn.execute(
            "SELECT target_context_json FROM items WHERE id=?", (item["id"],)).fetchone()) if target is not None else None
        prior_low = Store._price_low_before(conn, key, _iso(start))
        return {**result, "spec_text": item["spec_text"], "sku_id": item["sku_id"],
                "account_key": item["account_key"], "target_fen": item["target_fen"],
                "target_context_matches": item["target_context_matches"],
                "seen_in_latest_scan": Store._seen_in_latest_scan(conn, item),
                "latest_fen": item["price_fen"], "latest_at": item["last_seen"], "latest_stale": item["stale"],
                **trends.focus_activity(rows, baseline, prior_low, target, target_set_at, expected_interval_minutes)}

    def trend(self, item_id: str, *, hours=24, start=None, end=None, bucket_minutes=60, expected_interval_minutes=120):
        start, end = trends.window(_utcnow(), hours, start, end, bucket_minutes)
        with self._connection() as conn:
            conn.execute("BEGIN")
            item = conn.execute("SELECT * FROM items WHERE id=?", (item_id,)).fetchone()
            if not item:
                raise ValueError("商品不存在")
            return self._trend(conn, item, start, end, bucket_minutes, expected_interval_minutes)

    def heartbeat(self, worker_id: str, info: dict | None = None) -> None:
        worker_id = _plain(worker_id, "worker_id", 128)
        clean = {}
        if info is not None:
            if not isinstance(info, dict):
                raise ValueError("插件状态格式不正确")
            approved = info.get("approved_platforms")
            if approved is not None:
                if not isinstance(approved, list) or len(approved) > 2 or any(p not in PLATFORMS for p in approved):
                    raise ValueError("平台验收状态无效")
                clean["approved_platforms"] = sorted(set(approved))
            setup = info.get("platform_setup")
            if isinstance(setup, dict):
                clean["platform_setup"] = {p: setup[p] for p in PLATFORMS
                                           if setup.get(p) in ("login", "check", "review") and p not in (approved or [])}
            extension_id = info.get("extension_id")
            if isinstance(extension_id, str) and re.fullmatch("[a-p]{32}", extension_id):
                clean["extension_id"] = extension_id
            if type(info.get("protocol")) is int:
                clean["protocol"] = info["protocol"]
            digest = info.get("ruleset_digest")
            if isinstance(digest, str) and re.fullmatch("[0-9a-f]{64}", digest):
                clean["ruleset_digest"] = digest
        with self._connection(write=True) as conn:
            # Keep the legacy two-column table intact so a failed installer can
            # roll back to0.3.0, whose INSERT uses implicit column order.
            conn.execute("INSERT INTO heartbeats(worker_id,last_seen) VALUES (?,?) ON CONFLICT(worker_id) DO UPDATE SET last_seen=excluded.last_seen", (worker_id, _iso(_utcnow())))
            conn.execute("INSERT INTO heartbeat_info(worker_id,info_json) VALUES (?,?) ON CONFLICT(worker_id) DO UPDATE SET info_json=excluded.info_json", (worker_id, json.dumps(clean)))

    def extension_last_seen(self) -> str | None:
        with self._connection() as conn:
            return conn.execute("SELECT MAX(last_seen) FROM heartbeats").fetchone()[0]

    def ack_alerts(self, alert_ids: list[str]) -> int:
        if not isinstance(alert_ids, list) or any(not isinstance(value, str) for value in alert_ids):
            raise ValueError("alert_ids: expected a list of strings")
        now = _iso(_utcnow())
        count = 0
        with self._connection(write=True) as conn:
            for alert_id in set(alert_ids):
                cursor = conn.execute("UPDATE events SET acknowledged_at=? WHERE id=? AND acknowledged_at IS NULL", (now, alert_id))
                count += cursor.rowcount
        return count

    def build_report(self, since_hours: int = 24, *, expected_interval_minutes: int = 120) -> dict:
        _integer(since_hours, "since_hours", 1, 8760)
        now_dt = _utcnow()
        now = _iso(now_dt)
        cutoff = _iso(now_dt - timedelta(hours=since_hours))
        stale_cutoff = _iso(now_dt - timedelta(seconds=trends.freshness_seconds(expected_interval_minutes)))
        with self._connection() as conn:
            conn.execute("BEGIN")
            items = self._items(conn)
            for item in items:
                item["stale"] = trends.is_stale(item["last_seen"], now_dt, expected_interval_minutes)
                item["context"] = {key: item[key] for key in ("quantity", "region_key", "price_kind")}
            start = now_dt - timedelta(hours=since_hours)
            trend_items = [self._trend(conn, item, start, now_dt,
                                        60, expected_interval_minutes, False) for item in items if item["watch"]]
            focus_items = [self._trend(conn, item, start, now_dt, 60, expected_interval_minutes, False, focus=True)
                           for item in items if item["priority"]]
            guards = {p: safety.state(conn, p, now_dt, self.collection_limits) for p in sorted(PLATFORMS)}
            alerts = []
            for row in conn.execute("""SELECT e.id,e.item_id,e.type,e.title,e.platform,e.price_fen,e.previous_price_fen,
                e.target_fen,e.created_at,e.quantity,e.region_key,e.price_kind,
                i.target_fen AS current_target_fen,i.target_context_json FROM events e
                JOIN items i ON i.id=e.item_id
                WHERE e.acknowledged_at IS NULL AND i.watch=1 ORDER BY e.created_at DESC,e.id"""):
                event = dict(row)
                event["context"] = {key: event.pop(key) for key in ("quantity", "region_key", "price_kind")}
                target_context = _target_context(event)
                event.pop("target_context_json")
                current_target = event.pop("current_target_fen")
                if event["type"] == "target_reached" and (event["target_fen"] != current_target or event["context"] != target_context):
                    continue
                alerts.append(event)
            last_seen = conn.execute("SELECT MAX(last_seen) FROM heartbeats").fetchone()[0]
            latest = {}
            latest_jobs = {}
            notes = []
            for platform in sorted(PLATFORMS):
                row = conn.execute("""SELECT run_id,account_key,captured_at,received_at,status,coverage,
                    expected_count,accepted,rejected,errors_json,result_json FROM scans WHERE platform=?
                    ORDER BY captured_at DESC,received_at DESC LIMIT 1""", (platform,)).fetchone()
                scan = self._scan_evidence(row) if row else None
                if scan:
                    scan["errors"] = json.loads(scan.pop("errors_json"))
                    scan["stale"] = scan["captured_at"] < stale_cutoff
                    if scan["status"] not in {"ok", "partial"}:
                        notes.append(f"{platform}: 最近采集状态为 {scan['status']}，保留的旧价格不代表本次已复核。")
                    elif scan["coverage"] != "complete":
                        notes.append(f"{platform}: 最近购物车覆盖范围为 {scan['coverage']}，不能据此确认全部商品。")
                else:
                    notes.append(f"{platform}: 尚无采集记录。")
                latest[platform] = scan
                job_row = conn.execute("SELECT * FROM jobs WHERE platform=? ORDER BY created_at DESC,rowid DESC LIMIT 1", (platform,)).fetchone()
                job = self._job(job_row)
                if job:
                    if job["result"]:
                        job["result"].pop("availability_audit", None)
                        job["result"].pop("price_label_samples", None)
                    if job["reason"] == "check":
                        notes.append(f"{platform}: 最近任务为采集规则检查，不更新价格历史，也不代表价格已刷新。")
                    if ((job["status"] == "pending" and job["expires_at"] <= now)
                            or (job["status"] == "running" and job["lease_until"] and job["lease_until"] <= now)):
                        job["status"] = "expired"
                    if not job["result_run_id"] and (scan is None or job["created_at"] >= scan["received_at"]):
                        if job["status"] == "expired":
                            notes.append(f"{platform}: 最近采集任务已过期且未提交结果；旧价格不代表本轮已复核。")
                        elif job["status"] == "failed":
                            message = (job.get("result") or {}).get("message", "任务失败且未提交采集结果。")
                            notes.append(f"{platform}: {message}")
                latest_jobs[platform] = job
            scans = conn.execute("SELECT status,coverage FROM scans WHERE captured_at>=?", (cutoff,)).fetchall()
            observations = conn.execute("SELECT COUNT(*) FROM observations WHERE captured_at>=?", (cutoff,)).fetchone()[0]
            expired_jobs = conn.execute("""SELECT COUNT(*) FROM jobs WHERE created_at>=? AND
                (status='expired' OR (status='pending' AND expires_at<=?)
                 OR (status='running' AND lease_until<=?))""", (cutoff, now, now)).fetchone()[0]
            collection = {
                "extension_last_seen": last_seen,
                "extension_stale": last_seen is None or last_seen < _iso(now_dt - timedelta(minutes=HEARTBEAT_STALE_MINUTES)),
                "heartbeat_stale_after_minutes": HEARTBEAT_STALE_MINUTES, "stale_after_hours": trends.freshness_seconds(expected_interval_minutes) / 3600,
                "stale_after_minutes": trends.freshness_seconds(expected_interval_minutes) / 60,
                "latest_by_platform": latest, "latest_job_by_platform": latest_jobs,
                "expired_jobs": expired_jobs,
                "failed_scans": sum(row["status"] not in {"ok", "partial"} for row in scans),
                "partial_scans": sum(row["status"] == "partial" or row["coverage"] != "complete" for row in scans if row["status"] in {"ok", "partial"}),
                "notes": notes,
            }
            summary = {
                "total_items": len(items), "watched_items": sum(item["watch"] for item in items),
                "stale_items": sum(item["stale"] for item in items), "pending_alerts": len(alerts),
                "price_drop_alerts": sum(event["type"] == "price_drop" for event in alerts),
                "target_alerts": sum(event["type"] == "target_reached" for event in alerts),
                "new_low_alerts": sum(event["type"] == "new_low" for event in alerts),
                "observations_in_period": observations, "scans_in_period": len(scans),
            }
        return {
            "schema_version": 1, "generated_at": now, "period_hours": since_hours,
            "items": items, "alerts": alerts, "summary": summary, "collection": collection,
            "trends": trend_items, "focus": {"items": focus_items, "summary": trends.focus_summary(focus_items)},
            "safety": guards,
            "limitations": [
                "趋势只反映已采集时点；缺口不补零、不插值。区间涨跌按明确标注的参考样本比较，不代表期间持续同价，也不预测未来。",
                "金额为已采集界面的单件展示价，未验证结算页、运费和所有账号优惠，不等同最终到手价。",
                "监控最低价仅限本程序已有记录，并且只在相同数量、地区与价格类型下比较；不是全网历史最低价。",
                "目标价绑定设置时的数量、地区和价格类型；当前口径不同时不会触发达标提醒，重新保存目标价可绑定当前口径。",
                "未读取到商品、部分扫描或采集失败不会视为下架，也不会记为零元。",
                "覆盖范围由采集器报告；真实账号的页面适配和完整购物车覆盖仍需本地验收。",
                "账户和地区使用采集器提供的标识；默认标识不能证明不同登录会话属于同一账号或地区。",
                "待确认提醒保留到本地 agent 成功处理后确认，可能包含统计周期之前的事件；取消关注会清除未发送提醒，更改目标价会清除原目标达标提醒。",
            ],
        }
