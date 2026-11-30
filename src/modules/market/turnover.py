"""沪深两市成交额聚合，金额字段均以元为单位。"""

from __future__ import annotations

import asyncio
import logging
import math
import time
from datetime import datetime
from zoneinfo import ZoneInfo

from marketdata.http import market_get
from marketdata.vendors.tencent import fetch_raw as fetch_tencent_raw

from src.platform.marketdata.models import MarketCode
from src.platform.scheduling import trading_calendar

logger = logging.getLogger(__name__)

_SH_TZ = ZoneInfo("Asia/Shanghai")
_TRENDS_URL = "https://push2his.eastmoney.com/api/qt/stock/trends2/get"
_QUOTES_URL = "https://push2.eastmoney.com/api/qt/ulist.np/get"
_TENCENT_TRENDS_URL = "https://web.ifzq.gtimg.cn/appstock/app/day/query"
_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "Referer": "https://quote.eastmoney.com/",
}
_INDICES = {
    "000001": "1.000001",
    "399106": "0.399106",
}
_TENCENT_SYMBOLS = {
    "1.000001": "sh000001",
    "0.399106": "sz399106",
}
_CACHE_TTL_S = 60
_CACHE: tuple[float, dict] | None = None


def clear_turnover_cache() -> None:
    global _CACHE
    _CACHE = None


def _fetch_eastmoney_quotes() -> list[dict]:
    payload = market_get(
        _QUOTES_URL,
        host_key="push2.eastmoney.com",
        min_interval_s=0.2,
        params={
            "secids": ",".join(_INDICES.values()),
            "fields": "f6,f12,f14,f124",
            "fltt": "2",
            "invt": "2",
        },
        headers=_HEADERS,
        timeout=10,
        retries=2,
        parse="json",
        log_label="沪深成交额实时行情",
    )
    data = payload.get("data") if isinstance(payload, dict) else None
    diff = data.get("diff") if isinstance(data, dict) else None
    if isinstance(diff, dict):
        return [diff]
    return diff if isinstance(diff, list) else []


def _fetch_eastmoney_trends(secid: str) -> list[str]:
    payload = market_get(
        _TRENDS_URL,
        host_key="push2his.eastmoney.com",
        min_interval_s=0.2,
        params={
            "secid": secid,
            "fields1": "f1,f12,f14",
            "fields2": "f51,f57",
            "ndays": "5",
            "iscr": "0",
            "ut": "fa5fd1943c7b386f172d6893dbfba10b",
        },
        headers=_HEADERS,
        timeout=12,
        retries=2,
        parse="json",
        log_label="沪深成交额分钟行情",
        symbol=secid,
    )
    data = payload.get("data") if isinstance(payload, dict) else None
    trends = data.get("trends") if isinstance(data, dict) else None
    return trends if isinstance(trends, list) else []


def _fetch_tencent_quotes() -> list[dict]:
    rows = fetch_tencent_raw(list(_TENCENT_SYMBOLS.values()))
    return [
        {
            "f12": row.get("symbol"),
            "f6": row.get("turnover"),
            "source_timestamp": row.get("source_timestamp"),
        }
        for row in rows
    ]


def _fetch_quotes() -> list[dict]:
    rows = _fetch_tencent_quotes()
    codes = {str(row.get("f12")) for row in rows}
    if all(code in codes for code in _INDICES):
        return rows
    return _fetch_eastmoney_quotes()


def _fetch_tencent_trends(secid: str) -> list[str]:
    symbol = _TENCENT_SYMBOLS[secid]
    payload = market_get(
        _TENCENT_TRENDS_URL,
        host_key="web.ifzq.gtimg.cn",
        min_interval_s=0.15,
        params={"code": symbol},
        headers={"User-Agent": "Mozilla/5.0", "Referer": "https://gu.qq.com/"},
        timeout=10,
        retries=2,
        parse="json",
        log_label="腾讯沪深成交额分钟行情",
        symbol=secid,
    )
    data = payload.get("data") if isinstance(payload, dict) else None
    node = data.get(symbol) if isinstance(data, dict) else None
    days = node.get("data") if isinstance(node, dict) else None
    if not isinstance(days, list):
        return []

    rows = []
    for day in days:
        if not isinstance(day, dict):
            continue
        raw_date = str(day.get("date") or "")
        points = day.get("data")
        if len(raw_date) != 8 or not isinstance(points, list):
            continue
        date = f"{raw_date[:4]}-{raw_date[4:6]}-{raw_date[6:]}"
        previous_cumulative = 0.0
        for point in points:
            parts = str(point).split()
            if len(parts) < 4 or len(parts[0]) != 4:
                continue
            try:
                cumulative = float(parts[3])
            except (TypeError, ValueError):
                continue
            if not math.isfinite(cumulative) or cumulative < 0:
                continue
            amount = max(0.0, cumulative - previous_cumulative)
            previous_cumulative = cumulative
            clock = parts[0]
            rows.append(f"{date} {clock[:2]}:{clock[2:]},{amount}")
    return rows


def _fetch_trends(secid: str) -> list[str]:
    rows = _fetch_tencent_trends(secid)
    if rows:
        return rows
    return _fetch_eastmoney_trends(secid)


def _elapsed_minutes(value: str) -> int | None:
    try:
        hour, minute = (int(part) for part in value.split(":", 1))
        total = hour * 60 + minute
    except (TypeError, ValueError):
        return None
    if value == "09:30":
        return 0
    if 571 <= total <= 690:
        return total - 570
    if 780 <= total <= 900:
        return total - 660
    return None


def _parse_trends(rows: list[str]) -> dict[str, dict[str, float]]:
    days: dict[str, dict[str, float]] = {}
    for raw in rows:
        parts = str(raw).split(",")
        if len(parts) < 2:
            continue
        stamp = parts[0].strip()
        if " " not in stamp:
            continue
        day, clock = stamp.split(" ", 1)
        if _elapsed_minutes(clock) is None:
            continue
        try:
            amount = float(parts[1])
        except (TypeError, ValueError):
            continue
        if not math.isfinite(amount) or amount < 0:
            continue
        days.setdefault(day, {})[clock] = amount
    return days


def _combined_curve(
    shanghai: dict[str, float], shenzhen: dict[str, float]
) -> list[dict]:
    points = []
    cumulative = 0.0
    times = sorted(set(shanghai) | set(shenzhen), key=_elapsed_minutes)
    for clock in times:
        minute = _elapsed_minutes(clock)
        if minute is None:
            continue
        cumulative += shanghai.get(clock, 0.0) + shenzhen.get(clock, 0.0)
        points.append({"minute": minute, "time": clock, "amount_yuan": cumulative})
    return points


def _full_day(curve: list[dict]) -> bool:
    return (
        len(curve) >= 240
        and curve[0]["minute"] == 0
        and curve[-1]["minute"] == 240
    )


def _quote_datetime(row: dict, fallback: datetime) -> datetime:
    source_timestamp = row.get("source_timestamp")
    if source_timestamp:
        try:
            value = datetime.fromisoformat(str(source_timestamp))
            return value.replace(tzinfo=_SH_TZ) if value.tzinfo is None else value.astimezone(_SH_TZ)
        except ValueError:
            pass
    try:
        timestamp = int(row.get("f124"))
        if timestamp > 0:
            return datetime.fromtimestamp(timestamp, _SH_TZ)
    except (TypeError, ValueError, OSError):
        pass
    return fallback


def _elapsed_at(value: datetime, data_date: str) -> int:
    if value.date().isoformat() != data_date:
        return 240
    clock = value.strftime("%H:%M")
    minute = _elapsed_minutes(clock)
    if minute is not None:
        return minute
    if clock < "09:30":
        return 0
    if clock < "13:00":
        return 120
    return 240


def _estimate_turnover(current: float | None, elapsed_minutes: int) -> float | None:
    if current is None or current <= 0 or elapsed_minutes <= 0:
        return None
    if elapsed_minutes >= 240:
        return current
    elapsed_hours = elapsed_minutes / 60
    return current * math.log(5) / math.log1p(elapsed_hours)


def _amount_at_or_before(curve: list[dict], minute: int) -> float | None:
    amount = None
    for point in curve:
        if point["minute"] > minute:
            break
        amount = float(point["amount_yuan"])
    return amount


def build_turnover_snapshot(
    quote_rows: list[dict],
    trend_rows: dict[str, list[str]],
    now: datetime,
) -> dict:
    local_now = now.astimezone(_SH_TZ)
    quotes = {
        str(row.get("f12")): row
        for row in quote_rows
        if isinstance(row, dict) and str(row.get("f12")) in _INDICES
    }
    quote_total = None
    quote_time = None
    if all(code in quotes for code in _INDICES):
        amounts = []
        for code in _INDICES:
            try:
                amount = float(quotes[code].get("f6"))
            except (TypeError, ValueError):
                amounts = []
                break
            if not math.isfinite(amount) or amount < 0:
                amounts = []
                break
            amounts.append(amount)
        if amounts:
            quote_total = sum(amounts)
            quote_time = max(_quote_datetime(quotes[code], local_now) for code in _INDICES)

    parsed = {
        secid: _parse_trends(trend_rows.get(secid) or [])
        for secid in _INDICES.values()
    }
    sh_days = parsed[_INDICES["000001"]]
    sz_days = parsed[_INDICES["399106"]]
    common_dates = sorted(set(sh_days) & set(sz_days))
    trend_date = common_dates[-1] if common_dates else None
    quote_date = quote_time.date().isoformat() if quote_time else None
    current_date = max(value for value in (trend_date, quote_date) if value) if (trend_date or quote_date) else local_now.date().isoformat()

    current_curve: list[dict] = []
    previous_curve: list[dict] = []
    previous_date = None
    if trend_date == current_date:
        current_curve = _combined_curve(sh_days[current_date], sz_days[current_date])
        current_index = common_dates.index(current_date)
        if current_index > 0:
            candidate_date = common_dates[current_index - 1]
            candidate = _combined_curve(sh_days[candidate_date], sz_days[candidate_date])
            if _full_day(candidate):
                previous_date = candidate_date
                previous_curve = candidate

    current_total = None
    reference_time = None
    if quote_total is not None and quote_date == current_date:
        current_total = quote_total
        reference_time = quote_time
    elif current_curve:
        current_total = float(current_curve[-1]["amount_yuan"])
        reference_time = datetime.strptime(
            f"{current_date} {current_curve[-1]['time']}", "%Y-%m-%d %H:%M"
        ).replace(tzinfo=_SH_TZ)

    previous_total = (
        float(previous_curve[-1]["amount_yuan"]) if previous_curve else None
    )
    elapsed = (
        _elapsed_at(reference_time, current_date)
        if reference_time is not None
        else (0 if current_date == local_now.date().isoformat() else 240)
    )
    estimated_total = _estimate_turnover(current_total, elapsed)
    previous_same_time = _amount_at_or_before(previous_curve, elapsed)
    comparison_change_pct = None
    if current_total is not None and previous_same_time:
        comparison_change_pct = (current_total / previous_same_time - 1) * 100

    today = local_now.date().isoformat()
    if current_date < today:
        status = "closed"
    elif current_date > today:
        status = "unknown"
    else:
        status = trading_calendar.market_status(MarketCode.CN, local_now)
    available = current_total is not None or previous_total is not None
    degraded = not (
        current_total is not None
        and previous_total is not None
        and current_curve
        and previous_curve
    )
    return {
        "available": available,
        "degraded": degraded,
        "stale": False,
        "status": status,
        "is_trading": status == "trading" and current_date == today,
        "source": "tencent/eastmoney",
        "current_date": current_date,
        "previous_date": previous_date,
        "current_total_yuan": current_total,
        "previous_total_yuan": previous_total,
        "estimated_total_yuan": estimated_total,
        "comparison_change_pct": comparison_change_pct,
        "elapsed_minutes": elapsed,
        "data_time": reference_time.isoformat(timespec="seconds") if reference_time else None,
        "fetched_at": local_now.isoformat(timespec="seconds"),
        "current_curve": current_curve,
        "previous_curve": previous_curve,
        "error": ("partial_data" if available else "upstream_unavailable") if degraded else None,
    }


def _complete(snapshot: dict) -> bool:
    return bool(snapshot.get("available") and not snapshot.get("degraded"))


async def get_a_share_turnover(now: datetime | None = None) -> dict:
    global _CACHE
    cached_at = time.monotonic()
    if _CACHE and cached_at - _CACHE[0] < _CACHE_TTL_S:
        return dict(_CACHE[1])

    local_now = (now or datetime.now(_SH_TZ)).astimezone(_SH_TZ)
    results = await asyncio.gather(
        asyncio.to_thread(_fetch_quotes),
        asyncio.to_thread(_fetch_trends, _INDICES["000001"]),
        asyncio.to_thread(_fetch_trends, _INDICES["399106"]),
        return_exceptions=True,
    )
    quotes = results[0] if isinstance(results[0], list) else []
    trend_rows = {
        _INDICES["000001"]: results[1] if isinstance(results[1], list) else [],
        _INDICES["399106"]: results[2] if isinstance(results[2], list) else [],
    }
    snapshot = build_turnover_snapshot(quotes, trend_rows, local_now)
    if _complete(snapshot):
        _CACHE = (time.monotonic(), snapshot)
        return snapshot
    if _CACHE:
        logger.warning("沪深成交额数据不完整，返回最后一次成功缓存")
        return {**_CACHE[1], "stale": True, "error": "upstream_unavailable"}
    return snapshot
