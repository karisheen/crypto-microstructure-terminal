"""One-pass synthetic replay; decisions never depend on the terminal audit."""

from collections.abc import Iterable, Iterator
from dataclasses import dataclass, replace
from fractions import Fraction
from hashlib import sha256

from .health import HealthBook
from .market import Market, burst
from .schema import (
    DELAY,
    LANES,
    SLOTS,
    STEP,
    Bin,
    Callback,
    Decision,
    Delivery,
    Event,
    EvidenceError,
    Health,
    Mark,
    Path,
    Plan,
    Point,
    ProducerEnd,
    Review,
    Row,
    Run,
    Touch,
    Work,
    canonical,
    encode_event,
    scope,
)


def _spans(path: Path, start: int, stop: int) -> bool:
    return (
        start >= 0
        and path.reason is None
        and path.since is not None
        and path.until is not None
        and path.since <= start <= stop < path.until
    )


def _active(value: Bin) -> bool:
    return value.reason is None and value.count > 0 and value.buy + value.sell > 0


def _direction(value: int) -> str:
    return "buy" if value > 0 else "sell" if value < 0 else "nontrigger"


@dataclass(frozen=True, slots=True)
class _TapeWindows:
    latest: int
    full: int
    historic: int | None


@dataclass(frozen=True, slots=True)
class _Inputs:
    point: Point
    bins: tuple[Bin, ...]
    tape: _TapeWindows
    eligible: tuple[str, ...]
    status: str
    reasons: tuple[str, ...]
    lag_touch: Touch | None
    lag_x: int | None


class Engine:
    """Serialized offline evidence consumer, with bounded scheduled snapshots."""

    def __init__(self, plan: Plan) -> None:
        self.plan = plan
        self.market = Market()
        self.health = HealthBook()
        self._producer = sha256(canonical(scope(plan)))
        self._prefix = self._producer.hexdigest()
        self._ended = False
        self._seq = 0
        self._last_hi = 0
        self._next_cut = 0
        self._inputs: list[_Inputs | None] = [None] * SLOTS
        self._points: list[Point | None] = [None] * SLOTS
        self._decisions: list[Decision | None] = [None] * SLOTS
        self._marks: list[Point | None] = [None] * SLOTS
        self._failure: str | None = None
        self._tape_opened_at: int | None = None

    def push(self, event: Event, raw: bytes | None = None) -> bytes:
        """Publish exactly one canonical record, or permanently fence this engine."""
        if self._failure is not None:
            raise EvidenceError(self._failure)
        try:
            return self._push(event, raw)
        except EvidenceError as exc:
            self._failure = str(exc)
            raise

    def _push(self, event: Event, raw: bytes | None) -> bytes:
        encoded = encode_event(event)
        if self.plan.status in ("unknown", "unstarted", "failed_start"):
            raise EvidenceError("session_not_started")
        if self._ended:
            raise EvidenceError("event_after_producer_end")
        if raw is not None and (not isinstance(raw, bytes) or raw != encoded):
            raise EvidenceError("event_binding_mismatch")
        if event.lo < self._last_hi:
            raise EvidenceError("overlapping_commits")
        if isinstance(event, Work) and self._decisions[event.j] is not None:
            raise EvidenceError("duplicate_work")
        if isinstance(event, Mark) and self._marks[event.j] is not None:
            raise EvidenceError("duplicate_mark")
        if isinstance(event, ProducerEnd):
            if event.count != self._seq:
                raise EvidenceError("producer_count_mismatch")
            if event.root != self._producer.hexdigest():
                raise EvidenceError("producer_root_mismatch")

        self.health.advance(event.hi)
        self._advance(event)
        normalized: str | None = None
        decision: Decision | None = None
        point: Point | None = None
        if isinstance(event, Delivery):
            normalized = self.market.apply(event)
        elif isinstance(event, (Health, Callback, Review)):
            self.health.apply(event)
            if isinstance(event, Health) and event.kind == "open":
                self.market.reset(event.channel, event.generation, event.hi)
                if event.channel == "tape":
                    self._tape_opened_at = event.hi
        elif isinstance(event, Work):
            decision = self._work(event)
        elif isinstance(event, Mark):
            point = self._points[event.j]
            if point is None:
                raise EvidenceError("missing_mark_cut")

        body = {
            "seq": self._seq + 1,
            "previous": self._prefix,
            "source_sha256": sha256(encoded).hexdigest(),
            "normalized": normalized,
            "decision": decision,
            "point": point,
        }
        serialized = canonical(body)
        chain = sha256(serialized).hexdigest()
        # "chain" sorts before every body key; retain the one canonical body.
        record = b"".join(
            (
                b'{"chain":"',
                chain.encode("ascii"),
                b'",',
                memoryview(serialized)[1:],
            )
        )
        if decision is not None:
            self._decisions[decision.j] = decision
        if isinstance(event, Mark):
            self._marks[event.j] = point
        if isinstance(event, ProducerEnd):
            self._ended = True
        else:
            self._producer.update(len(encoded).to_bytes(4, "big"))
            self._producer.update(encoded)
        self._prefix = chain
        self._seq += 1
        self._last_hi = event.hi
        return record

    def _advance(self, event: Event) -> None:
        while self._next_cut < 2 * SLOTS:
            j, phase = divmod(self._next_cut, 2)
            cut = j * STEP + phase * DELAY
            if cut > event.hi:
                return
            uncertain = event.lo < cut <= event.hi
            if (
                uncertain
                and isinstance(event, Delivery)
                and (event.channel == "book" or not phase)
            ):
                # A is a quote observation, not a tape-bin boundary.
                self.market.ambiguous(event, cut)
            book = self.health.path("book", cut)
            tape = self.health.path("tape", cut)
            if uncertain and isinstance(event, Health) and event.kind != "pong":
                if event.channel == "book":
                    book = replace(book, reason="ambiguous_health")
                else:
                    tape = replace(tape, reason="ambiguous_health")
            point = Point(
                cut,
                self._prefix,
                self._seq,
                self.market.touch(cut),
                book,
                tape,
                self.market.stale(cut),
            )
            review = event if uncertain and isinstance(event, Review) else None
            if point.touch.reason is None and not self._quote(point, cut, review):
                point = replace(
                    point,
                    book=replace(point.book, reason=point.book.reason or "quote_path"),
                )
            if phase:
                self._points[j] = point
            else:
                self._inputs[j] = self._freeze(j, point, review)
            self._next_cut += 1

    def _covered(
        self,
        point: Point,
        channel: str,
        start: int | None,
        stop: int,
        review: Review | None = None,
    ) -> bool:
        """One frozen generation, original receipt/history, and processed prefix."""
        path = point.book if channel == "book" else point.tape
        return (
            start is not None
            and _spans(path, start, point.cut)
            and not (
                review is not None
                and review.channel == channel
                and review.start <= stop
                and start < review.stop
            )
            and self.health.path(channel, point.cut).generation == path.generation
            and self.health.covers(channel, start, stop)
        )

    def _quote(self, point: Point, stop: int, review: Review | None = None) -> bool:
        return point.touch.reason is None and self._covered(
            point, "book", point.touch.received, stop, review
        )

    def _windows(
        self, j: int, point: Point, lag: Touch | None, tape: _TapeWindows, lane: str
    ) -> Iterator[tuple[str, int | None, str]]:
        """Required lane paths; use the selected quote's receipt, never its cut."""
        yield "book", point.touch.received, "book_path"
        if lane != "F":
            yield "book", lag.received if lag is not None else None, "book_lag_quote"
        if lane == "K":
            historic = self._decisions[j - 6] if j >= 6 else None
            yield (
                "book",
                historic.point.touch.received if historic is not None else None,
                "book_lag_window",
            )
        if lane != "M0":
            yield "tape", tape.latest if lane == "M1" else tape.full, "tape_history"
            if lane == "K":
                yield "tape", tape.historic, "tape_lag_window"

    def _losses(
        self,
        j: int,
        point: Point,
        lag: Touch | None,
        tape: _TapeWindows,
        lane: str,
        stop: int,
        review: Review | None = None,
    ) -> tuple[str, ...]:
        return tuple(
            reason
            for channel, start, reason in self._windows(j, point, lag, tape, lane)
            if not self._covered(point, channel, start, stop, review)
        )

    def _bin_covered(
        self,
        point: Point,
        left: int,
        review: Review | None = None,
        *,
        start: int | None = None,
    ) -> bool:
        right = left + STEP
        start = left if start is None else start
        return (
            not (
                review is not None
                and review.channel == "tape"
                and review.start < right
                and start < review.stop
            )
            and self.health.path("tape", start).generation == point.tape.generation
            and self.health.covers("tape", start, right - 1)
        )

    def _freeze(self, j: int, point: Point, review: Review | None = None) -> _Inputs:
        d = point.cut
        bins = self.market.bins(j)
        starts = self.market._bin_starts(j)
        historic_inputs = self._inputs[j - 6] if j >= 6 else None
        tape_windows = _TapeWindows(
            starts[-1] if starts else d - STEP,
            min(d - 5 * STEP, min(starts, default=d)),
            historic_inputs.tape.full if historic_inputs is not None else None,
        )
        for index, value in enumerate(bins):
            if (
                value.reason == "quiet_tape" or _active(value)
            ) and not self._bin_covered(
                point,
                (max(0, j - 5) + index) * STEP,
                review,
                start=starts[index],
            ):
                bins = (
                    *bins[:index],
                    replace(
                        value,
                        reason=(
                            "unwitnessed_quiet"
                            if value.reason == "quiet_tape"
                            else "unwitnessed_tape"
                        ),
                    ),
                    *bins[index + 1 :],
                )
        book = point.touch.reason is None and point.book.reason is None
        tape = self._covered(point, "tape", tape_windows.full, d, review)
        tape_gap = (
            not tape
            and point.tape.reason is None
            and point.tape.since is not None
            and self._tape_opened_at is not None
            and point.tape.since > self._tape_opened_at
            and tape_windows.full < point.tape.since
        )
        full = len(bins) == 5 and all(_active(value) for value in bins)
        f = book and tape and full
        prior = self._inputs[j - 1] if j else None
        lag_touch = prior.point.touch if prior is not None else None
        m0 = (
            book
            and prior is not None
            and prior.point.touch.reason is None
            and self._quote(prior.point, d, review)
            and prior.point.book.generation == point.book.generation
            and not self._losses(j, point, lag_touch, tape_windows, "M0", d, review)
        )
        m1 = (
            m0
            and bool(bins)
            and _active(bins[-1])
            and not self._losses(j, point, lag_touch, tape_windows, "M1", d, review)
        )
        m2 = m0 and f
        historic = self._decisions[j - 6] if j >= 6 else None
        lag_x = None
        if (
            historic is not None
            and historic.x is not None
            and historic.point.book.generation == point.book.generation
            and historic.point.tape.generation == point.tape.generation
            and not self._losses(j, point, lag_touch, tape_windows, "K", d, review)
        ):
            lag_x = historic.x
        flags = (f, m0, m1, m2, m2 and lag_x is not None)
        eligible = tuple(lane for lane, flag in zip(LANES, flags) if flag)
        reasons: list[str] = []
        if point.touch.reason is not None:
            reasons.append(f"touch:{point.touch.reason}")
        if not book:
            reasons.append(f"book:{point.book.reason or 'history'}")
        if not tape:
            cause = "history_gap" if tape_gap else point.tape.reason or "history"
            reasons.append(f"tape:{cause}")
        if len(bins) != 5:
            reasons.append("bins:history")
        for index, value in enumerate(bins):
            if not _active(value):
                reasons.append(f"bin:{index}:{value.reason or 'quiet'}")
        if not m0:
            reasons.append("lag_quote:unavailable")
        if lag_x is None:
            reasons.append("lag_x:unavailable")
        # Known warmup/quiet exclusions are not missing or ambiguous evidence.
        unknown = (
            point.book.reason is not None
            or point.tape.reason is not None
            or tape_gap
            or point.touch.reason == "ambiguous_application"
            or (point.touch.reason is None and _spans(point.book, d, d) and not book)
            or (_spans(point.tape, tape_windows.full, d) and not tape)
            or any(
                value.reason not in (None, "quiet_tape", "tape_startup", "tape_reset")
                for value in bins
            )
            or point.touch.bid is None
            or point.touch.ask is None
        )
        status = "eligible" if f else "unknown" if unknown else "ineligible"
        return _Inputs(
            point,
            bins,
            tape_windows,
            eligible,
            status,
            tuple(reasons),
            lag_touch,
            lag_x,
        )

    def _work(self, work: Work) -> Decision:
        inputs = self._inputs[work.j]
        if inputs is None:
            raise EvidenceError("missing_work_cut")
        point = inputs.point
        losses = {
            lane: self._losses(
                work.j, point, inputs.lag_touch, inputs.tape, lane, work.hi
            )
            for lane in inputs.eligible
        }
        reasons = list(inputs.reasons)
        completed = tuple(
            lane for lane in inputs.eligible if lane in work.lanes and not losses[lane]
        )
        if "F" not in completed:
            completed = tuple(lane for lane in completed if lane not in ("M2", "K"))
        for lane in inputs.eligible:
            if lane not in work.lanes:
                reasons.append(f"work:{lane}:missing")
            elif lane not in completed:
                if any(loss.startswith("book") for loss in losses[lane]):
                    reasons.append(f"work:{lane}:book_interlock")
                if any(loss.startswith("tape") for loss in losses[lane]):
                    reasons.append(f"work:{lane}:tape_interlock")
                if not losses[lane] and lane in ("M2", "K") and "F" not in completed:
                    reasons.append(f"work:{lane}:missing_f")
        deadline = point.cut + DELAY
        if completed and work.hi >= deadline:
            reasons.append(
                "work:deadline_straddle"
                if work.lo < deadline
                else "work:deadline_missed"
            )
        if "F" not in completed:
            compute = "not_completed"
        elif work.hi < deadline:
            compute = "on_time"
        elif work.lo < deadline <= work.hi:
            compute = "unknown"
        else:
            compute = "late"
        ready = completed if work.hi < deadline else ()
        x = burst(inputs.bins) if "F" in ready else None
        trigger = _direction(x) if x is not None else "unclassified"
        shadow = "not_applicable"
        if inputs.status == "eligible" and x is None:
            shadow = _direction(burst(inputs.bins)) if work.shadow else "unresolved"
        return Decision(
            work.j,
            point,
            work.wake,
            work.lo,
            work.hi,
            inputs.bins,
            inputs.status,
            compute,
            trigger,
            shadow,
            tuple(reasons),
            ready,
            x,
            inputs.lag_x,
            inputs.lag_touch,
            inputs=inputs.eligible,
        )

    def finish(self, extra: tuple[str, ...] = ()) -> Run:
        """Audit a prefix without changing any published point or decision."""
        issues = list(extra)
        if self._failure is not None:
            issues.append(self._failure)
        if self.plan.status != "started":
            issues.append(self.plan.status)
        elif not self._ended:
            issues.append("missing_producer_end")
        issues.extend(self.health.issues())
        if any(value is None for value in self._decisions):
            issues.append("missing_work")
        if any(value is None for value in self._marks):
            issues.append("missing_mark")
        frozen_issues = tuple(dict.fromkeys(issues))
        input_unresolved = any(
            issue not in ("missing_work", "missing_mark") for issue in frozen_issues
        )
        rows = tuple(
            self._row(j, bool(frozen_issues), input_unresolved) for j in range(SLOTS)
        )
        return Run(self.plan, rows, frozen_issues, self._prefix, self._seq)

    def _row(self, j: int, unresolved: bool, input_unresolved: bool) -> Row:
        decision = self._decisions[j]
        entry = self._marks[j]
        exit_point = self._marks[j + 1] if j + 1 < SLOTS else None
        d = j * STEP
        stop = d + STEP + DELAY
        reasons: list[str] = []
        if decision is None:
            reasons.append("missing_work")
            inputs = self._inputs[j]
            if inputs is not None:
                reasons.extend(inputs.reasons)
        if entry is None:
            reasons.append("missing_entry")
        if exit_point is None:
            reasons.append("right_censored" if j == SLOTS - 1 else "missing_exit")
        if unresolved:
            reasons.append("integrity_unresolved")
        observed = (
            decision is not None
            and entry is not None
            and exit_point is not None
            and decision.point.touch.reason is None
            and entry.touch.reason is None
            and exit_point.touch.reason is None
            and _spans(
                decision.point.book,
                (
                    decision.point.touch.received
                    if decision.point.touch.received is not None
                    else -1
                ),
                d,
            )
            and _spans(entry.book, entry.cut, entry.cut)
            and _spans(exit_point.book, exit_point.cut, exit_point.cut)
        )
        book_audit = bool(
            decision is not None
            and entry is not None
            and exit_point is not None
            and self._quote(decision.point, stop)
            and self._quote(entry, stop)
            and self._quote(exit_point, stop)
            and decision.point.book.generation
            == entry.book.generation
            == exit_point.book.generation
        )
        q = bool(observed and book_audit and not unresolved)
        if not observed:
            reasons.append("book:endpoints_unavailable")
        elif not book_audit:
            reasons.append("book:audit_impaired")
        y = None
        if q:
            assert entry is not None and exit_point is not None
            assert entry.touch.bid is not None and entry.touch.ask is not None
            assert exit_point.touch.bid is not None and exit_point.touch.ask is not None
            base = entry.touch.bid + entry.touch.ask
            y = Fraction(
                10000 * (exit_point.touch.bid + exit_point.touch.ask - base), base
            )
        scored: list[str] = []
        f_input_audit = "not_applicable"
        quiet_audit = "not_applicable"
        inputs = self._inputs[j]
        if inputs is not None:
            quiet = [
                index * STEP
                for index, value in enumerate(inputs.bins, max(0, j - 5))
                if value.reason == "quiet_tape"
            ]
            if quiet:
                quiet_audit = (
                    "integrity_unresolved"
                    if input_unresolved
                    else "confirmed"
                    if all(self._bin_covered(inputs.point, left) for left in quiet)
                    else "impaired"
                )
        if decision is not None:
            assert inputs is not None
            if "F" in decision.ready:
                f_input_audit = (
                    "integrity_unresolved"
                    if input_unresolved
                    else "impaired"
                    if self._losses(
                        j, decision.point, decision.lag_touch, inputs.tape, "F", d
                    )
                    else "supported"
                )
            for lane in decision.ready:
                losses = list(
                    self._losses(
                        j,
                        decision.point,
                        decision.lag_touch,
                        inputs.tape,
                        lane,
                        d if j == SLOTS - 1 else stop,
                    )
                )
                if unresolved:
                    losses.append("integrity_unresolved")
                if not observed:
                    losses.append("book_endpoints")
                elif not book_audit and "book_path" not in losses:
                    losses.append("book_path")
                if not losses:
                    scored.append(lane)
                else:
                    reasons.extend(f"score:{lane}:{cause}" for cause in losses)
        if quiet_audit == "impaired":
            reasons.append("quiet:audit_impaired")
        joint = "F" in scored
        if j == SLOTS - 1:
            outcome = "right_censored"
        elif y is not None:
            outcome = "observed_zero" if y == 0 else "observed_nonzero"
        elif observed:
            outcome = "invalidated"
        else:
            outcome = "missing"
        audit = (
            "integrity_unresolved"
            if unresolved
            else (
                "supported"
                if q
                and quiet_audit != "impaired"
                and (decision is None or len(scored) == len(decision.ready))
                else "impaired"
            )
        )
        stale = None
        if (
            decision is not None
            and exit_point is not None
            and decision.point.stale_ns is not None
            and exit_point.stale_ns is not None
        ):
            stale = exit_point.stale_ns - decision.point.stale_ns
        return Row(
            j,
            decision,
            entry,
            exit_point,
            outcome,
            audit,
            tuple(reasons),
            q,
            joint,
            y,
            tuple(scored),
            stale,
            f_input_audit=f_input_audit,
            quiet_audit=quiet_audit,
        )


def replay(plan: Plan, events: Iterable[Event]) -> Run:
    """Replay once, stopping at the first evidence failure without backfill."""
    engine = Engine(plan)
    try:
        for event in events:
            engine.push(event)
    except EvidenceError as exc:
        return engine.finish((str(exc),))
    return engine.finish()
