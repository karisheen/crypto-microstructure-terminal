"""Synthetic clock, admission and immutable-audit regressions."""

from dataclasses import replace
from fractions import Fraction
from hashlib import sha256
import json

import pytest

from src.workstation.f10.replay import Engine, replay
from src.workstation.f10.schema import (
    DELAY,
    END,
    LEASE,
    MAX_LAG,
    MS,
    SECOND,
    STEP,
    Callback,
    Delivery,
    EvidenceError,
    Health,
    Mark,
    Plan,
    ProducerEnd,
    Review,
    Work,
    canonical,
    encode_event,
    witnessed,
)
from src.workstation.f10.support import campaign, summarize
from tools.flow_fixtures import book, fixture


def _cold():
    plan, events = fixture("cold")
    return plan, list(events)


def _ordered(events):
    # Order constructed evidence here, never repair order in the replay consumer.
    return sorted(events, key=lambda event: (event.lo, event.hi))


def _renew(plan, events):
    # Author a separate complete synthetic version, not a repaired consumer input.
    return witnessed(
        plan, (event for event in events if not isinstance(event, ProducerEnd))
    )


def _through_work(events, j):
    for event in events:
        yield event
        if isinstance(event, Work) and event.j == j:
            return


def test_cold_start_accounting_and_exact_outcomes():
    run = replay(*fixture("cold"))
    assert not run.issues
    assert len(run.rows) == 360
    assert sum(row.q for row in run.rows) == 358
    assert (
        sum(row.decision is not None and "F" in row.decision.ready for row in run.rows)
        == 354
    )
    assert sum(row.joint for row in run.rows) == 353
    assert (
        sum(row.decision is not None and row.decision.x in (-1, 1) for row in run.rows)
        == 20
    )
    assert all(row.decision is not None for row in run.rows)
    assert all(not row.joint for row in run.rows[:6])
    assert "K" not in run.rows[11].decision.ready
    assert "K" in run.rows[12].decision.ready
    assert run.rows[-1].outcome_status == "right_censored"
    assert "F" in run.rows[-1].decision.ready
    assert run.rows[-1].f_input_audit == "supported"
    assert "score:F:book_path" not in run.rows[-1].reasons
    assert "score:F:tape_history" not in run.rows[-1].reasons
    for row in run.rows:
        if row.q:
            entry = row.entry.touch
            exit_touch = row.exit.touch
            assert row.y == Fraction(
                10000 * (exit_touch.bid + exit_touch.ask - entry.bid - entry.ask),
                entry.bid + entry.ask,
            )


def test_delayed_timer_does_not_read_newer_quote_or_tape():
    plan, events = _cold()
    delayed = [
        replace(
            event,
            lo=13 * STEP + 200 * MS,
            hi=13 * STEP + 200 * MS,
            wake=13 * STEP + 180 * MS,
        )
        if isinstance(event, Work) and event.j == 13
        else event
        for event in events
    ]
    original = replay(plan, _through_work(events, 13)).rows[13].decision
    changed = replay(plan, _through_work(_ordered(delayed), 13)).rows[13].decision
    assert original is not None and original.x == -1
    assert changed is not None and changed.x == original.x
    assert changed.point == original.point
    assert changed.bins == original.bins
    assert changed.inputs == original.inputs
    assert changed.lag_touch == original.lag_touch
    assert changed.compute_status == "on_time"


@pytest.mark.parametrize(
    ("lo", "hi", "compute"),
    [
        (249 * MS, 251 * MS, "unknown"),
        (DELAY, DELAY, "late"),
        (300 * MS, 300 * MS, "late"),
    ],
)
def test_completion_straddle_and_equality_are_not_on_time(lo, hi, compute):
    plan, events = _cold()
    changed = []
    for event in events:
        if isinstance(event, Work) and event.j == 13:
            event = replace(event, lo=13 * STEP + lo, hi=13 * STEP + hi)
        elif isinstance(event, Mark) and event.j == 13 and lo < DELAY < hi:
            event = replace(event, lo=13 * STEP + hi + MS, hi=13 * STEP + hi + MS)
        changed.append(event)
    run = replay(plan, _renew(plan, _ordered(changed)))
    decision = run.rows[13].decision
    assert not run.issues
    assert decision.input_status == "eligible"
    assert decision.inputs == ("F", "M0", "M1", "M2", "K")
    assert decision.compute_status == compute
    assert decision.x is None
    assert decision.trigger_status == "unclassified"
    assert decision.shadow_status == "sell"
    assert not decision.ready
    assert run.rows[13].q
    assert not run.rows[13].joint


def test_delivery_equality_excluded_and_straddle_never_falls_back():
    cut = STEP
    earlier = book(9 * SECOND + 100 * MS, 1)
    latest = book(9 * SECOND + 600 * MS, 2, bid="64010", ask="64012")
    common = [Health(0, 0, "book", 1, 1, "open"), earlier]
    work = Work(cut + 50 * MS, cut + 50 * MS, 1, cut + 20 * MS)
    tied = replace(latest, lo=cut, hi=cut)
    ambiguous = replace(latest, lo=cut - MS, hi=cut + MS)
    same = replay(Plan(), [*common, tied, work]).rows[1].decision
    crossed = replay(Plan(), [*common, ambiguous, work]).rows[1].decision
    assert same.point.touch.reason is None
    assert same.point.touch.ordinal == earlier.ordinal
    assert crossed.point.touch.reason is not None
    assert crossed.x is None
    assert same.point.prefix == crossed.point.prefix
    assert same.point.seq == crossed.point.seq == 2


def test_missing_work_is_not_a_reconstructed_trigger():
    plan, events = _cold()
    full = replay(plan, events)
    partial = replay(
        plan,
        (event for event in events if not isinstance(event, Work) or event.j != 13),
    )
    assert full.rows[13].decision.x == -1
    assert partial.rows[13].decision is None
    assert "missing_work" in partial.issues
    assert partial.rows[25].decision.x == full.rows[25].decision.x
    assert all(
        not row.q and not row.joint and not row.scored and row.y is None
        for row in partial.rows
    )


def test_missing_mark_preserves_actual_decision_and_reused_endpoint():
    plan, events = _cold()
    full = replay(plan, events)
    partial = replay(
        plan,
        (event for event in events if not isinstance(event, Mark) or event.j != 14),
    )
    assert partial.rows[13].decision == full.rows[13].decision
    assert partial.rows[13].decision.trigger_status == "sell"
    assert partial.rows[13].exit is None
    assert partial.rows[14].entry is None
    assert "missing_mark" in partial.issues
    assert all(not row.joint and row.y is None for row in partial.rows)
    authored = replay(
        plan,
        _renew(
            plan,
            (event for event in events if not isinstance(event, Mark) or event.j != 14),
        ),
    )
    assert authored.issues == ("missing_mark",)
    assert authored.rows[13].outcome_status == "missing"
    assert authored.rows[13].f_input_audit == "supported"


@pytest.mark.parametrize("scenario", ["race", "latched", "after", "lost-callback"])
def test_fault_detection_callback_and_reset_races(scenario):
    run = replay(*fixture(scenario))
    decision = run.rows[13].decision
    assert decision is not None
    if scenario == "race":
        assert decision.input_status == "eligible"
        assert decision.x is None
        assert decision.shadow_status == "sell"
        assert decision.compute_status == "not_completed"
    elif scenario in ("latched", "lost-callback"):
        assert decision.input_status != "eligible"
        assert decision.x is None
        assert decision.shadow_status == "not_applicable"
    else:
        assert decision.x == -1
        assert decision.trigger_status == "sell"
    assert not run.rows[13].joint
    if scenario == "lost-callback":
        assert decision.input_status == "unknown"
        assert decision.trigger_status == "unclassified"
        assert "F" not in decision.ready
        assert "health_callback_lag" in run.issues
        assert any(issue.startswith("missing_callback:tape:") for issue in run.issues)
        assert not any(
            row.decision is not None and row.decision.x in (-1, 1) for row in run.rows
        )
        assert all(not row.scored for row in run.rows)


def test_lease_expiry_between_cut_and_completion_suppresses_actual_f():
    plan, events = _cold()
    expiry = 13 * STEP + 30 * MS
    renewed = expiry - LEASE
    changed = [
        event
        for event in events
        if not (
            isinstance(event, Health)
            and event.channel == "tape"
            and event.kind == "renew"
            and renewed < event.lo <= 13 * STEP + 50 * MS
        )
    ]
    changed.append(Health(renewed, renewed, "tape", 1, 1, "renew"))
    ordered = _ordered(changed)
    seq = 0
    for index, event in enumerate(ordered):
        if isinstance(event, Health) and event.channel == "tape":
            seq += 1
            ordered[index] = replace(event, seq=seq)
    run = replay(plan, _renew(plan, ordered))
    decision = run.rows[13].decision
    assert not run.issues
    assert decision.input_status == "eligible"
    assert decision.point.tape.until == expiry
    assert decision.x is None and decision.shadow_status == "sell"
    assert decision.compute_status == "not_completed"
    assert decision.ready == ("M0",)
    assert run.rows[13].q and not run.rows[13].joint


def test_unknown_fault_onset_withholds_every_outcome():
    run = replay(*fixture("unknown-onset"))
    assert run.issues
    assert all(
        not row.q and not row.joint and row.y is None and not row.scored
        for row in run.rows
    )


def test_future_review_restricts_scoring_not_as_known_bytes():
    plan, events = _cold()
    before = replay(plan, events)
    review = Review(
        END + MS,
        END + MS,
        "tape",
        13 * STEP - MS,
        13 * STEP + MS,
        "synthetic_correction",
    )
    amended = list(_renew(plan, [*events, review]))
    after = replay(plan, amended)
    assert not before.issues and not after.issues
    assert before.rows[13].joint
    assert after.rows[13].q and not after.rows[13].joint
    assert after.rows[13].decision.x == -1
    assert after.rows[13].f_input_audit == "impaired"
    assert [canonical(row.decision) for row in before.rows] == [
        canonical(row.decision) for row in after.rows
    ]
    original_engine, revised_engine = Engine(plan), Engine(plan)
    for original, revised in zip(events[:-1], amended):
        assert original_engine.push(original) == revised_engine.push(revised)


def test_health_is_required_through_horizon_and_full_recency_history():
    plan, events = _cold()
    baseline = replay(plan, events)
    horizon = Review(
        END + MS,
        END + MS,
        "book",
        13 * STEP + SECOND,
        13 * STEP + 2 * SECOND,
        "synthetic_horizon_gap",
    )
    impaired = replay(plan, _renew(plan, [*events, horizon]))
    assert baseline.rows[13].joint
    assert impaired.rows[13].decision == baseline.rows[13].decision
    assert not impaired.rows[13].q and impaired.rows[13].y is None
    assert impaired.rows[13].f_input_audit == "supported"
    # At j=25 the current five bins start at 200s; x(j-6)'s start is 140s.
    old_tape = Review(
        END + MS,
        END + MS,
        "tape",
        14 * STEP + MS,
        14 * STEP + 2 * MS,
        "synthetic_recency_gap",
    )
    recency = replay(plan, _renew(plan, [*events, old_tape]))
    assert "K" in baseline.rows[25].scored
    assert recency.rows[25].joint
    assert "M2" in recency.rows[25].scored
    assert "K" not in recency.rows[25].scored
    assert recency.rows[25].f_input_audit == "supported"
    assert recency.rows[25].decision == baseline.rows[25].decision


def test_failed_binding_withholds_outcomes_but_never_erases_triggers():
    plan, events = _cold()
    engine = Engine(plan)
    for event in events:
        engine.push(event)
    before = engine.finish()
    failed = engine.finish(("missing_binding",))
    assert failed.issues == ("missing_binding",)
    assert [row.decision for row in failed.rows] == [
        row.decision for row in before.rows
    ]
    assert failed.rows[13].decision.x == -1
    assert all(
        row.audit_status == "integrity_unresolved"
        and not row.q
        and not row.joint
        and not row.scored
        and row.y is None
        for row in failed.rows
    )
    assert engine.finish() == before


def test_quote_only_work_and_unresolved_shadow_are_independent():
    plan, events = _cold()
    changed = [
        replace(event, lanes=("M0",), shadow=False)
        if isinstance(event, Work) and event.j == 13
        else event
        for event in events
    ]
    run = replay(plan, _renew(plan, changed))
    decision = run.rows[13].decision
    assert not run.issues
    assert decision.input_status == "eligible"
    assert decision.ready == ("M0",)
    assert decision.x is None and decision.shadow_status == "unresolved"
    assert run.rows[13].scored == ("M0",)
    assert run.rows[13].q and not run.rows[13].joint
    assert decision.inputs == ("F", "M0", "M1", "M2", "K")


def test_witnessed_quiet_is_ineligible_not_unknown_or_zero_flow():
    run = replay(*fixture("quiet"))
    quiet = [
        row.decision
        for row in run.rows
        if row.decision is not None
        and any(value.reason == "quiet_tape" for value in row.decision.bins)
    ]
    assert not run.issues
    assert quiet
    assert all(
        decision.input_status == "ineligible"
        and decision.x is None
        and decision.shadow_status == "not_applicable"
        for decision in quiet
    )


def test_quote_only_lane_does_not_require_any_trade_delivery():
    plan, events = _cold()
    run = replay(
        plan,
        _renew(
            plan,
            (
                event
                for event in events
                if not isinstance(event, Delivery) or event.channel != "tape"
            ),
        ),
    )
    assert not run.issues
    row = run.rows[13]
    assert row.q and not row.joint
    assert row.decision.ready == ("M0",)
    assert row.scored == ("M0",)
    assert row.decision.x is None
    assert row.decision.shadow_status == "not_applicable"


def test_unsubscribed_tape_retains_independent_book_only_support():
    plan, events = _cold()
    run = replay(
        plan,
        _renew(
            plan,
            (
                event
                for event in events
                if not isinstance(event, (Delivery, Health)) or event.channel != "tape"
            ),
        ),
    )
    assert not run.issues
    assert sum(row.q for row in run.rows) == 358
    assert all(not row.joint and row.decision.x is None for row in run.rows)
    row = run.rows[13]
    assert row.decision.input_status == "unknown"
    assert row.decision.inputs == ("M0",)
    assert row.decision.ready == row.scored == ("M0",)


def test_burst_model_lanes_require_an_actual_completed_f_sign():
    plan, events = _cold()
    events = [
        replace(event, lanes=("M0", "M1", "M2", "K"))
        if isinstance(event, Work) and event.j == 13
        else event
        for event in events
    ]
    run = replay(plan, _renew(plan, events))
    row = run.rows[13]
    assert not run.issues
    assert row.decision.inputs == ("F", "M0", "M1", "M2", "K")
    assert row.decision.ready == row.scored == ("M0", "M1")
    assert row.decision.x is None and row.decision.shadow_status == "sell"
    assert row.q and not row.joint


def test_flat_delivered_midpoints_are_observed_zero_not_missing():
    plan, events = _cold()
    fixed = [
        replace(event, raw=book(event.received, event.ordinal).raw)
        if isinstance(event, Delivery) and event.channel == "book"
        else event
        for event in events
    ]
    run = replay(plan, _renew(plan, fixed))
    assert not run.issues
    assert run.rows[13].joint
    assert run.rows[13].y == 0
    assert all(
        row.outcome_status == "observed_zero" and row.y == 0
        for row in run.rows
        if row.q
    )


@pytest.mark.parametrize("kind", ["clock", "loss"])
def test_hard_health_failure_fences_all_later_publication(kind):
    engine = Engine(Plan())
    engine.push(Health(0, 0, "book", 1, 1, "open"))
    before = engine.finish()
    with pytest.raises(EvidenceError):
        engine.push(Health(MS, MS, "book", 1, 2, kind, onset=0))
    with pytest.raises(EvidenceError):
        engine.push(Work(50 * MS, 50 * MS, 0, 20 * MS))
    run = engine.finish()
    assert run.events == before.events and run.prefix == before.prefix
    assert run.issues
    assert all(row.decision is None and not row.scored for row in run.rows)


def test_lag_trap_does_not_hide_f10_triggers_in_model_masks():
    run = replay(*fixture("lag-trap"))
    assert not run.issues
    assert sum(row.joint for row in run.rows) == 324
    triggers = [row for row in run.rows if row.decision.x in (-1, 1)]
    assert len(triggers) == 20
    assert all(
        row.joint
        and "M0" not in row.decision.ready
        and "M1" not in row.decision.ready
        and "M2" not in row.decision.ready
        for row in triggers
    )
    assert all(
        "F" in row.decision.inputs and "M0" not in row.decision.inputs
        for row in triggers
    )


def _queued_tape(events, edge):
    """Keep atomic application membership; move only the contributor's receipt."""
    changed = []
    moved = 0
    for event in events:
        if (
            isinstance(event, Delivery)
            and event.channel == "tape"
            and event.hi == edge + 301 * MS
        ):
            payload = json.loads(event.raw)
            for trade in payload["data"]:
                trade["time"] = (edge - 60 * MS) // MS
            event = replace(
                event,
                received=edge - 50 * MS,
                published=edge - 40 * MS,
                raw=json.dumps(payload, separators=(",", ":")).encode(),
            )
            moved += 1
        changed.append(event)
    assert moved == 1
    return changed


@pytest.fixture(scope="module")
def temporal_cold():
    # Retain every scheduled Work/Mark and all health evidence. Later market
    # deliveries cannot affect the row-13/19 windows, so do not replay them.
    plan, events = fixture("cold")
    source = tuple(
        event
        for event in events
        if not isinstance(event, ProducerEnd)
        and (not isinstance(event, Delivery) or event.hi < 201 * SECOND)
    )
    return plan, source


@pytest.fixture(
    scope="module", params=(80 * SECOND, 120 * SECOND), ids=("oldest", "latest")
)
def queued_tape(request, temporal_cold):
    plan, source = temporal_cold
    edge = request.param
    events = tuple(_queued_tape(source, edge))
    return plan, events, replay(plan, _renew(plan, events)), edge


def test_queued_tape_clear_control_preserves_activity_and_models(queued_tape):
    _, _, run, edge = queued_tape
    assert not run.issues
    row = run.rows[13]
    decision = row.decision
    affected = 0 if edge == 80 * SECOND else 4
    value = decision.bins[affected]
    assert (value.buy, value.sell, value.count, value.reason) == (
        (90, 0, 3, None) if affected == 0 else (0, 600, 3, None)
    )
    assert (
        decision.inputs == decision.ready == row.scored == ("F", "M0", "M1", "M2", "K")
    )
    assert decision.x == -1 and row.q and row.joint
    assert row.f_input_audit == "supported"
    assert run.rows[19].decision.lag_x == -1
    assert "K" in run.rows[19].scored
    report = summarize(replace(run, rows=(row,)))
    for lane in ("M0", "M1", "M2", "H", "K"):
        assert report["support"][lane]["scored"]["rows"] == 1


def test_discarded_startup_receipt_does_not_extend_required_history(temporal_cold):
    plan, source = temporal_cold
    events = _ordered(
        [
            replace(event, lo=10 * SECOND + 100 * MS, hi=10 * SECOND + 100 * MS)
            if isinstance(event, Delivery)
            and event.channel == "tape"
            and event.ordinal == 1
            else event
            for event in _queued_tape(source, STEP)
        ]
    )
    baseline = replay(plan, _renew(plan, events))
    review = Review(
        59 * SECOND,
        59 * SECOND,
        "tape",
        9 * SECOND + 940 * MS,
        9 * SECOND + 980 * MS,
        "discarded_startup_receipt",
    )
    changed = replay(plan, _renew(plan, _ordered([*events, review])))
    assert not baseline.issues and not changed.issues
    old, row = baseline.rows[6], changed.rows[6]
    original, decision = old.decision, row.decision
    assert original.input_status == decision.input_status == "ineligible"
    startup = decision.bins[0]
    assert (startup.buy, startup.sell, startup.count, startup.reason) == (
        0,
        0,
        0,
        "tape_startup",
    )
    assert decision.bins == original.bins
    assert decision.reasons == original.reasons
    assert "tape:history" not in decision.reasons
    assert (
        original.inputs
        == original.ready
        == old.scored
        == decision.inputs
        == decision.ready
        == row.scored
        == ("M0", "M1")
    )
    assert original.x is None and decision.x is None
    assert row.q and old.q and row.y == old.y
    assert not row.joint and not old.joint
    assert row.f_input_audit == old.f_input_audit == "not_applicable"


@pytest.mark.parametrize(
    ("when", "at"),
    [
        ("before", 129 * SECOND),
        ("during", 130 * SECOND + 30 * MS),
        ("after_work", 130 * SECOND + 80 * MS),
        ("after", END + MS),
    ],
)
def test_queued_receipt_restriction_timing_matrix(queued_tape, when, at):
    plan, events, baseline, edge = queued_tape
    review = Review(
        at, at, "tape", edge - 60 * MS, edge - 20 * MS, "queued_receipt_gap"
    )
    run = replay(plan, _renew(plan, _ordered([*events, review])))
    assert not run.issues
    row, old = run.rows[13], baseline.rows[13]
    decision = row.decision
    assert [r.decision for r in run.rows[:13]] == [
        r.decision for r in baseline.rows[:13]
    ]
    surviving = ("M0", "M1") if edge == 80 * SECOND else ("M0",)
    assert row.q and row.y == old.y and not row.joint
    assert row.scored == surviving
    assert [(b.buy, b.sell, b.count) for b in decision.bins] == [
        (b.buy, b.sell, b.count) for b in old.decision.bins
    ]
    affected = (0,) if edge == 80 * SECOND else (3, 4)
    assert tuple(b.reason for b in decision.bins) == tuple(
        "unwitnessed_tape" if when == "before" and i in affected else None
        for i in range(5)
    )
    if when in ("after_work", "after"):
        preserved = 360 if when == "after" else 14
        assert [canonical(r.decision) for r in run.rows[:preserved]] == [
            canonical(r.decision) for r in baseline.rows[:preserved]
        ]
        assert decision.x == -1
        assert row.f_input_audit == "impaired"
        assert "score:F:tape_history" in row.reasons
    else:
        assert decision.ready == surviving and decision.x is None
        assert row.f_input_audit == "not_applicable"
        if when == "before":
            assert decision.inputs == surviving
            assert decision.input_status == "unknown"
            assert decision.shadow_status == "not_applicable"
            assert all(
                f"bin:{i}:unwitnessed_tape" in decision.reasons for i in affected
            )
        else:
            assert decision.inputs == old.decision.inputs
            assert decision.input_status == "eligible"
            assert decision.shadow_status == "sell"
            assert decision.compute_status == "not_completed"
            assert "work:F:tape_interlock" in decision.reasons
            assert decision.bins == old.decision.bins
    later = run.rows[19]
    assert later.q and later.joint and later.decision.x == baseline.rows[19].decision.x
    assert later.scored == ("F", "M0", "M1", "M2")
    if when == "after":
        assert later.decision.lag_x == -1
        assert "score:K:tape_lag_window" in later.reasons
    else:
        assert later.decision.lag_x is None and "K" not in later.decision.inputs
    report = summarize(replace(run, rows=(row,)))
    assert report["support"]["M0"]["scored"]["rows"] == 1
    assert report["support"]["M1"]["scored"]["rows"] == int(edge == 80 * SECOND)
    assert report["support"]["M2"]["scored"]["rows"] == 0
    assert report["support"]["H"]["scored"]["rows"] == 0


@pytest.mark.parametrize(
    ("start", "stop", "overlaps"),
    [
        (-60, -51, False),
        (-60, -50, False),  # Review stop equals receipt: half-open, no overlap.
        (-50, -20, True),  # Review start equals receipt: contributor is affected.
    ],
)
def test_queued_receipt_half_open_edges_and_outside_controls(
    queued_tape, start, stop, overlaps
):
    plan, events, baseline, edge = queued_tape
    review = Review(
        129 * SECOND,
        129 * SECOND,
        "tape",
        edge + start * MS,
        edge + stop * MS,
        "receipt_edge",
    )
    run = replay(plan, _renew(plan, _ordered([*events, review])))
    assert not run.issues
    row = run.rows[13]
    affected = 0 if edge == 80 * SECOND else 4
    assert row.decision.bins[affected] == replace(
        baseline.rows[13].decision.bins[affected],
        reason="unwitnessed_tape" if overlaps else None,
    )
    # At 120s the restriction also intersects the preceding [110,120) bin.
    if edge == 120 * SECOND:
        assert row.decision.bins[3].reason == "unwitnessed_tape"
        expected = ("M0",) if overlaps else ("M0", "M1")
    else:
        expected = ("M0", "M1") if overlaps else ("F", "M0", "M1", "M2")
    assert row.decision.inputs == row.decision.ready == row.scored == expected
    assert row.q and row.joint == ("F" in expected)
    assert row.decision.x == (-1 if "F" in expected else None)
    assert row.f_input_audit == ("supported" if "F" in expected else "not_applicable")
    assert ("K" in run.rows[19].scored) == (edge == 80 * SECOND and not overlaps)
    report = summarize(replace(run, rows=(row,)))
    assert report["support"]["H"]["scored"]["rows"] == int("F" in expected)


def test_queued_receipt_in_lease_only_gap_is_not_repaired_by_later_renewal(
    temporal_cold,
):
    plan, source = temporal_cold
    events = _queued_tape(source, 80 * SECOND)
    changed = []
    for event in events:
        if isinstance(event, Health) and event.channel == "tape":
            if event.hi == 75 * SECOND:
                event = replace(event, observed=74 * SECOND + 900 * MS)
            elif event.hi == 78 * SECOND:
                event = replace(
                    event, lo=79 * SECOND + 990 * MS, hi=79 * SECOND + 990 * MS
                )
        changed.append(event)
    run = replay(plan, _renew(plan, _ordered(changed)))
    assert not run.issues
    row = run.rows[13]
    decision = row.decision
    assert decision.point.tape.reason is None
    assert decision.point.tape.since == 79 * SECOND + 990 * MS
    assert (decision.bins[0].buy, decision.bins[0].sell, decision.bins[0].count) == (
        90,
        0,
        3,
    )
    assert decision.bins[0].reason == "unwitnessed_tape"
    assert "tape:history_gap" in decision.reasons
    assert decision.input_status == "unknown" and decision.x is None
    assert decision.inputs == decision.ready == row.scored == ("M0", "M1")
    assert row.q and not row.joint
    later = run.rows[19]
    assert later.q and later.joint
    assert later.scored == ("F", "M0", "M1", "M2")
    assert later.decision.lag_x is None
    report = summarize(replace(run, rows=(row,)))
    assert report["support"]["M0"]["scored"]["rows"] == 1
    assert report["support"]["M1"]["scored"]["rows"] == 1
    assert report["support"]["M2"]["scored"]["rows"] == 0
    assert report["support"]["H"]["scored"]["rows"] == 0


def test_queued_receipt_can_change_selection_gate_without_changing_triggers():
    others = tuple(replay(*fixture("lag-trap", slot)) for slot in range(1, 5))
    plan, source = fixture("lag-trap", 0)
    events = _queued_tape(
        (event for event in source if not isinstance(event, ProducerEnd)), STEP
    )
    for stop, expected in (
        (None, (329, 325, 324)),
        (9 * SECOND + 980 * MS, (329, 324, 323)),
        (10 * SECOND + MS, (329, 324, 323)),
    ):
        changed = events
        if stop is not None:
            changed = _ordered(
                [
                    *events,
                    Review(
                        59 * SECOND,
                        59 * SECOND,
                        "tape",
                        9 * SECOND + 940 * MS,
                        stop,
                        "queued_receipt_gap",
                    ),
                ]
            )
        run = replay(plan, _renew(plan, changed))
        assert not run.issues
        report = campaign((run, *others))
        session = report["sessions"][0]
        assert tuple(session[key] for key in ("Q", "F", "J")) == expected
        assert (session["T"], session["O"], session["L"], session["U"]) == (
            20,
            20,
            0,
            0,
        )
        assert report["scheduled"] == 1800
        assert (report["T"], report["O"], report["L"], report["U"]) == (100, 100, 0, 0)
        assert all(cell["scheduled"] == 360 for cell in report["sessions"])
        assert report["numerical_screens_pass"] == (stop is None)
        assert report["comparison_supported"] is False
        assert report["comparison_support"] == {"H": False, "K": False}
        assert run.rows[6].joint == (stop is None)
        assert run.rows[6].decision.bins[0].count == 1
        assert run.rows[6].decision.bins[0].reason == (
            None if stop is None else "unwitnessed_tape"
        )
        assert len([row for row in run.rows if row.decision.x in (-1, 1)]) == 20


def test_unrelated_early_lease_gap_does_not_explain_later_review(temporal_cold):
    plan, source = temporal_cold
    changed = []
    seq = 0
    for event in _through_work(source, 13):
        if isinstance(event, Health) and event.channel == "tape":
            if event.kind == "renew" and event.lo == 6 * SECOND:
                continue
            seq += 1
            event = replace(event, seq=seq)
        changed.append(event)
    review = Review(
        129 * SECOND, 129 * SECOND, "tape", 121 * SECOND, 122 * SECOND, "recent_gap"
    )
    baseline = replay(plan, changed).rows[13].decision
    decision = replay(plan, _ordered([*changed, review])).rows[13].decision
    assert baseline.input_status == "eligible" and baseline.x == -1
    assert (
        decision.point.tape.reason is None and decision.point.tape.since == 9 * SECOND
    )
    assert decision.input_status == "unknown" and decision.x is None
    assert decision.inputs == decision.ready == ("M0",)
    assert decision.bins[-1] == replace(baseline.bins[-1], reason="unwitnessed_tape")
    assert "tape:history" in decision.reasons
    assert "tape:history_gap" not in decision.reasons


@pytest.mark.parametrize(
    ("lo", "hi", "reason"),
    [
        (DELAY, DELAY, "work:deadline_missed"),
        (DELAY - MS, DELAY + MS, "work:deadline_straddle"),
    ],
)
def test_deadline_reason_survives_without_eligible_f_work(
    temporal_cold, lo, hi, reason
):
    plan, source = temporal_cold
    prefix = tuple(_through_work(source, 3))
    baseline = replay(plan, prefix).rows[2].decision
    changed = [
        replace(event, lo=2 * STEP + lo, hi=2 * STEP + hi, lanes=("M0", "M1"))
        if isinstance(event, Work) and event.j == 2
        else event
        for event in prefix
    ]
    decision = replay(plan, _ordered(changed)).rows[2].decision
    assert baseline.inputs == baseline.ready == ("M0", "M1")
    assert decision.inputs == baseline.inputs and decision.bins == baseline.bins
    assert decision.input_status == "ineligible"
    assert decision.compute_status == "not_completed"
    assert decision.ready == () and decision.x is None
    assert decision.shadow_status == "not_applicable"
    assert reason in decision.reasons


def test_terminal_status_and_future_suffix_do_not_enter_earlier_prefix():
    plan, events = _cold()
    started = Engine(plan)
    interrupted = Engine(replace(plan, status="interrupted"))
    for event in _through_work(events, 13):
        assert started.push(event) == interrupted.push(event)
    before = started.finish().rows[13].decision
    assert before.x == -1
    assert interrupted.finish().rows[13].decision == before
    assert "interrupted" in interrupted.finish().issues


def test_chain_is_reproducible_and_binds_exact_events():
    plan, events = _cold()
    engine = Engine(plan)
    previous = None
    for seq, event in enumerate(_through_work(events, 1), 1):
        record = json.loads(engine.push(event, encode_event(event)))
        chain = record.pop("chain")
        assert sha256(canonical(record)).hexdigest() == chain
        assert record["seq"] == seq
        if previous is not None:
            assert record["previous"] == previous
        previous = chain
    assert engine.finish().prefix == previous


def test_invalid_event_permanently_fences_before_any_decision():
    engine = Engine(Plan())
    opened = Health(0, 0, "book", 1, 1, "open")
    engine.push(opened)
    before = engine.finish()
    with pytest.raises(EvidenceError):
        engine.push(book(100 * MS, 1), b"not-the-event")
    with pytest.raises(EvidenceError):
        engine.push(Work(50 * MS, 50 * MS, 0, 20 * MS))
    after = engine.finish()
    assert after.prefix == before.prefix and after.events == before.events
    assert all(row.decision is None for row in after.rows)
    assert "event_binding_mismatch" in after.issues


@pytest.mark.parametrize("status", ["unknown", "unstarted", "failed_start"])
def test_unstarted_attempt_keeps_every_unavailable_origin(status):
    run = replay(Plan(status=status), ())
    assert len(run.rows) == 360
    assert status in run.issues
    assert all(
        row.decision is None and not row.q and not row.joint and row.y is None
        for row in run.rows
    )


def test_compact_consumer_records_bind_sources_and_retain_actual_results():
    engine = Engine(Plan())
    events = (
        Health(0, 0, "book", 1, 1, "open"),
        book(100 * MS, 1),
        Work(150 * MS, 150 * MS, 0, 20 * MS),
        Mark(270 * MS, 270 * MS, 0),
    )
    records = []
    for seq, event in enumerate(events, 1):
        source = encode_event(event)
        raw = engine.push(event, source)
        record = json.loads(raw)
        assert raw == canonical(record)
        assert set(record) == {
            "seq",
            "previous",
            "source_sha256",
            "normalized",
            "decision",
            "point",
            "chain",
        }
        assert record["source_sha256"] == sha256(source).hexdigest()
        assert record["seq"] == seq
        if records:
            assert record["previous"] == records[-1]["chain"]
        records.append(record)
    row = engine.finish().rows[0]
    assert records[2]["decision"] == json.loads(canonical(row.decision))
    assert records[3]["point"] == json.loads(canonical(row.entry))
    assert records[1]["normalized"] is not None
    assert records[2]["normalized"] is None


def test_renewed_tape_does_not_reclassify_an_unwitnessed_quiet_bin():
    plan, events = _cold()
    changed = []
    health_seq = ordinal = 0
    for event in events:
        if isinstance(event, Health) and event.channel == "tape":
            # Last lease expires at 95s; assurance resumes only at 105s.
            if event.kind == "renew" and 93 * SECOND <= event.lo < 105 * SECOND:
                continue
            health_seq += 1
            event = replace(event, seq=health_seq)
        elif isinstance(event, Delivery) and event.channel == "tape":
            if 100 * SECOND <= event.lo < 110 * SECOND:
                continue
            ordinal += 1
            event = replace(event, ordinal=ordinal)
        changed.append(event)
    run = replay(plan, _renew(plan, changed))
    row = run.rows[13]
    decision = row.decision
    assert not run.issues
    assert decision.point.tape.reason is None
    assert decision.point.tape.since == 105 * SECOND
    assert any(value.reason == "unwitnessed_quiet" for value in decision.bins)
    assert decision.input_status == "unknown"
    assert "tape:history_gap" in decision.reasons
    assert decision.ready == row.scored == ("M0", "M1")
    assert row.q and not row.joint
    assert decision.x is None and decision.shadow_status == "not_applicable"
    assert run.rows[16].decision.input_status == "eligible"
    assert run.rows[16].joint


@pytest.mark.parametrize(
    ("channel", "start", "reason"),
    [
        ("book", 195 * SECOND, "score:K:book_lag_window"),
        ("book", 190 * SECOND - MS, "score:K:book_lag_window"),
        ("tape", 145 * SECOND, "score:K:tape_lag_window"),
        ("book", 189 * SECOND, None),
    ],
)
def test_recency_audit_uses_independent_book_and_tape_windows(channel, start, reason):
    plan, events = _cold()
    baseline = replay(plan, events).rows[25]
    review = Review(END + MS, END + MS, channel, start, start + MS, "old_history")
    run = replay(plan, _renew(plan, [*events, review]))
    row = run.rows[25]
    assert not run.issues
    assert baseline.scored == ("F", "M0", "M1", "M2", "K")
    assert row.decision == baseline.decision
    assert row.decision.x == 1
    assert row.q and row.joint and row.y == baseline.y
    if reason is None:
        # K needs book from the D-60 quote receipt, not D-110 tape history.
        assert row.scored == baseline.scored
        assert not row.reasons
    else:
        assert row.scored == ("F", "M0", "M1", "M2")
        assert row.reasons == (reason,)


def test_tape_application_across_a_does_not_taint_later_feature_bins():
    plan, events = _cold()
    baseline = replay(plan, events)
    cut = 13 * STEP + DELAY
    changed = [
        replace(
            event,
            received=cut - 10 * MS,
            published=cut - 9 * MS,
            lo=cut - MS,
            hi=cut + MS,
        )
        if isinstance(event, Delivery)
        and event.channel == "tape"
        and 13 * STEP <= event.lo < 14 * STEP
        else event
        for event in events
    ]
    run = replay(plan, _renew(plan, _ordered(changed)))
    assert not run.issues
    assert run.rows[13].decision == baseline.rows[13].decision
    for j in range(14, 19):
        decision = run.rows[j].decision
        expected = baseline.rows[j].decision
        assert decision.bins == expected.bins
        assert decision.input_status == "eligible"
        assert decision.ready == expected.ready
        assert decision.x == expected.x
        assert run.rows[j].joint


@pytest.mark.parametrize(
    ("lo", "hi", "status", "actual"),
    [
        (-MS, -MS, "unknown", False),
        (0, 0, "eligible", False),
        (MS, MS, "eligible", False),
        (-MS, MS, "unknown", False),
        (80 * MS, 80 * MS, "eligible", True),
    ],
)
def test_failure_cutoff_detection_is_separate_from_prior_onset(lo, hi, status, actual):
    plan, events = _cold()
    d = 13 * STEP
    fault_seq = 1 + sum(
        isinstance(event, Health) and event.channel == "tape" and event.lo < d + lo
        for event in events
    )
    changed = [
        replace(event, seq=event.seq + 1)
        if isinstance(event, Health) and event.channel == "tape" and event.lo >= d + lo
        else event
        for event in events
    ]
    changed.extend(
        (
            Health(d + lo, d + hi, "tape", 1, fault_seq, "fault", onset=d - 5 * MS),
            Callback(d + 100 * MS, d + 100 * MS, "tape", 1, fault_seq),
        )
    )
    run = replay(plan, _renew(plan, _ordered(changed)))
    row = run.rows[13]
    decision = row.decision
    assert not run.issues
    assert decision.input_status == status
    assert decision.x == (-1 if actual else None)
    assert row.q and not row.joint
    if actual:
        assert decision.trigger_status == "sell"
        assert "score:F:tape_history" in row.reasons
    elif status == "eligible":
        assert decision.shadow_status == "sell"
        assert "work:F:tape_interlock" in decision.reasons
        assert decision.ready == ("M0",)
    else:
        assert decision.shadow_status == "not_applicable"


def test_overdue_callback_fences_work_without_another_health_event():
    engine = Engine(Plan())
    engine.push(Health(0, 0, "tape", 1, 1, "open"))
    engine.push(Health(MS, MS, "tape", 1, 2, "fault", onset=0))
    before = engine.finish()
    at = MS + MAX_LAG + 1
    with pytest.raises(EvidenceError, match="^health_callback_lag$"):
        engine.push(Work(at, at, 0, 20 * MS))
    after = engine.finish()
    assert after.events == before.events and after.prefix == before.prefix
    assert after.rows[0].decision is None
    assert "health_callback_lag" in after.issues
    assert "missing_callback:tape:1:2" in after.issues


def test_callback_at_exact_maximum_lag_allows_subsequent_work():
    engine = Engine(Plan())
    engine.push(Health(0, 0, "tape", 1, 1, "open"))
    engine.push(Health(MS, MS, "tape", 1, 2, "fault", onset=0))
    at = MS + MAX_LAG
    engine.push(Callback(at, at, "tape", 1, 2))
    engine.push(Work(at + 1, at + 1, 0, 20 * MS))
    run = engine.finish()
    assert run.rows[0].decision is not None
    assert run.rows[0].decision.input_status == "unknown"
    assert "health_callback_lag" not in run.issues
    assert "missing_callback:tape:1:2" not in run.issues


def test_book_and_tape_audit_losses_are_independently_reported():
    plan, events = _cold()
    start = 13 * STEP + SECOND
    reviews = [
        Review(END + MS, END + MS, channel, start, start + MS, "path_gap")
        for channel in ("book", "tape")
    ]
    run = replay(plan, _renew(plan, [*events, *reviews]))
    row = run.rows[13]
    assert not run.issues
    assert row.decision.x == -1
    assert not row.q and not row.joint and row.y is None
    assert "score:F:book_path" in row.reasons
    assert "score:F:tape_history" in row.reasons
    assert row.f_input_audit == "supported"


@pytest.mark.parametrize("when", ["before", "during", "after", "straddle"])
@pytest.mark.parametrize(
    ("channel", "start", "excluded"),
    [
        ("tape", 245 * SECOND, ("F", "M1", "M2", "K")),
        ("tape", 205 * SECOND, ("F", "M2", "K")),
        ("tape", 145 * SECOND, ("K",)),
        ("book", 249 * SECOND + 700 * MS, ("F", "M0", "M1", "M2", "K")),
        ("book", 239 * SECOND + 700 * MS, ("M0", "M1", "M2", "K")),
        ("book", 189 * SECOND + 700 * MS, ("K",)),
    ],
)
def test_review_commit_controls_required_history_at_d_and_work(
    when, channel, start, excluded
):
    plan, events = fixture("cold")
    d = 25 * STEP
    prefix = list(_through_work(events, 26))
    at = {
        "before": d - 100 * MS,
        "during": d + 25 * MS,
        "after": d + 80 * MS,
        "straddle": d - MS,
    }[when]
    review = Review(
        at,
        d + MS if when == "straddle" else at,
        channel,
        start,
        start + MS,
        "known_gap",
    )
    run = replay(plan, _ordered([*prefix, review]))
    decision = run.rows[25].decision
    assert decision is not None
    expected = ("F", "M0", "M1", "M2", "K")
    if when != "after":
        expected = tuple(lane for lane in expected if lane not in excluded)
    assert decision.ready == expected
    if when in ("before", "straddle"):
        assert decision.inputs == expected
        assert decision.input_status == ("unknown" if "F" in excluded else "eligible")
    else:
        assert decision.inputs == ("F", "M0", "M1", "M2", "K")
        assert decision.input_status == "eligible"
    if channel == "tape" and start >= d - 5 * STEP:
        affected = (start - (d - 5 * STEP)) // STEP
        value = decision.bins[affected]
        assert value.count > 0 and value.buy + value.sell > 0
        assert value.reason == (
            "unwitnessed_tape" if when in ("before", "straddle") else None
        )
    if "F" in expected:
        assert decision.x == 1
    else:
        assert decision.x is None
        assert decision.shadow_status == (
            "buy" if when == "during" else "not_applicable"
        )
    # A post-completion declaration is not retroactive admission, but later D knows it.
    if channel == "tape" and start == 245 * SECOND:
        assert "F" not in run.rows[26].decision.inputs


@pytest.mark.parametrize("fresh_after_gap", [False, True])
def test_fresh_quote_requires_continuous_path_from_its_receipt(fresh_after_gap):
    plan, events = fixture("cold")
    d = 13 * STEP
    changed = []
    for event in _through_work(events, 13):
        if (
            isinstance(event, Health)
            and event.channel == "book"
            and event.kind == "renew"
            and 126 * SECOND <= event.lo <= 129 * SECOND
        ):
            continue
        if (
            fresh_after_gap
            and isinstance(event, Delivery)
            and event.channel == "book"
            and event.received == d - 400 * MS
        ):
            event = replace(
                event,
                received=d - 100 * MS,
                published=d - 99 * MS,
                lo=d - 98 * MS,
                hi=d - 98 * MS,
            )
        changed.append(event)
    resumed = d - 200 * MS
    changed.append(Health(resumed, resumed, "book", 1, 1, "renew"))
    ordered = _ordered(changed)
    seq = 0
    for index, event in enumerate(ordered):
        if isinstance(event, Health) and event.channel == "book":
            seq += 1
            ordered[index] = replace(event, seq=seq)
    row = replay(plan, ordered).rows[13]
    assert row.decision.point.touch.reason is None
    assert row.decision.point.book.since == resumed
    assert row.decision.point.book.reason == (None if fresh_after_gap else "quote_path")
    assert ("F" in row.decision.ready) == fresh_after_gap
    assert "M0" not in row.decision.ready
    assert row.decision.input_status == ("eligible" if fresh_after_gap else "unknown")


@pytest.mark.parametrize("straddle", [False, True])
def test_new_invalid_book_never_falls_back_to_previous_valid_levels(straddle):
    plan, events = fixture("cold")
    d = 13 * STEP
    changed = []
    ordinal = None
    for event in _through_work(events, 13):
        if (
            isinstance(event, Delivery)
            and event.channel == "book"
            and event.received == d - 400 * MS
        ):
            payload = json.loads(event.raw)
            payload["data"]["bbo"][1] = None
            event = replace(event, raw=json.dumps(payload).encode())
            ordinal = event.ordinal
            if straddle:
                event = replace(event, lo=d - MS, hi=d + MS)
        changed.append(event)
    decision = replay(plan, _ordered(changed)).rows[13].decision
    assert decision.x is None and not decision.ready
    assert decision.point.touch.reason is not None
    if straddle:
        assert decision.input_status == "unknown"
        assert decision.point.touch.bid is not None
        assert decision.point.touch.ask is not None
    else:
        assert decision.point.touch.ordinal == ordinal


def test_tied_completed_work_fault_and_reopen_cannot_certify_old_generation():
    plan, events = _cold()
    d = 13 * STEP
    sequence = sum(
        isinstance(event, Health) and event.channel == "book" and event.hi < d
        for event in events
    )
    changed = []
    for event in events:
        if isinstance(event, Work) and event.j == 13:
            event = replace(event, lo=d, hi=d, wake=d)
        elif isinstance(event, Health) and event.channel == "book" and event.lo >= d:
            event = replace(event, generation=2, seq=event.seq + 2)
        elif isinstance(event, Delivery) and event.channel == "book" and event.lo >= d:
            event = replace(event, generation=2)
        changed.append(event)
    changed.extend(
        (
            Health(d, d, "book", 1, sequence + 1, "fault", onset=d - 5 * MS),
            Health(d, d, "book", 2, sequence + 2, "open"),
            Callback(d + 20 * MS, d + 20 * MS, "book", 1, sequence + 1),
        )
    )
    row = replay(plan, _renew(plan, _ordered(changed))).rows[13]
    assert row.decision.x == -1 and row.decision.point.book.generation == 1
    assert row.entry.book.generation == 2
    assert not row.q and not row.joint and row.y is None
    assert row.f_input_audit == "impaired"


@pytest.mark.parametrize(
    ("start", "scored", "input_audit"),
    [
        (129 * SECOND + 700 * MS, (), "impaired"),
        (130 * SECOND + 150 * MS, (), "supported"),
        (119 * SECOND + 700 * MS, ("F",), "supported"),
    ],
)
def test_terminal_review_binds_each_original_quote_receipt(start, scored, input_audit):
    plan, events = _cold()
    review = Review(END + MS, END + MS, "book", start, start + MS, "receipt_gap")
    run = replay(plan, _renew(plan, [*events, review]))
    row = run.rows[13]
    assert not run.issues
    assert row.decision.x == -1
    assert row.scored == scored
    assert row.f_input_audit == input_audit
    assert row.q == bool(scored)


@pytest.mark.parametrize("later_gap", [False, True])
def test_quiet_audit_uses_exact_empty_bin_independently_of_ready_lanes(later_gap):
    plan, events = fixture("quiet")
    changed = []
    seq = 0
    for event in events:
        if later_gap and isinstance(event, Health) and event.channel == "tape":
            if event.kind == "renew" and event.lo == 216 * SECOND:
                continue
            seq += 1
            event = replace(event, seq=seq)
        changed.append(event)
    events = list(_renew(plan, changed))
    before = replay(plan, events)
    review = Review(END + MS, END + MS, "tape", 205 * SECOND, 206 * SECOND, "quiet_gap")
    after = replay(plan, _renew(plan, [*events, review]))
    assert not after.issues
    for j in range(21, 26):
        old, new = before.rows[j], after.rows[j]
        assert new.decision == old.decision
        assert old.quiet_audit == "confirmed" and new.quiet_audit == "impaired"
        assert old.decision.bins[25 - j].reason == "quiet_tape"
        if later_gap and j >= 22:
            assert old.decision.bins[26 - j].reason == "unwitnessed_tape"
            assert old.decision.input_status == "unknown"
        assert new.scored == old.scored and new.q
        assert new.audit_status == "impaired"
        assert new.f_input_audit == "not_applicable"
    assert after.rows[26].quiet_audit == "not_applicable"


@pytest.mark.parametrize(
    ("start", "stop", "affected"),
    [(119, 120, 11), (120, 121, 12), (121, 122, 12)],
)
def test_known_review_marks_only_affected_active_bins_without_erasing_counts(
    start, stop, affected
):
    plan, events = fixture("cold")
    prefix = list(_through_work(events, 18))
    before = replay(plan, prefix)
    at = 13 * STEP - 100 * MS
    review = Review(at, at, "tape", start * SECOND, stop * SECOND, "known_active_gap")
    after = replay(plan, _ordered([*prefix, review]))
    assert len(after.rows) == len(before.rows) == 360
    for j in range(13):
        assert after.rows[j].decision == before.rows[j].decision
    for j in range(13, 19):
        old, new = before.rows[j].decision, after.rows[j].decision
        expected = tuple(
            replace(value, reason="unwitnessed_tape") if index == affected else value
            for index, value in enumerate(old.bins, j - 5)
        )
        assert new.bins == expected
        if j - 5 <= affected < j:
            assert new.input_status == "unknown"
            assert new.x is None and new.shadow_status == "not_applicable"
            assert new.inputs == (("M0",) if affected == j - 1 else ("M0", "M1"))
        else:
            assert new.input_status == "eligible"
            assert new.inputs == tuple(lane for lane in old.inputs if lane != "K")
            assert new.x == old.x


def test_known_quiet_review_is_unknown_without_erasing_prior_observations():
    plan, events = fixture("quiet")
    prefix = list(_through_work(events, 25))
    before = replay(plan, prefix)
    at = 21 * STEP - 100 * MS
    review = Review(at, at, "tape", 205 * SECOND, 206 * SECOND, "known_quiet_gap")
    after = replay(plan, _ordered([*prefix, review]))
    for j in range(21):
        assert after.rows[j].decision == before.rows[j].decision
    for j in range(21, 26):
        old, new = before.rows[j].decision, after.rows[j].decision
        index = 25 - j
        assert old.bins[index].reason == "quiet_tape"
        assert new.bins[index] == replace(old.bins[index], reason="unwitnessed_quiet")
        assert new.input_status == "unknown"
        assert new.x is None and new.shadow_status == "not_applicable"
        assert after.rows[j].quiet_audit == "not_applicable"


@pytest.mark.parametrize("phase", [0, 1])
@pytest.mark.parametrize("source", ["healthy", "fault", "expired"])
@pytest.mark.parametrize("quote", ["fresh", "stale", "invalid", "missing"])
def test_quote_quality_does_not_replace_book_source_reason(phase, source, quote):
    d = STEP
    cut = d + phase * DELAY
    events = [Health(0, 0, "book", 1, 1, "open")]
    if source != "expired":
        at = cut - 2 * SECOND
        events.append(Health(at, at, "book", 1, 2, "renew"))
    if quote != "missing":
        receipt = cut - (SECOND if quote == "stale" else 100 * MS)
        events.append(book(receipt, 1, ask="63999" if quote == "invalid" else "64002"))
    if source == "fault":
        at = cut - 50 * MS
        events.extend(
            (
                Health(at, at, "book", 1, 3, "fault", onset=at),
                Callback(at + MS, at + MS, "book", 1, 3),
            )
        )
    events.extend(
        (
            Work(d + 50 * MS, d + 50 * MS, 1, d + 20 * MS),
            Mark(d + DELAY + 20 * MS, d + DELAY + 20 * MS, 1),
        )
    )
    row = replay(Plan(), _ordered(events)).rows[1]
    point = row.entry if phase else row.decision.point
    assert (
        point.book.reason
        == {
            "healthy": None,
            "fault": "fault",
            "expired": "lease_expired",
        }[source]
    )
    if quote == "fresh":
        assert point.touch.reason is None
    elif quote == "stale":
        assert point.touch.reason == "stale_book"
    else:
        assert point.touch.reason is not None


@pytest.mark.parametrize("phase", [0, 1])
@pytest.mark.parametrize("restriction", ["lease_gap", "review", "review_straddle"])
@pytest.mark.parametrize("fresh_after_gap", [False, True])
def test_receipt_path_is_frozen_at_d_and_a(phase, restriction, fresh_after_gap):
    d = STEP
    cut = d + phase * DELAY
    events = [
        Health(0, 0, "book", 1, 1, "open"),
        book(cut - 400 * MS, 1),
        Work(d + 50 * MS, d + 50 * MS, 1, d + 20 * MS),
        Mark(d + DELAY + 20 * MS, d + DELAY + 20 * MS, 1),
    ]
    renewed = cut - (200 * MS if restriction == "lease_gap" else 2 * SECOND)
    events.append(Health(renewed, renewed, "book", 1, 2, "renew"))
    if restriction != "lease_gap":
        lo = cut - (MS if restriction == "review_straddle" else 50 * MS)
        hi = cut + MS if restriction == "review_straddle" else lo
        events.append(
            Review(lo, hi, "book", cut - 300 * MS, cut - 250 * MS, "receipt_gap")
        )
    if fresh_after_gap:
        events.append(book(cut - 100 * MS, 2))
    row = replay(Plan(), _ordered(events)).rows[1]
    point = row.entry if phase else row.decision.point
    assert point.touch.reason is None
    assert point.touch.bid == 640000 and point.touch.ask == 640020
    assert point.touch.received == cut - (100 if fresh_after_gap else 400) * MS
    assert point.book.reason == (None if fresh_after_gap else "quote_path")


def test_missing_producer_end_preserves_actual_decisions_without_scores():
    plan, events = _cold()
    engine = Engine(plan)
    for event in events[:-1]:
        engine.push(event)
    incomplete = engine.finish()
    assert incomplete.issues == ("missing_producer_end",)
    assert incomplete.rows[13].decision.x == -1
    assert all(
        not row.q and not row.scored and row.y is None for row in incomplete.rows
    )
    assert incomplete.rows[13].f_input_audit == "integrity_unresolved"
    engine.push(events[-1])
    complete = engine.finish()
    assert not complete.issues and complete.rows[13].joint
    assert [row.decision for row in incomplete.rows] == [
        row.decision for row in complete.rows
    ]
    with pytest.raises(EvidenceError, match="event_after_producer_end"):
        engine.push(Review(END + MS, END + MS, "book", 0, MS, "late_suffix"))
    fenced = engine.finish()
    assert fenced.rows[13].decision == complete.rows[13].decision
    assert not fenced.rows[13].scored


@pytest.mark.parametrize("damage", ["count", "root", "omitted", "changed"])
def test_independent_producer_witness_rejects_transport_changes(damage):
    plan = Plan()
    source = [
        Review(END, END, "tape", 10 * SECOND, 11 * SECOND, "producer_first"),
        Review(END, END, "book", 20 * SECOND, 21 * SECOND, "producer_last"),
    ]
    events = list(witnessed(plan, source))
    if damage == "count":
        events[-1] = replace(events[-1], count=3)
    elif damage == "root":
        events[-1] = replace(events[-1], root="0" * 64)
    elif damage == "omitted":
        del events[-2]
    else:
        events[0] = replace(events[0], reason="transport_change")
    run = replay(plan, events)
    expected = (
        "producer_count_mismatch"
        if damage in ("count", "omitted")
        else "producer_root_mismatch"
    )
    assert expected in run.issues
    assert "missing_producer_end" in run.issues
    assert all(not row.scored for row in run.rows)
