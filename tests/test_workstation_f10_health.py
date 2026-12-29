"""Synthetic local health witnesses: decisions and later audit are distinct."""

import pytest

from src.workstation.f10 import health as health_module
from src.workstation.f10.health import HealthBook
from src.workstation.f10.schema import (
    Callback,
    END,
    LEASE,
    MAX_LAG,
    MS,
    SECOND,
    EvidenceError,
    Health,
    Review,
)


def open_source(book, channel, at=0, generation=1, seq=1):
    book.apply(Health(at, at, channel, generation, seq, "open"))


def renew(book, channel, at, seq, stages=7, observed=None, generation=1):
    book.apply(
        Health(at, at, channel, generation, seq, "renew", stages, observed=observed)
    )


def test_each_stage_expires_independently_and_pong_never_renews():
    book = HealthBook()
    open_source(book, "book")
    open_source(book, "tape")
    renew(book, "book", 3 * SECOND, 2, stages=1)
    renew(book, "book", 4 * SECOND, 3, stages=2)
    book.apply(Health(4 * SECOND, 4 * SECOND, "book", 1, 4, "pong"))

    assert book.path("book", LEASE - 1).reason is None
    assert book.path("book", LEASE).reason == "lease_expired"
    assert book.path("tape", LEASE - 1).reason is None
    assert book.path("tape", LEASE).reason == "lease_expired"
    assert book.covers("book", 0, LEASE - 1)
    assert not book.covers("book", 0, LEASE)
    assert not book.covers("tape", LEASE, LEASE)

    renew(book, "book", 6 * SECOND, 5, stages=4)
    assert book.path("book", 6 * SECOND).reason is None
    assert book.path("book", 6 * SECOND).since == 6 * SECOND
    assert book.path("book", 6 * SECOND - 1).reason == "lease_expired"
    assert not book.covers("book", 4 * SECOND, 6 * SECOND)
    renew(book, "book", 7 * SECOND, 6, stages=1 | 2)
    assert book.path("book", 7 * SECOND).reason is None
    assert book.path("book", 7 * SECOND).since == 6 * SECOND
    assert book.path("book", 11 * SECOND).reason == "lease_expired"
    assert not book.covers("book", 4 * SECOND, 7 * SECOND)
    assert book.path("tape", 7 * SECOND).reason == "lease_expired"


def test_renewal_at_expiry_is_continuous_but_observation_cannot_backfill():
    book = HealthBook()
    open_source(book, "book")
    renew(book, "book", LEASE, 2)
    assert book.path("book", LEASE).since == 0
    assert book.covers("book", LEASE - 1, LEASE)
    # A delayed observation is only effective at its committed upper bound.
    renew(book, "book", 11 * SECOND, 3, observed=9 * SECOND)
    assert book.path("book", 10 * SECOND).reason == "lease_expired"
    assert book.path("book", 11 * SECOND).since == 11 * SECOND
    assert not book.covers("book", 10 * SECOND, 11 * SECOND)
    assert book.path("book", 14 * SECOND).reason == "lease_expired"


def test_latched_fault_fences_without_callback_and_late_onset_preserves_path():
    book = HealthBook()
    open_source(book, "book")
    open_source(book, "tape")
    at = SECOND
    assert book.path("book", at).reason is None  # Immutable earlier admission.
    book.apply(
        Health(at + 5 * MS, at + 5 * MS, "book", 1, 2, "fault", onset=at - 5 * MS)
    )
    assert book.path("book", at).reason is None
    assert book.path("book", at + 5 * MS).reason is not None
    assert not book.covers("book", at, at)
    assert book.covers("book", at - 6 * MS, at - 6 * MS)
    assert book.path("tape", at + 5 * MS).reason is None
    assert book.covers("tape", at - 5 * MS, at + 5 * MS)
    assert "missing_callback:book:1:2" in book.issues()

    book.apply(Callback(at + 100 * MS, at + 100 * MS, "book", 1, 2))
    assert "missing_callback:book:1:2" not in book.issues()
    assert book.path("book", at + 100 * MS).reason is not None
    with pytest.raises(EvidenceError):
        book.apply(Callback(at + 101 * MS, at + 101 * MS, "book", 1, 2))


def test_failure_at_cut_and_failure_commit_bracket_fence_admission():
    book = HealthBook()
    open_source(book, "book")
    book.apply(
        Health(
            SECOND - 5 * MS,
            SECOND + 5 * MS,
            "book",
            1,
            2,
            "fault",
            onset=SECOND - 5 * MS,
        )
    )
    assert book.path("book", SECOND).reason is not None
    assert not book.covers("book", SECOND, SECOND)
    assert book.path("book", SECOND - 6 * MS).reason is None


def test_reconnect_resets_only_known_fault_and_not_callback_identity():
    book = HealthBook()
    open_source(book, "book")
    open_source(book, "tape")
    book.apply(Health(SECOND, SECOND, "book", 1, 2, "fault", onset=SECOND))
    open_source(book, "book", 2 * SECOND, generation=2, seq=3)
    assert book.path("book", 2 * SECOND).generation == 2
    assert book.path("book", 2 * SECOND).since == 2 * SECOND
    assert book.path("book", SECOND).reason == "fault"
    assert not book.covers("book", SECOND - 1, 2 * SECOND)
    assert book.covers("book", 2 * SECOND, 2 * SECOND)
    assert book.path("tape", 2 * SECOND).generation == 1
    with pytest.raises(EvidenceError):
        book.apply(Callback(3 * SECOND, 3 * SECOND, "book", 2, 2))
    book.apply(Callback(3 * SECOND, 3 * SECOND, "book", 1, 2))
    assert not any(issue.startswith("missing_callback") for issue in book.issues())
    with pytest.raises(EvidenceError):
        open_source(book, "book", 4 * SECOND, generation=3, seq=4)


@pytest.mark.parametrize("reconnect", (False, True))
@pytest.mark.parametrize("stages", (0, 1, 7))
@pytest.mark.parametrize("observed", (None, 2 * SECOND))
def test_open_observation_must_equal_reset_lower_bound(reconnect, stages, observed):
    book = HealthBook()
    generation, seq = 1, 1
    if reconnect:
        open_source(book, "book")
        book.apply(Health(SECOND, SECOND, "book", 1, 2, "fault", onset=SECOND))
        generation, seq = 2, 3
    earlier = book.path("book", SECOND - 1)
    lo, hi = 2 * SECOND, 2 * SECOND + 100 * MS
    with pytest.raises(EvidenceError, match="health_observed_generation"):
        book.apply(
            Health(lo, hi, "book", generation, seq, "open", stages, observed=lo - 1)
        )
    assert book.path("book", hi) == book.path("book", lo - 1)

    # A rejected open must not consume its generation, sequence or reset state.
    book.apply(
        Health(lo, hi, "book", generation, seq, "open", stages, observed=observed)
    )
    current = book.path("book", hi)
    assert current.generation == generation
    if stages == 7:
        assert current.reason is None
        assert current.since == hi
        assert current.until == lo + LEASE
        assert book.covers("book", hi, lo + LEASE - 1)
        assert not book.covers("book", hi, lo + LEASE)
    else:
        assert current.reason == "lease_expired"
        assert not book.covers("book", hi, hi)
    assert book.path("book", SECOND - 1) == earlier
    assert not book.covers("book", lo, hi)
    if reconnect:
        # Reset before the old fault's callback does not borrow its identity.
        assert "missing_callback:book:1:2" in book.issues()
        book.apply(Callback(hi + MS, hi + MS, "book", 1, 2))
        assert "missing_callback:book:1:2" not in book.issues()
        assert book.path("book", hi + MS) == current


@pytest.mark.parametrize("stages", (1, 2, 4, 7))
@pytest.mark.parametrize("offset", (-1, 0, MS))
def test_renew_observation_is_bounded_by_reset_upper_bound(stages, offset):
    book = HealthBook()
    open_source(book, "book")
    earlier = book.path("book", SECOND - 1)
    book.apply(Health(SECOND, SECOND, "book", 1, 2, "fault", onset=SECOND))
    book.apply(Callback(SECOND + MS, SECOND + MS, "book", 1, 2))
    reset_lo, reset_hi = 2 * SECOND, 2 * SECOND + 100 * MS
    book.apply(Health(reset_lo, reset_hi, "book", 2, 3, "open", 0))
    lo, hi = reset_hi + 100 * MS, reset_hi + 150 * MS
    observed = reset_hi + offset
    event = Health(lo, hi, "book", 2, 4, "renew", stages, observed=observed)
    if offset < 0:
        with pytest.raises(EvidenceError, match="health_observed_generation"):
            book.apply(event)
        assert book.path("book", hi).reason == "lease_expired"
        assert not book.covers("book", reset_hi, hi)
        # Inclusive equality is valid, without consuming the rejected sequence.
        observed = reset_hi
        event = Health(lo, hi, "book", 2, 4, "renew", stages, observed=observed)
    book.apply(event)
    if stages != 7:
        assert book.path("book", hi).reason == "lease_expired"
        assert not book.covers("book", hi, hi)
        hi += MS
        renew(book, "book", hi, 5, stages=7 ^ stages, observed=observed, generation=2)
    path = book.path("book", hi)
    assert path.generation == 2
    assert path.since == hi
    assert path.until == observed + LEASE
    assert path.reason is None
    assert book.covers("book", hi, observed + LEASE - 1)
    assert not book.covers("book", hi, observed + LEASE)
    assert book.path("book", hi - 1).reason == "lease_expired"
    assert not book.covers("book", reset_hi, hi)
    assert not book.covers("book", SECOND - 1, hi)
    assert book.path("book", SECOND - 1) == earlier
    assert book.covers("book", 0, SECOND - 1)


def test_delayed_old_progress_after_reset_cannot_restore_previous_generation():
    book = HealthBook()
    open_source(book, "book")
    earlier = book.path("book", SECOND - 1)
    book.apply(Health(SECOND, SECOND, "book", 1, 2, "fault", onset=SECOND))
    book.apply(Health(SECOND + 100 * MS, SECOND + 100 * MS, "book", 2, 3, "open", 1))
    cut = SECOND + 200 * MS
    frozen = book.path("book", cut)
    assert frozen.reason == "lease_expired"
    # The generation reset precedes this consumer wake, but the progress is old.
    wake = cut + 50 * MS
    with pytest.raises(EvidenceError, match="health_observed_generation"):
        renew(book, "book", wake, 4, stages=6, observed=SECOND - 1, generation=2)
    with pytest.raises(EvidenceError, match="health_generation"):
        renew(book, "book", wake, 4, stages=6, generation=1)
    renew(book, "book", wake, 4, stages=6, observed=SECOND + 100 * MS, generation=2)
    book.apply(Callback(wake + MS, wake + MS, "book", 1, 2))

    assert book.path("book", cut) == frozen
    assert book.path("book", wake).generation == 2
    assert book.path("book", wake).since == wake
    assert book.covers("book", wake, wake)
    assert not book.covers("book", cut, wake)
    assert not book.covers("book", SECOND - 1, wake)
    assert book.path("book", SECOND - 1) == earlier
    assert book.covers("book", 0, SECOND - 1)


def test_reviews_only_restrict_audit_in_their_half_open_range():
    book = HealthBook()
    open_source(book, "book")
    open_source(book, "tape")
    book.apply(Review(4 * SECOND, 4 * SECOND, "book", SECOND, 2 * SECOND, "gap"))
    assert book.path("book", SECOND).reason is None
    assert book.covers("book", SECOND - 1, SECOND - 1)
    assert not book.covers("book", SECOND, SECOND)
    assert not book.covers("book", SECOND - 1, SECOND)
    assert book.covers("book", 2 * SECOND, 2 * SECOND)
    assert book.covers("tape", SECOND, 2 * SECOND)


def test_unknown_onset_and_loss_hard_stop_at_detection_without_erasing_path():
    for kind, onset, reason in (
        ("fault", None, "unknown_onset"),
        ("loss", SECOND, "loss"),
        ("clock", SECOND, "clock"),
    ):
        book = HealthBook()
        open_source(book, "book")
        earlier = book.path("book", SECOND - 1)
        with pytest.raises(EvidenceError, match=reason):
            book.apply(Health(SECOND, SECOND, "book", 1, 2, kind, onset=onset))
        assert book.path("book", SECOND - 1) == earlier
        if onset is None:
            assert not book.covers("book", SECOND - 1, SECOND - 1)
        else:
            assert book.covers("book", SECOND - 1, SECOND - 1)
        assert reason in book.issues()
        assert "missing_callback:book:1:2" in book.issues()
        book.apply(Callback(2 * SECOND, 2 * SECOND, "book", 1, 2))
        assert "missing_callback:book:1:2" not in book.issues()
        with pytest.raises(EvidenceError):
            open_source(book, "book", 3 * SECOND, generation=2, seq=3)


def test_missing_ids_channel_sequence_and_close_evidence():
    book = HealthBook()
    open_source(book, "book")
    with pytest.raises(EvidenceError):
        book.apply(Callback(SECOND, SECOND, "book", 1, 1))
    with pytest.raises(EvidenceError):
        renew(book, "book", SECOND, 3)
    with pytest.raises(EvidenceError):
        renew(book, "book", SECOND, 2, generation=2)
    with pytest.raises(EvidenceError):
        book.path("unknown", 0)
    assert book.path("tape", SECOND).reason == "not_open"
    assert "missing_close:book" in book.issues()
    book.apply(Health(END + MS, END + MS, "book", 1, 2, "close"))
    assert book.issues() == ()
    assert book.path("book", END).reason is not None
    assert not book.covers("book", END, END)


def test_lease_extension_does_not_backdate_historical_expiry():
    book = HealthBook()
    open_source(book, "book")
    earlier = book.path("book", SECOND)
    renew(book, "book", 3 * SECOND, 2)
    assert earlier.until == LEASE
    assert book.path("book", SECOND) == earlier
    assert book.path("book", 3 * SECOND - 1) == earlier
    extended = book.path("book", 3 * SECOND)
    assert extended.since == 0
    assert extended.until == 3 * SECOND + LEASE
    assert book.covers("book", 0, 7 * SECOND)

    book.apply(Health(4 * SECOND, 4 * SECOND, "book", 1, 3, "fault", onset=2 * SECOND))
    assert book.path("book", SECOND) == earlier
    assert book.path("book", 3 * SECOND) == extended
    assert not book.covers("book", 3 * SECOND, 3 * SECOND)


def test_terminal_close_does_not_shorten_earlier_lease_evidence():
    book = HealthBook()
    open_source(book, "book", END - 2 * SECOND)
    earlier = book.path("book", END - SECOND)
    book.apply(Health(END + MS, END + MS, "book", 1, 2, "close"))
    assert earlier.until == END + 3 * SECOND
    assert book.path("book", END - SECOND) == earlier
    assert book.path("book", END).reason == "closed"
    assert book.covers("book", END - SECOND, END - 1)
    assert not book.covers("book", END - SECOND, END)


@pytest.mark.parametrize("reconnect", (False, True))
def test_callback_upper_bound_over_budget_remains_missing_across_generations(reconnect):
    book = HealthBook()
    open_source(book, "book")
    earlier = book.path("book", SECOND - 1)
    book.apply(Health(SECOND, SECOND, "book", 1, 2, "fault", onset=SECOND))
    if reconnect:
        open_source(book, "book", 2 * SECOND, generation=2, seq=3)
    deadline = SECOND + MAX_LAG
    with pytest.raises(EvidenceError, match="health_callback_lag"):
        book.apply(Callback(deadline, deadline + 1, "book", 1, 2))
    assert book.path("book", SECOND - 1) == earlier
    assert "health_callback_lag" in book.issues()
    assert "missing_callback:book:1:2" in book.issues()
    with pytest.raises(EvidenceError, match="health_stopped"):
        renew(
            book,
            "book",
            4 * SECOND,
            4 if reconnect else 3,
            generation=2 if reconnect else 1,
        )


@pytest.mark.parametrize("reconnect", (False, True))
def test_consumer_time_alone_fences_missing_callback_without_rewriting_paths(reconnect):
    book = HealthBook()
    open_source(book, "book")
    earlier = book.path("book", SECOND - 1)
    book.apply(Health(SECOND, SECOND, "book", 1, 2, "fault", onset=SECOND))
    if reconnect:
        open_source(book, "book", 2 * SECOND, generation=2, seq=3)
    deadline = SECOND + MAX_LAG
    book.advance(deadline)
    assert "health_callback_lag" not in book.issues()
    with pytest.raises(EvidenceError, match="health_callback_lag"):
        book.advance(deadline + 1)
    assert "health_callback_lag" in book.issues()
    assert "missing_callback:book:1:2" in book.issues()
    assert book.path("book", SECOND - 1) == earlier
    with pytest.raises(EvidenceError, match="health_callback_lag"):
        book.apply(Callback(deadline + 2, deadline + 2, "book", 1, 2))


def test_callback_at_deadline_does_not_fence_later_consumer_time():
    book = HealthBook()
    open_source(book, "book")
    book.apply(Health(SECOND, SECOND, "book", 1, 2, "fault", onset=SECOND))
    deadline = SECOND + MAX_LAG
    book.advance(deadline)
    book.apply(Callback(deadline, deadline, "book", 1, 2))
    book.advance(deadline + 1)
    assert "health_callback_lag" not in book.issues()
    assert "missing_callback:book:1:2" not in book.issues()


def test_unrelated_channel_progress_cannot_hide_overdue_callback():
    book = HealthBook()
    open_source(book, "book")
    open_source(book, "tape")
    book.apply(Health(SECOND, SECOND, "book", 1, 2, "fault", onset=SECOND))
    with pytest.raises(EvidenceError, match="health_callback_lag"):
        renew(book, "tape", SECOND + MAX_LAG + 1, 2)
    assert "missing_callback:book:1:2" in book.issues()
    assert "health_callback_lag" in book.issues()


def test_control_capacity_refusal_is_irreversible(monkeypatch):
    monkeypatch.setattr(health_module, "_MAX_CONTROL", 2)
    book = HealthBook()
    open_source(book, "book")
    earlier = book.path("book", 0)
    book.apply(Review(SECOND, SECOND, "book", 1, 2, "gap"))
    with pytest.raises(EvidenceError, match="health_control_limit"):
        book.apply(Review(SECOND, SECOND, "book", 3, 4, "gap"))
    assert "health_control_limit" in book.issues()
    assert book.path("book", 0) == earlier
    with pytest.raises(EvidenceError, match="health_stopped"):
        renew(book, "book", 2 * SECOND, 2)


def test_pending_capacity_preserves_unknown_onset_hard_stop(monkeypatch):
    monkeypatch.setattr(health_module, "_MAX_PENDING", 1)
    book = HealthBook()
    open_source(book, "book")
    book.apply(Health(SECOND, SECOND, "book", 1, 2, "fault", onset=SECOND))
    with pytest.raises(EvidenceError, match="health_pending_limit"):
        book.apply(Health(SECOND + MS, SECOND + MS, "book", 1, 3, "fault"))
    assert "unknown_onset" in book.issues()
    assert "health_pending_limit" in book.issues()
    assert "missing_callback:book:1:2" in book.issues()
    assert not book.covers("book", 0, 0)
    with pytest.raises(EvidenceError, match="health_stopped"):
        open_source(book, "book", 2 * SECOND, generation=2, seq=4)


@pytest.mark.parametrize(
    ("limit", "value", "ranges", "reason"),
    (
        ("_MAX_INTERVALS", 2, ((1, 2), (3, 4), (5, 6)), "health_interval_limit"),
        (
            "_MAX_INTERVAL_WORK",
            16,
            ((30, 31), (20, 21), (10, 11)),
            "health_interval_work",
        ),
    ),
)
def test_review_capacity_refuses_without_discarding_prior_restrictions(
    monkeypatch, limit, value, ranges, reason
):
    monkeypatch.setattr(health_module, limit, value)
    book = HealthBook()
    open_source(book, "book")
    earlier = book.path("book", 0)
    for start, stop in ranges[:-1]:
        book.apply(Review(SECOND, SECOND, "book", start, stop, "gap"))
    start, stop = ranges[-1]
    with pytest.raises(EvidenceError, match=reason):
        book.apply(Review(SECOND, SECOND, "book", start, stop, "gap"))
    assert reason in book.issues()
    assert book.path("book", 0) == earlier
    for start, stop in ranges[:-1]:
        assert not book.covers("book", start, stop - 1)
    with pytest.raises(EvidenceError, match="health_stopped"):
        renew(book, "book", 2 * SECOND, 2)


def test_final_review_restricts_history_without_changing_prior_path():
    book = HealthBook()
    open_source(book, "book")
    before = book.path("book", SECOND)
    assert book.covers("book", SECOND, SECOND)
    book.apply(Health(END, END, "book", 1, 2, "close"))
    book.apply(Review(END + MS, END + MS, "book", SECOND, 2 * SECOND, "gap"))
    assert book.path("book", SECOND) == before
    assert not book.covers("book", SECOND, SECOND)
    assert book.covers("book", 2 * SECOND, 2 * SECOND)
    assert book.issues() == ()
