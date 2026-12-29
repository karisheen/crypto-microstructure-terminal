"""Point-in-time local health witnesses and separate retrospective restrictions.

Neither a data delivery nor a pong renews a lease. Later evidence can restrict
``covers``, but never changes the expiry or identity returned for an earlier cut.

All timestamps are integer nanoseconds; omitted observations mean event.lo.
An open's observation must equal its reset bracket's lower bound, ``open.lo``.
For a renewal the inclusive valid bounds are
``max(open.hi, renew.hi - MAX_LAG) <= observed <= renew.lo``: samples inside the
reset bracket cannot prove post-reset progress. Each stage expires at observation
+ LEASE. Coverage starts only at the committing event's upper bound; neither
delayed observations nor a new generation backfill a gap. An open with stages=0
establishes the reset bound but witnesses no progress.
"""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from dataclasses import dataclass, field
from heapq import heappop, heappush

from .schema import (
    Callback,
    END,
    EvidenceError,
    Health,
    LEASE,
    MAX_LAG,
    Path,
    Review,
    validate_event,
)

_CHANNELS = ("book", "tape")
_MAX_CONTROL = 65_536
_MAX_PENDING = 1_024
_MAX_INTERVALS = 4_096
_MAX_INTERVAL_WORK = 262_144
_CAPACITY_ERRORS = frozenset(("health_interval_limit", "health_interval_work"))


@dataclass(slots=True)
class _Span:
    start: int
    until: int  # Retrospective coverage only; never returned as historical evidence.
    generation: int


@dataclass(slots=True)
class _Intervals:
    starts: list[int] = field(default_factory=list)
    stops: list[int] = field(default_factory=list)
    work: int = 0

    def add(self, start: int, stop: int) -> None:
        if start >= stop:
            return
        pos = bisect_left(self.starts, start)
        if pos and self.stops[pos - 1] >= start:
            pos -= 1
        # Reserve an upper bound on merge scans and both list shifts before
        # touching evidence. Reverse-ordered Review storms exhaust a finite
        # work budget instead of incurring quadratic work up to the event cap.
        cost = 4 * (len(self.starts) - pos + 1)
        if self.work + cost > _MAX_INTERVAL_WORK:
            raise EvidenceError("health_interval_work")
        self.work += cost
        end = pos
        while end < len(self.starts) and self.starts[end] <= stop:
            start = min(start, self.starts[end])
            stop = max(stop, self.stops[end])
            end += 1
        if len(self.starts) - (end - pos) + 1 > _MAX_INTERVALS:
            raise EvidenceError("health_interval_limit")
        self.starts[pos:end] = [start]
        self.stops[pos:end] = [stop]

    def intersects_closed(self, start: int, stop: int) -> bool:
        pos = bisect_right(self.starts, stop) - 1
        return pos >= 0 and self.stops[pos] > start


@dataclass(slots=True)
class _Source:
    generation: int = 0
    seq: int = 0
    last_hi: int = 0
    opened_hi: int = 0
    expiries: list[int] = field(default_factory=lambda: [0, 0, 0])
    starts: list[int] = field(default_factory=list)
    spans: list[_Span] = field(default_factory=list)
    cuts: list[int] = field(default_factory=list)
    paths: list[Path] = field(default_factory=list)
    closed: bool = False
    failed: bool = False
    fault_start: int | None = None
    invalid: _Intervals = field(default_factory=_Intervals)
    reviews: _Intervals = field(default_factory=_Intervals)

    def remember(self, at: int, path: Path) -> None:
        if not self.paths or self.paths[-1] != path:
            self.cuts.append(at)
            self.paths.append(path)

    def stop_path(self, at: int) -> None:
        if self.spans and self.spans[-1].until > at:
            last = self.spans[-1]
            last.until = max(last.start, at)

    def extend(self, at: int) -> _Span | None:
        expiry = min(self.expiries)
        if expiry <= at:
            return None
        if self.spans and self.spans[-1].generation == self.generation:
            last = self.spans[-1]
            if last.until >= at:
                last.until = max(last.until, expiry)
                return last
        self.starts.append(at)
        span = _Span(at, expiry, self.generation)
        self.spans.append(span)
        return span


class HealthBook:
    """Finite local evidence with immutable path versions and final audit spans.

    ``path`` selects the evidence effective at the requested cut. ``covers``
    audits both endpoints against all processed renewals, onsets and reviews.
    Capacity refusal and overdue acknowledgements irreversibly fence the run.
    """

    def __init__(self) -> None:
        self._sources = {channel: _Source() for channel in _CHANNELS}
        self._pending: set[tuple[str, int, int]] = set()
        self._deadlines: list[tuple[int, tuple[str, int, int]]] = []
        self._controls = 0
        self._issues: set[str] = set()
        self._hard_stop = False

    def _stop(self, reason: str) -> None:
        self._issues.add(reason)
        self._hard_stop = True
        raise EvidenceError(reason)

    def advance(self, at: int) -> None:
        """Fence overdue callbacks at any consumer event, without revising paths."""
        self._check_time(at)
        while self._deadlines and self._deadlines[0][1] not in self._pending:
            heappop(self._deadlines)
        if self._deadlines and at > self._deadlines[0][0]:
            # Keep the missing identity even after its generation was replaced.
            self._stop("health_callback_lag")

    def apply(self, event: Health | Callback | Review) -> None:
        validate_event(event)
        if not isinstance(event, (Health, Callback, Review)):
            raise EvidenceError("health_event")
        source = self._source(event.channel)
        if event.lo < source.last_hi:
            raise EvidenceError("health_order")
        if self._hard_stop and isinstance(event, Health) and event.kind != "close":
            raise EvidenceError("health_stopped")
        if self._controls >= _MAX_CONTROL:
            self._stop("health_control_limit")
        self._controls += 1
        self.advance(event.hi)

        try:
            if isinstance(event, Callback):
                transition = (event.channel, event.generation, event.seq)
                if transition not in self._pending:
                    raise EvidenceError("health_callback")
                self._pending.remove(transition)
            elif isinstance(event, Review):
                source.reviews.add(event.start, event.stop)
            else:
                self._apply_health(source, event)
        except EvidenceError as exc:
            if str(exc) in _CAPACITY_ERRORS:
                self._stop(str(exc))
            raise
        source.last_hi = event.hi

    def _apply_health(self, source: _Source, event: Health) -> None:
        if event.seq != source.seq + 1:
            raise EvidenceError("health_sequence")
        if event.kind in ("open", "renew"):
            observed = event.lo if event.observed is None else event.observed
            lower = event.lo if event.kind == "open" else source.opened_hi
            if observed < lower:
                raise EvidenceError("health_observed_generation")
        if event.kind == "open":
            if source.closed or event.generation != source.generation + 1:
                raise EvidenceError("health_generation")
            if source.generation and not source.failed:
                raise EvidenceError("health_reconnect")
            source.stop_path(event.lo)
            if source.fault_start is not None:
                source.invalid.add(source.fault_start, event.hi)
            source.fault_start = None
            source.failed = False
            source.generation = event.generation
            source.opened_hi = event.hi
            source.expiries[:] = [0, 0, 0]
            self._renew(source, event)
        else:
            if (
                not source.generation
                or event.generation != source.generation
                or source.closed
            ):
                raise EvidenceError("health_generation")
            if event.kind == "renew":
                if not event.stages:
                    raise EvidenceError("health_stages")
                self._renew(source, event)
            elif event.kind in ("fault", "clock", "loss"):
                source.stop_path(event.lo)
                source.remember(event.lo, Path(source.generation, None, None, "fault"))
                source.failed = True
                onset = event.onset
                if onset is None:
                    self._issues.add("unknown_onset")
                    self._hard_stop = True
                    onset = 0
                source.fault_start = (
                    onset
                    if source.fault_start is None
                    else min(source.fault_start, onset)
                )
                if event.kind in ("clock", "loss"):
                    self._issues.add(event.kind)
                    self._hard_stop = True
                source.seq = event.seq
                source.last_hi = event.hi
                if len(self._pending) >= _MAX_PENDING:
                    self._stop("health_pending_limit")
                transition = (event.channel, event.generation, event.seq)
                deadline = event.lo + MAX_LAG
                self._pending.add(transition)
                heappush(self._deadlines, (deadline, transition))
                if event.hi > deadline:
                    self._stop("health_callback_lag")
                if event.onset is None or self._hard_stop:
                    raise EvidenceError(
                        "unknown_onset" if event.onset is None else event.kind
                    )
                return
            elif event.kind == "close":
                source.stop_path(END)
                source.remember(END, Path(source.generation, None, None, "closed"))
                source.closed = True
            # Pongs never extend leases or clear a latched failure.
        source.seq = event.seq

    @staticmethod
    def _renew(source: _Source, event: Health) -> None:
        observed = event.lo if event.observed is None else event.observed
        expiry = observed + LEASE
        for bit in range(3):
            if event.stages & (1 << bit):
                source.expiries[bit] = max(source.expiries[bit], expiry)
        if not source.failed:
            span = source.extend(event.hi)
            path = (
                Path(source.generation, span.start, span.until, None)
                if span is not None
                else Path(source.generation, None, None, "lease_expired")
            )
            source.remember(event.hi, path)

    def path(self, channel: str, cut: int) -> Path:
        source = self._source(channel)
        self._check_time(cut)
        pos = bisect_right(source.cuts, cut) - 1
        if pos < 0:
            return Path(0, None, None, "not_open")
        path = source.paths[pos]
        if path.until is not None and cut >= path.until:
            return Path(path.generation, None, None, "lease_expired")
        return path

    def covers(self, channel: str, start: int, stop: int) -> bool:
        source = self._source(channel)
        self._check_time(start)
        self._check_time(stop)
        if stop < start:
            raise EvidenceError("health_interval")
        pos = bisect_right(source.starts, start) - 1
        if pos < 0:
            return False
        span = source.spans[pos]
        if span.until <= stop or source.reviews.intersects_closed(start, stop):
            return False
        if source.invalid.intersects_closed(start, stop):
            return False
        return source.fault_start is None or source.fault_start > stop

    def issues(self) -> tuple[str, ...]:
        issues = set(self._issues)
        for channel, source in self._sources.items():
            if source.generation and not source.closed:
                issues.add(f"missing_close:{channel}")
        issues.update(
            f"missing_callback:{channel}:{generation}:{seq}"
            for channel, generation, seq in self._pending
        )
        return tuple(sorted(issues))

    def _source(self, channel: str) -> _Source:
        try:
            return self._sources[channel]
        except (KeyError, TypeError) as exc:
            raise EvidenceError("health_channel") from exc

    @staticmethod
    def _check_time(value: int) -> None:
        if type(value) is not int or not 0 <= value <= END + MAX_LAG:
            raise EvidenceError("health_time")
