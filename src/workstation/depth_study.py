"""Offline native-depth-v1 coverage, residual depth, and paired-window audit.

Inputs are already admitted native observations, not retained projection books.
A boundary invalidates both channels. Only ``clock_change`` permits a regressing
frontier. Every delivery advances availability, but only an admitted book or
counted trade starts a run. Empty deliveries close active windows without
refreshing either channel or anchoring a new run after a boundary.
"""

from dataclasses import dataclass, replace
from decimal import Decimal, localcontext

from .precision import DECIMAL_CONTEXT, nonnegative_int

type Snapshot = tuple[
    tuple[tuple[Decimal, Decimal], ...], tuple[tuple[Decimal, Decimal], ...]
]

_SECOND = 1_000_000_000
_MINUTE = 60 * _SECOND
_MAX_AGE = 5 * _SECOND
_ZERO = Decimal(0)
_ONE = Decimal(1)
_BPS = Decimal(10_000)
_BANDS = (1, 2, 5, 100)
_REASONS = ("missing_book", "stale_book", "missing_tape", "missing_band")


def midpoint(book: Snapshot) -> Decimal:
    """Return the midpoint of an admitted, nonempty, uncrossed snapshot."""
    with localcontext(DECIMAL_CONTEXT):
        return (book[0][0][0] + book[1][0][0]) / 2


def two_sided_reach_bps(book: Snapshot) -> Decimal:
    """Observed outer reach, not a claim that an arbitrary deeper band exists."""
    with localcontext(DECIMAL_CONTEXT):
        mid = midpoint(book)
        return min(mid - book[0][-1][0], book[1][-1][0] - mid) / mid * _BPS


def _band_depth(
    book: Snapshot, center: Decimal, bps: Decimal
) -> tuple[Decimal, Decimal] | None:
    lower = center * (_ONE - bps / _BPS)
    upper = center * (_ONE + bps / _BPS)
    if book[0][-1][0] > lower or book[1][-1][0] < upper:
        return None
    return (
        sum((size for price, size in book[0] if lower <= price <= upper), _ZERO),
        sum((size for price, size in book[1] if lower <= price <= upper), _ZERO),
    )


def band_depth(
    book: Snapshot, bps: Decimal = _ONE, *, center: Decimal | None = None
) -> tuple[Decimal, Decimal] | None:
    """Inclusive band quantities; absent outer coverage is missing, not zero."""
    with localcontext(DECIMAL_CONTEXT):
        return _band_depth(book, midpoint(book) if center is None else center, bps)


def residual_depth(
    old: Snapshot,
    new: Snapshot,
    bps: Decimal = _ONE,
    *,
    center: Decimal | None = None,
) -> Decimal | None:
    """Signed bid-minus-ask quantity change in one common new-midpoint band.

    Both snapshots must cover its outer edges. Old resting prices are not moved
    with the midpoint. This snapshot diagnostic is deliberately not event OFI.
    An explicit center supports a mechanical-band-shift control on fixed books;
    the study always uses the new snapshot's actual midpoint.
    """
    with localcontext(DECIMAL_CONTEXT):
        center = midpoint(new) if center is None else center
        before = _band_depth(old, center, bps)
        after = _band_depth(new, center, bps)
        if before is None or after is None:
            return None
        return (after[0] - before[0]) - (after[1] - before[1])


def squared_log_return(before: Decimal, after: Decimal) -> Decimal:
    with localcontext(DECIMAL_CONTEXT):
        change = (after / before).ln()
        return change * change


@dataclass(frozen=True, slots=True)
class _Window:
    start_ns: int
    end_ns: int
    variance: Decimal | None
    spread_bps: Decimal | None
    imbalance: Decimal | None
    trades: int
    missing_book: bool
    stale_book: bool
    missing_tape: bool
    missing_band: bool

    def reasons(self, prefix: str) -> tuple[str, ...]:
        flags = (
            self.missing_book,
            self.stale_book,
            self.missing_tape,
            self.missing_band and prefix == "baseline",
        )
        return tuple(
            f"{prefix}_{reason}" for reason, flag in zip(_REASONS, flags) if flag
        )

    def baseline(self) -> dict[str, object]:
        return {
            "start_ns": self.start_ns,
            "end_ns": self.end_ns,
            "data_before_ns": self.end_ns,
            "prior_60s_squared_log_returns": _text(self.variance),
            "final_spread_bps": _text(self.spread_bps),
            "delivered_trade_count": self.trades,
            "depth_imbalance_1bp": _text(self.imbalance),
        }


def _text(value: Decimal | None) -> str | None:
    return None if value is None else str(value)


class DepthStudy:
    """Bounded audit, with one pending origin and one accumulating minute.

    Origins are anchor + 60s, +120s, ... . The anchor is the first admitted book
    or counted trade of each uninterrupted run, not an unrelated, excluded or
    empty delivery. Its strict-as-of endpoint is necessarily missing;
    this first warmup exclusion remains in the candidate denominator. Each
    minute has 61 price endpoints and 60 returns. Adjacent feature/label windows
    share only their boundary price seed, never a return or a trade. Tape must
    have been observed by the relevant cutoff in this uninterrupted segment;
    zero trades thereafter is a measured count, not an invented missing tape.
    """

    def __init__(self) -> None:
        self._frontier: int | None = None
        self._book: Snapshot | None = None
        self._book_at: int | None = None
        self._start: int | None = None
        self._next_tick = 0
        self._ticks = 0
        self._previous_mid: Decimal | None = None
        self._variance = _ZERO
        self._missing = True
        self._stale = False
        self._trades = 0
        self._tape_seen = False
        self._pending: _Window | None = None
        self._example: tuple[_Window, _Window] | None = None
        self._deliveries = 0
        self._book_observations = 0
        self._changed_states = 0
        self._boundaries = 0
        self._runs = 0
        self._candidates = 0
        self._completed = 0
        self._interrupted = 0
        self._supported = 0
        self._coverage = dict.fromkeys(_BANDS, 0)
        self._reach: Decimal | None = None
        self._residual_pairs = 0
        self._residual_supported = 0
        self._residual_missing_band = 0
        self._residual_stale = 0
        self._residual_zero = 0
        self._residual_sum = _ZERO
        self._residual_abs_sum = _ZERO
        self._exclusions = {
            f"{prefix}_{reason}": 0
            for prefix in ("baseline", "label")
            for reason in _REASONS
            if prefix == "baseline" or reason != "missing_band"
        }
        self._exclusions.update(interrupted=0, incomplete_label=0)

    def observe(
        self,
        at_ns: int,
        *,
        book: Snapshot | None = None,
        trades: int = 0,
        boundary: str | None = None,
    ) -> None:
        nonnegative_int(at_ns, "at_ns")
        nonnegative_int(trades, "trades")
        if (
            self._frontier is not None
            and at_ns < self._frontier
            and boundary != "clock_change"
        ):
            raise ValueError("frontier regression requires clock_change boundary")
        with localcontext(DECIMAL_CONTEXT):
            # Closure is before this delivery, including every delivery tied at
            # a grid cutoff. A clock switch has no comparable elapsed interval.
            if boundary != "clock_change":
                self._advance(at_ns)
            if boundary is not None:
                self._interrupt()
            # Empty deliveries still advance the frontier and close a prior run
            # before a boundary, but cannot create candidate time without data.
            if self._start is None and (book is not None or trades > 0):
                self._start = at_ns
                self._next_tick = at_ns + _SECOND
                self._runs += 1
            self._frontier = at_ns
            self._deliveries += 1
            if book is not None:
                self._observe_book(at_ns, book)
            self._trades += trades
            self._tape_seen |= trades > 0

    def _interrupt(self) -> None:
        self._boundaries += 1
        if self._pending is not None:
            self._interrupted += 1
            self._exclusions["interrupted"] += 1
            self._exclusions["incomplete_label"] += 1
        self._book = None
        self._book_at = None
        self._start = None
        self._ticks = 0
        self._previous_mid = None
        self._variance = _ZERO
        self._missing = True
        self._stale = False
        self._trades = 0
        self._tape_seen = False
        self._pending = None

    def _observe_book(self, at_ns: int, book: Snapshot) -> None:
        self._book_observations += 1
        if self._book is not None:
            self._changed_states += book != self._book
            self._residual_pairs += 1
            value = residual_depth(self._book, book)
            stale = self._book_at is None or at_ns - self._book_at >= _MAX_AGE
            self._residual_missing_band += value is None
            self._residual_stale += stale
            if value is not None and not stale:
                self._residual_supported += 1
                self._residual_zero += value == 0
                self._residual_sum += value
                self._residual_abs_sum += abs(value)
        for bps in _BANDS:
            self._coverage[bps] += band_depth(book, Decimal(bps)) is not None
        reach = two_sided_reach_bps(book)
        self._reach = reach if self._reach is None else max(self._reach, reach)
        self._book = book
        self._book_at = at_ns

    def _advance(self, frontier: int) -> None:
        if self._start is None:
            return
        while self._next_tick <= frontier:
            if (
                self._ticks == 0
                and frontier >= self._start + _MINUTE
                and (
                    self._book_at is None or self._next_tick - self._book_at >= _MAX_AGE
                )
            ):
                self._empty_minutes((frontier - self._start) // _MINUTE)
                continue
            fresh = (
                self._book is not None
                and self._book_at is not None
                and self._next_tick - self._book_at < _MAX_AGE
            )
            current = midpoint(self._book) if fresh and self._book is not None else None
            self._missing |= self._book is None
            self._stale |= self._book is not None and not fresh
            if current is not None and self._previous_mid is not None:
                self._variance += squared_log_return(self._previous_mid, current)
            self._previous_mid = current
            cutoff = self._next_tick
            self._next_tick += _SECOND
            self._ticks += 1
            if self._ticks == 60:
                self._finish_minute(cutoff)

    def _empty_minutes(self, count: int) -> None:
        # At most two explicit closures settle the old pending candidate and
        # warmup endpoint. The remaining identical invalid windows are counted
        # arithmetically, never by allocating or walking a sparse time grid.
        explicit = min(count, 2)
        for _ in range(explicit):
            assert self._start is not None
            self._missing |= self._book is None
            self._stale |= self._book is not None
            self._previous_mid = None
            end = self._start + _MINUTE
            self._next_tick = end + _SECOND
            self._finish_minute(end)
        remaining = count - explicit
        pending = self._pending
        if remaining:
            assert pending is not None
            self._candidates += remaining
            self._completed += remaining
            self._count_reasons(pending.reasons("baseline"), remaining)
            self._count_reasons(pending.reasons("label"), remaining)
            shift = remaining * _MINUTE
            self._pending = replace(
                pending,
                start_ns=pending.start_ns + shift,
                end_ns=pending.end_ns + shift,
            )
            self._start = pending.end_ns + shift
            self._next_tick += shift

    def _finish_minute(self, end: int) -> None:
        assert self._start is not None
        depth = None if self._book is None else band_depth(self._book)
        imbalance = None
        spread = None
        if self._book is not None and self._previous_mid is not None:
            spread = (
                (self._book[1][0][0] - self._book[0][0][0]) / self._previous_mid * _BPS
            )
            if depth is not None and depth[0] + depth[1] > 0:
                imbalance = (depth[0] - depth[1]) / (depth[0] + depth[1])
        current = _Window(
            start_ns=self._start,
            end_ns=end,
            variance=None if self._missing or self._stale else self._variance,
            spread_bps=spread,
            imbalance=imbalance,
            trades=self._trades,
            missing_book=self._missing,
            stale_book=self._stale,
            missing_tape=not self._tape_seen,
            missing_band=depth is None or depth[0] + depth[1] == 0,
        )
        if self._pending is not None:
            self._completed += 1
            label_reasons = current.reasons("label")
            self._count_reasons(label_reasons)
            if not self._pending.reasons("baseline") and not label_reasons:
                self._supported += 1
                if self._example is None:
                    self._example = (self._pending, current)
        self._candidates += 1
        self._count_reasons(current.reasons("baseline"))
        self._pending = current
        self._start = end
        self._ticks = 0
        self._variance = _ZERO
        self._missing = self._book is None
        self._stale = self._book is not None and self._previous_mid is None
        self._trades = 0

    def _count_reasons(self, reasons: tuple[str, ...], count: int = 1) -> None:
        for reason in reasons:
            self._exclusions[reason] += count

    def report(self) -> dict[str, object]:
        """Return a detached JSON-safe report without closing unfinished time."""
        exclusions = self._exclusions.copy()
        pending = int(self._pending is not None)
        exclusions["incomplete_label"] += pending
        example: dict[str, object] | None = None
        if self._example is not None:
            baseline, label = self._example
            example = {
                "origin_ns": baseline.end_ns,
                "baseline": baseline.baseline(),
                "realized_label": {
                    "start_ns": label.start_ns,
                    "end_ns": label.end_ns,
                    "next_60s_squared_log_returns": _text(label.variance),
                },
            }
        with localcontext(DECIMAL_CONTEXT):
            coverage = (
                None
                if self._candidates == 0
                else str(Decimal(self._supported) / self._candidates)
            )
        return {
            "protocol": "native-depth-v1",
            "signal_claim": False,
            "deliveries": self._deliveries,
            "uninterrupted_runs": self._runs,
            "boundaries": self._boundaries,
            "book_observations": self._book_observations,
            "changed_states": self._changed_states,
            "band_coverage": {
                str(bps): {"covered": count, "denominator": self._book_observations}
                for bps, count in self._coverage.items()
            },
            "max_two_sided_observed_reach_bps": _text(self._reach),
            "residual_depth": {
                "definition": "common_new_midpoint_band_bid_change_minus_ask_change",
                "event_ofi": False,
                "band_bps": 1,
                "candidate_pairs": self._residual_pairs,
                "supported_pairs": self._residual_supported,
                "missing_band_pairs": self._residual_missing_band,
                "stale_pairs": self._residual_stale,
                "zero_pairs": self._residual_zero,
                "signed_quantity_sum": str(self._residual_sum),
                "absolute_quantity_sum": str(self._residual_abs_sum),
            },
            "candidate_origins": self._candidates,
            "completed_origins": self._completed,
            "interrupted_origins": self._interrupted,
            "pending_origins": pending,
            "fully_supported_origins": self._supported,
            "excluded_origins": self._candidates - self._supported,
            "paired_coverage": coverage,
            "exclusion_denominator": self._candidates,
            "independent_exclusions": exclusions,
            "timing": {
                "origin_stride_ns": _MINUTE,
                "window_ns": _MINUTE,
                "grid_ns": _SECOND,
                "max_book_age_exclusive_ns": _MAX_AGE,
                "delivery_bins": "[start,end)",
                "grid_prices": "strict_asof_before_cutoff",
                "return_intervals": "(start,end]; shared endpoint seed only",
                "tape_requirement": "observed within segment before cutoff",
                "first_origin": (
                    "first_admitted_book_or_counted_trade_plus_60s; "
                    "missing anchor endpoint"
                ),
                "empty_deliveries": (
                    "advance_frontier_and_close_active_windows; never_start_run"
                ),
            },
            "pending_baseline": (
                None if self._pending is None else self._pending.baseline()
            ),
            "example": example,
        }
