"""Authored comparison evidence only; never a live qualification or provider probe."""

import asyncio
from dataclasses import replace
from decimal import Decimal
import json
import threading
from weakref import ref

import pytest

from src.workstation.book import Level
from src.workstation.display_profile import DisplayProfile
from tests.test_workstation_display_isolation import (
    isolated_network,  # noqa: F401 -- loopback-only guard for real authored sockets
)
from tools.display_fixture import AuthoredMarkets
from tools.measure_hyperliquid_l2 import (
    _Availability,
    _Histogram,
    _Join,
    _Slot,
    compare,
)

_ID = "hyperliquid:info:perpetual:BTC"
_SECOND = 1_000_000_000


def _levels(*, bid_size="1", ask_size="2"):
    return (
        (Level(Decimal("100"), Decimal("1")), Level(Decimal("99"), Decimal(bid_size))),
        (Level(Decimal("101"), Decimal("2")), Level(Decimal("102"), Decimal(ask_size))),
    )


def _add(
    join,
    side,
    stamp,
    *,
    levels=None,
    reconstructed=False,
    now=0,
    epoch=1,
    instrument=_ID,
):
    join.add(
        side,
        instrument,
        epoch,
        stamp,
        _levels() if levels is None else levels,
        reconstructed,
        now,
    )


def _watermark(join, stamp, *, now=1, epoch=1):
    _add(join, 0, stamp, reconstructed=True, now=now, epoch=epoch)
    _add(join, 1, stamp, now=now, epoch=epoch)


def _assert_conservation(result):
    matched = sum(
        result[name]
        for name in (
            "snapshot_equal",
            "snapshot_different",
            "diff_equal",
            "diff_different",
        )
    )
    for side in ("compact", "legacy"):
        assert result["observations_" + side] == result["unmatched_" + side] + matched


@pytest.mark.parametrize("changed", [_levels(bid_size="3"), _levels(ask_size="3")])
def test_exact_join_compares_deeper_sizes_on_both_sides(changed):
    join = _Join(_ID)
    _add(join, 0, 100)
    _add(join, 1, 100)
    _add(join, 0, 101, reconstructed=True)
    _add(join, 1, 101, levels=changed)
    _watermark(join, 102)
    result = join.finish(2)
    assert result["snapshot_equal"] == 1
    assert result["diff_different"] == 1
    assert result["diff_equal"] == 0
    assert result["right_censored"] == 1
    assert result["unmatched_compact"] == result["unmatched_legacy"] == 1
    assert not join.pending
    assert join.watermarks == [None, None]
    _assert_conservation(result)


def test_join_does_not_use_nearest_times_or_other_instruments():
    join = _Join(_ID)
    _add(join, 0, 100)
    _add(join, 1, 101)
    _add(join, 1, 100, instrument="hyperliquid:info:perpetual:ETH")
    _watermark(join, 102)
    result = join.finish(2)
    assert result["snapshot_equal"] == result["diff_equal"] == 0
    assert result["unmatched_compact"] == result["unmatched_legacy"] == 2
    assert result["late_excluded"] == 1
    _assert_conservation(result)


def test_repeated_time_is_ambiguous_even_if_levels_match():
    join = _Join(_ID)
    _add(join, 0, 100)
    _add(join, 1, 100)
    _add(join, 1, 100)
    _watermark(join, 101)
    result = join.finish(2)
    assert result["ambiguous"] == 1
    assert result["snapshot_equal"] == 0
    assert result["unmatched_compact"] == result["observations_compact"] == 2
    assert result["unmatched_legacy"] == result["observations_legacy"] == 3
    _assert_conservation(result)


def test_late_regression_retracts_prior_epoch_comparisons():
    join = _Join(_ID)
    _watermark(join, 100)
    _watermark(join, 101)
    assert join.counts["diff_equal"] == 1
    _add(join, 1, 100)
    _watermark(join, 102)
    result = join.finish(2)
    assert result["diff_equal"] == 0
    assert result["ambiguity_retracted"] == 1
    assert result["late_excluded"] == 3
    _assert_conservation(result)


def test_expiry_excludes_delayed_matches_and_bounds_retention():
    join = _Join(_ID, limit=2, ttl=10)
    _add(join, 0, 100, now=0)
    _add(join, 0, 101, now=1)
    _add(join, 0, 102, now=2)
    assert len(join.pending) == 2
    _add(join, 1, 100, now=3)
    join.expire(13)
    _add(join, 1, 102, now=14)
    result = join.finish(15)
    assert result["highwater"] == 2
    assert result["evicted"] == 1
    assert result["expired"] == 2
    assert result["late_excluded"] == 2
    assert result["unmatched_compact"] == 3
    assert result["snapshot_equal"] == 0
    _assert_conservation(result)


def test_epoch_fence_never_joins_a_retired_pending_book():
    join = _Join(_ID)
    _add(join, 0, 100)
    join.fence(0, 2)
    _add(join, 1, 100)
    _watermark(join, 101, epoch=2)
    result = join.finish(2)
    assert result["snapshot_equal"] == result["diff_equal"] == 0
    assert result["epoch_excluded"] == 3
    _assert_conservation(result)


def test_join_censors_tail_instead_of_claiming_uniqueness():
    join = _Join(_ID)
    _watermark(join, 100)
    result = join.finish(1)
    assert result["right_censored"] == 1
    assert result["diff_equal"] == 0
    assert result["unmatched_compact"] == result["unmatched_legacy"] == 1
    # Reports carry neither the ephemeral timestamp nor prices, sizes or IDs.
    assert all(type(value) is int for value in result.values())
    _assert_conservation(result)


@pytest.mark.parametrize("first_side", [0, 1])
@pytest.mark.parametrize("reconstructed", [False, True], ids=["snapshot", "diff"])
@pytest.mark.parametrize(
    "bid_size,ask_size,outcome",
    [("1", "2", "equal"), ("3", "2", "different"), ("1", "3", "different")],
    ids=["equal", "bid-mismatch", "ask-mismatch"],
)
def test_completed_pair_waits_for_both_watermarks_beyond_arrival_ttl(
    first_side, reconstructed, bid_size, ask_size, outcome
):
    join = _Join(_ID)
    for now, side in enumerate((first_side, 1 - first_side)):
        _add(
            join,
            side,
            100,
            levels=(
                _levels()
                if side == 0
                else _levels(bid_size=bid_size, ask_size=ask_size)
            ),
            reconstructed=reconstructed if side == 0 else False,
            now=now,
        )
    names = ("snapshot_equal", "snapshot_different", "diff_equal", "diff_different")
    join.expire(6 * _SECOND)
    assert all(join.counts[name] == 0 for name in names)
    _add(join, 0, 101, reconstructed=True, now=18 * _SECOND)
    assert all(join.counts[name] == 0 for name in names)
    _add(join, 1, 101, now=18 * _SECOND + 1)
    expected = ("diff" if reconstructed else "snapshot") + "_" + outcome
    assert {name: join.counts[name] for name in names} == {
        name: int(name == expected) for name in names
    }
    result = join.finish(18 * _SECOND + 2)
    assert result["expired"] == 0
    assert result["right_censored"] == 1
    assert result["observations_compact"] == result["observations_legacy"] == 2
    assert result["unmatched_compact"] == result["unmatched_legacy"] == 1
    _assert_conservation(result)


@pytest.mark.parametrize("bid_size,outcome", [("1", "equal"), ("3", "different")])
def test_completed_pair_releases_every_level_before_delayed_confirmation(
    bid_size, outcome
):
    join = _Join(_ID)
    compact = _levels()
    compact_refs = tuple(ref(level) for side in compact for level in side)
    _add(join, 0, 100, levels=compact, reconstructed=True)
    del compact
    assert all(level() is not None for level in compact_refs)
    legacy = _levels(bid_size=bid_size)
    legacy_refs = tuple(ref(level) for side in legacy for level in side)
    _add(join, 1, 100, levels=legacy, now=1)
    del legacy
    assert all(level() is None for level in compact_refs + legacy_refs)
    assert join.counts["diff_equal"] == join.counts["diff_different"] == 0
    join.expire(6 * _SECOND)
    _watermark(join, 101, now=18 * _SECOND)
    result = join.finish(18 * _SECOND + 1)
    assert result["diff_" + outcome] == 1
    assert result["diff_equal"] + result["diff_different"] == 1
    assert result["snapshot_equal"] == result["snapshot_different"] == 0
    assert result["expired"] == 0
    assert not join.pending
    assert join.watermarks == [None, None]
    _assert_conservation(result)


@pytest.mark.parametrize("first_side", [0, 1])
@pytest.mark.parametrize("explicit_expiry", [False, True])
def test_member_arriving_after_ttl_never_becomes_a_completed_candidate(
    first_side, explicit_expiry
):
    join = _Join(_ID)
    _add(join, first_side, 100, reconstructed=True)
    late = 5 * _SECOND + 1
    if explicit_expiry:
        join.expire(late)
    _add(join, 1 - first_side, 100, reconstructed=True, now=late)
    _watermark(join, 101, now=late + 1)
    result = join.finish(late + 2)
    assert result["snapshot_equal"] == result["snapshot_different"] == 0
    assert result["diff_equal"] == result["diff_different"] == 0
    assert result["expired"] == 1
    assert result["late_excluded"] == 1
    assert result["right_censored"] == 1
    assert result["unmatched_compact"] == result["unmatched_legacy"] == 2
    _assert_conservation(result)


@pytest.mark.parametrize("repeated_side", [0, 1])
@pytest.mark.parametrize("advance_floor", [False, True])
def test_delayed_candidate_tie_is_ambiguous_even_below_unmatched_floor(
    repeated_side, advance_floor
):
    join = _Join(_ID)
    _watermark(join, 100, now=0)
    if advance_floor:
        _add(join, 1 - repeated_side, 101, now=2 * _SECOND)
        _add(join, 1 - repeated_side, 102, now=3 * _SECOND)
    join.expire(9 * _SECOND)
    _add(join, repeated_side, 100, now=9 * _SECOND + 1)
    _watermark(join, 103, now=9 * _SECOND + 2)
    result = join.finish(9 * _SECOND + 3)
    assert result["snapshot_equal"] == result["snapshot_different"] == 0
    assert result["diff_equal"] == result["diff_different"] == 0
    assert result["ambiguous"] == 1
    assert result["expired"] == (2 if advance_floor else 0)
    assert result["right_censored"] == 1
    repeated = "compact" if repeated_side == 0 else "legacy"
    advancing = "legacy" if repeated_side == 0 else "compact"
    assert result["observations_" + repeated] == 3
    assert result["observations_" + advancing] == (4 if advance_floor else 2)
    _assert_conservation(result)


@pytest.mark.parametrize("regressed_side", [0, 1])
def test_regression_censors_delayed_candidate_and_retracts_confirmed_pair(
    regressed_side,
):
    join = _Join(_ID)
    _watermark(join, 100, now=0)
    _watermark(join, 101, now=1)
    assert join.counts["diff_equal"] == 1
    join.expire(6 * _SECOND)
    _add(join, regressed_side, 100, now=18 * _SECOND)
    _watermark(join, 102, now=18 * _SECOND + 1)
    result = join.finish(18 * _SECOND + 2)
    assert result["snapshot_equal"] == result["snapshot_different"] == 0
    assert result["diff_equal"] == result["diff_different"] == 0
    assert result["ambiguity_retracted"] == 1
    assert result["expired"] == 0
    assert result["late_excluded"] == 3
    assert result["observations_compact"] == (4 if regressed_side == 0 else 3)
    assert result["observations_legacy"] == (4 if regressed_side == 1 else 3)
    _assert_conservation(result)


@pytest.mark.parametrize("reason", ["epoch_excluded", "expired"], ids=["cold", "stale"])
def test_reset_censors_delayed_candidate_and_rejects_same_epoch_reentry(reason):
    join = _Join(_ID)
    _watermark(join, 100, now=0)
    join.expire(6 * _SECOND)
    join.clear(reason)
    _watermark(join, 100, now=18 * _SECOND)
    _watermark(join, 101, now=18 * _SECOND + 1)
    assert join.counts["diff_equal"] == 0
    _watermark(join, 102, now=18 * _SECOND + 2)
    result = join.finish(18 * _SECOND + 3)
    assert result["diff_equal"] == 1
    assert result["snapshot_equal"] == result["snapshot_different"] == 0
    assert result["diff_different"] == 0
    assert result[reason] == 1
    assert result["late_excluded"] == 2
    assert result["right_censored"] == 1
    assert result["observations_compact"] == result["observations_legacy"] == 4
    assert result["unmatched_compact"] == result["unmatched_legacy"] == 3
    _assert_conservation(result)


@pytest.mark.parametrize("first_side", [0, 1])
def test_epoch_change_censors_delayed_candidate_before_new_epoch_comparison(
    first_side,
):
    join = _Join(_ID)
    _watermark(join, 100, now=0)
    join.expire(6 * _SECOND)
    join.fence(first_side, 2)
    join.fence(1 - first_side, 2)
    _watermark(join, 100, epoch=2, now=18 * _SECOND)
    assert join.counts["diff_equal"] == 0
    _watermark(join, 101, epoch=2, now=18 * _SECOND + 1)
    result = join.finish(18 * _SECOND + 2)
    assert result["diff_equal"] == 1
    assert result["snapshot_equal"] == result["snapshot_different"] == 0
    assert result["diff_different"] == 0
    assert result["epoch_excluded"] == 1
    assert result["expired"] == 0
    assert result["right_censored"] == 1
    assert result["observations_compact"] == result["observations_legacy"] == 3
    assert result["unmatched_compact"] == result["unmatched_legacy"] == 2
    _assert_conservation(result)


def test_completed_tail_stays_censored_after_arrival_ttl_and_finish_repetition():
    join = _Join(_ID)
    _watermark(join, 100, now=0)
    join.expire(6 * _SECOND)
    result = join.finish(18 * _SECOND)
    assert result["snapshot_equal"] == result["snapshot_different"] == 0
    assert result["diff_equal"] == result["diff_different"] == 0
    assert result["expired"] == 0
    assert result["right_censored"] == 1
    assert result["unmatched_compact"] == result["unmatched_legacy"] == 1
    assert not join.pending
    assert join.watermarks == [None, None]
    assert join.finish(19 * _SECOND) == result
    assert all(type(value) is int for value in result.values())
    _assert_conservation(result)


def test_readiness_includes_cold_warmup_and_source_receipt_tail():
    ready = _Availability(0)
    ready.update(2 * _SECOND, _SECOND, 1)
    ready.warm_start(3 * _SECOND)
    result = ready.report(10 * _SECOND)
    cold = result["including_cold"]
    warm = result["after_both_snapshots"]
    assert cold["elapsed_ms"] == 10_000
    assert cold["ready_ms"] == 4_000
    assert cold["stale_ms"] == 6_000
    assert cold["stale_episodes"] == 2
    assert cold["longest_stale_ms"] == 4_000
    assert cold["tail_stale_censored"] == 1
    assert warm["elapsed_ms"] == 7_000
    assert warm["ready_ms"] == 3_000
    assert warm["stale_ms"] == 4_000


def test_gap_invalidates_until_new_source_evidence_without_stale_credit():
    ready = _Availability(0)
    ready.update(0, 0, 1)
    ready.invalidate(2 * _SECOND)
    ready.invalidate(3 * _SECOND)
    ready.update(8 * _SECOND, 2 * _SECOND, 2)
    result = ready.report(10 * _SECOND)["including_cold"]
    assert result["ready_ms"] == 2_000
    assert result["stale_ms"] == 8_000
    assert result["stale_episodes"] == 1
    assert result["longest_stale_ms"] == 8_000


def test_readiness_longest_run_never_crosses_epoch():
    ready = _Availability(0)
    ready.update(0, 0, 1)
    ready.update(3 * _SECOND, 3 * _SECOND, 2)
    result = ready.report(7 * _SECOND)["including_cold"]
    assert result["ready_ms"] == 7_000
    assert result["longest_ready_same_epoch_ms"] == 4_000
    assert result["tail_ready_censored"] == 1


def test_histogram_has_bounded_percentiles_and_exact_maximum():
    histogram = _Histogram()
    for ns in (1_000_000, 2_000_000, 10_000_000, 100_000_000):
        histogram.add(ns)
    result = histogram.report()
    assert result["n"] == 4
    assert 2 <= result["p50_ms"] < 2.3
    assert result["p95_ms"] == result["p99_ms"] == result["max_ms"] == 100


def test_histogram_overflow_bucket_remains_an_upper_bound():
    histogram = _Histogram()
    histogram.add(10**30)
    result = histogram.report()
    assert result["p50_ms"] == result["max_ms"]
    assert result["max_ms"] == pytest.approx(1e24)


@pytest.mark.asyncio
@pytest.mark.parametrize("heartbeat_interval", [20, 0.05], ids=["default", "heartbeat"])
async def test_actual_authored_profile_runs_both_native_supervisors_without_registry_streams(
    heartbeat_interval,
):
    baseline_tasks = asyncio.all_tasks()
    baseline_threads = set(threading.enumerate())
    profile = DisplayProfile(("hyperliquid",), _ID, fixture=AuthoredMarkets())
    profile.registry.config = replace(
        profile.registry.config, heartbeat_interval=heartbeat_interval
    )
    try:
        await profile.start()
        report = await compare(profile, ("BTC",), 2)
        slot = report["slots"][0]
        assert report["mode"] == "authored"
        assert report["stop"] == "complete"
        assert report["measurement_enabled"] == slot["measurement_enabled"] == 1
        assert slot["stop"] == "complete"
        assert slot["allocated_seconds"] == 2
        assert slot["both_snapshots"] == 1
        assert slot["compact"]["snapshots"] >= 1
        assert slot["compact"]["reconstructed_diffs"] >= 1
        assert slot["compact"]["plain_diff_envelopes"] >= 1
        assert slot["compact"]["compressed_envelopes"] >= 1
        assert slot["legacy"]["valid_books"] >= 1
        assert slot["compact"]["timing_ms"]["publish_receipt"]["n"] > 0
        assert slot["legacy"]["timing_ms"]["queue"]["n"] > 0
        epochs = slot["compact"]["epochs"] + slot["legacy"]["epochs"]
        assert epochs == 2
        if heartbeat_interval == 20:
            assert slot["budget_delta"]["subscriptions"] == 2
        else:
            # The shared authority charges outgoing ping payloads too. Neither
            # those charges nor the watch timer constitute source-book evidence.
            assert slot["budget_delta"]["subscriptions"] > epochs
        for name in ("compact", "legacy"):
            lane = slot[name]
            assert lane["invalid_books"] == 0
            assert lane["valid_books"] == (
                lane["snapshots"] + lane["reconstructed_diffs"]
            )
            assert 0 < lane["valid_books"] <= lane["native_transactions"]
            assert lane["native_transactions"] <= lane["raw_frames"]
            assert lane["readiness"]["including_cold"]["ready_ms"] > 0
        assert slot["joint_readiness"]["including_cold"]["ready_ms"] > 0
        assert slot["budget_delta"]["attempts"] == 2
        assert slot["budget_delta"]["http_requests"] == 0
        assert slot["retired_supervisors_joined"] == 2
        assert slot["compact"]["gaps"] == slot["legacy"]["gaps"] == 0
        assert slot["compact"]["decode_faults"] == slot["legacy"]["decode_faults"] == 0
        assert profile.registry._entries == {}
        assert profile.registry._leases == {}
        assert slot["remaining_connections"] == slot["remaining_opening"] == 0
        assert report["remaining_connections"] == report["remaining_opening"] == 0
        assert profile.transport.status()["connections"] == 0
        assert profile.transport.status()["opening"] == 0
        # Authored sockets have independent native timestamps: no exact match is
        # promised, and lack of matches must not be treated as a feed failure.
        assert all(type(value) is int for value in slot["correctness"].values())
        encoded = json.dumps(report, allow_nan=False)
        assert _ID not in encoded
        assert "receive_mono_ns" not in encoded
        assert "payload" not in encoded.replace("payload_bytes", "")
    finally:
        await profile.close()
    assert asyncio.all_tasks() <= baseline_tasks
    assert not any(
        thread not in baseline_threads
        and thread.name.startswith("display-hyperliquid-book")
        for thread in threading.enumerate()
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["contaminated", "refused"])
async def test_mid_slot_owner_or_revocation_stops_and_joins_real_owners(
    monkeypatch, reason
):
    baseline_tasks = asyncio.all_tasks()
    baseline_threads = set(threading.enumerate())
    profile = DisplayProfile(("hyperliquid",), _ID, fixture=AuthoredMarkets())
    native_refresh = _Slot.refresh_joint
    interrupted = False

    def interrupt_after_snapshots(slot, now):
        nonlocal interrupted
        native_refresh(slot, now)
        if slot.warm and not interrupted:
            interrupted = True
            # Trigger at an actual processed-book boundary, not a wall-clock
            # sleep that may race cold startup on a loaded runner.
            if reason == "contaminated":
                profile.registry.presentation_queue("accidental-owner")
            else:
                profile.transport._terminate("closed")
            slot.guard()

    monkeypatch.setattr(_Slot, "refresh_joint", interrupt_after_snapshots)
    try:
        await profile.start()
        report = await compare(profile, ("BTC", "ETH"), 2)
        assert interrupted
        assert report["stop"] == reason
        assert report["measurement_enabled"] == 0
        assert len(report["slots"]) == 1
        slot = report["slots"][0]
        assert slot["stop"] == reason
        assert slot["measurement_enabled"] == 0
        assert slot["both_snapshots"] == 1
        assert slot["compact"]["valid_books"] >= 1
        assert slot["legacy"]["valid_books"] >= 1
        assert slot["retired_supervisors_joined"] == 2
        assert slot["remaining_connections"] == slot["remaining_opening"] == 0
        assert report["remaining_connections"] == report["remaining_opening"] == 0
        assert profile.transport.status()["connections"] == 0
        assert profile.transport.status()["opening"] == 0
        assert profile.registry._entries == {}
        assert profile.registry._leases == {}
        encoded = json.dumps(report, allow_nan=False)
        assert "hyperliquid:info:" not in encoded
        assert "accidental-owner" not in encoded
        assert "receive_mono_ns" not in encoded
        assert "payload" not in encoded.replace("payload_bytes", "")
    finally:
        await profile.close()
    assert asyncio.all_tasks() <= baseline_tasks
    assert not any(
        thread not in baseline_threads
        and thread.name.startswith("display-hyperliquid-book")
        for thread in threading.enumerate()
    )


@pytest.mark.asyncio
async def test_cancellation_returns_censored_partial_and_joins_real_owners():
    profile = DisplayProfile(("hyperliquid",), _ID, fixture=AuthoredMarkets())
    try:
        await profile.start()
        task = asyncio.create_task(compare(profile, ("BTC", "ETH"), 2))
        handle = asyncio.get_running_loop().call_later(0.1, task.cancel)
        try:
            report = await task
        finally:
            handle.cancel()
        assert report["stop"] == "cancelled"
        assert report["measurement_enabled"] == 0
        assert len(report["slots"]) == 1
        assert report["slots"][0]["retired_supervisors_joined"] == 2
        assert profile.transport.status()["connections"] == 0
        assert profile.transport.status()["opening"] == 0
        json.dumps(report, allow_nan=False)
    finally:
        await profile.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "symbols,seconds",
    [
        (("BTC", "BTC"), 2),
        (("BTC", "@107"), 2),
        (("btc",), 2),
        (("BTC",), True),
        (("BTC",), float("nan")),
        (("BTC",), 1.9),
        (("BTC",), 301),
        (("BTC", "ETH", "SOL", "HYPE"), 300),
    ],
)
async def test_scope_rejects_before_acquisition(symbols, seconds):
    profile = DisplayProfile(("hyperliquid",), _ID, fixture=AuthoredMarkets())
    with pytest.raises(ValueError, match="comparison_scope"):
        await compare(profile, symbols, seconds)
    assert profile.transport.status()["attempts"] == 0
    assert not profile._started


@pytest.mark.asyncio
async def test_comparison_never_starts_a_profile_itself():
    profile = DisplayProfile(("hyperliquid",), _ID, fixture=AuthoredMarkets())
    with pytest.raises(ValueError, match="comparison_requires_started_owner"):
        await compare(profile, ("BTC",), 2)
    assert profile.transport.status()["attempts"] == 0
    assert not profile._started
