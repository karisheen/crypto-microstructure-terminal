"""Pure, connection-local default-perpetual compact depth reconstruction.

Inputs are already exact-JSON-decoded ``message['data']`` values. A caller must
serialize calls and create a new processor for each connection generation.
Timestamps are sanity checks, not evidence against silent upstream diff loss.
"""

import base64
from decimal import Decimal
import zlib

from ..events import BookUpdate, Control, LevelChange, RawFrame, SubscriptionKey
from ..instruments import Instrument
from ..precision import decimal, exact_json_loads
from ..quality import Capabilities
from .base import DecodeError, DecodedEvent, DecodeResult
from .hyperliquid import (
    COMPACT_STRATEGY_ID,
    HyperliquidAdapter,
    HyperliquidBookReducer,
    WS_URL,
    validate_price,
)

# Local resource ceilings, not provider maxima. Plain vectors are separately
# bounded by their exact schema, twenty levels and the shared decimal policy.
MAX_COMPRESSED_BYTES = 64 * 1024
MAX_ENCODED_BYTES = 4 * ((MAX_COMPRESSED_BYTES + 2) // 3)
MAX_INFLATED_BYTES = 64 * 1024
MAX_ENVELOPE_BYTES = 128 * 1024
_DEPTH = 20
_SNAPSHOT_FIELDS = frozenset(("coin", "time", "levels"))
_DIFF_FIELDS = frozenset(("c", "t", "r", "l"))
_SNAPSHOT_LEVEL_FIELDS = frozenset(("px", "sz", "n"))
_DIFF_LEVEL_FIELDS = frozenset(("p", "s"))

_Side = tuple[tuple[Decimal, Decimal], ...]


class _CompactDepthError(ValueError):
    """Fixed public exception text with a bounded diagnostic reason."""

    def __init__(self, reason: str):
        super().__init__("compact_depth_invalid_payload")
        self.reason = reason


def _check_instrument(instrument: Instrument) -> None:
    if (
        not isinstance(instrument, Instrument)
        or instrument.venue != "hyperliquid"
        or instrument.api_family != "info"
        or instrument.market_type != "perpetual"
        or instrument.dex_namespace != "default"
        or ":" in instrument.native_symbol
        or instrument.metadata_status != "verified"
        or instrument.lot_size is None
    ):
        raise ValueError("compact_depth_requires_default_perpetual")


def _object(value: object, fields: frozenset[str]) -> dict:
    if not isinstance(value, dict) or value.keys() != fields:
        raise ValueError("compact_depth_schema")
    return value


def _sides(value: object) -> list:
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError("compact_depth_sides")
    for side in value:
        if not isinstance(side, list) or len(side) > _DEPTH:
            raise ValueError("compact_depth_vector")
    return value


def _integer(value: object) -> int:
    if type(value) is not int or value < 0 or value.bit_length() > 128:
        raise ValueError("compact_depth_integer")
    return value


def _inflate(value: object) -> object:
    if not isinstance(value, str) or not value or len(value) > MAX_ENCODED_BYTES:
        raise ValueError("compact_depth_encoded_limit")
    # Check decoded size before base64 allocates its output. Strict decoding and
    # canonical re-encoding below reject whitespace, extra padding and pad bits.
    padding = 2 if value.endswith("==") else int(value.endswith("="))
    if len(value) % 4 or len(value) // 4 * 3 - padding > MAX_COMPRESSED_BYTES:
        raise ValueError("compact_depth_compressed_limit")
    encoded = value.encode("ascii")
    compressed = base64.b64decode(encoded, validate=True)
    if base64.b64encode(compressed) != encoded:
        raise ValueError("compact_depth_base64")
    inflater = zlib.decompressobj(wbits=-zlib.MAX_WBITS)
    inflated = inflater.decompress(compressed, MAX_INFLATED_BYTES + 1)
    if (
        len(inflated) > MAX_INFLATED_BYTES
        or inflater.unconsumed_tail
        or not inflater.eof
        or inflater.unused_data
    ):
        raise ValueError("compact_depth_deflate")
    # Decode explicitly: json.loads(bytes) would also accept UTF-16/UTF-32.
    return exact_json_loads(inflated.decode("utf-8"), max_bytes=MAX_INFLATED_BYTES)


class CompactDepth:
    """One serialized reconstruction chain; any rejected input retires it.

    ``levels`` is immutable ``(bids, asks)`` in native best-first order, each a
    tuple of ``(Decimal price, Decimal size)``. ``last_timestamp_ms`` is the
    accepted venue time. Both are cleared on failure; only a new ``s`` can seed
    the next chain. A later snapshot replaces, rather than merges, the book.
    """

    def __init__(self, instrument: Instrument):
        _check_instrument(instrument)
        self._instrument = instrument
        self._levels: tuple[_Side, _Side] = ((), ())
        self._last_timestamp_ms: int | None = None

    @property
    def levels(self) -> tuple[_Side, _Side]:
        return self._levels

    @property
    def last_timestamp_ms(self) -> int | None:
        return self._last_timestamp_ms

    def _level(self, value: object, *, snapshot: bool) -> tuple[Decimal, Decimal]:
        item = _object(
            value, _SNAPSHOT_LEVEL_FIELDS if snapshot else _DIFF_LEVEL_FIELDS
        )
        price_text, size_text = (
            (item["px"], item["sz"]) if snapshot else (item["p"], item["s"])
        )
        if not isinstance(price_text, str) or not isinstance(size_text, str):
            raise ValueError("compact_depth_decimal_strings")
        price = decimal(price_text, positive=True)
        size = decimal(size_text, positive=True)
        validate_price(self._instrument, price)
        self._instrument.validate_quantity(size)
        if snapshot:
            _integer(item["n"])
        return price, size

    def _snapshot_side(self, values: list, *, bids: bool) -> _Side:
        result = tuple(self._level(value, snapshot=True) for value in values)
        for previous, current in zip(result, result[1:]):
            ordered = previous[0] > current[0] if bids else previous[0] < current[0]
            if not ordered:
                raise ValueError("compact_depth_snapshot_order")
        return result

    def _diff_side(
        self, old: _Side, removals: list, upserts: list, *, bids: bool
    ) -> _Side:
        indices = set()
        for value in removals:
            try:
                index = _integer(value)
            except ValueError:
                raise ValueError("compact_depth_removal_index") from None
            if index >= len(old) or index in indices:
                raise ValueError("compact_depth_removal_index")
            indices.add(index)
        # All indices refer to the old side, never the progressively edited side.
        result = {
            price: size
            for index, (price, size) in enumerate(old)
            if index not in indices
        }
        prices = set()
        for value in upserts:
            price, size = self._level(value, snapshot=False)
            if price in prices:
                raise ValueError("compact_depth_duplicate_upsert")
            prices.add(price)
            # Equal Decimal keys retain the first spelling unless removed first.
            result.pop(price, None)
            result[price] = size
        if len(result) > _DEPTH:
            raise ValueError("compact_depth_depth_exceeded")
        return tuple(sorted(result.items(), reverse=bids))

    def apply(self, data: object) -> DecodedEvent:
        """Return a full bounded book, or clear the baseline and raise ValueError.

        Control messages and outer channel envelopes are not depth payloads.
        Equal or backward times are ambiguous even for a replacement snapshot;
        they retire the chain instead of guessing whether a diff was included.
        """
        try:
            if not isinstance(data, dict) or len(data) != 1:
                raise ValueError("compact_depth_union")
            variant = next(iter(data))
            if variant == "s":
                payload = _object(data[variant], _SNAPSHOT_FIELDS)
                symbol, timestamp = payload["coin"], _integer(payload["time"])
            elif variant in ("u", "c"):
                if self._last_timestamp_ms is None:
                    raise ValueError("compact_depth_requires_snapshot")
                payload = _object(
                    _inflate(data[variant]) if variant == "c" else data[variant],
                    _DIFF_FIELDS,
                )
                symbol, timestamp = payload["c"], _integer(payload["t"])
            else:
                raise ValueError("compact_depth_union")
            if not isinstance(symbol, str) or symbol != self._instrument.native_symbol:
                raise ValueError("compact_depth_symbol")
            if (
                self._last_timestamp_ms is not None
                and timestamp <= self._last_timestamp_ms
            ):
                raise ValueError("compact_depth_ambiguous_time")
            if variant == "s":
                sides = _sides(payload["levels"])
                bids = self._snapshot_side(sides[0], bids=True)
                asks = self._snapshot_side(sides[1], bids=False)
            else:
                removals, upserts = _sides(payload["r"]), _sides(payload["l"])
                bids = self._diff_side(
                    self._levels[0], removals[0], upserts[0], bids=True
                )
                asks = self._diff_side(
                    self._levels[1], removals[1], upserts[1], bids=False
                )
            if not bids or not asks or bids[0][0] >= asks[0][0]:
                raise ValueError("compact_depth_invalid_spread")
            event = DecodedEvent(
                BookUpdate(
                    "snapshot",
                    tuple(
                        LevelChange(side, price, size)
                        for side, levels in (("bid", bids), ("ask", asks))
                        for price, size in levels
                    ),
                    _DEPTH,
                ),
                exchange_event_wall_ns=timestamp * 1_000_000,
                exchange_time_kind=(
                    "book_snapshot" if variant == "s" else "book_reconstructed"
                ),
            )
        except (ValueError, UnicodeError, zlib.error) as exc:
            self._levels = ((), ())
            self._last_timestamp_ms = None
            # Match only known internal diagnostics; never forward wire text.
            reason = {
                "compact_depth_requires_snapshot": "compact_missing_snapshot",
                "compact_depth_ambiguous_time": "compact_ambiguous_time",
                "compact_depth_removal_index": "compact_invalid_indices",
                "compact_depth_duplicate_upsert": "compact_duplicate_upsert",
                "compact_depth_symbol": "compact_symbol",
                "compact_depth_invalid_spread": "compact_invalid_spread",
                "compact_depth_depth_exceeded": "compact_depth",
            }.get(str(exc), "compact_schema")
            raise _CompactDepthError(reason) from None
        self._levels = (bids, asks)
        self._last_timestamp_ms = timestamp
        return event


class CompactBookAdapter(HyperliquidAdapter):
    """Private to one display-book supervisor; never shared across subscriptions.

    Each new connection epoch must acknowledge the exact native subscription
    and seed its own reconstruction chain. This is not lossless event flow.
    """

    max_frame_bytes = MAX_ENVELOPE_BYTES

    def __init__(self, *, dex: str = ""):
        if dex:
            raise ValueError("compact_depth_requires_default_perpetual")
        super().__init__()
        self._binding: tuple[Instrument, SubscriptionKey] | None = None
        self._epoch: int | None = None
        self._connection: tuple[str, str, str, str] | None = None
        self._last_ordinal: int | None = None
        self._acked = False
        self._depth: CompactDepth | None = None

    def _check(self, instrument: Instrument, key: SubscriptionKey) -> None:
        super()._check(instrument, key)
        _check_instrument(instrument)
        if key.channel != "book" or key.depth != _DEPTH or key.aggregation:
            raise ValueError("compact_depth_requires_native_20")

    def _subscription(self, instrument: Instrument, key: SubscriptionKey) -> dict:
        self._check(instrument, key)
        return {"type": "l2", "c": instrument.native_symbol}

    def snapshot_request(self, instrument: Instrument, key: SubscriptionKey) -> None:
        self._check(instrument, key)
        return None

    def capabilities(
        self, instrument: Instrument, key: SubscriptionKey
    ) -> Capabilities:
        self._check(instrument, key)
        return Capabilities(snapshot=True, deltas=True)

    def invalidate_connection(self) -> None:
        """Retire reconstruction only after the owner has joined decode work.

        Keep binding, connection identity and ordinal high-water marks: clearing
        the baseline must not grant old input a new connection's authority.
        """
        self._acked = False
        self._depth = None

    def new_reducer(
        self, instrument: Instrument, key: SubscriptionKey
    ) -> HyperliquidBookReducer:
        capabilities = self.capabilities(instrument, key)
        binding = instrument, key
        if self._binding is not None and self._binding != binding:
            raise ValueError("compact_subscription")
        reducer = HyperliquidBookReducer(
            instrument,
            key,
            capabilities=capabilities,
            max_levels=_DEPTH,
            effective_depth=_DEPTH,
            price_validator=validate_price,
            strategy_id=COMPACT_STRATEGY_ID,
            adapter_revision="hyperliquid-compact-l2-v1",
        )
        self.invalidate_connection()
        self._binding = binding
        self._depth = CompactDepth(instrument)
        return reducer

    def decode(
        self, frame: RawFrame, instrument: Instrument, key: SubscriptionKey
    ) -> DecodeResult:
        try:
            self._check(instrument, key)
            if frame.transport != "ws" or frame.endpoint_id != WS_URL:
                raise _CompactDepthError("compact_transport")
            binding = instrument, key
            if self._binding is not None and self._binding != binding:
                raise _CompactDepthError("compact_subscription")
            connection = (
                frame.session_id,
                frame.stream_id,
                frame.connection_id,
                frame.clock_id,
            )
            if self._epoch is not None:
                # Epoch and connection identity are established together.
                previous_connection = self._connection
                assert previous_connection is not None
                if (
                    frame.connection_epoch < self._epoch
                    or frame.connection_epoch == self._epoch
                    and connection != previous_connection
                    or connection[0] != previous_connection[0]
                    or connection[1] != previous_connection[1]
                    or connection[3] != previous_connection[3]
                ):
                    raise _CompactDepthError("compact_epoch")
            if self._epoch is None or frame.connection_epoch > self._epoch:
                self._binding = binding
                self._epoch = frame.connection_epoch
                self._connection = connection
                self._acked = False
                # new_reducer may already have supplied an empty processor.
                if self._depth is None or self._depth.last_timestamp_ms is not None:
                    self._depth = CompactDepth(instrument)
            if (
                self._last_ordinal is not None
                and frame.ingest_ordinal <= self._last_ordinal
            ):
                raise _CompactDepthError("compact_order")
            self._last_ordinal = frame.ingest_ordinal
            if len(frame.payload) > MAX_ENVELOPE_BYTES:
                raise _CompactDepthError("compact_schema")
            message = exact_json_loads(
                frame.payload.decode("utf-8"), max_bytes=MAX_ENVELOPE_BYTES
            )
            if not isinstance(message, dict):
                raise _CompactDepthError("compact_schema")
            channel = message.get("channel")
            if channel == "pong":
                if (
                    message.keys()
                    not in (
                        {"channel"},
                        {"channel", "data"},
                    )
                    or message.get("data") is not None
                ):
                    raise _CompactDepthError("compact_schema")
                return DecodeResult(
                    controls=(Control("heartbeat", "hyperliquid_pong"),)
                )
            if message.keys() != {"channel", "data"}:
                raise _CompactDepthError("compact_schema")
            if channel == "subscriptionResponse":
                ack = message["data"]
                if (
                    self._acked
                    or not isinstance(ack, dict)
                    or ack.keys() != {"method", "subscription"}
                    or ack["method"] != "subscribe"
                ):
                    raise _CompactDepthError("compact_ack")
                received = ack["subscription"]
                if (
                    not isinstance(received, dict)
                    or not {"type", "c"} <= received.keys()
                    or received.keys() - {"type", "c", "s", "m"}
                    or received["type"] != "l2"
                    or received["c"] != instrument.native_symbol
                    or received.get("s") is not None
                    or received.get("m") is not None
                ):
                    raise _CompactDepthError("compact_ack")
                self._acked = True
                return DecodeResult(
                    controls=(Control("ack", "hyperliquid_compact_subscribed"),)
                )
            if channel != "l2":
                raise _CompactDepthError("compact_channel")
            if not self._acked:
                raise _CompactDepthError("compact_ack")
            if self._depth is None:
                self._depth = CompactDepth(instrument)
            return DecodeResult(events=(self._depth.apply(message["data"]),))
        except (ValueError, TypeError, KeyError, ArithmeticError) as exc:
            self._depth = None
            reason = (
                exc.reason if isinstance(exc, _CompactDepthError) else "compact_schema"
            )
            if reason in ("compact_ack", "compact_epoch"):
                self._acked = False
            return DecodeResult(error=DecodeError(reason, frame.payload_sha256, reason))
