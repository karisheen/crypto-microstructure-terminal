"""Exact, source-time-only controls for the pinned BTC sensitivity calculation."""

import json
from decimal import localcontext

import pytest

from tools import flow_alignment as alignment


def test_selected_group_phase_follows_the_group_and_keeps_half_open_edges():
    index = alignment.Index(
        (
            alignment.Group(399, 10, 0, 1),
            alignment.Group(400, 20, 0, 1),
            alignment.Group(10_400, 0, 50, 3),
            alignment.Group(10_401, 0, 70, 1),
        )
    )
    start, buckets = alignment._grid(index, 10_400, 400)
    assert start == 10_400
    assert buckets[-1] == alignment.Bucket(0, 120, 4, 2)
    start, buckets = alignment._grid(index, 10_400, 401)
    assert start == 401
    assert buckets[-1] == alignment.Bucket(0, 50, 3, 1)
    assert index.between(400, 10_400) == alignment.Bucket(20, 0, 1, 1)
    with pytest.raises(ValueError, match="phase outside"):
        alignment._grid(index, 10_400, 10_000)


def test_integer_threshold_equalities_and_unsupported_history_are_distinct():
    prior = (alignment.Bucket(10, 0, 1, 1),) * 4
    assert alignment._classify((*prior, alignment.Bucket(6, 14, 3, 1))) == "sell"
    assert alignment._classify((*prior, alignment.Bucket(7, 13, 3, 1))) == "nonburst"
    assert alignment._classify((*prior, alignment.Bucket(6, 14, 2, 1))) == "nonburst"
    assert alignment._classify((*prior, alignment.Bucket(6, 13, 3, 1))) == "nonburst"
    assert (
        alignment._classify(
            (*prior[:3], alignment.Bucket(), alignment.Bucket(0, 200, 3, 1))
        )
        == "unsupported"
    )
    assert alignment._classify((*prior,)) == "unsupported"
    assert alignment._amount(-499182) == "-4.99182"
    assert alignment._amount(0) == "0.00000"


def test_same_millisecond_row_permutation_preserves_fingerprint_and_event_clock():
    trades = [[1000 * t, "buy", "64000", "0.00010"] for t in range(24)]
    trades.extend(
        [
            [24_000, "sell", "64000", "0.00070"],
            [24_000, "sell", "64000", "0.00030"],
        ]
    )
    ordered = alignment._groups(trades, 0, 24_001)
    reversed_ties = alignment._groups(list(reversed(trades)), 0, 24_001)
    assert ordered == reversed_ties
    assert alignment._fingerprint(ordered) == alignment._fingerprint(reversed_ties)
    observed = alignment._event_clock(alignment.Index(ordered), 24_000)
    assert observed["label"] == "sell"
    assert observed["support_groups"] == 25
    assert observed["lookback_span_ms"] == 24_000
    assert observed["current_span_ms"] == 4000
    assert observed["current_sell_btc"] == "0.00100"
    assert observed["current_prints"] == 6
    split_time = [*trades[:-1], [24_001, "sell", "64000", "0.00030"]]
    split = alignment._event_clock(
        alignment.Index(alignment._groups(split_time, 0, 24_001)), 24_001
    )
    assert split["current_span_ms"] == 3001  # distinct event times change this clock
    with pytest.raises(ValueError, match="unsupported grouped-event-clock"):
        alignment._event_clock(alignment.Index(ordered), 23_000)


def test_inexact_or_invalid_projected_trade_is_not_silently_rounded():
    template = [1, "buy", "64000", "0.00001"]
    for size in ("0.000001", "NaN", "-0.1", "0"):
        with pytest.raises(ValueError):
            alignment._groups([[*template[:3], size]], 0, 2)
    with pytest.raises(ValueError, match="unsupported trade side"):
        alignment._groups([[1, "unknown", "64000", "0.1"]], 0, 2)
    with pytest.raises(ValueError, match="trade outside"):
        alignment._groups([[True, "buy", "64000", "0.1"]], 0, 2)


@pytest.mark.parametrize("precision", [2, 28, 80])
def test_projected_lots_are_exact_under_ambient_decimal_precision(precision):
    trades = [
        [1, "buy", "64000", "5.87318"],
        [1, "sell", "64000", "6.16114"],
        [2, "buy", "64000", "0.00001"],
    ]
    with localcontext() as context:
        context.prec = precision
        groups = alignment._groups(trades, 0, 2)
    assert groups == (
        alignment.Group(1, 587318, 616114, 2),
        alignment.Group(2, 1, 0, 1),
    )


@pytest.mark.parametrize("precision", [2, 28, 80])
@pytest.mark.parametrize("size", ["0.0000101", "1.00000" + "0" * 100 + "1"])
def test_off_lot_tail_is_rejected_without_decimal_rounding(precision, size):
    with localcontext() as context:
        context.prec = precision
        with pytest.raises(ValueError, match="unrepresentable"):
            alignment._groups([[1, "buy", "64000", size]], 0, 2)


def test_event_clock_comparison_excludes_current_and_future_anchors():
    groups = tuple(alignment.Group(t, 0, 10, 1) for t in range(26))
    first = alignment._event_clock(alignment.Index(groups), 24)
    assert first["strictly_preceding_eligible_group_anchors"] == {
        "current_volume_at_least_this_large": 0,
        "comparison_denominator": 0,
    }
    assert first["current_prints"] == 5
    assert first["three_print_hurdle_automatic"] is True
    second = alignment._event_clock(alignment.Index(groups), 25)
    assert second["strictly_preceding_eligible_group_anchors"] == {
        "current_volume_at_least_this_large": 1,
        "comparison_denominator": 1,
    }
    future = (*groups, alignment.Group(26, 0, 1_000_000, 1))
    assert alignment._event_clock(alignment.Index(future), 25) == second
    larger = (*groups[:-1], alignment.Group(25, 0, 11, 1))
    assert alignment._event_clock(alignment.Index(larger), 25)[
        "strictly_preceding_eligible_group_anchors"
    ] == {
        "current_volume_at_least_this_large": 0,
        "comparison_denominator": 1,
    }


def test_projection_byte_change_rejected_before_historical_interpretation(tmp_path):
    altered = tmp_path / "reservoir.json"
    altered.write_bytes(alignment.PROJECTION.read_bytes() + b" ")
    with pytest.raises(ValueError, match="byte mismatch"):
        alignment._load(altered)


def test_pinned_btc_realignment_and_group_deletions_are_exact(capsys):
    alignment.main()
    report = json.loads(capsys.readouterr().out)
    first, second = report["selections"]
    assert report["projection_sha256"] == alignment.PROJECTION_SHA256
    assert report["denominators"]["integer_ms_phases"] == 10_000
    assert report["denominators"]["btc_trade_rows"] == 642
    assert report["common_surviving_phases"] == 6495
    assert [first["surviving_phases"], second["surviving_phases"]] == [7873, 8622]
    assert first["failure_phase_ranges_inclusive_ms"] == [[3458, 5584]]
    assert second["failure_phase_ranges_inclusive_ms"] == [[613, 1990]]
    assert first["original_bin"]["delta_btc"] == "-4.99182"
    assert second["original_bin"]["delta_btc"] == "-6.11926"
    assert first["without_group"]["delta_btc"] == "0.88136"
    assert second["without_group"]["delta_btc"] == "0.04188"
    assert second["phase_examples"]["1000"]["current"]["volume_btc"] == "6.99535"
    assert (
        sum(report["denominators"]["grouped_event_clock_labels"].values())
        == (report["denominators"]["eligible_grouped_event_clock_anchors"])
    )
    for example in (first, second):
        control = example["grouped_event_clock_as_of_group"]
        assert (
            control["comparison_denominator"]
            == (report["denominators"]["eligible_grouped_event_clock_anchors"])
        )
        assert (
            0
            < control["current_volume_at_least_this_large"]
            <= (control["comparison_denominator"])
        )
