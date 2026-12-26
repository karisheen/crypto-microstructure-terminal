"""Bounded, volatile comparison inside an already authorized display owner.

No acquisition entry point: the caller supplies a started, otherwise empty
DisplayProfile and owns signal handling (cancel this coroutine on termination).
Only fixed aggregates leave this module; the small exact-time join is discarded.
"""

import asyncio
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field
import json
import math
import resource
import sys
import time
from weakref import WeakSet

from src.workstation.adapters.hyperliquid import HyperliquidAdapter
from src.workstation.adapters.hyperliquid_l2 import (
    CompactBookAdapter,
    MAX_ENVELOPE_BYTES,
)
from src.workstation.book import Level
from src.workstation.display_profile import (
    DisplayProfile,
    _DisplaySupervisor,
    _deny_http,
)
from src.workstation.events import BookUpdate, Control, Gap, RawFrame, SubscriptionKey
from src.workstation.ingestion import (
    FeedCallbacks,
    ProcessingObservation,
    _failure_reason,
)
from src.workstation.ownership import join_owned
from tools.display_fixture import AuthoredMarkets

_SYMBOLS = frozenset(("BTC", "ETH", "SOL", "HYPE", "AAVE", "PENDLE"))
_FRESH_NS = 5_000_000_000
_JOIN_LIMIT = 128
_BUDGET = ("attempts", "subscriptions", "http_requests", "payload_bytes")
_ACTIVE: WeakSet = WeakSet()
_COMPACT_ERRORS = (
    "compact_missing_snapshot",
    "compact_ambiguous_time",
    "compact_invalid_indices",
    "compact_duplicate_upsert",
    "compact_symbol",
    "compact_invalid_spread",
    "compact_depth",
    "compact_schema",
    "compact_ack",
    "compact_epoch",
    "compact_transport",
    "compact_subscription",
    "compact_order",
    "compact_channel",
)


class _Histogram:
    """Fixed logarithmic buckets; percentiles are disclosed bucket upper bounds."""

    def __init__(self):
        self.bins = [0] * 256
        self.n = 0
        self.maximum = 0

    def add(self, ns):
        ns = max(0, ns)
        index = min(255, math.ceil(math.log1p(ns) / math.log(1.15)))
        self.bins[index] += 1
        self.n += 1
        self.maximum = max(self.maximum, ns)

    def report(self):
        result = {"n": self.n, "max_ms": self.maximum / 1e6}
        for name, fraction in (("p50_ms", 0.5), ("p95_ms", 0.95), ("p99_ms", 0.99)):
            target, seen = math.ceil(self.n * fraction), 0
            result[name] = 0.0
            if self.n:
                for index, count in enumerate(self.bins):
                    seen += count
                    if seen >= target:
                        upper = self.maximum if index == 255 else 1.15**index - 1
                        result[name] = min(self.maximum, upper) / 1e6
                        break
        return result


class _Window:
    def __init__(self, start):
        self.start = self.last = start
        self.ready = False
        self.total = [0, 0]
        self.longest = [0, 0]
        self.episodes = [0, 0]
        self.streak = 0

    def advance(self, now, ready):
        duration = max(0, now - self.last)
        if ready != self.ready:
            self.ready, self.streak = ready, 0
        if duration:
            index = int(ready)
            if not self.streak:
                self.episodes[index] += 1
            self.streak += duration
            self.total[index] += duration
            self.longest[index] = max(self.longest[index], self.streak)
        self.last = max(self.last, now)

    def break_epoch(self):
        if self.ready:
            self.streak = 0

    def report(self, ready):
        elapsed = sum(self.total)
        return {
            "elapsed_ms": elapsed / 1e6,
            "ready_ms": self.total[1] / 1e6,
            "ready_fraction": self.total[1] / elapsed if elapsed else 0.0,
            "stale_ms": self.total[0] / 1e6,
            "stale_episodes": self.episodes[0],
            "longest_stale_ms": self.longest[0] / 1e6,
            "longest_ready_same_epoch_ms": self.longest[1] / 1e6,
            "tail_stale_censored": int(not ready),
            "tail_ready_censored": int(ready),
        }


class _Availability:
    """Integrate source-receipt freshness, including silence and the final tail."""

    def __init__(self, start):
        self.cold = _Window(start)
        self.warm = None
        self.until = start
        self.valid = False
        self.epoch = None

    def advance(self, now):
        for window in (self.cold, self.warm):
            if window is None:
                continue
            if self.valid and window.last < self.until:
                window.advance(min(now, self.until), True)
            if window.last < now:
                window.advance(now, False)

    def update(self, now, receipt, epoch):
        self.advance(now)
        if self.epoch != epoch:
            for window in (self.cold, self.warm):
                if window is not None:
                    window.break_epoch()
        self.epoch = epoch
        self.until = receipt + _FRESH_NS
        self.valid = receipt <= now <= self.until

    def invalidate(self, now):
        self.advance(now)
        self.valid = False
        for window in (self.cold, self.warm):
            if window is not None:
                window.break_epoch()

    def warm_start(self, now):
        self.advance(now)
        self.warm = _Window(now)

    def report(self, now):
        self.advance(now)
        ready = self.valid and now <= self.until
        return {
            "including_cold": self.cold.report(ready),
            "after_both_snapshots": (
                self.warm.report(ready)
                if self.warm is not None
                else _Window(now).report(False)
            ),
        }


@dataclass
class _Pair:
    born: int
    sides: list = field(default_factory=lambda: [None, None])
    ambiguous: bool = False


class _Join:
    """Exact-time, same-instrument join, fenced whenever either owner changes epoch.

    Both source receipts must still be fresh when the second member is processed.
    Completed pairs shed their ladders immediately, retaining only one
    (timestamp, outcome, full_depth) candidate until BOTH
    streams advance strictly past its time; waiting for that watermark has no TTL.
    A second completion necessarily confirms the first in monotonic streams.
    The payload-key limit excludes this single payload-free candidate.
    Repeated current times poison that key. A regression poisons this whole epoch
    and retracts its comparisons, since a bounded join cannot prove late uniqueness.
    Expired/evicted/cleared keys cannot re-enter; tails without a two-sided watermark
    are censored, never silently counted as correct.
    """

    def __init__(self, instrument, *, limit=_JOIN_LIMIT, ttl=_FRESH_NS):
        self.instrument, self.limit, self.ttl = instrument, limit, ttl
        self.pending = OrderedDict()
        self.candidate = None
        self.epochs = [None, None]
        self.watermarks = [None, None]
        self.observed_stamps = [None, None]
        self.floor = -1
        self.poisoned = False
        self.counts = {
            name: 0
            for name in (
                "snapshot_equal",
                "snapshot_different",
                "diff_equal",
                "diff_equal_20x20",
                "diff_different",
                "observations_compact",
                "observations_legacy",
                "unmatched_compact",
                "unmatched_legacy",
                "ambiguous",
                "expired",
                "evicted",
                "epoch_excluded",
                "right_censored",
                "late_excluded",
                "watermark_unmatched",
                "ambiguous_excluded",
                "ambiguity_retracted",
                "highwater",
            )
        }
        self.epoch_counts = {
            name: 0
            for name in (
                "snapshot_equal",
                "snapshot_different",
                "diff_equal",
                "diff_equal_20x20",
                "diff_different",
            )
        }

    def _discard(self, pair, reason):
        self.counts[reason] += 1
        if pair.sides[0] is not None:
            self.counts["unmatched_compact"] += 1
        if pair.sides[1] is not None:
            self.counts["unmatched_legacy"] += 1

    def fence(self, side, epoch):
        if self.epochs[side] == epoch:
            return
        if self.epochs[side] is None:
            self.epochs[side] = epoch
            return
        self.clear("epoch_excluded")
        self.epochs[side] = epoch
        self.watermarks = [None, None]
        self.observed_stamps = [None, None]
        self.floor = -1
        self.poisoned = False
        self.epoch_counts = dict.fromkeys(self.epoch_counts, 0)

    def _censor_candidate(self, reason):
        if self.candidate is not None:
            stamp, _, _ = self.candidate
            self.candidate = None
            self.floor = max(self.floor, stamp)
            self.counts[reason] += 1
            self.counts["unmatched_compact"] += 1
            self.counts["unmatched_legacy"] += 1

    def clear(self, reason):
        self._censor_candidate(reason)
        for stamp, pair in self.pending.items():
            self.floor = max(self.floor, stamp)
            self._discard(pair, reason)
        self.pending.clear()

    def expire(self, now):
        """Expire waiting keys, whose receipts need not follow insertion order."""
        for stamp in tuple(self.pending):
            pair = self.pending[stamp]
            if now - pair.born <= self.ttl:
                continue
            del self.pending[stamp]
            self.floor = max(self.floor, stamp)
            self._discard(pair, "expired")

    def add(
        self,
        side,
        instrument,
        epoch,
        stamp,
        levels,
        reconstructed,
        now,
        *,
        receipt=None,
    ):
        if receipt is None:
            receipt = now
        if instrument != self.instrument or stamp is None:
            self.clear("ambiguous_excluded")
            self.counts["late_excluded"] += 1
            return
        suffix = "compact" if side == 0 else "legacy"
        self.counts["observations_" + suffix] += 1
        self.fence(side, epoch)
        observed = self.observed_stamps[side]
        # Every source timestamp is evidence of ordering, even when its receipt
        # cannot advance the confirmation-eligible watermark.
        if observed is None or stamp > observed:
            self.observed_stamps[side] = stamp
        # Uniqueness failures remain evidence even when the receipt is stale or
        # the timestamp has already fallen below the unmatched-key floor.
        if observed is not None and stamp < observed:
            self.poisoned = True
            for name, count in self.epoch_counts.items():
                self.counts[name] -= count
                if name != "diff_equal_20x20":
                    self.counts["ambiguity_retracted"] += count
                    self.counts["unmatched_compact"] += count
                    self.counts["unmatched_legacy"] += count
                self.epoch_counts[name] = 0
            self.clear("ambiguous")
        if self.candidate is not None and stamp == self.candidate[0]:
            self.counts["ambiguous"] += 1
            self._censor_candidate("ambiguous_excluded")
            self.counts["unmatched_" + suffix] += 1
            return
        if not receipt <= now <= receipt + self.ttl:
            self.clear("expired")
            # A stale first arrival cannot later re-enter as a fresh, apparently
            # unique key; later strictly higher timestamps remain eligible.
            self.floor = max(self.floor, stamp)
            self.counts["late_excluded"] += 1
            self.counts["unmatched_" + suffix] += 1
            return
        self.expire(now)
        if self.poisoned or stamp <= self.floor:
            self._censor_candidate("ambiguous_excluded")
            self.counts["late_excluded"] += 1
            self.counts["unmatched_" + suffix] += 1
            return
        pair = self.pending.get(stamp)
        if pair is not None:
            # Check the partner at matching time as well as during eviction:
            # processing order across sockets is not source-receipt order.
            if not (
                pair.born <= now <= pair.born + self.ttl
                and abs(receipt - pair.born) <= self.ttl
            ):
                del self.pending[stamp]
                self.floor = max(self.floor, stamp)
                self._discard(pair, "expired")
                self._censor_candidate("expired")
                self.counts["unmatched_" + suffix] += 1
                return
            if pair.sides[side] is not None:
                pair.ambiguous = True
                self.counts["ambiguous"] += 1
                self.counts["unmatched_" + suffix] += 1
                self._censor_candidate("ambiguous_excluded")
                return
            if pair.ambiguous:
                pair.sides[side] = levels, reconstructed
                del self.pending[stamp]
                self.floor = max(self.floor, stamp)
                self._discard(pair, "ambiguous_excluded")
                self._censor_candidate("ambiguous_excluded")
                return
        if pair is None and len(self.pending) == self.limit:
            old_stamp, old = self.pending.popitem(last=False)
            self.floor = max(self.floor, old_stamp)
            self._discard(old, "evicted")
            if stamp <= self.floor:
                self._censor_candidate("ambiguous_excluded")
                self.counts["late_excluded"] += 1
                self.counts["unmatched_" + suffix] += 1
                return
        self.watermarks[side] = stamp
        compact_watermark, legacy_watermark = self.watermarks
        cutoff = (
            min(compact_watermark, legacy_watermark)
            if compact_watermark is not None and legacy_watermark is not None
            else None
        )
        # Only accepted, unambiguous, strictly later observations on BOTH sides
        # may resolve a token. Rejected observations above never grant credit.
        if self.candidate is not None and cutoff is not None:
            timestamp, name, full_depth = self.candidate
            if timestamp < cutoff:
                self.candidate = None
                self.floor = max(self.floor, timestamp)
                self.counts[name] += 1
                self.epoch_counts[name] += 1
                if full_depth:
                    self.counts["diff_equal_20x20"] += 1
                    self.epoch_counts["diff_equal_20x20"] += 1
        if pair is None:
            pair = self.pending[stamp] = _Pair(receipt)
        else:
            pair.born = min(pair.born, receipt)
        pair.sides[side] = levels, reconstructed
        self.counts["highwater"] = max(self.counts["highwater"], len(self.pending))
        left, right = pair.sides
        if left is not None and right is not None:
            del self.pending[stamp]
            name = ("diff" if left[1] else "snapshot") + (
                "_equal" if left[0] == right[0] else "_different"
            )
            full_depth = (
                name == "diff_equal"
                and len(left[0][0]) == len(left[0][1]) == 20
                and len(right[0][0]) == len(right[0][1]) == 20
            )
            self.candidate = stamp, name, full_depth
        if cutoff is None:
            return
        # Arrival order across the two sockets need not be timestamp order.
        for timestamp in tuple(self.pending):
            if timestamp >= cutoff:
                continue
            unmatched = self.pending.pop(timestamp)
            self.floor = max(self.floor, timestamp)
            self._discard(
                unmatched,
                "ambiguous_excluded" if unmatched.ambiguous else "watermark_unmatched",
            )

    def finish(self, now):
        self.expire(now)
        self.clear("right_censored")
        self.watermarks = [None, None]
        self.observed_stamps = [None, None]
        self.epochs = [None, None]
        self.floor = -1
        self.poisoned = False
        self.epoch_counts = dict.fromkeys(self.epoch_counts, 0)
        return dict(self.counts)


def _resource():
    usage = resource.getrusage(resource.RUSAGE_SELF)
    return time.process_time_ns(), int(
        usage.ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    )


def _owners(profile):
    registry, monitor = profile.registry, profile.monitor
    return bool(
        registry._entries
        or registry._leases
        or registry._closing
        or registry._client_operations
        or registry._raw_sinks
        or registry._event_sinks
        or registry._processed_sinks
        or registry._presentations
        or registry._books
        or registry._closed
        or monitor._owners
        or monitor._running
        or monitor._desired
        or (monitor._transition is not None and not monitor._transition.done())
        or profile._closing
        or registry.catalog._discovery_active
        or profile.transport._http_scopes
    )


def _validate(profile, symbols, seconds):
    if (
        not isinstance(profile, DisplayProfile)
        or not isinstance(symbols, tuple)
        or not 1 <= len(symbols) <= 6
        or any(type(symbol) is not str or symbol not in _SYMBOLS for symbol in symbols)
        or len(set(symbols)) != len(symbols)
        or type(seconds) not in (int, float)
        or not math.isfinite(seconds)
        or not 2 <= seconds <= 300
        or len(symbols) * seconds > 900
    ):
        raise ValueError("comparison_scope")
    if not profile._started or profile.registry._lock_file is None:
        raise ValueError("comparison_requires_started_owner")
    if profile in _ACTIVE or profile._lifecycle.locked() or _owners(profile):
        raise ValueError("comparison_requires_empty_owner")
    transport = profile.transport
    if profile.synthetic:
        if (
            not isinstance(profile._fixture, AuthoredMarkets)
            or transport._connector != profile._fixture.connect
        ):
            raise ValueError("comparison_requires_authored_transport")
    elif (
        profile.venues != ("hyperliquid",)
        or transport.venues != ("hyperliquid",)
        or transport._connector is not None
        or not transport._paced
    ):
        raise ValueError("comparison_requires_restricted_transport")
    status = transport.status()
    if (
        status["connections"]
        or status["opening"]
        or profile.denial_reason("hyperliquid", budget=status)
    ):
        raise ValueError("comparison_requires_empty_authority")
    if seconds * len(symbols) > transport.remaining_time():
        raise ValueError("comparison_remaining_allowance")
    instruments = profile.resolve(
        tuple(f"hyperliquid:info:perpetual:{symbol}" for symbol in symbols)
    )
    adapter = profile.registry.catalog.adapter("hyperliquid")
    if type(adapter) is not HyperliquidAdapter:
        raise ValueError("comparison_requires_default_adapter")
    compact = CompactBookAdapter()
    for instrument, symbol in zip(instruments, symbols):
        if (
            instrument.native_symbol != symbol
            or instrument.dex_namespace != "default"
            or instrument.market_type != "perpetual"
            or instrument.metadata_source == "unspecified"
        ):
            raise ValueError("comparison_requires_verified_default_perpetual")
        compact.capabilities(
            instrument,
            SubscriptionKey.for_instrument(instrument, channel="book", depth=20),
        )
    return instruments


class _ObservedSupervisor(_DisplaySupervisor):
    processing_observer: Callable[[ProcessingObservation], None] | None = None
    processing_fault_observer: Callable[[RawFrame, str], None] | None = None

    async def _process(self, frame: RawFrame) -> None:
        previous = self.last_processing
        try:
            await super()._process(frame)
        except Exception as exc:
            fault_observer = self.processing_fault_observer
            if fault_observer is not None:
                fault_observer(frame, _failure_reason(exc))
            raise
        finally:
            observation = self.last_processing
            observer = self.processing_observer
            if (
                observer is not None
                and observation is not None
                and observation is not previous
                and observation.clock_id == frame.clock_id
                and observation.ingest_ordinal == frame.ingest_ordinal
                and observation.receive_mono_ns == frame.receive_mono_ns
            ):
                observer(observation)


class _Lane:
    def __init__(self, slot, side, supervisor: _ObservedSupervisor):
        self.slot, self.side = slot, side
        self.supervisor = supervisor
        self.availability = _Availability(slot.start)
        self.first_snapshot = False
        self.last_receive = self.last_exchange = None
        self.epoch = None
        self.counters = dict.fromkeys(
            (
                "raw_frames",
                "raw_bytes",
                "native_transactions",
                "valid_books",
                "valid_changes",
                "unchanged_books",
                "acks",
                "controls",
                "gaps",
                "invalid_books",
                "decode_faults",
                "protocol_faults",
                "plain_envelopes",
                "snapshot_envelopes",
                "plain_diff_envelopes",
                "compressed_envelopes",
                "unclassified_envelopes",
                "snapshots",
                "reconstructed_diffs",
                "bids_highwater",
                "asks_highwater",
                *_COMPACT_ERRORS,
            ),
            0,
        )
        self.previous_levels: tuple[tuple[Level, ...], tuple[Level, ...]] | None = None
        self.last_ordinal = None
        self.last_raw_ordinal = None
        self.in_gap = False
        self.histograms = {
            name: _Histogram()
            for name in (
                "receive_interarrival",
                "exchange_interarrival",
                "processing",
                "decode",
                "validation",
                "publish_receipt",
                "queue",
                "dispatch_lag",
            )
        }

    def raw(self, frame):
        if self.slot.ending or self.slot.done.is_set():
            return
        self.slot.guard(observe=True)
        if self.slot.done.is_set():
            return
        self.counters["raw_frames"] += 1
        self.counters["raw_bytes"] += len(frame.payload)
        self.last_raw_ordinal = frame.ingest_ordinal
        if self.side != 0:
            return
        variant = None
        if len(frame.payload) <= MAX_ENVELOPE_BYTES:
            try:
                envelope = json.loads(frame.payload)
                if isinstance(envelope, dict) and envelope.get("channel") == "l2":
                    data = envelope.get("data")
                    if isinstance(data, dict) and len(data) == 1:
                        variant = next(iter(data))
            except (ValueError, RecursionError):
                pass
        if variant in ("s", "u"):
            self.counters["plain_envelopes"] += 1
            self.counters[
                "snapshot_envelopes" if variant == "s" else "plain_diff_envelopes"
            ] += 1
        elif variant == "c":
            self.counters["compressed_envelopes"] += 1
        else:
            self.counters["unclassified_envelopes"] += 1

    def processing_fault(self, frame, reason):
        # Required normalization can finish after the measurement cut. Keep only
        # the ordinal of the measured raw prefix, never its source payloads.
        if (
            self.last_raw_ordinal is not None
            and frame.ingest_ordinal <= self.last_raw_ordinal
        ):
            self.slot.guard()
            after_cut = self.slot.ending or self.slot.done.is_set()
            self.fault(reason, required=True)
            if after_cut:
                self.slot.stop("input_loss")

    def fault(self, reason, *, required=False):
        if not required and (self.slot.ending or self.slot.done.is_set()):
            return
        if reason.startswith("decode:"):
            self.counters["decode_faults"] += 1
            code = reason[7:]
            if code in _COMPACT_ERRORS:
                self.counters[code] += 1
            self.slot.stop("protocol_incompatible")
        elif reason in (
            "protocol_error",
            "ws_receive:protocol_error",
            "ws_send:protocol_error",
        ):
            self.counters["protocol_faults"] += 1
            self.slot.stop("protocol_incompatible")
        elif any(
            token in reason
            for token in (
                "overflow",
                "exhausted",
                "too_large",
                "capacity",
                "sink_failed",
            )
        ):
            self.slot.stop("pressure")
        elif any(
            token in reason
            for token in (
                "blocked",
                "unsupported",
                "rejected",
                "rate_limited",
                "denied",
            )
        ):
            self.slot.stop("refused")

    def processed(self, events, book):
        now = time.monotonic_ns()
        self.slot.guard(observe=True)
        if self.slot.ending or self.slot.done.is_set():
            for event in events:
                gap = event.payload
                if (
                    isinstance(gap, Gap)
                    and gap.first_missing_ordinal is not None
                    and self.last_raw_ordinal is not None
                    and gap.first_missing_ordinal <= self.last_raw_ordinal
                ):
                    self.counters["gaps"] += 1
                    self.slot.stop("input_loss")
            return
        for event in events:
            if isinstance(event.payload, Gap):
                self.counters["gaps"] += 1
                self.in_gap = True
                self.availability.invalidate(now)
                self.previous_levels = None
                self.last_receive = self.last_exchange = None
                self.slot.join.clear("epoch_excluded")
                self.fault(event.payload.reason_code)
            elif isinstance(event.payload, Control):
                control = event.payload
                self.counters["acks" if control.kind == "ack" else "controls"] += 1
                if control.kind in (
                    "source_change",
                    "reset",
                    "disconnect",
                    "rejection",
                ):
                    self.availability.invalidate(now)
                    self.previous_levels = None
                    self.last_receive = self.last_exchange = None
                    self.slot.join.fence(self.side, event.connection_epoch)
                    self.slot.join.clear("epoch_excluded")
                    if control.kind == "source_change":
                        self.in_gap = False
                    if (
                        control.kind == "rejection"
                        or event.source_mode == "rest_snapshot"
                    ):
                        self.slot.stop("refused")
        self.slot.refresh_joint(now)
        update = None
        for event in events:
            if isinstance(event.payload, BookUpdate):
                update = event
        if update is None or self.slot.done.is_set() or self.in_gap:
            return
        if (
            book is None
            or book.quality.integrity != "valid"
            or not book.quality.capture_complete
            or book.quality.source_mode
            != ("ws_delta" if self.side == 0 else "ws_snapshot")
            or not book.quality.capabilities.snapshot
            or book.quality.capabilities.deltas != (self.side == 0)
            or book.quality.capabilities.exact_event_flow
            or book.quality.coverage.subscribed_depth != 20
            or book.quality.coverage.source_aggregation
            != (
                (("feed", "l2"), ("order_counts", "unavailable"))
                if self.side == 0
                else (("fast", "false"),)
            )
            or book.asof.ingest_ordinal != update.ingest_ordinal
            or book.instrument_id != self.slot.join.instrument
            or book.connection_epoch != update.connection_epoch
            or (
                self.last_ordinal is not None
                and update.ingest_ordinal <= self.last_ordinal
            )
        ):
            self.counters["invalid_books"] += 1
            self.availability.invalidate(now)
            self.slot.stop("invalid_book")
            return
        event = update
        self.last_ordinal = event.ingest_ordinal
        if self.epoch != event.connection_epoch:
            self.last_receive = self.last_exchange = None
            self.previous_levels = None
            self.epoch = event.connection_epoch
        receipt, exchange = book.asof.receive_mono_ns, book.asof.exchange_event_wall_ns
        if self.last_receive is not None:
            self.histograms["receive_interarrival"].add(receipt - self.last_receive)
        if (
            self.last_exchange is not None
            and exchange is not None
            and exchange >= self.last_exchange
        ):
            self.histograms["exchange_interarrival"].add(exchange - self.last_exchange)
        self.last_receive, self.last_exchange = receipt, exchange
        self.counters["valid_books"] += 1
        levels = book.bids, book.asks
        changed = self.previous_levels is not None and levels != self.previous_levels
        self.counters["valid_changes"] += int(changed)
        self.counters["unchanged_books"] += int(self.previous_levels == levels)
        self.previous_levels = levels
        self.counters["bids_highwater"] = max(
            self.counters["bids_highwater"], len(book.bids)
        )
        self.counters["asks_highwater"] = max(
            self.counters["asks_highwater"], len(book.asks)
        )
        reconstructed = event.exchange_time_kind == "book_reconstructed"
        self.counters["reconstructed_diffs" if reconstructed else "snapshots"] += 1
        self.availability.update(now, receipt, event.connection_epoch)
        self.first_snapshot = True
        if not self.slot.warm and all(lane.first_snapshot for lane in self.slot.lanes):
            self.slot.warm = True
            for lane in self.slot.lanes:
                lane.availability.warm_start(now)
            self.slot.joint.warm_start(now)
        self.slot.refresh_joint(now)
        self.slot.join.add(
            self.side,
            book.instrument_id,
            book.connection_epoch,
            exchange,
            levels,
            reconstructed,
            now,
            receipt=receipt,
        )

    def observe_processing(self, observation: ProcessingObservation) -> None:
        self.slot.guard()
        if self.slot.ending or self.slot.done.is_set():
            return
        self.counters["native_transactions"] += 1
        stages = {
            "processing": observation.normalized_mono_ns
            - observation.decode_start_mono_ns,
            "decode": observation.decode_end_mono_ns - observation.decode_start_mono_ns,
            "validation": observation.validation_end_mono_ns
            - observation.decode_end_mono_ns,
            "publish_receipt": observation.publish_mono_ns
            - observation.receive_mono_ns,
            "queue": observation.queue_exit_mono_ns - observation.receive_mono_ns,
            "dispatch_lag": observation.decode_start_mono_ns
            - observation.queue_exit_mono_ns,
        }
        for name, duration in stages.items():
            self.histograms[name].add(duration)

    def report(self, end):
        supervisor = self.supervisor
        result = {
            **self.counters,
            "readiness": self.availability.report(end),
            "timing_ms": {
                name: histogram.report() for name, histogram in self.histograms.items()
            },
            "reconnects": supervisor.reconnects,
            "epochs": supervisor.epoch,
            "queue_highwater_count": supervisor.queue_highwater_count,
            "queue_highwater_bytes": supervisor.queue_highwater_bytes,
        }
        self.previous_levels = None
        self.last_receive = self.last_exchange = None
        return result


class _Slot:
    def __init__(self, profile, instrument):
        self.profile = profile
        self.start = time.monotonic_ns()
        self.join = _Join(instrument.instrument_id)
        self.joint = _Availability(self.start)
        self.warm = self.ending = False
        self.reason = "complete"
        self.stopped_at = self.deadline = self.cut_attempts = None
        self.done = asyncio.Event()
        self.guard_handle = None
        self.connection_highwater = self.opening_highwater = 0
        self.started_owners = 0
        self.initial_budget = profile.transport.status()
        self.cpu, self.rss = _resource()
        key = SubscriptionKey.for_instrument(instrument, channel="book", depth=20)
        adapter = profile.registry.catalog.adapter("hyperliquid")
        # Retain the profile's scoped admission and private executor allocation,
        # but never let future production selection replace the ordinary lane.
        # This factory owner is never started.
        profile._supervisor(
            adapter,
            instrument,
            key,
            config=profile.registry.config,
        )
        self.lanes = [
            _Lane(
                self,
                side,
                _ObservedSupervisor(
                    lane_adapter,
                    instrument,
                    key,
                    authority=profile.transport,
                    display_book_executor=profile._display_book_executor,
                    ws_connect=profile.transport.connect,
                    http_fetch=_deny_http,
                    config=profile.registry.config,
                ),
            )
            for side, lane_adapter in enumerate((CompactBookAdapter(), adapter))
        ]
        for lane in self.lanes:
            lane.supervisor.callbacks = FeedCallbacks(
                raw=lane.raw, processed=lane.processed, diagnostic=lane.fault
            )
            # last_processing is assigned after the processed callback.
            lane.supervisor.processing_observer = lane.observe_processing
            lane.supervisor.processing_fault_observer = lane.processing_fault

    def refresh_joint(self, now):
        if all(
            lane.availability.valid and now <= lane.availability.until
            for lane in self.lanes
        ):
            self.joint.update(
                now,
                min(lane.availability.until for lane in self.lanes) - _FRESH_NS,
                tuple(lane.availability.epoch for lane in self.lanes),
            )
        else:
            self.joint.invalidate(now)

    def stop(self, reason) -> int:
        if self.reason == "complete":
            self.reason = reason
        if self.stopped_at is None:
            now = time.monotonic_ns()
            self.stopped_at = (
                min(now, self.deadline) if self.deadline is not None else now
            )
            self.cut_attempts = self.profile.transport.status()["attempts"]
            if reason not in ("cancelled", "complete"):
                for lane in self.lanes:
                    lane.availability.invalidate(self.stopped_at)
                self.joint.invalidate(self.stopped_at)
        self.done.set()
        for lane in self.lanes:
            lane.supervisor.request_stop()
        return self.stopped_at

    def guard(self, *, observe=False, final=False, budget=None):
        if not final and (self.ending or self.done.is_set()):
            return
        if budget is None:
            budget = self.profile.transport.status()
        epochs = sum(lane.supervisor.epoch for lane in self.lanes)
        # Subscription charges include heartbeats and every other outgoing
        # message; only connection attempts are bounded by owned epochs.
        if observe:
            self.connection_highwater = max(
                self.connection_highwater, budget["connections"]
            )
            self.opening_highwater = max(self.opening_highwater, budget["opening"])
        if (
            _owners(self.profile)
            or self.profile._lifecycle.locked()
            or budget["connections"] + budget["opening"] > 2
            or budget["http_requests"] != self.initial_budget["http_requests"]
            or budget["attempts"] - self.initial_budget["attempts"] > epochs
            or (
                final
                and (
                    budget["connections"]
                    or budget["opening"]
                    or budget["attempts"] != self.cut_attempts
                )
            )
        ):
            self.stop("contaminated")
        elif self.profile.denial_reason("hyperliquid", budget=budget):
            self.stop("refused")
        elif (
            not final
            and self.deadline is not None
            and time.monotonic_ns() >= self.deadline
        ):
            self.stop("complete")

    def watch(self):
        # This timer only revokes ownership; metrics are transaction-driven and
        # readiness silence is integrated analytically, never sampled here.
        self.guard()
        if not self.done.is_set() and not self.ending:
            self.guard_handle = asyncio.get_running_loop().call_later(0.1, self.watch)

    async def _run_lane(self, lane):
        # A synchronous stop can precede this task's first turn; the production
        # supervisor intentionally ignores request_stop() before it is running.
        self.guard()
        if not self.ending and not self.done.is_set():
            self.started_owners += 1
            await lane.supervisor.run()

    async def run(self, seconds):
        self.deadline = self.start + int(seconds * 1e9)
        self.watch()
        # Shared dial pacing serializes opens. Give the incumbent first access
        # so startup time cannot manufacture a compact readiness advantage.
        tasks = (
            [asyncio.create_task(self._run_lane(lane)) for lane in reversed(self.lanes)]
            if not self.done.is_set()
            else []
        )
        for task in tasks:
            task.add_done_callback(
                lambda completed: (
                    self.stop("owner_stopped")
                    if not self.ending and not self.done.is_set()
                    else None
                )
            )
        try:
            async with asyncio.timeout(
                max(0, (self.deadline - time.monotonic_ns()) / 1e9)
            ):
                await self.done.wait()
        except TimeoutError:
            self.guard()
        except asyncio.CancelledError:
            self.stop("cancelled")
        finally:
            end = self.stop("complete")
            self.ending = True
            if self.guard_handle is not None:
                self.guard_handle.cancel()
            joining = asyncio.gather(*tasks, return_exceptions=True)
            try:
                await join_owned(joining)
            except asyncio.CancelledError:
                self.reason = "cancelled"
            failures = joining.result()
            if (
                any(isinstance(result, Exception) for result in failures)
                and self.reason == "complete"
            ):
                self.reason = "owner_failed"
            final_budget = self.profile.transport.status()
            self.guard(final=True, budget=final_budget)
        cpu, rss = _resource()
        result = {
            "stop": self.reason,
            "measurement_enabled": int(self.reason == "complete"),
            "elapsed_ms": (end - self.start) / 1e6,
            "first_dial_requested": "legacy",
            "allocated_seconds": seconds,
            "both_snapshots": int(self.warm),
            "joint_readiness": self.joint.report(end),
            "compact": self.lanes[0].report(end),
            "legacy": self.lanes[1].report(end),
            "correctness": self.join.finish(end),
            "budget_delta": {
                key: final_budget[key] - self.initial_budget[key] for key in _BUDGET
            },
            "observed_connection_highwater": self.connection_highwater,
            "observed_opening_highwater": self.opening_highwater,
            "remaining_connections": final_budget["connections"],
            "remaining_opening": final_budget["opening"],
            "retired_supervisors_joined": self.started_owners,
            "cpu_process_ms": (cpu - self.cpu) / 1e6,
            "rss_process_highwater_bytes": rss,
            "rss_process_highwater_growth_bytes": max(0, rss - self.rss),
        }
        for lane in self.lanes:
            lane.supervisor.callbacks = FeedCallbacks()
            lane.supervisor.processing_observer = None
            lane.supervisor.processing_fault_observer = None
        return result


async def compare(
    profile: DisplayProfile, symbols: tuple[str, ...], seconds_per_symbol: float
) -> dict:
    """Compare sequential private socket pairs; never starts or acquires a profile.

    Cancellation returns a censored partial report after joining both owners.
    The authorizing caller must route process termination to task cancellation.
    Histogram percentiles are upper-bound estimates, RSS is process highwater,
    and order counts are unavailable. No source values survive in the result.
    """
    instruments = _validate(profile, symbols, seconds_per_symbol)
    _ACTIVE.add(profile)
    started = time.monotonic()
    report: dict = {
        "mode": "authored" if profile.synthetic else "authorized_native",
        "stop": "complete",
        "measurement_enabled": 1,
        "quantiles": "histogram_upper_bounds",
        "order_count_available": 0,
        "timing_scope": "successful_native_transactions",
        "interarrival_scope": "valid_books_within_connection_epoch",
        "join": "exact_timestamp_two_sided_watermark",
        "slots": [],
    }
    try:
        for symbol, instrument in zip(symbols, instruments):
            if profile.denial_reason("hyperliquid"):
                report["stop"] = "refused"
                break
            if _owners(profile) or profile._lifecycle.locked():
                report["stop"] = "contaminated"
                break
            remaining = min(
                900 - (time.monotonic() - started), profile.transport.remaining_time()
            )
            if remaining < 2:
                report["stop"] = "remaining_allowance"
                break
            slot = _Slot(profile, instrument)
            result = await slot.run(min(seconds_per_symbol, remaining))
            report["slots"].append({"symbol": symbol, **result})
            if result["stop"] != "complete":
                report["stop"] = result["stop"]
                break
    finally:
        _ACTIVE.discard(profile)
    report["elapsed_ms"] = (time.monotonic() - started) * 1000
    budget = profile.transport.status()
    if report["stop"] == "complete" and profile.denial_reason(
        "hyperliquid", budget=budget
    ):
        report["stop"] = "refused"
    report["measurement_enabled"] = int(report["stop"] == "complete")
    report["remaining_connections"] = budget["connections"]
    report["remaining_opening"] = budget["opening"]
    return report
