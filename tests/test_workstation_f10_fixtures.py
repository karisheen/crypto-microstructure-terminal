"""Synthetic schedule and consumer-reconciled offline qualification examples."""

import json
from itertools import islice, takewhile

import pytest

from src.workstation.f10.replay import Engine, replay
from src.workstation.f10.schema import (
    DELAY,
    END,
    MS,
    SECOND,
    STEP,
    Callback,
    Delivery,
    Health,
    Mark,
    ProducerEnd,
    Review,
    Work,
)
from src.workstation.f10.support import summarize
from tools.flow_fixtures import SCENARIOS, book, fixture, trade, workload


def test_native_bbo_and_atomic_trade_array_are_real_raw_bytes():
    quote = book(100 * MS, 1, bid="64001", ask="64003")
    prints = trade(300 * MS, 1, side="A", count=3)
    assert (quote.published, quote.lo, quote.hi) == (
        100 * MS + MS // 2,
        101 * MS,
        101 * MS,
    )
    assert json.loads(quote.raw) == {
        "channel": "bbo",
        "data": {
            "coin": "BTC",
            "time": 100,
            "bbo": [
                {"px": "64001", "sz": "0.001", "n": 1},
                {"px": "64003", "sz": "0.001", "n": 1},
            ],
        },
    }
    wire = json.loads(prints.raw)
    assert wire["channel"] == "trades"
    assert len(wire["data"]) == 3
    assert {item["time"] for item in wire["data"]} == {300}
    assert {item["tid"] for item in wire["data"]} == {10000, 10001, 10002}
    assert {item["side"] for item in wire["data"]} == {"A"}
    assert all(
        set(item) == {"time", "coin", "tid", "side", "px", "sz"}
        for item in wire["data"]
    )
    assert prints.received < prints.published < prints.lo == prints.hi
    _, cold = fixture("cold")
    first_second = list(takewhile(lambda event: event.lo < SECOND, cold))
    updates = [
        event
        for event in first_second
        if isinstance(event, Delivery) and event.channel == "book"
    ]
    assert [event.received for event in updates] == [100 * MS, 600 * MS]
    assert (
        json.loads(updates[0].raw)["data"]["bbo"]
        != json.loads(updates[1].raw)["data"]["bbo"]
    )


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("cold", (358, 354, 353, 20, 20, 0)),
        ("lag-trap", (329, 325, 324, 20, 20, 0)),
        ("late", (358, 324, 324, 20, 20, 30)),
        ("combined", (354, 350, 345, 36, 32, 4)),
        ("recency-trap", (358, 334, 333, 20, 20, 0)),
    ],
)
def test_full_hour_reconciles_independent_schedule_counts(name, expected):
    run = replay(*fixture(name))
    report = summarize(run)
    assert not run.issues
    assert len(run.rows) == 360
    assert tuple(report[key] for key in ("Q", "F", "J", "T", "O", "L")) == expected
    assert report["U"] == 0
    assert report["by_side"]["buy"]["T"] == report["by_side"]["sell"]["T"]
    assert report["by_side"]["buy"]["L"] == report["by_side"]["sell"]["L"]
    if name == "recency-trap":
        assert report["support"]["H"]["scored"]["rows"] == 333
        assert report["support"]["H"]["scored"]["triggers_retained"] == 20
        assert report["support"]["K"]["scored"]["rows"] == 308
        assert report["support"]["K"]["scored"]["triggers_retained"] == 0


@pytest.mark.parametrize("loss", ["review_suffix", "producer_end", "review"])
def test_combined_transport_loss_cannot_certify_unaudited_outcomes(loss):
    plan, source = fixture("combined")
    # Commit the complete producer source before dropping transport evidence.
    events = list(source)
    assert isinstance(events[-1], ProducerEnd)
    if loss == "review_suffix":
        delivered = takewhile(lambda event: event.lo <= END, events)
    elif loss == "producer_end":
        delivered = (event for event in events if not isinstance(event, ProducerEnd))
    else:
        delivered = (event for event in events if not isinstance(event, Review))
    run = replay(plan, delivered)
    report = summarize(run)
    assert run.issues
    if loss != "review":
        assert "missing_producer_end" in run.issues
    assert len(run.rows) == 360
    assert report["T"] == 36
    assert report["O"] == report["J"] == report["Q"] == 0
    assert report["L"] == 4
    assert report["U"] == 0
    assert all(not row.joint and row.y is None for row in run.rows)


def test_unresolved_fixture_retains_an_input_eligible_unresolved_miss():
    run = replay(*fixture("unresolved"))
    report = summarize(run)
    assert not run.issues
    decision = run.rows[13].decision
    assert decision is not None
    assert decision.input_status == "eligible"
    assert decision.compute_status == "late"
    assert decision.shadow_status == "unresolved"
    assert decision.trigger_status == "unclassified"
    assert tuple(report[key] for key in ("Q", "F", "J", "T", "O", "L", "U")) == (
        358,
        353,
        352,
        19,
        19,
        0,
        1,
    )


def test_clustered_quotes_do_not_purchase_freshness_with_message_count():
    _, evidence = fixture("clustered")
    first_two_seconds = list(takewhile(lambda event: event.lo < 2 * SECOND, evidence))
    quotes = [
        event
        for event in first_two_seconds
        if isinstance(event, Delivery) and event.channel == "book"
    ]
    assert [event.received for event in quotes] == [
        300 * MS,
        450 * MS,
        600 * MS,
        750 * MS,
    ]
    # Four in each even second and none in the odd seconds: 4 * 1800 = 7200.
    report = summarize(replay(*fixture("clustered")))
    assert report["Q"] == 0
    assert report["F"] == 0


def test_startup_warmup_and_witnessed_quiet_are_not_zero_flow():
    run = replay(*fixture("quiet"))
    assert run.rows[5].decision.input_status != "eligible"
    assert run.rows[6].decision.input_status == "eligible"
    assert run.rows[21].decision.input_status == "ineligible"
    assert run.rows[26].decision.input_status == "eligible"
    assert run.rows[21].decision.trigger_status == "unclassified"


def test_late_shadow_is_not_an_on_time_trigger_and_last_horizon_is_missing():
    run = replay(*fixture("late"))
    assert run.rows[359].decision.compute_status == "late"
    assert run.rows[359].decision.shadow_status in {"buy", "sell"}
    assert not run.rows[359].joint
    assert run.rows[359].y is None
    assert run.rows[13].decision.compute_status == "on_time"


def test_fault_detection_reset_and_callback_are_separately_witnessed():
    base = 13 * STEP
    for name, detected, reset in (
        ("latched", base - 5 * MS, base + 120 * MS),
        ("race", base + 5 * MS, base + 10 * MS),
        ("lost-callback", base - 5 * MS, base + 120 * MS),
        ("after", base + 80 * MS, base + 120 * MS),
        ("unknown-onset", base + 80 * MS, base + 120 * MS),
    ):
        _, evidence = fixture(name)
        prefix = list(takewhile(lambda event: event.lo <= base + 300 * MS, evidence))
        relevant = [
            event
            for event in prefix
            if isinstance(event, (Health, Callback))
            and base - 10 * MS <= event.lo <= base + 150 * MS
        ]
        previous = [
            event
            for event in prefix
            if isinstance(event, Delivery)
            and event.channel == "tape"
            and event.lo < base
        ]
        resumed = [
            event
            for event in prefix
            if isinstance(event, Delivery)
            and event.channel == "tape"
            and event.lo >= base
        ]
        assert len(resumed) == 1
        assert (resumed[0].received, resumed[0].generation, resumed[0].ordinal) == (
            base + 200 * MS,
            2,
            previous[-1].ordinal + 1,
        )
        failure = next(
            event
            for event in relevant
            if isinstance(event, Health) and event.kind == "fault"
        )
        restart = next(
            event
            for event in relevant
            if isinstance(event, Health) and event.kind == "open"
        )
        callbacks = [event for event in relevant if isinstance(event, Callback)]
        assert failure.lo == detected
        assert failure.onset == (None if name == "unknown-onset" else base - 5 * MS)
        assert restart.lo == reset
        assert (failure.generation, restart.generation) == (1, 2)
        assert len(callbacks) == (0 if name == "lost-callback" else 1)
        if callbacks:
            assert (callbacks[0].generation, callbacks[0].seq) == (1, failure.seq)


@pytest.mark.parametrize("name", ["race", "latched"])
def test_failure_interlock_cannot_be_cleared_before_timer_wake(name):
    plan, events = fixture(name)
    engine = Engine(plan)
    for event in events:
        engine.push(event)
        if isinstance(event, Work) and event.j == 13:
            break
    decision = engine.finish().rows[13].decision
    assert decision is not None
    assert decision.compute_status != "on_time"
    assert decision.trigger_status == "unclassified"
    if name == "race":
        assert decision.input_status == "eligible"
        assert decision.shadow_status == "sell"
    else:
        assert decision.input_status != "eligible"
        assert decision.shadow_status == "not_applicable"


def test_late_detection_preserves_as_known_trigger_but_impairs_scoring():
    run = replay(*fixture("after"))
    assert run.rows[13].decision.trigger_status == "sell"
    assert run.rows[13].decision.compute_status == "on_time"
    assert not run.rows[13].joint
    assert summarize(run)["T"] == 20


def test_missing_callback_rejects_reconciliation_without_inventing_decisions():
    run = replay(*fixture("lost-callback"))
    assert any(issue.startswith("missing_callback:tape:1:") for issue in run.issues)
    assert len(run.rows) == 360
    assert run.rows[13].decision.input_status != "eligible"
    assert run.rows[13].decision.trigger_status == "unclassified"
    assert run.rows[13].decision.shadow_status == "not_applicable"


def test_unknown_fault_onset_hard_stops_after_preserving_prior_decision():
    run = replay(*fixture("unknown-onset"))
    assert "unknown_onset" in run.issues
    assert run.rows[13].decision.trigger_status == "sell"
    assert run.rows[14].decision is None


def test_failed_and_unstarted_attempts_retain_original_full_schedule():
    for name, status in (("unstarted", "unstarted"), ("failed-start", "failed_start")):
        plan, events = fixture(name, 4)
        assert plan.status == status
        assert next(iter(events), None) is None
        run = replay(*fixture(name, 4))
        assert len(run.rows) == 360
        assert run.issues
        assert summarize(run)["T"] == 0


def test_interruption_keeps_early_decisions_without_inventing_late_witnesses():
    plan, source = fixture("interrupted")
    events = list(source)
    assert not any(isinstance(event, ProducerEnd) for event in events)
    run = replay(plan, events)
    assert len(run.rows) == 360
    assert run.issues
    assert run.rows[13].decision is not None
    assert run.rows[13].decision.trigger_status == "sell"
    assert run.rows[36].decision is None
    assert run.rows[359].decision is None


def test_reconnect_and_late_reviews_do_not_modify_frozen_work_timestamps():
    _, events = fixture("combined", 0)
    reviews = []
    late = []
    marks = 0
    for event_count, event in enumerate(events):
        if isinstance(event, Review):
            reviews.append((event.start, event.stop, event.lo))
        elif isinstance(event, Work) and event.hi == event.j * STEP + DELAY + MS:
            late.append(event.j)
        elif isinstance(event, Mark):
            marks += 1
    assert late == [301, 309, 317, 325]
    assert reviews == [
        (j * STEP + SECOND, j * STEP + 2 * SECOND, END + (i + 1) * MS)
        for i, j in enumerate((13, 21, 29, 37))
    ]
    assert marks == 360
    assert isinstance(event, ProducerEnd)
    assert event.count == event_count
    assert event.lo == event.hi == reviews[-1][2]


def test_full_hour_workload_is_committed_after_both_channel_closes():
    closes = []
    for event_count, event in enumerate(workload(1, 1, 3600)):
        if isinstance(event, Health) and event.kind == "close":
            closes.append((event.channel, event.hi))
    assert closes == [("book", END), ("tape", END)]
    assert isinstance(event, ProducerEnd)
    assert event.count == event_count
    assert event.lo == event.hi == END


def test_workload_is_lazy_chronological_and_bursts_without_inventing_full_hour():
    stream = workload(2, 1, 2, burst_factor=3, burst_seconds=1)
    first = list(islice(stream, 4))
    assert first[0].lo == first[1].lo == 0
    assert [item.lo for item in first] == sorted(item.lo for item in first)
    remainder = list(stream)
    events = first + remainder
    assert all(a.hi <= b.lo for a, b in zip(events, events[1:]))
    assert (
        sum(
            isinstance(e, Delivery) and e.channel == "book" and e.lo < SECOND
            for e in events
        )
        == 6
    )
    assert (
        sum(
            isinstance(e, Delivery) and e.channel == "tape" and e.lo < SECOND
            for e in events
        )
        == 3
    )
    assert (
        sum(
            isinstance(e, Delivery) and e.channel == "book" and e.lo >= SECOND
            for e in events
        )
        == 2
    )
    assert all(not isinstance(e, Health) or e.kind != "close" for e in events)
    assert not any(isinstance(e, ProducerEnd) for e in events)
    with pytest.raises(ValueError):
        workload(1, 1, 3601)


def test_workload_allows_maximum_approved_stress_and_restores_base_rates():
    counts = {"book": [0, 0], "tape": [0, 0]}
    previous_hi = 0
    for event in workload(200, 100, 2, burst_factor=8, burst_seconds=1):
        assert previous_hi <= event.lo
        previous_hi = event.hi
        if isinstance(event, Delivery):
            counts[event.channel][event.lo // SECOND] += 1
        elif isinstance(event, Health):
            assert event.kind != "close"
    assert counts == {"book": [1600, 200], "tape": [800, 100]}


@pytest.mark.parametrize(
    "book_rate,tape_rate,seconds,burst_factor,burst_seconds",
    [
        (0, 1, 1, 1, 0),
        (-1, 1, 1, 1, 0),
        (201, 1, 1, 1, 0),
        (1, 0, 1, 1, 0),
        (1, -1, 1, 1, 0),
        (1, 101, 1, 1, 0),
        (1, 1, 0, 1, 0),
        (1, 1, 3601, 1, 0),
        (1, 1, 1, 0, 0),
        (1, 1, 1, 9, 0),
        (1, 1, 1, 1, -1),
        (1, 1, 1, 1, 2),
    ],
)
def test_workload_rejects_rates_and_bursts_outside_approved_envelope(
    book_rate, tape_rate, seconds, burst_factor, burst_seconds
):
    with pytest.raises(ValueError):
        workload(
            book_rate,
            tape_rate,
            seconds,
            burst_factor=burst_factor,
            burst_seconds=burst_seconds,
        )


@pytest.mark.parametrize("field", range(5))
@pytest.mark.parametrize("value", [True, False, 1.0, float("nan"), "1", None])
def test_workload_rejects_noninteger_inputs_before_generating_events(field, value):
    args = [1, 1, 1, 1, 0]
    args[field] = value
    with pytest.raises(ValueError, match="must be integers"):
        workload(
            args[0],
            args[1],
            args[2],
            burst_factor=args[3],
            burst_seconds=args[4],
        )


def test_fixture_names_and_slots_do_not_alias_attempt_identity():
    assert len(set(SCENARIOS)) == len(SCENARIOS)
    assert len({fixture("cold", slot)[0].session for slot in range(5)}) == 5
    with pytest.raises(ValueError):
        fixture("not-a-fixture")
