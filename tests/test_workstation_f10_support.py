"""Authored arithmetic and synthetic schedules, never historical predictions."""

from dataclasses import replace
from decimal import Decimal, localcontext
from fractions import Fraction
import json

import pytest

from src.workstation.f10.replay import replay
from src.workstation.f10.schema import (
    DELAY,
    END,
    LANES,
    MS,
    SECOND,
    STEP,
    Bin,
    Decision,
    Delivery,
    Health,
    Path,
    Plan,
    Point,
    ProducerEnd,
    Row,
    Review,
    Run,
    Touch,
    witnessed,
)
from src.workstation.f10.support import campaign, summarize
from tools.flow_fixtures import fixture


def _fraction(value):
    if value is None:
        return None
    return Fraction(value["numerator"], value["denominator"])


def _row(j=12, *, x=1, g=None, lag_x=0, y=Fraction(1)):
    """Complete analytical row; the differing history can change x at fixed M1."""
    cut = j * STEP
    path = Path(1, 0, cut + 5 * SECOND, None)
    touch = Touch(cut - 400 * MS, 640000, 640020, None)
    point = Point(cut, "a" * 64, j, touch, path, path, 0)
    sign = x if g is None else g
    buy = 300 if sign == 1 else 0 if sign == -1 else 150
    current = Bin(buy, 300 - buy, 3, None)
    history = Bin(100 if x else 300, 0, 1 if x else 3, None)
    decision = Decision(
        j=j,
        point=point,
        wake=cut + 20 * MS,
        lo=cut + 50 * MS,
        hi=cut + 50 * MS,
        bins=(history,) * 4 + (current,),
        input_status="eligible",
        compute_status="on_time",
        trigger_status={-1: "sell", 0: "nontrigger", 1: "buy"}[x],
        shadow_status="not_applicable",
        reasons=(),
        ready=LANES,
        x=x,
        lag_x=lag_x,
        lag_touch=replace(touch, received=cut - STEP - 400 * MS),
        inputs=LANES,
    )
    entry = replace(point, cut=cut + DELAY)
    exit_path = replace(path, until=cut + STEP + 5 * SECOND)
    exit_point = replace(point, cut=cut + DELAY + STEP, book=exit_path, tape=exit_path)
    return Row(
        j=j,
        decision=decision,
        entry=entry,
        exit=exit_point,
        outcome_status="observed_zero" if y == 0 else "observed_nonzero",
        audit_status="supported",
        reasons=(),
        q=True,
        joint=True,
        y=y,
        scored=LANES,
        stale_ns=0,
        f_input_audit="supported",
        quiet_audit="not_applicable",
    )


def _run(rows, *, slot=0):
    return Run(Plan(slot=slot), tuple(rows), (), "a" * 64, len(rows))


@pytest.fixture(scope="module")
def healthy_campaign():
    return tuple(replay(*fixture("cold", slot)) for slot in range(5))


@pytest.mark.parametrize(
    ("name", "counts"),
    [
        ("cold", (358, 354, 353, 20, 20, 0, 0)),
        ("lag-trap", (329, 325, 324, 20, 20, 0, 0)),
        ("late", (None, 324, 324, 20, 20, 30, 0)),
    ],
)
def test_hand_counted_schedules(name, counts):
    report = summarize(replay(*fixture(name)))
    assert report["scheduled"] == 360
    assert report["issues"] == []
    for key, expected in zip(("Q", "F", "J", "T", "O", "L", "U"), counts):
        if expected is not None:
            assert report[key] == expected
    assert sum(report["disposition"].values()) == 360
    assert report["by_side"]["buy"]["T"] == 10
    assert report["by_side"]["sell"]["T"] == 10
    if name == "cold":
        assert report["support"]["H"]["scored"]["rows"] == 353
        assert report["support"]["K"]["scored"]["rows"] == 347
    if name == "lag-trap":
        matched = report["support"]["H"]["scored"]
        assert matched["rows"] == 295
        assert matched["buy"] == matched["sell"] == 0
        assert _fraction(matched["variance_x"]) == 0
        assert matched["varies"] is False
    if name == "late":
        assert _fraction(report["on_time_selection"]) == Fraction(2, 5)
        assert report["deadline"]["misses"] == 30
        assert report["deadline"]["eligible_denominator"] == 354


def test_combined_ninety_percent_screens_retain_eighty_one_percent():
    runs = [replay(*fixture("combined", slot)) for slot in range(5)]
    report = campaign(runs)
    rows = [row for run in runs for row in run.rows]
    actual = [
        row
        for row in rows
        if row.decision is not None
        and "F" in row.decision.ready
        and row.decision.x in (-1, 1)
    ]
    observed = [row for row in actual if row.joint and row.q and row.y is not None]
    missed = [
        row
        for row in rows
        if row.decision is not None
        and "F" not in row.decision.ready
        and row.decision.input_status == "eligible"
        and row.decision.shadow_status in ("buy", "sell")
    ]
    assert (len(actual), len(missed), len(observed)) == (180, 20, 162)
    assert Fraction(len(observed), len(actual) + len(missed)) == Fraction(81, 100)
    assert report["scheduled"] == 1800
    assert (report["T"], report["L"], report["O"]) == (180, 20, 162)
    assert report["numerical_screens_pass"] is True
    for cell in (report, *report["by_side"].values()):
        assert _fraction(cell["target_coverage"]) == Fraction(9, 10)
        assert _fraction(cell["on_time_selection"]) == Fraction(9, 10)
        assert _fraction(cell["combined_retention"]) == Fraction(81, 100)
    assert report["authorized"] is False
    assert report["pilot_policy"]["funding_authorized"] is False
    assert report["pilot_policy"]["stop_for_review"] is True


@pytest.mark.parametrize("name", ["lag-trap", "recency-trap"])
def test_headline_pass_does_not_grant_forecast_support(name):
    report = campaign([replay(*fixture(name, slot)) for slot in range(5)])
    assert report["numerical_screens_pass"] is True
    assert report["comparison_supported"] is False
    control = "H" if name == "lag-trap" else "K"
    assert report["comparison_support"][control] is False
    assert all(
        session["comparison_support"][control] is False
        for session in report["sessions"]
    )
    assert (
        report["comparisons"]["M0_vs_M1"]["scored"]["paired_rows"]
        == report["support"]["M01"]["scored"]["rows"]
    )
    assert report["comparisons"]["H_vs_K"]["scored"][control + "_triggers"] == 0
    assert report["support"][control]["scored"]["triggers_retained"] == 0
    if name == "recency-trap":
        assert report["support"]["H"]["scored"]["triggers_retained"] == 100
        assert report["comparison_support"]["H"] is True
        assert all(
            session["comparison_support"]["H"] is True for session in report["sessions"]
        )
    else:
        for summary in (report, *report["sessions"]):
            paired = summary["support"]["M01"]["scored"]
            increment = summary["comparisons"]["M0_vs_M1"]["scored"][
                "predictor_increment"
            ]
            assert increment["rows"] == paired["rows"] > 0
            assert increment["unknown"] == 0
            assert increment["rank_increment"] == 0
            assert increment["g_conditional"]["rank_increment"] == 0
            for predictor in paired["trade_predictors"].values():
                assert predictor["known"] == paired["rows"]
                assert predictor["unknown"] == 0
                assert predictor["varies"] is False
                assert predictor["variance"] == 0


def test_empty_and_missing_slots_never_pass_or_invent_zero_contrasts():
    report = campaign([])
    assert report["scheduled"] == 1800
    assert report["inputs"]["unknown"] == 1800
    assert report["numerical_screens_pass"] is False
    assert report["comparison_supported"] is False
    assert report["contrast"]["pooled_mean_signed_bp"] is None
    assert report["equal_session_mean_signed_bp"] is None
    assert report["target_coverage"] is None
    assert report["on_time_selection"] is None
    assert report["combined_retention"] is None
    assert len(report["sessions"]) == 5
    assert all(session["scheduled"] == 360 for session in report["sessions"])
    for support in report["support"].values():
        assert support["scored"]["variance_x"] is None
        assert support["scored"]["trigger_share"] is None
        assert support["scored"]["conditional"]["varies_beyond_M1"] is None
        assert support["scored"]["conditional"]["rank_increment"] is None
        assert support["scored"]["predictor_increment"]["rank_increment"] is None
        assert support["scored"]["outcome_variation"]["flat"] is None
        for predictor in support["scored"]["trade_predictors"].values():
            assert predictor["known"] == 0
            assert predictor["variance"] is predictor["varies"] is None


def test_duplicate_slot_is_not_a_replacement_or_double_count():
    run = _run([_row()])
    report = campaign([run, run])
    assert report["T"] == 1
    assert "duplicate_slot" in report["issues"]
    assert "partial_schedule" in report["issues"]
    assert "missing_slot" in report["issues"]
    assert report["numerical_screens_pass"] is False
    assert report["equal_session_mean_signed_bp"] is None


def test_partial_slot_and_duplicate_origins_fail_closed():
    row = _row()
    report = summarize(_run([row, row]))
    assert report["scheduled"] == 360
    assert report["T"] == 1
    assert report["inputs"]["unknown"] == 359
    assert "invalid_schedule" in report["issues"]
    assert "partial_schedule" in report["issues"]


@pytest.mark.parametrize("name", ["unstarted", "failed-start", "interrupted"])
def test_failed_slot_cannot_be_hidden_by_pooled_counts(name, healthy_campaign):
    runs = (*healthy_campaign[:4], replay(*fixture(name, 4)))
    report = campaign(runs)
    assert report["scheduled"] == 1800
    assert report["issues"]
    assert report["numerical_screens_pass"] is False
    assert report["comparison_supported"] is False


def test_cold_campaign_warmup_and_tail_are_not_path_interruptions(healthy_campaign):
    report = campaign(healthy_campaign)
    assert report["issues"] == []
    assert (report["Q"], report["F"], report["J"]) == (1790, 1770, 1765)
    assert (report["T"], report["O"], report["L"], report["U"]) == (100, 100, 0, 0)
    assert report["by_side"]["buy"]["T"] == report["by_side"]["sell"]["T"] == 50
    assert report["support"]["H"]["scored"]["rows"] == 1765
    assert report["support"]["K"]["scored"]["rows"] == 1735
    for summary, multiplier in (
        (report, 5),
        *((session, 1) for session in report["sessions"]),
    ):
        losses = summary["losses_overlap"]
        assert losses["startup_history"] == 6 * multiplier
        assert losses["right_censored"] == multiplier
        assert losses["book_touch"] == multiplier
        assert losses["book_path_unknown"] == losses["tape_unknown"] == multiplier
        assert losses["input_unknown"] == multiplier
        for key in (
            "book_path",
            "tape_missingness",
            "book_audit_loss",
            "tape_audit_loss",
            "reset_history",
            "quote_witness_missing",
            "integrity_unknown",
        ):
            assert losses[key] == 0
        assert summary["control_overlap"]["F_later_impaired"] == 0
        assert summary["support"]["H"]["scored"]["varies"] is True
        assert summary["support"]["K"]["scored"]["varies"] is True
        quote_outcomes = summary["outcome_variation"]["Q"]
        assert quote_outcomes["known"] == quote_outcomes["zero"] == summary["Q"]
        assert quote_outcomes["unknown"] == summary["scheduled"] - summary["Q"]
        assert quote_outcomes["flat"] is True
        assert quote_outcomes["varies"] is False
        assert _fraction(quote_outcomes["min_bp"]) == 0
        assert _fraction(quote_outcomes["max_bp"]) == 0
        for name in ("M01", "H", "K"):
            scored = summary["support"][name]["scored"]
            assert scored["outcome_variation"]["known"] == scored["rows"]
            assert scored["outcome_variation"]["zero"] == scored["rows"]
            assert scored["outcome_variation"]["flat"] is True


@pytest.mark.parametrize(
    ("start", "invalid_cut"),
    [(131, None), (122, "D"), (130, "A"), (133, "exit")],
)
def test_one_sided_eight_seconds_separates_receipt_age_from_endpoint_validity(
    start, invalid_cut
):
    plan, events = fixture("cold")

    def source():
        for event in events:
            if isinstance(event, ProducerEnd):
                continue
            if (
                isinstance(event, Delivery)
                and event.channel == "book"
                and start * SECOND <= event.received < (start + 8) * SECOND
            ):
                payload = json.loads(event.raw)
                payload["data"]["bbo"][1] = None
                event = replace(
                    event,
                    raw=json.dumps(payload, separators=(",", ":")).encode("ascii"),
                )
            yield event

    run = replay(plan, witnessed(plan, source()))
    assert run.issues == ()
    row = run.rows[13]
    cuts = {"D": row.decision.point, "A": row.entry, "exit": row.exit}
    for name, point in cuts.items():
        assert (point.touch.reason is None) is (name != invalid_cut)
    # Fresh receipts continue throughout all eight seconds, even without asks.
    assert row.stale_ns == 0
    valid_endpoints = invalid_cut is None
    assert row.q is row.joint is valid_endpoints
    assert (row.y is not None) is valid_endpoints
    report = summarize(_run([row]))
    assert report["F"] == int(invalid_cut != "D")
    assert report["Q"] == report["J"] == int(valid_endpoints)
    assert report["always_fresh_sensitivity"]["J"] == int(valid_endpoints)
    assert report["always_fresh_sensitivity"]["rows_with_intervening_staleness"] == 0


@pytest.mark.parametrize("channel", ["book", "tape"])
@pytest.mark.parametrize(
    ("reason", "interrupted", "unknown"),
    [
        ("fault", 1, 0),
        ("lease_expired", 1, 0),
        ("ambiguous_health", 0, 1),
        ("not_open", 0, 1),
    ],
)
def test_path_interruptions_are_distinct_from_unknown_evidence(
    channel, reason, interrupted, unknown
):
    row = _row()
    decision = row.decision
    point = replace(
        decision.point,
        **{channel: Path(0 if reason == "not_open" else 1, None, None, reason)},
    )
    row = replace(
        row,
        decision=replace(
            decision, point=point, input_status="unknown", ready=(), inputs=(), x=None
        ),
        q=channel == "tape",
        joint=False,
        y=row.y if channel == "tape" else None,
        scored=(),
        audit_status="impaired",
        reasons=("book:endpoints_unavailable",) if channel == "book" else (),
    )
    losses = summarize(_run([row]))["losses_overlap"]
    path_key = "book_path" if channel == "book" else "tape_missingness"
    unknown_key = "book_path_unknown" if channel == "book" else "tape_unknown"
    assert losses[path_key] == interrupted
    assert losses[unknown_key] == unknown
    assert losses["book_touch"] == 0
    assert losses["startup_history"] == 0
    assert losses["book_audit_loss"] == losses["tape_audit_loss"] == 0


@pytest.mark.parametrize(
    ("reason", "startup", "reset", "unknown", "quiet"),
    [
        ("tape_startup", 1, 0, 0, 0),
        ("tape_reset", 0, 1, 0, 0),
        ("unknown_side", 0, 0, 1, 0),
        ("ambiguous_application", 0, 0, 1, 0),
        ("unwitnessed_quiet", 0, 0, 1, 0),
        ("unwitnessed_tape", 0, 0, 1, 0),
        ("quiet_tape", 0, 0, 0, 1),
    ],
)
def test_tape_bin_loss_categories_do_not_conflate_warmup_quiet_and_unknown(
    reason, startup, reset, unknown, quiet
):
    row = _row()
    decision = replace(
        row.decision,
        bins=(
            Bin(100, 0, 1, reason)
            if reason == "unwitnessed_tape"
            else Bin(0, 0, 0, reason),
        )
        + row.decision.bins[1:],
        input_status="unknown" if unknown else "ineligible",
        ready=("M0",),
        inputs=("M0",),
        x=None,
        trigger_status="unclassified",
    )
    row = replace(
        row,
        decision=decision,
        joint=False,
        scored=("M0",),
        f_input_audit="not_applicable",
        quiet_audit="confirmed" if quiet else "not_applicable",
    )
    losses = summarize(_run([row]))["losses_overlap"]
    assert losses["startup_history"] == startup
    assert losses["reset_history"] == losses["tape_missingness"] == reset
    assert losses["tape_unknown"] == unknown
    assert losses["witnessed_quiet_as_known"] == losses["witnessed_quiet"] == quiet
    assert losses["witnessed_quiet_impaired"] == 0
    assert losses["witnessed_quiet_unresolved"] == 0
    assert losses["book_path"] == losses["tape_audit_loss"] == 0


@pytest.mark.parametrize("channel", ["book", "tape"])
def test_completion_interlock_loss_does_not_disappear_from_healthy_frozen_cut(channel):
    row = _row()
    decision = replace(
        row.decision,
        compute_status="not_completed",
        ready=(),
        x=None,
        trigger_status="unclassified",
        shadow_status="buy",
        reasons=(f"work:F:{channel}_interlock",),
    )
    row = replace(row, decision=decision, joint=False, scored=())
    report = summarize(_run([row]))
    assert (report["F"], report["T"], report["L"]) == (0, 0, 1)
    losses = report["losses_overlap"]
    assert losses["book_path"] == (channel == "book")
    assert losses["tape_missingness"] == (channel == "tape")
    assert losses["compute"] == 1
    assert losses["input_unknown"] == losses["startup_history"] == 0


@pytest.mark.parametrize("generation", [1, 2])
def test_recovered_book_path_still_exposes_intervening_break(generation):
    row = _row()
    recovered = replace(
        row.exit.book, generation=generation, since=row.entry.cut + SECOND
    )
    row = replace(
        row,
        exit=replace(row.exit, book=recovered),
        q=False,
        joint=False,
        y=None,
        scored=(),
        audit_status="impaired",
        outcome_status="invalidated",
        reasons=("book:audit_impaired", "score:F:book_path"),
    )
    losses = summarize(_run([row]))["losses_overlap"]
    assert losses["book_path"] == losses["book_audit_loss"] == 1
    assert losses["book_path_unknown"] == losses["book_touch"] == 0


def test_quote_touch_failure_does_not_imply_broken_book_path():
    row = _row()
    row = replace(
        row,
        entry=replace(row.entry, touch=replace(row.entry.touch, reason="stale_book")),
        q=False,
        joint=False,
        y=None,
        scored=(),
        audit_status="impaired",
        outcome_status="missing",
        reasons=("book:endpoints_unavailable", "score:F:book_endpoints"),
    )
    report = summarize(_run([row]))
    assert (report["Q"], report["F"], report["J"]) == (0, 1, 0)
    losses = report["losses_overlap"]
    assert losses["book_touch"] == 1
    assert losses["book_path"] == losses["book_audit_loss"] == 0
    assert losses["book_path_unknown"] == losses["quote_witness_missing"] == 0


def test_tail_audit_failure_is_censoring_but_witnessed_break_is_still_reported():
    row = replace(
        _row(359),
        exit=None,
        q=False,
        joint=False,
        y=None,
        scored=(),
        outcome_status="right_censored",
        audit_status="impaired",
        reasons=(
            "right_censored",
            "book:endpoints_unavailable",
            "score:F:book_endpoints",
            "score:F:book_path",
            "score:F:tape_history",
            "score:K:book_lag_window",
            "score:K:tape_lag_window",
        ),
    )
    losses = summarize(_run([row]))["losses_overlap"]
    assert losses["right_censored"] == 1
    assert losses["quote_witness_missing"] == 0
    assert losses["book_path"] == losses["tape_missingness"] == 0
    assert losses["book_audit_loss"] == losses["tape_audit_loss"] == 0
    broken = replace(row, entry=replace(row.entry, book=Path(1, None, None, "fault")))
    losses = summarize(_run([broken]))["losses_overlap"]
    assert losses["right_censored"] == losses["book_path"] == 1
    assert losses["book_audit_loss"] == 0


def test_missing_in_hour_quote_witness_is_not_right_censoring_or_a_path_break():
    row = replace(
        _row(),
        exit=None,
        q=False,
        joint=False,
        y=None,
        scored=(),
        outcome_status="missing",
        audit_status="impaired",
        reasons=("missing_exit", "book:endpoints_unavailable"),
    )
    losses = summarize(_run([row]))["losses_overlap"]
    assert losses["quote_witness_missing"] == 1
    assert losses["right_censored"] == losses["book_path"] == 0
    assert losses["book_audit_loss"] == 0


def test_quote_only_and_one_bin_support_do_not_require_five_bins():
    quote = _row(12)
    quote_decision = replace(
        quote.decision,
        input_status="ineligible",
        trigger_status="unclassified",
        bins=(Bin(0, 0, 0, "quiet_tape"),),
        ready=("M0",),
        x=None,
        reasons=("quiet", "history"),
        inputs=("M0",),
    )
    quote = replace(
        quote,
        decision=quote_decision,
        joint=False,
        scored=("M0",),
        f_input_audit="not_applicable",
        quiet_audit="confirmed",
    )
    one_bin = _row(13)
    one_bin = replace(
        one_bin,
        joint=False,
        scored=("M0", "M1"),
        decision=replace(
            one_bin.decision,
            input_status="ineligible",
            trigger_status="unclassified",
            bins=(Bin(100, 0, 1, None),),
            ready=("M0", "M1"),
            x=None,
            inputs=("M0", "M1"),
        ),
    )
    report = summarize(_run([quote, one_bin]))
    assert report["Q"] == 2
    assert report["F"] == report["J"] == 0
    assert report["support"]["M0"]["scored"]["rows"] == 2
    assert report["support"]["M1"]["scored"]["rows"] == 1
    assert report["support"]["M01"]["scored"]["rows"] == 1
    assert report["support"]["H"]["scored"]["rows"] == 0
    assert report["support"]["M0"]["scored"]["unknown"] == 2
    assert report["support"]["M0"]["scored"]["nontrigger"] == 0
    assert report["quote_only_forgone"]["scored"]["rows"] == 1
    reasons = report["quote_only_forgone"]["scored"]["reasons_overlap"]
    assert reasons["quiet"] == reasons["history"] == 1
    paired = report["support"]["M01"]["scored"]
    assert paired["unknown"] == 1
    assert paired["predictor_increment"]["rows"] == 1
    assert paired["predictor_increment"]["unknown"] == 0
    assert paired["predictor_increment"]["rank_increment"] == 0
    assert paired["trade_predictors"]["g"]["positive"] == 1
    for predictor in report["support"]["M0"]["scored"]["trade_predictors"].values():
        assert predictor["known"] == predictor["unknown"] == 1
        assert predictor["varies"] is False


def test_deadline_unknown_is_not_nontrigger_and_has_explicit_bounds():
    on_time = _row(12)
    late = _row(13)
    late = replace(
        late,
        joint=False,
        scored=(),
        decision=replace(
            late.decision,
            compute_status="late",
            trigger_status="unclassified",
            shadow_status="sell",
            ready=(),
            x=None,
        ),
    )
    unknown = replace(
        late,
        j=14,
        decision=replace(late.decision, j=14, shadow_status="unresolved"),
    )
    ineligible = replace(
        late,
        j=15,
        decision=replace(late.decision, j=15, input_status="unknown", inputs=()),
    )
    report = summarize(_run([on_time, late, unknown, ineligible]))
    assert (report["T"], report["O"], report["L"], report["U"]) == (1, 1, 1, 1)
    assert report["deadline"]["misses"] == 2
    assert report["deadline"]["eligible_denominator"] == 3
    assert _fraction(report["deadline"]["miss_rate_scheduled"]) == Fraction(1, 180)
    assert _fraction(report["deadline"]["miss_rate_eligible"]) == Fraction(2, 3)
    assert _fraction(report["combined_retention_bounds"]["lower"]) == Fraction(1, 3)
    assert _fraction(report["combined_retention_bounds"]["upper"]) == Fraction(1, 2)
    assert report["support"]["H"]["inputs"]["rows"] == 3
    assert report["support"]["H"]["ready"]["rows"] == 1


def test_retroactive_score_loss_preserves_ready_and_trigger_direction():
    row = _row(x=-1)
    row = replace(
        row,
        q=False,
        joint=False,
        y=None,
        scored=(),
        audit_status="impaired",
        outcome_status="invalidated",
        reasons=("book_gap",),
    )
    report = summarize(_run([row]))
    assert (report["F"], report["T"], report["J"], report["O"]) == (1, 1, 0, 0)
    assert report["support"]["H"]["ready"]["sell"] == 1
    assert report["support"]["H"]["scored"]["sell"] == 0
    assert report["by_side"]["sell"]["T"] == 1
    assert report["by_side"]["buy"]["target_coverage"] is None


@pytest.mark.parametrize(
    ("f_audit", "outcome", "scored", "audit", "on_time", "expected"),
    [
        ("impaired", "invalidated", ("M0",), "impaired", True, 1),
        ("supported", "missing", (), "impaired", True, 0),
        ("supported", "right_censored", (), "impaired", True, 0),
        ("supported", "observed_nonzero", ("F",), "impaired", True, 0),
        ("integrity_unresolved", "missing", (), "integrity_unresolved", True, 0),
        ("not_applicable", "observed_nonzero", ("M0",), "supported", False, 0),
    ],
)
def test_f_input_impairment_is_not_outcome_loss_or_deadline_loss(
    f_audit, outcome, scored, audit, on_time, expected
):
    row = _row()
    if not on_time:
        row = replace(
            row,
            decision=replace(
                row.decision,
                ready=("M0",),
                compute_status="late",
                x=None,
                trigger_status="unclassified",
                shadow_status="buy",
            ),
        )
    observed = outcome == "observed_nonzero"
    row = replace(
        row,
        f_input_audit=f_audit,
        audit_status=audit,
        outcome_status=outcome,
        scored=scored,
        q=observed,
        y=row.y if observed else None,
        joint=observed and "F" in scored,
        exit=None if outcome == "right_censored" else row.exit,
    )
    report = summarize(_run([row]))
    assert report["F"] == int(on_time)
    assert report["control_overlap"]["F_later_impaired"] == expected
    assert report["control_overlap"]["F_without_J"] == int(on_time and not row.joint)


@pytest.mark.parametrize(
    ("audit", "confirmed", "impaired", "unresolved"),
    [
        ("confirmed", 1, 0, 0),
        ("impaired", 0, 1, 0),
        ("integrity_unresolved", 0, 0, 1),
    ],
)
def test_quiet_audit_separates_confirmed_silence_without_inventing_readiness(
    audit, confirmed, impaired, unresolved
):
    row = _row()
    row = replace(
        row,
        decision=replace(
            row.decision,
            bins=(Bin(0, 0, 0, "quiet_tape"),) + row.decision.bins[1:],
            input_status="ineligible",
            ready=("M0",),
            inputs=("M0",),
            x=None,
            trigger_status="unclassified",
        ),
        joint=False,
        scored=("M0",) if not unresolved else (),
        q=not unresolved,
        y=row.y if not unresolved else None,
        f_input_audit="not_applicable",
        quiet_audit=audit,
        audit_status="supported" if confirmed else audit,
    )
    report = summarize(_run([row]))
    losses = report["losses_overlap"]
    assert losses["witnessed_quiet_as_known"] == 1
    assert losses["witnessed_quiet"] == confirmed
    assert losses["witnessed_quiet_impaired"] == impaired
    assert losses["witnessed_quiet_unresolved"] == unresolved
    assert report["F"] == report["J"] == 0
    assert report["support"]["H"]["ready"]["rows"] == 0
    assert report["support"]["M0"]["scored"]["rows"] == int(not unresolved)


def test_unknown_slot_status_is_preserved_and_cannot_pass():
    run = Run(Plan(status="unknown"), (), (), "a" * 64, 0)
    report = summarize(run)
    assert report["status"] == "unknown"
    assert "unknown" in report["issues"]
    assert "unstarted" not in report["issues"]
    assert report["inputs"]["unknown"] == report["scheduled"]
    pooled = campaign([run])
    assert pooled["sessions"][0]["status"] == "unknown"
    assert pooled["numerical_screens_pass"] is False
    assert pooled["comparison_supported"] is False


def test_pooled_contrast_is_trigger_weighted_and_zero_is_observed():
    runs = [
        _run([_row(12 + j, x=1, y=Fraction(1)) for j in range(3)], slot=0),
        _run([_row(12, x=-1, y=Fraction(-3))], slot=1),
        _run([_row(12, x=1, y=Fraction(0))], slot=2),
    ]
    report = campaign(runs)
    assert report["O"] == 5
    assert _fraction(report["contrast"]["pooled_mean_signed_bp"]) == Fraction(6, 5)
    assert report["sessions"][2]["contrast"]["rows"] == 1
    assert _fraction(report["sessions"][2]["contrast"]["pooled_mean_signed_bp"]) == 0
    assert report["equal_session_mean_signed_bp"] is None
    assert sum(
        _fraction(cell["pooled_contribution_bp"]) for cell in report["by_side"].values()
    ) == Fraction(6, 5)


def test_equal_session_sensitivity_requires_every_session_and_does_not_reweight_primary():
    runs = [
        _run([_row(12 + j, y=Fraction(4)) for j in range(3)], slot=0),
        *[
            _run([_row(y=Fraction(value))], slot=slot)
            for slot, value in enumerate((3, -1, 0, 2), 1)
        ],
    ]
    report = campaign(runs)
    assert _fraction(report["contrast"]["pooled_mean_signed_bp"]) == Fraction(16, 7)
    assert _fraction(report["equal_session_mean_signed_bp"]) == Fraction(8, 5)


def test_duplicate_signed_flow_is_variable_but_adds_no_predictor_dimension():
    rows = [_row(12 + j, x=x) for j, x in enumerate((-1, 0, 1) * 3)]
    report = summarize(_run(rows))
    cell = report["support"]["H"]["scored"]
    assert _fraction(cell["variance_x"]) == Fraction(2, 3)
    assert cell["varies"] is True
    assert cell["conditional"]["duplicate_g"] is True
    assert cell["conditional"]["redundant_with_M1"] is True
    assert cell["conditional"]["varies_beyond_M1"] is False
    assert cell["conditional"]["rank_increment"] == 0
    paired = report["support"]["M01"]["scored"]
    assert paired["predictor_increment"]["baseline_rank"] == 1
    assert paired["predictor_increment"]["augmented_rank"] == 2
    assert paired["predictor_increment"]["rank_increment"] == 1
    assert paired["predictor_increment"]["g_conditional"]["rank_increment"] == 1
    flow = paired["trade_predictors"]["g"]
    assert flow["positive"] == flow["negative"] == flow["zero"] == 3
    assert flow["unknown"] == 0
    assert flow["variance"] == pytest.approx(2 / 3)
    altered = summarize(_run([replace(row, y=Fraction(999)) for row in rows]))
    assert altered["support"]["H"]["scored"]["conditional"] == cell["conditional"]
    assert (
        altered["support"]["M01"]["scored"]["predictor_increment"]
        == paired["predictor_increment"]
    )
    assert altered["comparison_support"] == report["comparison_support"]


def test_history_can_add_conditional_variation_at_identical_current_features():
    xs = (-1, 0, 1, 0, -1, 0, 1, 0)
    gs = (-1, -1, 1, 1, -1, -1, 1, 1)
    lags = (-1, 0, 0, 1, 1, 0, 0, -1)
    rows = [
        _row(12 + j, x=x, g=g, lag_x=lag)
        for j, (x, g, lag) in enumerate(zip(xs, gs, lags))
    ]
    report = summarize(_run(rows))
    cell = report["support"]["K"]["scored"]
    assert _fraction(cell["variance_x"]) == Fraction(1, 2)
    assert _fraction(cell["lag_x"]["variance_x"]) == Fraction(1, 2)
    assert cell["conditional"]["residual_variance_x"] == pytest.approx(0.25)
    assert cell["conditional"]["varies_beyond_M1"] is True
    assert cell["conditional"]["rank_increment"] == 1
    assert report["support"]["H"]["scored"]["conditional"]["rank_increment"] == 1
    assert cell["conditional"]["current_beyond_M1_and_lag"] is True
    same_lag = summarize(
        _run(
            [
                replace(row, decision=replace(row.decision, lag_x=row.decision.x))
                for row in rows
            ]
        )
    )
    assert (
        same_lag["support"]["K"]["scored"]["conditional"]["current_beyond_M1_and_lag"]
        is False
    )


@pytest.mark.parametrize("channel", ["book", "tape"])
def test_real_review_impairs_only_required_lane_windows(channel):
    plan, events = fixture("cold")
    # At D=240, K needs tape back to 130 and book back to 180, but the
    # primary and quote comparisons only need tape at 190 / book at 230.
    review = Review(
        END + MS,
        END + MS,
        channel,
        185 * SECOND,
        186 * SECOND,
        "synthetic_old_gap",
    )
    source = (event for event in events if not isinstance(event, ProducerEnd))
    run = replay(plan, witnessed(plan, (*source, review)))
    row = run.rows[24]
    assert row.audit_status == "impaired"
    assert row.joint and row.q and row.y is not None
    assert "K" not in row.scored
    assert all(lane in row.scored for lane in ("F", "M0", "M1", "M2"))
    report = summarize(_run([row]))
    assert (report["Q"], report["F"], report["J"]) == (1, 1, 1)
    assert report["control_overlap"]["F_later_impaired"] == 0
    assert report["support"]["H"]["scored"]["rows"] == 1
    assert report["support"]["K"]["scored"]["rows"] == 0
    losses = report["losses_overlap"]
    assert losses["book_audit_loss"] == (channel == "book")
    assert losses["tape_audit_loss"] == (channel == "tape")
    assert losses["book_path"] == losses["tape_missingness"] == 0
    assert losses["startup_history"] == losses["right_censored"] == 0


def test_real_lag_quote_review_preserves_joint_without_forecast_lanes():
    plan, events = fixture("cold")
    source = (event for event in events if not isinstance(event, ProducerEnd))
    review = Review(
        END + MS,
        END + MS,
        "book",
        235 * SECOND,
        236 * SECOND,
        "synthetic_lag_quote_gap",
    )
    run = replay(plan, witnessed(plan, (*source, review)))
    row = run.rows[24]
    assert row.audit_status == "impaired"
    assert row.joint and row.q and row.y is not None
    assert row.scored == ("F",)
    report = summarize(_run([row]))
    assert report["J"] == 1
    assert report["support"]["M0"]["ready"]["rows"] == 1
    assert report["support"]["M0"]["scored"]["rows"] == 0
    assert report["support"]["H"]["scored"]["rows"] == 0
    assert report["losses_overlap"]["book_audit_loss"] == 1
    assert report["losses_overlap"]["book_path"] == 0
    assert report["losses_overlap"]["tape_audit_loss"] == 0


@pytest.mark.parametrize("start, impaired", [(235, 1), (245, 0)])
def test_real_tape_review_preserves_quote_only_scoring_and_forgone_rows(
    start, impaired
):
    plan, events = fixture("cold")
    source = (event for event in events if not isinstance(event, ProducerEnd))
    review = Review(
        END + MS,
        END + MS,
        "tape",
        start * SECOND,
        (start + 1) * SECOND,
        "synthetic_tape_gap",
    )
    run = replay(plan, witnessed(plan, (*source, review)))
    row = run.rows[24]
    assert row.audit_status == "impaired"
    assert row.q and row.y is not None and not row.joint
    assert row.scored == ("M0",)
    report = summarize(_run([row]))
    assert (report["Q"], report["F"], report["J"]) == (1, 1, 0)
    assert report["support"]["M0"]["scored"]["rows"] == 1
    assert report["support"]["M1"]["scored"]["rows"] == 0
    assert report["quote_only_forgone"]["scored"]["rows"] == 1
    observed = report["outcome_variation"]["F10"]
    assert observed["known"] == 1
    assert observed["unknown"] == 0
    assert _fraction(observed["min_bp"]) == row.y
    assert _fraction(observed["max_bp"]) == row.y
    audited = report["outcome_variation"]["J"]
    assert audited["known"] == audited["unknown"] == 0
    assert audited["flat"] is None
    assert report["O"] == report["contrast"]["rows"] == 0
    assert report["contrast"]["pooled_mean_signed_bp"] is None
    assert report["support"]["M0"]["ready"]["rows"] == 1
    assert report["support"]["M1"]["ready"]["rows"] == 1
    assert report["control_overlap"]["F_later_impaired"] == impaired
    assert report["losses_overlap"]["tape_audit_loss"] == 1
    assert report["losses_overlap"]["tape_missingness"] == 0
    assert report["losses_overlap"]["book_audit_loss"] == 0


@pytest.mark.parametrize("reviewed", [False, True])
def test_real_quiet_bin_survives_later_lease_gap_for_independent_audit(reviewed):
    plan, events = fixture("quiet")

    def source():
        for event in events:
            if isinstance(event, ProducerEnd):
                continue
            if isinstance(event, Health) and event.channel == "tape":
                if event.lo == 216 * SECOND:
                    continue
                if event.lo > 216 * SECOND:
                    event = replace(event, seq=event.seq - 1)
            yield event
        if reviewed:
            yield Review(
                END + MS,
                END + MS,
                "tape",
                205 * SECOND,
                206 * SECOND,
                "synthetic_quiet_gap",
            )

    run = replay(plan, witnessed(plan, source()))
    assert run.issues == ()
    rows = run.rows[21:26]
    for row in rows:
        decision = row.decision
        assert decision.bins[25 - row.j] == Bin(0, 0, 0, "quiet_tape")
        assert row.quiet_audit == ("impaired" if reviewed else "confirmed")
        assert "F" not in decision.inputs
        assert not row.joint
    assert rows[0].decision.point.tape.since == 0
    assert all(row.decision.point.tape.since == 219 * SECOND for row in rows[1:])
    report = summarize(replace(run, rows=rows))
    losses = report["losses_overlap"]
    assert losses["witnessed_quiet_as_known"] == 5
    assert losses["witnessed_quiet_impaired"] == (5 if reviewed else 0)
    assert losses["witnessed_quiet"] == (0 if reviewed else 5)
    assert losses["witnessed_quiet_unresolved"] == 0
    assert losses["tape_missingness"] == 4
    assert losses["startup_history"] == losses["reset_history"] == 0
    assert report["funnel"]["history_known"] == 1
    assert report["funnel"]["history_active"] == 0


@pytest.mark.parametrize("known_at_d", [False, True])
def test_real_tape_restriction_freezes_history_and_activity_without_backdating(
    known_at_d,
):
    plan, events = fixture("cold")
    at = 130 * SECOND - 100 * MS if known_at_d else END + MS
    review = Review(
        at, at, "tape", 121 * SECOND, 122 * SECOND, "synthetic_known_tape_gap"
    )

    def source():
        pending = True
        for event in events:
            if isinstance(event, ProducerEnd):
                continue
            if pending and event.lo >= at:
                yield review
                pending = False
            yield event
        if pending:
            yield review

    run = replay(plan, witnessed(plan, source()))
    assert run.issues == ()
    rows = run.rows[13:18]
    for row in rows:
        flow = row.decision.bins[17 - row.j]
        assert flow.buy + flow.sell > 0
        assert flow.reason == ("unwitnessed_tape" if known_at_d else None)
        assert ("F" in row.decision.inputs) is not known_at_d
    assert rows[0].decision.inputs == (("M0",) if known_at_d else LANES)
    report = summarize(replace(run, rows=rows))
    expected = 0 if known_at_d else 5
    assert report["funnel"]["history_known"] == expected
    assert report["funnel"]["history_active"] == expected
    assert report["F"] == report["outcome_variation"]["F10"]["known"] == expected
    assert report["outcome_variation"]["F10"]["unknown"] == 0
    assert report["Q"] == 5
    assert report["J"] == report["outcome_variation"]["J"]["known"] == 0
    predictors = report["support"]["M0"]["ready"]["trade_predictors"]
    for predictor in predictors.values():
        assert predictor["known"] == (4 if known_at_d else 5)
        assert predictor["unknown"] == int(known_at_d)
    losses = report["losses_overlap"]
    assert losses["tape_unknown"] == (5 if known_at_d else 0)
    assert losses["tape_missingness"] == losses["startup_history"] == 0
    assert losses["reset_history"] == losses["witnessed_quiet_as_known"] == 0


@pytest.mark.parametrize("since_offset, expected", [(0, 1), (1, 0)])
def test_quiet_and_known_history_require_continuous_bin_coverage(
    since_offset, expected
):
    row = _row()
    decision = row.decision
    start = decision.point.cut - 5 * STEP
    decision = replace(
        decision,
        bins=(Bin(0, 0, 0, "quiet_tape" if expected else "unwitnessed_quiet"),)
        + decision.bins[1:],
        point=replace(
            decision.point,
            tape=replace(decision.point.tape, since=start + since_offset),
        ),
        input_status="ineligible" if expected else "unknown",
        trigger_status="unclassified",
        x=None,
        ready=("M0",),
        inputs=("M0",),
    )
    report = summarize(
        _run(
            [
                replace(
                    row,
                    decision=decision,
                    joint=False,
                    scored=("M0",),
                    f_input_audit="not_applicable",
                    quiet_audit="confirmed" if expected else "not_applicable",
                )
            ]
        )
    )
    assert report["losses_overlap"]["witnessed_quiet"] == expected
    assert report["funnel"]["history_known"] == expected
    assert report["funnel"]["history_active"] == 0


def test_expired_path_preserves_witnessed_quiet_but_not_known_history():
    row = _row()
    decision = row.decision
    decision = replace(
        decision,
        bins=(Bin(0, 0, 0, "quiet_tape"),) * 5,
        point=replace(
            decision.point,
            tape=replace(decision.point.tape, until=decision.point.cut),
        ),
        input_status="unknown",
        trigger_status="unclassified",
        x=None,
        ready=("M0",),
        inputs=("M0",),
    )
    report = summarize(
        _run(
            [
                replace(
                    row,
                    decision=decision,
                    joint=False,
                    scored=("M0",),
                    f_input_audit="not_applicable",
                    quiet_audit="confirmed",
                )
            ]
        )
    )
    assert report["losses_overlap"]["witnessed_quiet_as_known"] == 1
    assert report["losses_overlap"]["witnessed_quiet"] == 1
    assert report["losses_overlap"]["tape_missingness"] == 1
    assert report["funnel"]["history_known"] == 0
    assert report["support"]["M0"]["scored"]["rows"] == 1


def test_pooled_directional_support_cannot_hide_single_sided_sessions():
    runs = [
        _run(
            [
                _row(
                    j,
                    x=(1 if slot % 2 else -1) if j % 2 else 0,
                    g=1 if slot % 2 else -1,
                    lag_x=j % 3 - 1,
                )
                for j in range(360)
            ],
            slot=slot,
        )
        for slot in range(5)
    ]
    report = campaign(runs)
    assert report["numerical_screens_pass"] is True
    assert report["pooled_comparison_support"]["H"] is True
    assert report["comparison_support"]["H"] is False
    assert all(not session["comparison_support"]["H"] for session in report["sessions"])
    assert report["comparison_supported"] is False


def test_masks_do_not_depend_on_reason_wording():
    row = _row()
    impaired = replace(
        row,
        audit_status="impaired",
        scored=("F", "M0", "M1", "M2"),
        reasons=("arbitrary_diagnostic",),
        decision=replace(row.decision, reasons=("book:unrelated", "tape:unrelated")),
    )
    report = summarize(_run([impaired]))
    assert report["J"] == 1
    assert report["support"]["H"]["scored"]["rows"] == 1
    assert report["support"]["K"]["scored"]["rows"] == 0
    assert report["support"]["K"]["inputs"]["rows"] == 1
    assert report["losses_overlap"]["book_path"] == 0
    assert report["losses_overlap"]["tape_missingness"] == 0
    assert report["losses_overlap"]["book_audit_loss"] == 0
    assert report["losses_overlap"]["tape_audit_loss"] == 0


def test_large_heterogeneous_rational_contrasts_have_bounded_summary_rounding():
    # A small sieve supplies lawful, pairwise-prime midpoint denominators.
    sieve = bytearray(b"\x01") * 20000
    primes = []
    for candidate in range(2, len(sieve)):
        if sieve[candidate]:
            primes.append(candidate)
            for multiple in range(candidate * candidate, len(sieve), candidate):
                sieve[multiple] = 0
    primes = primes[-1800:]
    runs = []
    raw_y = []
    for slot in range(5):
        rows = []
        for j, denominator in enumerate(primes[slot * 360 : (slot + 1) * 360]):
            sign = 1 if j % 2 else -1
            y = Fraction(sign * 10000, denominator)
            raw_y.append(y)
            rows.append(_row(j, x=sign, y=y))
        runs.append(_run(rows, slot=slot))
    report = campaign(runs)
    assert report["O"] == 1800
    assert [row.y for run in runs for row in run.rows] == raw_y
    with localcontext() as context:
        context.prec = 80
        reference = sum(Decimal(10000) / denominator for denominator in primes)
        tolerance = Decimal(1) / (2 * 10**12)
        for key, expected in (
            ("signed_sum_bp", reference),
            ("pooled_mean_signed_bp", reference / 1800),
        ):
            value = _fraction(report["contrast"][key])
            actual = Decimal(value.numerator) / value.denominator
            assert abs(actual - expected) <= tolerance
        fresh = _fraction(report["always_fresh_sensitivity"]["pooled_mean_signed_bp"])
        assert (
            abs(Decimal(fresh.numerator) / fresh.denominator - reference / 1800)
            <= tolerance
        )
        equal = _fraction(report["equal_session_mean_signed_bp"])
        assert (
            abs(Decimal(equal.numerator) / equal.denominator - reference / 1800)
            <= tolerance
        )
        for side, parity in (("buy", 1), ("sell", 0)):
            side_reference = sum(
                Decimal(10000) / denominator
                for index, denominator in enumerate(primes)
                if index % 2 == parity
            )
            for key, expected in (
                ("signed_sum_bp", side_reference),
                ("mean_signed_bp", side_reference / 900),
                ("pooled_contribution_bp", side_reference / 1800),
            ):
                value = _fraction(report["by_side"][side][key])
                assert (
                    abs(Decimal(value.numerator) / value.denominator - expected)
                    <= tolerance
                )
    assert report["contrast_precision"]["raw_y"] == "exact and unchanged"


@pytest.mark.parametrize("independent", [False, True])
def test_signed_flow_increment_conditions_on_activity_and_price(independent):
    rows = []
    for index in range(4):
        sign = 1 if (index >= 2 if independent else index % 2) else -1
        row = _row(12 + index, g=sign)
        count = 3 if index % 2 else 1
        volume = count * 100
        flow = Bin(volume if sign > 0 else 0, volume if sign < 0 else 0, count, None)
        rows.append(
            replace(
                row,
                decision=replace(row.decision, bins=(*row.decision.bins[:-1], flow)),
            )
        )
    paired = summarize(_run(rows))["support"]["M01"]["scored"]
    increment = paired["predictor_increment"]
    assert increment["baseline_rank"] == 1
    assert increment["augmented_rank"] == (3 if independent else 2)
    assert increment["rank_increment"] == (2 if independent else 1)
    conditional = increment["g_conditional"]
    assert conditional["baseline_rank"] == 2
    assert conditional["rank_increment"] == int(independent)
    assert conditional["residual_variance_g"] == pytest.approx(int(independent))
    flow = paired["trade_predictors"]["g"]
    assert flow["positive"] == flow["negative"] == 2
    assert flow["varies"] is True
    assert flow["variance"] == 1
    assert paired["trade_predictors"]["count"]["variance"] == 1
    assert paired["trade_predictors"]["volume_lots"]["variance"] == 10000


def test_variable_signed_flow_already_spanned_by_quote_prices_adds_no_rank():
    rows = []
    for index, sign in enumerate((-1, 1, -1, 1)):
        row = _row(12 + index, g=sign)
        decision = row.decision
        touch = replace(
            decision.point.touch,
            bid=640000 + sign * 100,
            ask=640020 + sign * 100,
        )
        rows.append(
            replace(
                row,
                decision=replace(decision, point=replace(decision.point, touch=touch)),
            )
        )
    paired = summarize(_run(rows))["support"]["M01"]["scored"]
    assert paired["trade_predictors"]["g"]["varies"] is True
    increment = paired["predictor_increment"]
    assert increment["baseline_rank"] == increment["augmented_rank"] == 2
    assert increment["rank_increment"] == 0
    assert increment["g_conditional"]["rank_increment"] == 0
    assert increment["g_conditional"]["residual_variance_g"] == pytest.approx(0)


def test_missing_quote_features_do_not_hide_known_flow_or_impute_rank():
    row = _row()
    row = replace(row, decision=replace(row.decision, lag_touch=None))
    paired = summarize(_run([row]))["support"]["M01"]["scored"]
    assert paired["rows"] == 1
    assert paired["predictor_increment"]["rows"] == 0
    assert paired["predictor_increment"]["unknown"] == 1
    assert paired["predictor_increment"]["rank_increment"] is None
    assert paired["trade_predictors"]["g"]["known"] == 1
    assert paired["trade_predictors"]["g"]["positive"] == 1


def test_observed_outcome_variation_excludes_missing_and_unaudited_quotes():
    rows = [
        _row(12, y=Fraction(-2)),
        _row(13, y=Fraction(0)),
        _row(14, y=Fraction(3)),
        replace(_row(15), y=None, q=False, joint=False, scored=()),
        replace(_row(16), y=Fraction(999), q=False, joint=False, scored=()),
    ]
    report = summarize(_run(rows))
    observed = report["outcome_variation"]["Q"]
    assert observed["known"] == 3
    assert observed["unknown"] == 357
    assert observed["negative"] == observed["positive"] == observed["zero"] == 1
    assert _fraction(observed["min_bp"]) == -2
    assert _fraction(observed["max_bp"]) == 3
    assert observed["varies"] is True
    assert observed["flat"] is False
    assert report["outcome_variation"]["F10"]["unknown"] == 2
    audited = report["outcome_variation"]["J"]
    assert audited["known"] == 3
    assert audited["unknown"] == 0
    assert _fraction(audited["min_bp"]) == -2
    assert _fraction(audited["max_bp"]) == 3
    paired = report["support"]["M01"]["scored"]["outcome_variation"]
    assert paired["known"] == 3
    assert paired["unknown"] == 0
    assert _fraction(paired["max_bp"]) == 3


def test_matched_historical_lag_direction_disclosure_is_separate_from_current_sides():
    rows = [
        _row(12, x=-1, lag_x=1),
        _row(13, x=1, lag_x=0),
        _row(14, x=0, lag_x=None),
    ]
    report = summarize(_run(rows))
    for phase in ("inputs", "ready", "scored"):
        cell = report["support"]["K"][phase]
        assert cell["buy"] == cell["sell"] == cell["nontrigger"] == 1
        lag = cell["lag_x"]
        assert lag["buy"] == lag["nontrigger"] == lag["unknown"] == 1
        assert lag["sell"] == 0
        assert lag["missing_directions"] == ["sell"]


def test_missing_required_lag_never_becomes_zero_flow_or_useful_variation():
    rows = [_row(12, x=-1), _row(13, x=1)]
    rows = [replace(row, decision=replace(row.decision, lag_x=None)) for row in rows]
    report = summarize(_run(rows))
    cell = report["support"]["K"]["scored"]
    assert cell["lag_x"]["unknown"] == 2
    assert cell["lag_x"]["missing_directions"] == ["buy", "sell"]
    assert cell["lag_x"]["variance_x"] is None
    assert cell["conditional"]["unknown"] == 2
    assert cell["conditional"]["varies_beyond_M1"] is None
