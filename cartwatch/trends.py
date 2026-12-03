"""Observed-price statistics only: no interpolation, price prediction or web access."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import math

MAX_TREND_DAYS = 365
BUCKET_MINUTES = (15, 30, 60, 180, 360, 1440, 4320, 10080)


def stamp(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def parse_time(value: str) -> datetime:
    if not isinstance(value, str) or len(value) > 64:
        raise ValueError("时间须为包含时区的 ISO 时间")
    try:
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("时间格式无效") from exc
    if result.tzinfo is None:
        raise ValueError("时间必须包含时区；不能混用本机时间与北京时间")
    try:
        return result.astimezone(timezone.utc)
    except (ValueError, OverflowError) as exc:
        raise ValueError("时间超出可处理范围") from exc


def window(now: datetime, hours: int = 24, start=None, end=None, bucket_minutes: int = 60):
    if type(hours) is not int or not 1 <= hours <= MAX_TREND_DAYS * 24:
        raise ValueError(f"趋势范围须为 1—{MAX_TREND_DAYS * 24} 小时")
    if type(bucket_minutes) is not int or bucket_minutes not in BUCKET_MINUTES:
        raise ValueError("不支持该统计粒度")
    end = parse_time(end) if end is not None else now
    start = parse_time(start) if start is not None else end - timedelta(hours=hours)
    if not timedelta(0) < end - start <= timedelta(days=MAX_TREND_DAYS) or end > now:
        raise ValueError(f"区间须在过去，开始早于结束，且不超过 {MAX_TREND_DAYS} 天")
    if math.ceil((end - start).total_seconds() / (bucket_minutes * 60)) + 1 > 2200:
        raise ValueError("区间分段过多，请增加统计粒度")
    return start, end


def freshness_seconds(expected_interval_minutes: int = 120) -> float:
    """Shared tolerance for item lists, reports, trends and health checks."""
    if type(expected_interval_minutes) is not int or not 15 <= expected_interval_minutes <= 1440:
        raise ValueError("预期采集间隔须为 15—1440 分钟")
    return expected_interval_minutes * 90 + 300


def is_stale(captured_at, now: datetime, expected_interval_minutes: int = 120) -> bool:
    if not captured_at:
        return True
    try:
        age = (now - parse_time(captured_at)).total_seconds()
        return age < -300 or age > freshness_seconds(expected_interval_minutes)
    except (ValueError, TypeError, OverflowError):
        return True


def focus_activity(rows, baseline, prior_low, target, target_set_at, expected_interval_minutes):
    """Only emit transitions whose later observation falls inside the report window."""
    previous = baseline
    tolerance = freshness_seconds(expected_interval_minutes)
    changes, hits = [], []
    for row in rows:
        if previous and row["captured_at"] == previous["captured_at"]:
            continue
        if previous and row["price_fen"] != previous["price_fen"]:
            gap = (parse_time(row["captured_at"]) - parse_time(previous["captured_at"])).total_seconds() > tolerance
            changes.append({"at": row["captured_at"], "previous_at": previous["captured_at"],
                            "price_fen": row["price_fen"], "previous_fen": previous["price_fen"],
                            "after_gap": gap, "new_low": prior_low is not None and row["price_fen"] < prior_low})
        if target is not None and row["price_fen"] <= target and (not target_set_at or row["captured_at"] >= target_set_at):
            if previous is None or previous["price_fen"] > target or (target_set_at and previous["captured_at"] < target_set_at):
                hits.append({"at": row["captured_at"], "price_fen": row["price_fen"]})
        prior_low = row["price_fen"] if prior_low is None else min(prior_low, row["price_fen"])
        previous = row
    return {"changes": changes, "target_hits": hits}


def trace_segments(rows, interval):
    """Preserve holes before reducing the plot. Every returned vertex is an actual observation."""
    tolerance = freshness_seconds(interval)
    segments, segment = [], []
    previous = None
    for row in rows:
        at = row["captured_at"]
        if segment and at == segment[-1][0]:
            continue
        when = parse_time(at)
        if previous and (when - previous).total_seconds() > tolerance:
            segments.append(segment)
            segment = []
        segment.append([at, row["price_fen"]])
        previous = when
    if segment:
        segments.append(segment)
    for idx, points in enumerate(segments):
        if len(points) > 2 and all(point[1] == points[0][1] for point in points):
            segments[idx] = [points[0], points[-1]]
            continue
        if len(points) <= 160:
            continue
        reduced = []
        width = (len(points) + 39) // 40
        for offset in range(0, len(points), width):
            block = points[offset:offset+width]
            indices = {0, len(block)-1, min(range(len(block)), key=lambda i: block[i][1]),
                       max(range(len(block)), key=lambda i: block[i][1])}
            reduced.extend(block[i] for i in sorted(indices))
        segments[idx] = reduced
    return segments


def focus_summary(items):
    summary = dict.fromkeys(("target_reached", "down", "up", "flat", "insufficient"), 0)
    currently_at_target = 0
    for item in items:
        item["at_target"] = (item["target_fen"] is not None and item["target_context_matches"]
                             and item["seen_in_latest_scan"] and not item["latest_stale"]
                             and item["latest_fen"] <= item["target_fen"])
        currently_at_target += item["at_target"]
        if item["target_hits"]:
            status = "target_reached"
        elif any(change["price_fen"] < change["previous_fen"] for change in item["changes"]):
            status = "down"
        elif item["changes"]:
            status = "up"
        elif item["change_fen"] is None or item["has_sampling_gap"] or not item["seen_in_latest_scan"] or item["latest_stale"]:
            status = "insufficient"
        else:
            status = "flat"
        item["status"] = status
        summary[status] += 1
    return {"total": len(items), "currently_at_target": currently_at_target, **summary}


def summarize(rows: list[dict], baseline: dict | None, start: datetime, end: datetime,
              bucket_minutes: int = 60, expected_interval_minutes: int = 120,
              include_buckets: bool = True) -> dict:
    """Rows are sorted, current-context observations within [start, end].

    A nearby sample before start is an explicitly dated reference, not a claim
    that the opening price is known exactly. Missing buckets remain null.
    """
    tolerance = freshness_seconds(expected_interval_minutes)
    samples = []
    for row in rows:
        if not samples or samples[-1]["captured_at"] != row["captured_at"]:
            samples.append(row)
    near_baseline = baseline if baseline and (start - parse_time(baseline["captured_at"])).total_seconds() <= tolerance else None
    first = samples[0] if samples else None
    last = samples[-1] if samples else None
    if first and parse_time(first["captured_at"]) == start:
        near_baseline = None
    reference = near_baseline or first
    comparable = bool(last and reference and last["captured_at"] != reference["captured_at"])
    delta = last["price_fen"] - reference["price_fen"] if comparable else None
    chain = ([near_baseline] if near_baseline else []) + samples
    increases = decreases = gap_changes = 0
    for previous, current in zip(chain, chain[1:]):
        if (parse_time(current["captured_at"]) - parse_time(previous["captured_at"])).total_seconds() > tolerance:
            if current["price_fen"] != previous["price_fen"]:
                gap_changes += 1
            continue
        increases += current["price_fen"] > previous["price_fen"]
        decreases += current["price_fen"] < previous["price_fen"]
    points = [start] + [parse_time(row["captured_at"]) for row in samples] + [end]
    max_gap = max((b - a).total_seconds() for a, b in zip(points, points[1:]))
    end_age = (end - parse_time(last["captured_at"])).total_seconds() if last else None
    values = [row["price_fen"] for row in samples]
    result = {
        "start": stamp(start), "end": stamp(end), "sample_count": len(samples),
        "reference_at": reference["captured_at"] if reference else None,
        "reference_fen": reference["price_fen"] if reference else None,
        "reference_before_start": bool(near_baseline),
        "first_at": first["captured_at"] if first else None,
        "first_fen": first["price_fen"] if first else None,
        "last_at": last["captured_at"] if last else None,
        "last_fen": last["price_fen"] if last else None,
        "change_fen": delta,
        "change_percent": round(delta * 100 / reference["price_fen"], 4) if delta is not None else None,
        "low_fen": min(values) if values else None, "high_fen": max(values) if values else None,
        "sample_mean_fen": (sum(values) * 2 + len(values)) // (2 * len(values)) if values else None,
        "direction": "insufficient" if delta is None else ("down" if delta < 0 else "up" if delta > 0 else "unchanged"),
        "increases": increases, "decreases": decreases, "changes_across_gaps": gap_changes,
        "max_gap_minutes": round(max_gap / 60, 2),
        "has_sampling_gap": max_gap > tolerance,
        "end_sample_stale": end_age is None or end_age > tolerance,
        "expected_interval_minutes": expected_interval_minutes,
        "gap_threshold_minutes": tolerance / 60,
    }
    if include_buckets:
        seconds = bucket_minutes * 60
        cursor = math.floor(start.timestamp() / seconds) * seconds
        buckets = []
        offset = 0
        previous = None
        previous_time = None
        end_seconds = end.timestamp()
        while cursor < end_seconds:
            left = max(cursor, start.timestamp())
            right = min(cursor + seconds, end_seconds)
            group = []
            contiguous = True
            while offset < len(samples):
                sample = samples[offset]
                when = parse_time(sample["captured_at"]).timestamp()
                if when >= right and not (right == end_seconds and when == right):
                    break
                if previous_time is not None and when - previous_time > tolerance:
                    contiguous = False
                group.append(sample)
                previous_time = when
                offset += 1
            prices = [row["price_fen"] for row in group]
            # Coarse buckets can be far apart while hourly observations between
            # the two plotted closes still form an uninterrupted chain.
            adjacent = bool(group and previous and contiguous)
            buckets.append({
                "start": stamp(datetime.fromtimestamp(left, timezone.utc)),
                "end": stamp(datetime.fromtimestamp(right, timezone.utc)),
                "sample_count": len(group), "open_fen": prices[0] if prices else None,
                "close_fen": prices[-1] if prices else None, "low_fen": min(prices) if prices else None,
                "high_fen": max(prices) if prices else None,
                "first_at": group[0]["captured_at"] if group else None,
                "last_at": group[-1]["captured_at"] if group else None,
                "change_fen": prices[-1] - previous["price_fen"] if adjacent else None,
            })
            previous = group[-1] if group else None  # Never carry forward across an empty bucket.
            if not group:
                previous_time = None
            cursor += seconds
        result["bucket_minutes"] = bucket_minutes
        result["buckets"] = buckets
        result["empty_buckets"] = sum(row["sample_count"] == 0 for row in buckets)
    return result
