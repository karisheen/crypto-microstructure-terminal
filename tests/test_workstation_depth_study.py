"""Synthetic native-depth machinery tests; these make no signal claim."""

import json
from decimal import Decimal, localcontext

import pytest

from src.workstation.depth_study import (
    DepthStudy,
    Snapshot,
    band_depth,
    residual_depth,
    squared_log_return,
    two_sided_reach_bps,
)
from src.workstation.precision import DECIMAL_CONTEXT

_SECOND = 1_000_000_000
_MINUTE = 60 * _SECOND


def _book(mid: str = "100", *, shallow: bool = False) -> Snapshot:
    center = Decimal(mid)
    bids = ((center - Decimal("0.001"), Decimal(2)),)
    asks = ((center + Decimal("0.001"), Decimal(1)),)
    if not shallow:
        bids += (
            (center - Decimal("0.01"), Decimal(3)),
            (center - Decimal(2), Decimal(5)),
        )
        asks += (
            (center + Decimal("0.01"), Decimal(4)),
            (center + Decimal(2), Decimal(6)),
        )
    return bids, asks


def _feed(study, start, end, *, book=None, trades=1):
    value = _book() if book is None else book
    for second in range(start, end):
        study.observe(second * _SECOND, book=value, trades=trades)


def test_inclusive_edges_and_observed_reach_not_level_count():
    book = _book()
    assert band_depth(book) == (Decimal(5), Decimal(5))
    assert two_sided_reach_bps(book) == Decimal(200)
    assert band_depth(_book(shallow=True)) is None
    assert band_depth(book, Decimal(201)) is None
    study = DepthStudy()
    study.observe(0, book=book)
    study.observe(_SECOND, book=_book(shallow=True))
    report = study.report()
    assert report["band_coverage"] == {
        str(bps): {"covered": 1, "denominator": 2} for bps in (1, 2, 5, 100)
    }
    assert Decimal(report["max_two_sided_observed_reach_bps"]) == 200


def test_mechanically_shifted_band_has_zero_resting_quantity_residual():
    book = _book()
    shifted = Decimal("100.005")
    # The same resting book acquires a different naive band imbalance when the
    # measuring center moves. Comparing both books in that SAME band is zero.
    assert band_depth(book) == (Decimal(5), Decimal(5))
    assert band_depth(book, center=shifted) == (Decimal(2), Decimal(5))
    assert residual_depth(book, book, center=shifted) == 0
    replenished = (
        ((book[0][0][0], Decimal(7)), *book[0][1:]),
        book[1],
    )
    assert residual_depth(book, replenished, center=shifted) == 5
    assert residual_depth(_book(shallow=True), book) is None
    assert residual_depth(book, _book(shallow=True)) is None


def test_residual_reuses_new_absolute_band_and_requires_old_outer_coverage():
    old, new = _book(), _book("100.005")
    # Their own-band totals match; the fixed new band contains only two units
    # of old bids, so this is an actual +3 bid residual, not a naive zero.
    assert band_depth(old) == band_depth(new)
    assert residual_depth(old, new) == 3
    old_exact_edges = (old[0][:-1], old[1][:-1])
    assert band_depth(old_exact_edges) == (Decimal(5), Decimal(5))
    assert residual_depth(old_exact_edges, new) is None


def test_residual_denominators_keep_independent_band_and_age_exclusions():
    study = DepthStudy()
    study.observe(0, book=_book())
    study.observe(_SECOND, book=_book())
    study.observe(6 * _SECOND, book=_book(shallow=True))
    study.observe(7 * _SECOND, book=_book(), boundary="gap")
    report = study.report()
    assert report["changed_states"] == 1
    residual = report["residual_depth"]
    assert residual["candidate_pairs"] == 2
    assert residual["supported_pairs"] == residual["zero_pairs"] == 1
    assert residual["missing_band_pairs"] == residual["stale_pairs"] == 1
    assert Decimal(residual["signed_quantity_sum"]) == 0
    assert residual["event_ofi"] is False


def test_closed_frontier_full_endpoints_and_nonoverlapping_returns():
    study = DepthStudy()
    _feed(study, 0, 180)
    before = study.report()
    assert before["candidate_origins"] == 2
    assert before["fully_supported_origins"] == 0
    assert before["independent_exclusions"]["baseline_missing_book"] == 1
    study.observe(180 * _SECOND)
    report = study.report()
    assert report["candidate_origins"] == 3
    assert report["completed_origins"] == 2
    assert report["pending_origins"] == 1
    assert report["fully_supported_origins"] == 1
    assert report["exclusion_denominator"] == 3
    example = report["example"]
    baseline = example["baseline"]
    label = example["realized_label"]
    assert example["origin_ns"] == baseline["end_ns"] == label["start_ns"]
    assert baseline["start_ns"] == 60 * _SECOND
    assert baseline["end_ns"] == 120 * _SECOND
    assert label["end_ns"] == 180 * _SECOND
    assert baseline["delivered_trade_count"] == 60
    assert Decimal(baseline["prior_60s_squared_log_returns"]) == 0
    assert Decimal(label["next_60s_squared_log_returns"]) == 0
    assert report["signal_claim"] is False


@pytest.mark.parametrize("first_channel", ["book", "trades"])
def test_irrelevant_prefix_does_not_anchor_admitted_windows(first_channel):
    study = DepthStudy()
    # Reference/control/history-only deliveries reach the core without admitted
    # data. The selected book and nonhistory trade then arrive at a tied frontier.
    for second in (0, 59, 120, 299):
        study.observe(second * _SECOND)
    if first_channel == "book":
        study.observe(300 * _SECOND, book=_book())
        study.observe(300 * _SECOND, trades=1)
    else:
        study.observe(300 * _SECOND, trades=1)
        study.observe(300 * _SECOND, book=_book())
    _feed(study, 301, 480)
    study.observe(480 * _SECOND)
    report = study.report()
    assert report["deliveries"] == 186
    assert report["uninterrupted_runs"] == 1
    assert report["candidate_origins"] == 3
    assert report["completed_origins"] == 2
    assert report["fully_supported_origins"] == 1
    assert report["independent_exclusions"]["baseline_missing_book"] == 1
    example = report["example"]
    assert example["origin_ns"] == 420 * _SECOND
    assert example["baseline"]["start_ns"] == 360 * _SECOND
    assert example["baseline"]["delivered_trade_count"] == 60
    assert example["realized_label"]["end_ns"] == 480 * _SECOND


def test_empty_only_deliveries_track_frontier_without_starting_candidates():
    study = DepthStudy()
    study.observe(0)
    study.observe(10**18 * _MINUTE)
    with pytest.raises(ValueError, match="clock_change"):
        study.observe(_SECOND)
    report = study.report()
    assert report["deliveries"] == 2
    assert report["uninterrupted_runs"] == 0
    assert report["candidate_origins"] == report["exclusion_denominator"] == 0
    assert report["paired_coverage"] is None
    assert report["pending_baseline"] is None
    assert all(count == 0 for count in report["independent_exclusions"].values())

    study.observe(0, boundary="clock_change")
    study.observe(2 * _MINUTE)
    with pytest.raises(ValueError, match="clock_change"):
        study.observe(_MINUTE)
    report = study.report()
    assert report["deliveries"] == 4
    assert report["boundaries"] == 1
    assert report["uninterrupted_runs"] == report["candidate_origins"] == 0
    assert report["pending_origins"] == report["interrupted_origins"] == 0


def test_equal_frontiers_do_not_enter_cutoff_and_use_final_tied_book():
    study = DepthStudy()
    _feed(study, 0, 120)
    study.observe(120 * _SECOND, book=_book("101"), trades=100)
    baseline = study.report()["pending_baseline"]
    study.observe(120 * _SECOND, book=_book("102"), trades=200)
    assert study.report()["pending_baseline"] == baseline
    assert baseline["delivered_trade_count"] == 60
    assert Decimal(baseline["prior_60s_squared_log_returns"]) == 0
    _feed(study, 121, 180, book=_book("102"))
    study.observe(180 * _SECOND)
    example = study.report()["example"]
    assert example["baseline"] == baseline
    # The intermediate tied 101 quote never becomes a sampled price.
    actual = Decimal(example["realized_label"]["next_60s_squared_log_returns"])
    assert actual == squared_log_return(Decimal(100), Decimal(102))


def test_feature_prefix_is_independent_of_disjoint_label_suffix():
    quiet = DepthStudy()
    changed = DepthStudy()
    for study in (quiet, changed):
        _feed(study, 0, 120)
    _feed(quiet, 120, 180)
    _feed(changed, 120, 180, book=_book("101"), trades=7)
    for study in (quiet, changed):
        study.observe(180 * _SECOND)
    left = quiet.report()["example"]
    right = changed.report()["example"]
    assert left["baseline"] == right["baseline"]
    assert left["realized_label"] != right["realized_label"]
    assert Decimal(right["realized_label"]["next_60s_squared_log_returns"]) > 0


def test_missing_tape_and_shallow_depth_are_independent_exclusions():
    study = DepthStudy()
    _feed(study, 0, 181, book=_book(shallow=True), trades=0)
    report = study.report()
    reasons = report["independent_exclusions"]
    assert report["candidate_origins"] == report["exclusion_denominator"] == 3
    assert report["fully_supported_origins"] == 0
    assert reasons["baseline_missing_book"] == 1
    assert reasons["baseline_missing_tape"] == 3
    assert reasons["baseline_missing_band"] == 3
    assert reasons["label_missing_tape"] == 2
    assert reasons["incomplete_label"] == 1
    assert reasons["baseline_stale_book"] == reasons["label_stale_book"] == 0


def test_tape_at_cutoff_is_not_retroactively_observed_and_zero_count_is_valid():
    study = DepthStudy()
    _feed(study, 0, 60, trades=0)
    study.observe(60 * _SECOND, book=_book(), trades=1)
    assert study.report()["independent_exclusions"]["baseline_missing_tape"] == 1
    _feed(study, 61, 181, trades=0)
    report = study.report()
    assert report["fully_supported_origins"] == 1
    assert report["example"]["baseline"]["delivered_trade_count"] == 1
    assert report["pending_baseline"]["delivered_trade_count"] == 0
    assert report["independent_exclusions"]["baseline_missing_tape"] == 1


@pytest.mark.parametrize("last_book_ns,stale", [(116 * _SECOND, 0), (115 * _SECOND, 1)])
def test_exact_five_second_age_is_excluded_without_heartbeat_refresh(
    last_book_ns, stale
):
    study = DepthStudy()
    _feed(study, 0, 116)
    if last_book_ns > 115 * _SECOND:
        study.observe(last_book_ns, book=_book())
    study.observe(119 * _SECOND, trades=1)
    study.observe(120 * _SECOND)
    report = study.report()
    assert report["independent_exclusions"]["baseline_stale_book"] == stale
    variance = report["pending_baseline"]["prior_60s_squared_log_returns"]
    assert (variance is None) == bool(stale)


def test_gap_discards_pending_outcome_and_requires_both_channels_again():
    study = DepthStudy()
    _feed(study, 0, 130)
    study.observe(130 * _SECOND, boundary="gap", book=_book())
    _feed(study, 131, 311, trades=0)
    report = study.report()
    assert report["fully_supported_origins"] == 0
    assert report["interrupted_origins"] == 1
    assert report["uninterrupted_runs"] == 2
    reasons = report["independent_exclusions"]
    assert reasons["interrupted"] == 1
    assert reasons["incomplete_label"] == 2
    assert reasons["baseline_missing_book"] == 2
    assert reasons["baseline_missing_tape"] == 3
    assert reasons["label_missing_tape"] == 2
    assert report["candidate_origins"] == (
        report["completed_origins"]
        + report["interrupted_origins"]
        + report["pending_origins"]
    )


def test_boundary_at_exact_label_end_preserves_preceding_closed_window():
    study = DepthStudy()
    _feed(study, 0, 180)
    study.observe(180 * _SECOND, boundary="gap")
    report = study.report()
    assert report["fully_supported_origins"] == 1
    assert report["interrupted_origins"] == 1
    assert report["pending_origins"] == 0
    assert report["example"]["realized_label"]["end_ns"] == 180 * _SECOND
    assert report["uninterrupted_runs"] == 1

    # Loss closes the preceding window, but post-loss control/reference traffic
    # must not anchor another run while the selected channels are unavailable.
    study.observe(240 * _SECOND)
    study.observe(600 * _SECOND)
    delayed = study.report()
    assert delayed["candidate_origins"] == 3
    assert delayed["uninterrupted_runs"] == 1
    assert delayed["pending_baseline"] is None
    assert delayed["independent_exclusions"] == report["independent_exclusions"]

    _feed(study, 620, 800)
    study.observe(800 * _SECOND)
    resumed = study.report()
    assert resumed["uninterrupted_runs"] == 2
    assert resumed["candidate_origins"] == 6
    assert resumed["completed_origins"] == 4
    assert resumed["interrupted_origins"] == 1
    assert resumed["pending_origins"] == 1
    assert resumed["fully_supported_origins"] == 2
    assert resumed["independent_exclusions"]["baseline_missing_book"] == 2
    assert resumed["pending_baseline"]["start_ns"] == 740 * _SECOND
    assert resumed["pending_baseline"]["end_ns"] == 800 * _SECOND


def test_only_clock_change_allows_regression_and_does_not_join_domains():
    study = DepthStudy()
    _feed(study, 0, 121)
    with pytest.raises(ValueError, match="clock_change"):
        study.observe(0, boundary="gap")
    study.observe(0, boundary="clock_change", book=_book(), trades=1)
    _feed(study, 1, 181)
    report = study.report()
    assert report["uninterrupted_runs"] == 2
    assert report["candidate_origins"] == 5
    assert report["interrupted_origins"] == 1
    assert report["fully_supported_origins"] == 1
    assert report["independent_exclusions"]["baseline_missing_book"] == 2


def test_sparse_jump_counts_all_candidates_without_expanding_time_or_state():
    study = DepthStudy()
    study.observe(0, book=_book(), trades=1)
    minutes = 10**18
    study.observe(minutes * _MINUTE)
    report = study.report()
    assert report["candidate_origins"] == minutes
    assert report["completed_origins"] == minutes - 1
    assert report["fully_supported_origins"] == 0
    reasons = report["independent_exclusions"]
    assert reasons["baseline_missing_book"] == 1
    assert reasons["baseline_stale_book"] == minutes
    assert reasons["label_stale_book"] == minutes - 1
    assert reasons["baseline_missing_tape"] == 0
    assert report["pending_baseline"]["start_ns"] == (minutes - 1) * _MINUTE
    assert report["pending_baseline"]["end_ns"] == minutes * _MINUTE


@pytest.mark.parametrize("with_book", [True, False])
def test_sparse_and_incremental_empty_deliveries_have_identical_denominators(
    with_book,
):
    sparse = DepthStudy()
    dense = DepthStudy()
    for study in (sparse, dense):
        study.observe(0, book=_book() if with_book else None, trades=1)
    sparse.observe(600 * _SECOND)
    for second in range(1, 601):
        dense.observe(second * _SECOND)
    sparse_report, dense_report = sparse.report(), dense.report()
    sparse_report.pop("deliveries")
    dense_report.pop("deliveries")
    assert sparse_report == dense_report


def test_report_is_json_safe_detached_and_does_not_close_future_time():
    study = DepthStudy()
    _feed(study, 0, 181)
    report = study.report()
    encoded = json.dumps(report, allow_nan=False, sort_keys=True)
    report["independent_exclusions"]["incomplete_label"] = 999
    report["example"]["baseline"]["delivered_trade_count"] = 999
    assert json.dumps(study.report(), allow_nan=False, sort_keys=True) == encoded


def test_decimal_math_does_not_depend_on_callers_context():
    before, after = Decimal("100"), Decimal("100.00000000000001")
    expected = squared_log_return(before, after)
    with localcontext() as context:
        context.prec = 6
        assert squared_log_return(before, after) == expected
        assert band_depth(_book()) == (Decimal(5), Decimal(5))
    with localcontext(DECIMAL_CONTEXT):
        assert expected == ((after / before).ln()) ** 2
