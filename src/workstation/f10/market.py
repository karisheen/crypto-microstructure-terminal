"""Bounded, exact, offline reduction of synthetic BTC BBO and trade arrays."""

from __future__ import annotations

from array import array
from bisect import bisect_right
from dataclasses import dataclass
from decimal import Decimal, localcontext
from functools import lru_cache
from hashlib import sha256
from sys import getsizeof
from typing import NoReturn, cast

from ..adapters.hyperliquid import validate_price
from ..instruments import (
    AssetId,
    AssetIdentity,
    Instrument,
    InstrumentId,
    OrderConstraints,
)
from ..precision import DECIMAL_CONTEXT, canonical_decimal, decimal, exact_json_loads
from .schema import (
    Bin,
    Delivery,
    END,
    EvidenceError,
    MAX_RAW_BYTES,
    MAX_SEQUENCE,
    SECOND,
    STEP,
    Touch,
    canonical,
    validate_event,
)

# These are frozen synthetic BTC-perpetual metadata, not discovered feed metadata.
_LOTS = Decimal(100_000)
_DECI = Decimal(10)
# Only successful, bounded numeric text conversions under the pinned metadata.
# Never retain payloads, trade identities, or failed validation in these caches.
_MAX_CONVERSIONS = 256
_MAX_KEYS = 1_000_000
# Shared conservative resident reservation, including hash-table resize headroom.
# Never evict identities. Other engine state retains the rest of the 256-MiB target.
_MAX_DEDUP_BYTES = 96 * 1024 * 1024
_HASH_ENTRY_BYTES = 256
_MAX_STALE_INTERVALS = 65_536
# Millisecond Unix wall times through year 9999; epoch micro/nanoseconds are
# not accepted as milliseconds. Synthetic tests may use small relative stamps.
_MAX_SOURCE_MS = 253_402_300_800_000
_MAX_TID = 1 << 50  # Native Hyperliquid trade IDs are unsigned 50-bit integers.
_INSTRUMENT = Instrument(
    instrument_id=InstrumentId("f10:synthetic:BTC"),
    metadata_version="synthetic-btc-v1",
    venue="hyperliquid",
    api_family="synthetic",
    native_symbol="BTC",
    base=AssetIdentity(AssetId("BTC"), "BTC"),
    quote=AssetIdentity(AssetId("USDT"), "USDT"),
    settlement=AssetIdentity(AssetId("USDC"), "USDC"),
    settlement_conversion="quanto_no_fx",
    tick_size=None,
    lot_size=Decimal("0.00001"),
    market_type="perpetual",
    constraints=OrderConstraints(price_rule="hyperliquid_significant_digits"),
    metadata_source="offline-pinned-synthetic",
)

_BookData = tuple[int, tuple[tuple[int, int, int] | None, ...]]
_Print = tuple[int, int, str, int, int]
_TradeKey = tuple[int, int]
_TradeValue = tuple[str, int, int]


@dataclass(slots=True)
class _Bucket:
    buy: int = 0
    sell: int = 0
    count: int = 0
    reason: str | None = None
    received: int | None = None


def _fail(reason: str) -> NoReturn:
    raise EvidenceError(reason)


def _fields(value: object, fields: set[str], kind: str) -> dict:
    if not isinstance(value, dict) or set(value) != fields:
        _fail(f"invalid_{kind}")
    return value


def _integer(value: object, kind: str) -> int:
    if type(value) is not int or value < 0:
        _fail(f"invalid_{kind}")
    return value


def _native_text(value: object) -> str:
    # Check before cache lookup: JSON arrays/objects are not hashable, and no
    # non-text value may share a cached numeric conversion.
    if type(value) is not str:
        _fail("invalid_native_decimal")
    return value


def _quantity(value: object) -> tuple[int, str]:
    return _quantity_text(_native_text(value))


@lru_cache(maxsize=_MAX_CONVERSIONS)
def _quantity_text(value: str) -> tuple[int, str]:
    number = decimal(value, positive=True)
    _INSTRUMENT.validate_quantity(number)
    with localcontext(DECIMAL_CONTEXT):
        return int(number * _LOTS), canonical_decimal(number)


def _price(value: object) -> tuple[int, str]:
    return _price_text(_native_text(value))


@lru_cache(maxsize=_MAX_CONVERSIONS)
def _price_text(value: str) -> tuple[int, str]:
    number = decimal(value, positive=True)
    validate_price(_INSTRUMENT, number)
    with localcontext(DECIMAL_CONTEXT):
        return int(number * _DECI), canonical_decimal(number)


def _retained_size(value: object) -> int:
    """Overcount shared scalar objects; reserve rather than estimate occupancy."""
    return getsizeof(value) + (
        sum(_retained_size(item) for item in value) if isinstance(value, tuple) else 0
    )


def _payload(event: Delivery) -> tuple[_BookData | list[_Print], str]:
    try:
        payload = exact_json_loads(event.raw.decode("utf-8"), max_bytes=MAX_RAW_BYTES)
    except ValueError as exc:
        raise EvidenceError("invalid_market_payload") from exc
    if event.channel == "book":
        outer = _fields(payload, {"channel", "data"}, "book")
        if outer["channel"] != "bbo":
            _fail("invalid_book")
        data = _fields(outer["data"], {"coin", "time", "bbo"}, "book")
        if data["coin"] != "BTC":
            _fail("wrong_coin")
        stamp = _integer(data["time"], "source_time")
        if stamp >= _MAX_SOURCE_MS:
            _fail("invalid_source_time")
        sides = data["bbo"]
        if not isinstance(sides, list) or len(sides) != 2:
            _fail("invalid_book")
        levels: list[tuple[int, int, int] | None] = []
        normalized_book: list[dict[str, str | int] | None] = []
        for side in sides:
            if side is None:
                levels.append(None)
                normalized_book.append(None)
                continue
            level = _fields(side, {"px", "sz", "n"}, "book_level")
            px, normalized_px = _price(level["px"])
            sz, normalized_sz = _quantity(level["sz"])
            n = _integer(level["n"], "book_level")
            if not 0 < n <= MAX_SEQUENCE:
                _fail("invalid_book_level")
            levels.append((px, sz, n))
            normalized_book.append({"px": normalized_px, "sz": normalized_sz, "n": n})
        result = (stamp, tuple(levels))
        digest = sha256(
            canonical(
                {
                    "channel": "bbo",
                    "data": {
                        "coin": "BTC",
                        "time": stamp,
                        "bbo": normalized_book,
                    },
                }
            )
        ).hexdigest()
        return result, digest
    if event.channel != "tape":
        _fail("invalid_channel")
    outer = _fields(payload, {"channel", "data"}, "trades")
    if outer["channel"] != "trades" or not isinstance(outer["data"], list):
        _fail("invalid_trades")
    prints: list[_Print] = []
    normalized_trades: list[dict[str, str | int]] = []
    for raw_trade in outer["data"]:
        trade = _fields(raw_trade, {"time", "coin", "tid", "side", "px", "sz"}, "trade")
        if trade["coin"] != "BTC":
            _fail("wrong_coin")
        stamp = _integer(trade["time"], "source_time")
        tid = _integer(trade["tid"], "trade_id")
        if stamp >= _MAX_SOURCE_MS:
            _fail("invalid_source_time")
        if tid >= _MAX_TID:
            _fail("invalid_trade_id")
        side = trade["side"]
        if (
            not isinstance(side, str)
            or not side
            or len(side) > 32
            or not side.isascii()
            or not side.isprintable()
            or side.isspace()
        ):
            _fail("invalid_trade_side")
        px, normalized_px = _price(trade["px"])
        lots, normalized_sz = _quantity(trade["sz"])
        prints.append((stamp, tid, side, px, lots))
        normalized_trades.append(
            {
                "time": stamp,
                "coin": "BTC",
                "tid": tid,
                "side": side,
                "px": normalized_px,
                "sz": normalized_sz,
            }
        )
    return prints, sha256(
        canonical({"channel": "trades", "data": normalized_trades})
    ).hexdigest()


class Market:
    """Single-threaded consumer state; apply errors are terminal to the caller."""

    def __init__(self) -> None:
        self._generation = {"book": 0, "tape": 0}
        self._ordinal = {"book": 0, "tape": 0}
        self._last_receipt = {"book": -1, "tape": -1}
        self._last_apply = {"book": -1, "tape": -1}
        self._reset_at = {"book": 0, "tape": 0}
        self._quote: Touch = Touch(None, None, None, "no_book")
        self._quote_before = self._quote
        self._quote_since: int | None = None
        self._stale_sum = 0
        self._stale_starts = array("q")
        self._stale_ends = array("q")
        self._stale_totals = array("q")
        self._ambiguous_book_cut: int | None = None
        self._seen_bbo: set[_BookData] = set()
        self._seen_trades: dict[_TradeKey, _TradeValue] = {}
        self._dedup_bytes = 0
        self._watermark: int | None = None
        self._quarantine = True
        self._seeded_at: int | None = None
        self._bins: dict[int, _Bucket] = {}

    def reset(self, channel: str, generation: int, at: int) -> None:
        if (
            type(channel) is not str
            or channel not in self._generation
            or type(generation) is not int
            or generation > MAX_SEQUENCE
            or generation != self._generation[channel] + 1
        ):
            _fail("invalid_generation")
        if (
            type(at) is not int
            or not 0 <= at < END
            or at < max(self._last_apply[channel], self._reset_at[channel])
        ):
            _fail("invalid_reset_time")
        if channel == "book":
            self._set_quote(Touch(None, None, None, "no_book"), at)
            self._ambiguous_book_cut = None
        else:
            self._bins.clear()
            self._watermark = None
            self._seeded_at = None
            self._quarantine = True
        self._generation[channel] = generation
        self._reset_at[channel] = at
        # Seen identities, ordinals and receipt checks are session scoped.

    def _reserve_dedup(self, count: int, size: int, channel: str) -> None:
        if (
            len(self._seen_bbo) + len(self._seen_trades) + count > _MAX_KEYS
            or self._dedup_bytes + size > _MAX_DEDUP_BYTES
        ):
            _fail(f"{channel}_dedup_capacity")

    def _set_quote(self, quote: Touch, at: int) -> None:
        self._close_stale(at)
        # One predecessor for the entire equal-stamp group, not each delivery.
        if self._quote_since != at:
            self._quote_before = self._quote
        self._quote = quote
        self._quote_since = at

    def _close_stale(self, at: int) -> None:
        if self._quote_since is not None and self._quote.received is not None:
            start = max(self._quote_since, self._quote.received + SECOND)
            if at > start:
                merge = bool(self._stale_ends and self._stale_ends[-1] == start)
                if not merge and len(self._stale_starts) >= _MAX_STALE_INTERVALS:
                    _fail("stale_history_capacity")
                self._stale_sum += at - start
                if merge:
                    self._stale_ends[-1] = at
                    self._stale_totals[-1] = self._stale_sum
                else:
                    self._stale_starts.append(start)
                    self._stale_ends.append(at)
                    self._stale_totals.append(self._stale_sum)

    def apply(self, event: Delivery) -> str:
        if type(event) is not Delivery:
            _fail("invalid_delivery")
        validate_event(event)
        channel = event.channel
        if (
            not self._generation[channel]
            or event.generation != self._generation[channel]
        ):
            _fail("invalid_generation")
        if event.ordinal != self._ordinal[channel] + 1:
            _fail("invalid_ordinal")
        if event.received < max(
            self._last_receipt[channel], self._reset_at[channel]
        ) or event.lo < max(self._reset_at[channel], self._last_apply[channel]):
            _fail("invalid_delivery_clock")
        try:
            parsed, digest = _payload(event)
        except (ValueError, ArithmeticError) as exc:
            if isinstance(exc, EvidenceError):
                raise
            raise EvidenceError("invalid_market_payload") from exc
        if channel == "book":
            book = cast(_BookData, parsed)
            if book not in self._seen_bbo:
                size = _retained_size(book) + _HASH_ENTRY_BYTES
                self._reserve_dedup(1, size, "book")
                _, levels = book
                bid, ask = levels
                if bid is None or ask is None:
                    quote = Touch(
                        event.received,
                        bid[0] if bid else None,
                        ask[0] if ask else None,
                        "incomplete_book",
                        event.ordinal,
                    )
                elif bid[0] >= ask[0]:
                    quote = Touch(
                        event.received, bid[0], ask[0], "crossed_book", event.ordinal
                    )
                else:
                    quote = Touch(event.received, bid[0], ask[0], None, event.ordinal)
                self._set_quote(quote, event.hi)
                self._seen_bbo.add(book)
                self._dedup_bytes += size
        else:
            prints = cast(list[_Print], parsed)
            unique: dict[_TradeKey, _TradeValue] = {}
            new: dict[_TradeKey, _TradeValue] = {}
            size = 0
            for stamp, tid, side, px, lots in prints:
                trade_key = (stamp, tid)
                value = (side, px, lots)
                previous = unique.get(trade_key)
                if previous is not None:
                    if previous != value:
                        _fail("conflicting_trade_key")
                    continue
                previous = self._seen_trades.get(trade_key)
                if previous is not None and previous != value:
                    _fail("conflicting_trade_key")
                unique[trade_key] = value
                if previous is None:
                    new[trade_key] = value
                    size += (
                        _retained_size(trade_key)
                        + _retained_size(value)
                        + _HASH_ENTRY_BYTES
                    )
            self._reserve_dedup(len(new), size, "trade")
            # All validation and reservation precede any visible mutation.
            self._seen_trades.update(new)
            self._dedup_bytes += size
            if self._quarantine:
                if prints:
                    self._watermark = max(stamp for stamp, *_ in prints)
                    self._seeded_at = event.hi
                    self._quarantine = False
            else:
                bucket = self._bins.setdefault(event.hi // STEP, _Bucket())
                excluded = False
                unknown_side = False
                admitted = False
                for trade_key, (side, _, lots) in unique.items():
                    if side not in ("A", "B"):
                        unknown_side = True
                        continue
                    if self._watermark is not None and trade_key[0] <= self._watermark:
                        excluded = True
                        continue
                    if trade_key not in new:
                        continue
                    admitted = True
                    if side == "B":
                        bucket.buy += lots
                    else:
                        bucket.sell += lots
                    bucket.count += 1
                # Receipts are monotone within the session. Only a contributing
                # print establishes provenance; duplicates and empty arrays do not.
                if admitted and bucket.received is None:
                    bucket.received = event.received
                if unknown_side:
                    bucket.reason = "unknown_side"
                elif excluded and bucket.reason is None:
                    bucket.reason = "mixed_tape" if admitted else "ambiguous_tape"
        self._ordinal[channel] = event.ordinal
        self._last_receipt[channel] = event.received
        self._last_apply[channel] = event.hi
        return digest

    def ambiguous(self, event: Delivery, cut: int) -> None:
        if type(event) is not Delivery:
            _fail("invalid_delivery")
        validate_event(event)
        if type(cut) is not int or not event.lo < cut <= event.hi:
            _fail("invalid_ambiguity")
        if event.channel == "book":
            self._ambiguous_book_cut = cut
        elif cut % STEP == 0:
            # Only D splits tape bins. A lies inside one unambiguous D-bin.
            for index in {(cut - 1) // STEP, cut // STEP}:
                bucket = self._bins.setdefault(index, _Bucket())
                if bucket.reason is None:
                    bucket.reason = "ambiguous_application"

    def touch(self, cut: int) -> Touch:
        if type(cut) is not int or not 0 <= cut <= END:
            _fail("invalid_cut")
        # Engine snapshots advance with the sequencer; historical Touch objects
        # already live in immutable Points. Only exact-stamp exclusion needs a
        # predecessor here. Backward stale-duration queries remain independent.
        if self._quote_since is not None and cut < self._quote_since:
            _fail("historical_touch_unavailable")
        quote = self._quote_before if cut == self._quote_since else self._quote
        if self._ambiguous_book_cut == cut:
            return Touch(
                quote.received,
                quote.bid,
                quote.ask,
                "ambiguous_application",
                quote.ordinal,
            )
        if quote.received is None or quote.reason is not None:
            return quote
        if cut - quote.received >= SECOND:
            return Touch(
                quote.received, quote.bid, quote.ask, "stale_book", quote.ordinal
            )
        return quote

    def bins(self, j: int) -> tuple[Bin, ...]:
        if type(j) is not int or not 0 <= j < END // STEP:
            _fail("invalid_cut")
        result = []
        for index in range(max(0, j - 5), j):
            start = index * STEP
            bucket = self._bins.get(index)
            if self._generation["tape"] > 1 and start < self._reset_at["tape"]:
                result.append(Bin(0, 0, 0, "tape_reset"))
            elif self._seeded_at is None or start < self._seeded_at:
                result.append(Bin(0, 0, 0, "tape_startup"))
            elif bucket is None:
                result.append(Bin(0, 0, 0, "quiet_tape"))
            elif bucket.reason is not None:
                result.append(Bin(bucket.buy, bucket.sell, bucket.count, bucket.reason))
            elif not bucket.count:
                result.append(Bin(0, 0, 0, "quiet_tape"))
            else:
                result.append(Bin(bucket.buy, bucket.sell, bucket.count, None))
        return tuple(result)

    def _bin_starts(self, j: int) -> tuple[int, ...]:
        """Private receipt provenance, frozen by the engine alongside its bins."""
        starts = []
        for index in range(max(0, j - 5), j):
            left = index * STEP
            bucket = self._bins.get(index)
            # Startup bins discard their prints, so their receipts cannot extend
            # the history required by the retained, fully seeded bins.
            starts.append(
                min(left, bucket.received)
                if self._seeded_at is not None
                and left >= self._seeded_at
                and bucket is not None
                and bucket.received is not None
                else left
            )
        return tuple(starts)

    def stale(self, cut: int) -> int:
        if type(cut) is not int or not 0 <= cut <= END:
            _fail("invalid_cut")
        index = bisect_right(self._stale_starts, cut) - 1
        total = (
            0
            if index < 0
            else (
                (self._stale_totals[index - 1] if index else 0)
                + min(cut, self._stale_ends[index])
                - self._stale_starts[index]
            )
        )
        if self._quote_since is not None and self._quote.received is not None:
            start = max(self._quote_since, self._quote.received + SECOND)
            total += max(0, cut - start)
        return total


def burst(bins: tuple[Bin, ...]) -> int:
    """Exact sign of F10's five-bin, inclusive-volume/side threshold."""
    if len(bins) != 5 or any(
        not isinstance(item, Bin)
        or any(
            type(value) is not int or value < 0
            for value in (item.buy, item.sell, item.count)
        )
        or item.reason is not None
        or item.count < 1
        or item.buy + item.sell <= 0
        for item in bins
    ):
        _fail("unsupported_burst")
    current = bins[-1]
    volume = current.buy + current.sell
    if (
        current.count < 3
        or 2 * volume < sum(item.buy + item.sell for item in bins[:-1])
        or 10 * max(current.buy, current.sell) < 7 * volume
    ):
        return 0
    return 1 if current.buy > current.sell else -1
