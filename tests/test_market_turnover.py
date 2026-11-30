import asyncio
import math
from datetime import datetime, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from src.modules.market import turnover


TZ = ZoneInfo("Asia/Shanghai")
PREVIOUS_DAY = "2026-11-27"
CURRENT_DAY = "2026-11-30"


def _trading_labels():
    labels = ["09:30"]
    for start, end in ((571, 690), (781, 900)):
        labels.extend(f"{value // 60:02d}:{value % 60:02d}" for value in range(start, end + 1))
    return labels


def _rows(day, *, elapsed=240, amount=1):
    return [
        f"{day} {clock},{amount}"
        for clock in _trading_labels()
        if turnover._elapsed_minutes(clock) <= elapsed
    ]


def _trends(*, current_elapsed=240, amount=1):
    return {
        "1.000001": _rows(PREVIOUS_DAY, amount=amount) + _rows(CURRENT_DAY, elapsed=current_elapsed, amount=amount),
        "0.399106": _rows(PREVIOUS_DAY, amount=amount) + _rows(CURRENT_DAY, elapsed=current_elapsed, amount=amount),
    }


def _quotes(now, *, shanghai=241, shenzhen=241):
    return [
        {"f12": "000001", "f6": shanghai, "f124": int(now.timestamp())},
        {"f12": "399106", "f6": shenzhen, "f124": int(now.timestamp())},
    ]


@pytest.fixture(autouse=True)
def clear_cache():
    turnover.clear_turnover_cache()
    yield
    turnover.clear_turnover_cache()


@pytest.mark.parametrize(
    ("clock", "expected"),
    [("09:30", 0), ("10:15", 45), ("11:30", 120), ("13:00", 120), ("13:30", 150), ("14:00", 180), ("15:00", 240)],
)
def test_elapsed_minutes_excludes_lunch(clock, expected):
    assert turnover._elapsed_minutes(clock) == expected


def test_user_example_uses_fractional_trading_hours():
    assert turnover._estimate_turnover(19632, 180) == pytest.approx(22792.046179)
    assert turnover._estimate_turnover(19632, 207) == pytest.approx(19632 * math.log(5) / math.log(4.45))
    assert turnover._estimate_turnover(19632, 0) is None
    assert turnover._estimate_turnover(19632, 240) == 19632


def test_build_snapshot_aggregates_cards_and_aligned_curves():
    now = datetime(2026, 11, 30, 14, 0, tzinfo=TZ)
    snapshot = turnover.build_turnover_snapshot(
        _quotes(now, shanghai=181, shenzhen=181),
        _trends(current_elapsed=180),
        now,
    )

    assert snapshot["available"] is True
    assert snapshot["degraded"] is False
    assert snapshot["current_date"] == CURRENT_DAY
    assert snapshot["previous_date"] == PREVIOUS_DAY
    assert snapshot["current_total_yuan"] == 362
    assert snapshot["previous_total_yuan"] == 482
    assert snapshot["estimated_total_yuan"] == pytest.approx(362 * math.log(5) / math.log(4))
    assert snapshot["comparison_change_pct"] == 0
    assert snapshot["elapsed_minutes"] == 180
    assert len(snapshot["current_curve"]) == 181
    assert len(snapshot["previous_curve"]) == 241
    assert snapshot["current_curve"][-1] == {"minute": 180, "time": "14:00", "amount_yuan": 362}
    assert snapshot["previous_curve"][-1]["amount_yuan"] == 482


def test_opening_auction_does_not_divide_by_zero():
    now = datetime(2026, 11, 30, 9, 30, tzinfo=TZ)
    snapshot = turnover.build_turnover_snapshot(
        _quotes(now, shanghai=1, shenzhen=1),
        _trends(current_elapsed=0),
        now,
    )

    assert snapshot["current_total_yuan"] == 2
    assert snapshot["elapsed_minutes"] == 0
    assert snapshot["estimated_total_yuan"] is None


def test_close_uses_actual_turnover_as_estimate():
    now = datetime(2026, 11, 30, 15, 0, tzinfo=TZ)
    snapshot = turnover.build_turnover_snapshot(_quotes(now), _trends(), now)

    assert snapshot["current_total_yuan"] == 482
    assert snapshot["estimated_total_yuan"] == 482
    assert snapshot["elapsed_minutes"] == 240


def test_curve_failure_keeps_realtime_and_estimate_cards():
    now = datetime(2026, 11, 30, 14, 0, tzinfo=TZ)
    snapshot = turnover.build_turnover_snapshot(
        _quotes(now, shanghai=100, shenzhen=100),
        {"1.000001": [], "0.399106": []},
        now,
    )

    assert snapshot["available"] is True
    assert snapshot["degraded"] is True
    assert snapshot["current_total_yuan"] == 200
    assert snapshot["estimated_total_yuan"] == pytest.approx(200 * math.log(5) / math.log(4))
    assert snapshot["previous_total_yuan"] is None
    assert snapshot["current_curve"] == []
    assert snapshot["previous_curve"] == []


def test_no_upstream_data_returns_explicit_empty_state():
    now = datetime(2026, 11, 30, 14, 0, tzinfo=TZ)
    snapshot = turnover.build_turnover_snapshot([], {}, now)

    assert snapshot["available"] is False
    assert snapshot["degraded"] is True
    assert snapshot["error"] == "upstream_unavailable"
    assert snapshot["current_total_yuan"] is None


def test_failed_refresh_returns_last_complete_snapshot_as_stale(monkeypatch):
    now = datetime(2026, 11, 30, 15, 0, tzinfo=TZ)
    ticks = iter([0, 0, 61])
    monkeypatch.setattr(turnover, "time", SimpleNamespace(monotonic=lambda: next(ticks)))
    monkeypatch.setattr(turnover, "_fetch_quotes", lambda: _quotes(now))
    monkeypatch.setattr(turnover, "_fetch_trends", lambda secid: _trends()[secid])

    first = asyncio.run(turnover.get_a_share_turnover(now))
    assert first["stale"] is False

    monkeypatch.setattr(turnover, "_fetch_quotes", lambda: [])
    monkeypatch.setattr(turnover, "_fetch_trends", lambda secid: [])
    refreshed = asyncio.run(turnover.get_a_share_turnover(now + timedelta(minutes=1)))

    assert refreshed["current_total_yuan"] == first["current_total_yuan"]
    assert refreshed["fetched_at"] == first["fetched_at"]
    assert refreshed["stale"] is True
    assert refreshed["error"] == "upstream_unavailable"


def test_tencent_cumulative_amounts_are_normalized_to_minute_deltas(monkeypatch):
    payload = {
        "data": {
            "sh000001": {
                "data": [
                    {"date": "20261130", "data": ["0930 1 10 100", "0931 1 20 250", "1300 1 30 400"]},
                    {"date": "20261127", "data": ["0930 1 10 80", "1500 1 20 300"]},
                ]
            }
        }
    }
    monkeypatch.setattr(turnover, "market_get", lambda *args, **kwargs: payload)

    rows = turnover._fetch_tencent_trends("1.000001")

    assert rows == [
        "2026-11-30 09:30,100.0",
        "2026-11-30 09:31,150.0",
        "2026-11-30 13:00,150.0",
        "2026-11-27 09:30,80.0",
        "2026-11-27 15:00,220.0",
    ]


def test_empty_tencent_minute_data_falls_back_to_eastmoney(monkeypatch):
    monkeypatch.setattr(turnover, "_fetch_tencent_trends", lambda secid: [])
    monkeypatch.setattr(turnover, "_fetch_eastmoney_trends", lambda secid: ["eastmoney"])
    assert turnover._fetch_trends("1.000001") == ["eastmoney"]
