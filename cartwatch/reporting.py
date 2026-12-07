"""Human-readable rendering of the verified local report schema."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any


def _text(value: Any, maximum: int = 180) -> str:
    text = " ".join(str(value if value is not None else "").split())[:maximum]
    return (text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace("\\", "\\\\").replace("|", "\\|").replace("[", "\\[")
            .replace("]", "\\]").replace("`", "\\`").replace("*", "\\*").replace("_", "\\_"))


def _signed_money(value):
    return ("+" if value > 0 else "−" if value < 0 else "") + _money(abs(value)) if type(value) is int else "无法比较"


def _money(value: Any) -> str:
    if type(value) is not int:
        return "—"
    return f"¥{value // 100:,}.{value % 100:02d}"


def _time(value: Any) -> str:
    if not isinstance(value, str) or not value:
        return "暂无"
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            return _text(value)
        return stamp.astimezone(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")
    except ValueError:
        return _text(value)


def _context_text(value: Any) -> str:
    if not isinstance(value, dict):
        return "口径未绑定"
    kinds = {"cart_display": "购物车展示价", "product_display": "商品页展示价", "app_display": "App 展示价",
             "member_display": "会员展示价", "coupon_estimate": "优惠估算价",
             "jd_plus_estimate": "PLUS 到手预估价", "jd_government_estimate": "政府补贴预估价",
             "jd_newcomer_estimate": "新人到手预估价", "jd_subsidy_estimate": "补贴到手预估价",
             "jd_claimed_subsidy_estimate": "领取补贴后预估价", "jd_subsidized_display": "补贴展示价",
             "jd_member_estimate": "会员到手预估价", "jd_lv1_member_estimate": "Lv1 会员到手预估价",
             "jd_flash_sale_display": "秒杀价", "jd_bundle_display": "套装展示价",
             "jd_bundle_estimate": "套装到手预估价"}
    return f"{_text(value.get('quantity', '—'))} 件 / {_text(value.get('region_key', '—'))} / {kinds.get(value.get('price_kind'), _text(value.get('price_kind', '—')))}"


def _focus_lines(focus: dict) -> list[str]:
    counts = focus["summary"]
    lines = ["## 重点关注 · 区间价格变化", ""]
    if not counts["total"]:
        return lines + ["重点清单为空。可在购物车总览的「全部商品」里加星。", ""]
    lines.extend([
        f"重点关注 **{counts['total']}** 件。本期 {counts['target_reached']} 件观察到达标，"
        f"另有 {counts['down']} 件降价、{counts['up']} 件仅上涨。"
        f"{counts['flat']} 件有效采样未见变价，{counts['insufficient']} 件样本不足。"
        f"最近有效采样有 {counts['currently_at_target']} 件处于目标价内。", "",
    ])
    ranks = {"target_reached": 0, "down": 1, "up": 2, "insufficient": 3, "flat": 4}
    for item in sorted(focus["items"], key=lambda item: ranks[item["status"]]):
        target_paused = item["target_fen"] is not None and not item["target_context_matches"]
        if item["status"] == "flat" and not item["at_target"] and not target_paused:
            continue
        platform = {"jd": "京东", "taobao": "淘宝"}[item["platform"]]
        spec = item["spec_text"] or (f"SKU {item['sku_id']}" if item["sku_id"] else "页面未显示规格")
        label = f"{platform} · {_text(item['title'])} · {_text(spec)}"
        notes = []
        if item["target_hits"]:
            hit = item["target_hits"][0]
            notes.append(f"{_time(hit['at'])} 采到达标价 {_money(hit['price_fen'])}（目标 {_money(item['target_fen'])}）")
            if len(item["target_hits"]) > 1:
                notes.append(f"本期共 {len(item['target_hits'])} 次触达")
        if item["changes"]:
            change = next((c for c in reversed(item["changes"]) if c["price_fen"] < c["previous_fen"]), item["changes"][-1])
            delta = change["price_fen"] - change["previous_fen"]
            note = f"{_time(change['at'])} 采到 {_money(change['previous_fen'])} → {_money(change['price_fen'])}（{_signed_money(delta)}）"
            if change["after_gap"]:
                note += "，两次采样之间有缺口"
            if any(c["new_low"] for c in item["changes"]):
                note += f"，本期创监控新低 {_money(item['low_fen'])}"
            notes.append(note)
            if len(item["changes"]) > 1:
                notes.append(f"本期共观察到 {len(item['changes'])} 次变价")
        if not item["seen_in_latest_scan"]:
            notes.append("最近一轮未取得该商品的有效价格")
        if not item["sample_count"]:
            notes.append("本期无有效样本")
        elif item["has_sampling_gap"]:
            notes.append("本期存在采样缺口")
        elif item["status"] == "insufficient" and item["change_fen"] is None:
            notes.append("可比样本不足")
        if item["latest_stale"]:
            notes.append("最近样本较旧")
        if target_paused:
            notes.append("购买条件已变，目标价暂停比较")
        if item["target_fen"] is not None and item["target_context_matches"] and not item["latest_stale"] and item["seen_in_latest_scan"]:
            distance = item["latest_fen"] - item["target_fen"]
            notes.append(f"距目标还差 {_money(distance)}" if distance > 0 else "最近采样处于目标价内")
        notes.append(f"最近采样 {_money(item['latest_fen'])}（{_time(item['latest_at'])}）")
        lines.append(f"- **{label}**（{_context_text(item['context'])}）。" + "。".join(notes) + "。")
    return lines + [""]


def render_markdown(report: dict, *, brief: bool = False) -> str:
    """Render collection evidence without pretending an agent has analysed it."""
    summary = report.get("summary", {})
    collection = report.get("collection", {})
    items = report.get("items", [])
    alerts = report.get("alerts", [])
    focus = report.get("focus") if brief else None
    lines = ["# CartWatch 重点关注简报" if focus is not None else "# CartWatch 价格监控数据摘要", "",
             f"生成时间：{_time(report.get('generated_at'))}（北京时间）。统计周期：最近 {_text(report.get('period_hours', 24))} 小时。", "",
             "本文由本地程序根据采集记录生成。", ""]
    if focus is not None:
        lines.extend(_focus_lines(focus))
    else:
        lines.extend([f"已记录 {summary.get('total_items', len(items))} 件商品，关注 {summary.get('watched_items', 0)} 件；"
                      f"待确认提醒 {summary.get('pending_alerts', len(alerts))} 条，采集时间超过阈值的商品 {summary.get('stale_items', 0)} 件。", ""])
    lines.extend(["## 采集状态", "",
             f"插件最近心跳：{_time(collection.get('extension_last_seen'))}。"
             + ("尚未收到近期心跳，不能确认插件正在采集。" if collection.get("extension_stale", True) else "已收到近期心跳。"), "",
             "| 平台 | 最近采集时间 | 状态 | 覆盖范围 | 入库 / 双帧确认不可用 / 拒绝 | 最近任务 |", "|---|---|---|---|---|---|"])
    names = {"jd": "京东", "taobao": "淘宝 / 天猫"}
    for platform in ("jd", "taobao"):
        scan = collection.get("latest_by_platform", {}).get(platform)
        job = collection.get("latest_job_by_platform", {}).get(platform)
        job_names = {"pending": "待领取", "running": "采集中", "completed": "已完成", "failed": "未完成 / 已取消", "expired": "任务已过期"}
        job_state = job_names.get(job.get("status"), _text(job.get("status"))) if job else "暂无"
        if not scan:
            lines.append(f"| {names[platform]} | 暂无 | 尚无记录 | 未知 | — | {job_state} |")
        else:
            state = _text(scan.get("status", "unknown")) + ("；记录已过期" if scan.get("stale") else "")
            coverage = _text(scan.get("coverage", "unknown"))
            if scan.get("covered_rows") is not None:
                coverage = f"完整覆盖 {scan['covered_rows']} 行"
            unavailable = scan.get("confirmed_unavailable")
            lines.append(f"| {names[platform]} | {_time(scan.get('captured_at'))} | {state} | {coverage} | {scan.get('accepted', 0)} / {unavailable if unavailable is not None else '—'} / {scan.get('rejected', 0)} | {job_state} |")
    lines.append("")
    for note in collection.get("notes", []):
        lines.extend([_text(note, 500), ""])
    for platform, scan in collection.get("latest_by_platform", {}).items():
        if scan and scan.get("errors") and focus is None:
            lines.append(f"{names.get(platform, _text(platform))}最近采集提示：")
            lines.append("")
            lines.extend(f"- {_text(error, 512)}" for error in scan["errors"][:20])
            if len(scan["errors"]) > 20:
                lines.append(f"- 另有 {len(scan['errors']) - 20} 条提示，详见 JSON 报告。")
            lines.append("")
    if focus is None:
        lines.extend(["## 区间价格变化", "", "按当前购买条件比较；参考价和末价均为实际采集时点，均价不是时间加权价。缺失采样不视为未变价。", ""])
    if focus is None and report.get("trends"):
        lines.extend(["| 商品 | 参考价 → 末次价 | 净变化 | 区间最低 / 最高 | 样本 / 状态 |", "|---|---|---|---|---|"])
        for trend in report["trends"]:
            flags = []
            if trend["reference_before_start"]:
                flags.append("参考含区间前邻近样本")
            if trend["has_sampling_gap"]:
                flags.append("存在采样缺口")
            if trend["end_sample_stale"]:
                flags.append("末次样本缺失或较旧")
            percent = f" ({trend['change_percent']:+.2f}%)" if trend["change_percent"] is not None else ""
            times = f"{_time(trend['reference_at'])} → {_time(trend['last_at'])}"
            lines.append(f"| {_text(trend['title'])} | {_money(trend['reference_fen'])} → {_money(trend['last_fen'])}；{times} | {_signed_money(trend['change_fen'])}{percent} | {_money(trend['low_fen'])} / {_money(trend['high_fen'])} | {trend['sample_count']}；{'；'.join(flags) or '仅代表采样时点'} |")
    elif focus is None:
        lines.append("尚无关注商品的区间数据。")
    lines.extend(["", "## 采集保护状态", ""])
    for platform, guard in report.get("safety", {}).items():
        note = guard.get("reason") or "可安排采集"
        lines.append(f"{names.get(platform, platform)}：{_text(note)}。最近24小时 {guard['scans_last_24h']}/{guard['daily_limit']} 轮；自动采集最早时间 {_time(guard.get('next_allowed_at'))}。" + ("需人工恢复。" if guard['manual_hold'] else ""))
    if focus is not None:
        lines.extend(["", "价格为相同购买条件下的实采展示单价。变价时间指首次采到新价的时间。"])
        return "\n".join(lines).rstrip() + "\n"
    lines.extend(["", "## 待确认价格提醒", ""])
    if not alerts:
        lines.extend(["当前没有待确认价格事件。采集失败、覆盖不完整或记录过期时，不能据此断言商品没有降价。", ""])
    else:
        lines.extend(["待确认事件可能早于本次统计周期；成功交给本地 agent 处理后才会确认。", "",
                      "| 时间 | 平台 / 商品 | 事件 | 当时单价 | 同口径前价 | 目标价 | 比较口径 |", "|---|---|---|---|---|---|---|"])
        types = {"price_drop": "降价", "new_low": "监控记录新低", "target_reached": "达到目标价"}
        for event in alerts:
            lines.append(f"| {_time(event.get('created_at'))} | {names.get(event.get('platform'), _text(event.get('platform')))} · {_text(event.get('title'))} | {types.get(event.get('type'), _text(event.get('type')))} | {_money(event.get('price_fen'))} | {_money(event.get('previous_price_fen'))} | {_money(event.get('target_fen'))} | {_context_text(event.get('context'))} |")
        lines.append("")
    lines.extend(["## 已记录商品", ""])
    if not items:
        lines.extend(["尚无有效商品观察。请配对插件、登录购物网站并完成一次采集。", ""])
    else:
        lines.extend(["“监控低价”按当前数量、地区和价格类型计算。目标价保留设置时的比较口径。", "",
                      "| 平台 / 商品 | 规格 | 最近单价 | 监控低价 | 目标价 | 当前口径 | 最近采集 | 状态 |", "|---|---|---|---|---|---|---|---|"])
        for item in items:
            flags = ["关注" if item.get("watch") else "未关注"]
            if item.get("stale"):
                flags.append("记录已过期")
            target_text = _money(item.get("target_fen"))
            if item.get("target_fen") is not None and not item.get("target_context_matches", True):
                flags.append("目标价口径不同")
                target_text += f"（{_context_text(item.get('target_context'))}）"
            spec = item.get("spec_text") or (f"SKU {item['sku_id']}" if item.get("sku_id") else "页面未显示规格")
            lines.append(f"| {names.get(item.get('platform'), _text(item.get('platform')))} · {_text(item.get('title'))} | {_text(spec)} | {_money(item.get('price_fen'))} | {_money(item.get('monitor_low_fen'))} | {target_text} | {_context_text(item.get('context'))} | {_time(item.get('last_seen'))} | {'；'.join(flags)} |")
        lines.append("")
    lines.extend(["## 数据边界", ""])
    lines.extend(f"- {_text(value, 600)}" for value in report.get("limitations", []))
    return "\n".join(lines).rstrip() + "\n"
