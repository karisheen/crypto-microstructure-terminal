"""Pinned synthetic identities, immutable records and strict offline wire encoding."""

import base64
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, fields, is_dataclass
from datetime import date, timedelta
from fractions import Fraction
from hashlib import sha256
import json
import math
import re
from typing import Any

SECOND = 10**9
MS = 10**6
STEP = 10 * SECOND
DELAY = 250 * MS
SLOTS = 360
END = 3600 * SECOND
LEASE = 5 * SECOND
MAX_LAG = 2 * SECOND
PROTOCOL = "f10-offline-v1"
LANES = ("F", "M0", "M1", "M2", "K")
MAX_RAW_BYTES = 64 * 1024
MAX_EVENT_BYTES = 96 * 1024
MAX_SEQUENCE = (1 << 63) - 1
_MAX_CANONICAL_DEPTH = 64

_CHANNELS = ("book", "tape")
_STATUSES = ("started", "unstarted", "failed_start", "interrupted", "unknown")
_KINDS = ("open", "renew", "pong", "fault", "clock", "loss", "close")
_FAILURES = ("fault", "clock", "loss")
_CODE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z", re.ASCII)
_ROOT = re.compile(r"[0-9a-f]{64}\Z", re.ASCII)
_SLOT_DAYS = (0, 1, 2, 3, 5)
_SLOT_HOURS = (0, 6, 12, 18, 3)
_WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Saturday")


class EvidenceError(ValueError):
    """Rejected evidence, identified by a short non-sensitive reason code."""


def _integer(value: object, minimum: int, maximum: int, reason: str) -> None:
    if type(value) is not int or not minimum <= value <= maximum:
        raise EvidenceError(reason)


def _choice(value: object, choices: tuple[str, ...], reason: str) -> None:
    if type(value) is not str or value not in choices:
        raise EvidenceError(reason)


def _code(value: object, reason: str) -> None:
    if type(value) is not str or _CODE.fullmatch(value) is None:
        raise EvidenceError(reason)


@dataclass(frozen=True, slots=True)
class Plan:
    """Fully synthetic attempt; never a reconstruction of historical application."""

    slot: int = 0
    session: str = "synthetic"
    clock: str = "synthetic-mono"
    boot: str = "synthetic-boot"
    epoch: int = 1
    status: str = "started"

    def __post_init__(self) -> None:
        _validate_plan(self)


def _validate_plan(plan: Plan) -> None:
    if type(plan) is not Plan:
        raise EvidenceError("plan_type")
    _integer(plan.slot, 0, len(_SLOT_DAYS) - 1, "plan_slot")
    _code(plan.session, "plan_session")
    _choice(plan.clock, ("synthetic-mono",), "plan_clock")
    _choice(plan.boot, ("synthetic-boot",), "plan_boot")
    _integer(plan.epoch, 1, MAX_SEQUENCE, "plan_epoch")
    _choice(plan.status, _STATUSES, "plan_status")


def scope(plan: Plan) -> dict[str, Any]:
    """Return genesis provenance, excluding the terminal disposition of the plan.

    Terminal bindings must also include the full Plan. All dates, anchors, source
    identities and health evidence here are synthetic, not host observations.
    """
    _validate_plan(plan)
    day = date(2026, 1, 5) + timedelta(days=_SLOT_DAYS[plan.slot])
    hour = _SLOT_HOURS[plan.slot]
    utc_ns = ((day - date(1970, 1, 1)).days * 86400 + hour * 3600) * SECOND
    return {
        "protocol": PROTOCOL,
        "mode": "offline_synthetic",
        "hardware_evidence": False,
        "authorized": False,
        "evidence": {
            "application": "fully-synthetic-explicit-brackets",
            "historical_application": "unknown-not-reconstructed",
            "missing_application": "reject-never-infer-from-receipt-or-publication",
            "concurrency": "serialized-model-not-live-interlock-proof",
        },
        "builds": {
            "provenance": "synthetic-version-identifiers-not-measured-binaries",
            "schema": "f10-offline-schema-v1",
            "decoder": "synthetic-native-json-v1",
            "consumer": "f10-offline-consumer-v1",
            "fixtures": "f10-offline-fixtures-v1",
        },
        "identity": {
            "slot": plan.slot,
            "session": plan.session,
            "clock": plan.clock,
            "boot": plan.boot,
            "epoch": plan.epoch,
        },
        "source": {
            "id": "synthetic-hyperliquid-default-btc-perpetual",
            "venue": "hyperliquid",
            "market": "default-perpetual",
            "coin": "BTC",
            "book": "WsBbo",
            "tape": "trades",
            "metadata": "synthetic-btc-v1",
            "szDecimals": 5,
            "side_mapping": {"B": "buy", "A": "sell"},
            "side_attribution": "provider-proxy-not-independent-aggressor-proof",
            "unknown_side": "reject-not-zero",
            "price_denomination": "USDT",
            "settlement_denomination": "USDC",
            "settlement_model": "quanto_no_fx",
            "addresses": False,
            "upstream_completeness": False,
        },
        "units": {
            "clock": "nanoseconds",
            "ns_per_second": SECOND,
            "ns_per_millisecond": MS,
            "price": "deci-USDT",
            "size": "1e-5 BTC",
            "outcome": "basis-points",
            "outcome_meaning": "delivered-midpoint-change-not-executable-return",
            "price_denomination": "USDT",
            "collateral_and_pnl": "USDC",
            "fx_conversion": False,
            "usd_cash_equivalence": False,
        },
        "schedule": {
            "hypothetical": True,
            "date": day.isoformat(),
            "weekday": _WEEKDAYS[plan.slot],
            "hour_utc": hour,
            "utc_start": f"{day.isoformat()}T{hour:02d}:00:00Z",
            "utc_stop": f"{day.isoformat()}T{hour + 1:02d}:00:00Z",
            "start_ns": 0,
            "end_ns": END,
            "step_ns": STEP,
            "delay_ns": DELAY,
            "slots": SLOTS,
            "prehistory": False,
            "replacement_slots": False,
        },
        "anchor": {
            "clock": plan.clock,
            "boot": plan.boot,
            "monotonic_lo_ns": 0,
            "monotonic_hi_ns": 0,
            "utc_lo_ns": utc_ns,
            "utc_hi_ns": utc_ns,
            "provenance": "synthetic-exact-not-measured",
            "suspend_policy": "clock-break-hard-stop",
            "utc_role": "schedule-only-never-repair-monotonic-order",
            "historical_clock_inference": False,
        },
        "timing": {
            "delivery": "receipt<=publication<=application-lo<=application-hi",
            "application": "atomic-whole-batch-consumer-commit-bracket",
            "health": "local-observation<=detection-lo<=detection-hi",
            "fault_onset": "earliest-conservative-audit-bound-or-unknown",
            "onset_age": "no-assumed-positive-latency-or-maximum-known-age",
            "fault_detection": "immediate-local-interlock-bracket-not-callback",
            "callback": "separate-acknowledgement-bracket-for-transition",
            "known_faults": "delayed-callback-never-delays-local-fence",
            "retroactive_inference": False,
        },
        "policy": {
            "id": "f10-offline-policy-v1",
            "decoder": "synthetic-native-json-v1",
            "consumer": PROTOCOL,
            "lanes": LANES,
            "prefix": "commit-hi-strictly-before-cut",
            "ties": "evidenced-sequence",
            "brackets": "nonoverlapping-shared-endpoints-allowed",
            "quote_age_exclusive_ns": SECOND,
            "latest_quote_only": True,
            "bins": 5,
            "bin_ns": STEP,
            "minimum_prints": 3,
            "volume_multiple": 2,
            "prior_volume_bins": 4,
            "side_share": {"numerator": 7, "denominator": 10},
            "lag_quote_ns": STEP,
            "lag_encoding_ns": 6 * STEP,
            "first_trade_array": "quarantine-and-seed-watermark",
            "reconnect": "reset-history-preserve-dedup",
            "watermark": "exclude-at-or-below-and-reject-mixed-bins",
            "deadline": "completion-hi-strictly-before-A",
            "interlock": "continuous-from-D-through-completion",
            "shadow": "same-frozen-prefix-input-eligible-misses-only",
            "audit": "append-only-never-rewrite-decisions",
            "producer_end": {
                "required": "complete-started-attempt",
                "commitment": "sha256(canonical-scope||uint32be-length-and-event-json)",
                "count": "prior-producer-events-excluding-terminal",
                "verification": "independent-consumer-never-mint-or-auto-wrap",
                "authentication": "transport-completeness-not-upstream-authentication",
            },
            "max_raw_bytes": MAX_RAW_BYTES,
            "max_event_bytes": MAX_EVENT_BYTES,
            "max_sequence": MAX_SEQUENCE,
            "max_identifier_characters": 64,
            "max_work_lanes": len(LANES),
            "max_canonical_depth": _MAX_CANONICAL_DEPTH,
            "limit_refusal": "fail-closed-never-drop-or-coalesce-evidence",
        },
        "health": {
            "channels": _CHANNELS,
            "stage_bits": {"reader": 1, "reducer": 2, "consumer": 4},
            "required_stages": 7,
            "lease_ns": LEASE,
            "maximum_observation_lag_ns": MAX_LAG,
            "observation_lag": "observation-to-hi-not-observation-to-lo",
            "maximum_bracket_uncertainty_ns": MAX_LAG,
            "per_channel": {
                channel: {
                    "stages": ("reader", "reducer", "consumer"),
                    "lease_ns": LEASE,
                    "maximum_detection_bracket_ns": MAX_LAG,
                    "maximum_observation_to_hi_ns": MAX_LAG,
                    "maximum_callback_bracket_ns": MAX_LAG,
                    "maximum_unacknowledged_ns": MAX_LAG,
                    "callback_deadline": "detection-lo-plus-bound-inclusive",
                }
                for channel in _CHANNELS
            },
            "effective": "commit-hi",
            "expiry": "observation-plus-lease-exclusive",
            "retroactive_renewal": False,
            "pong_renews": False,
            "latch": "detection-not-callback",
            "reset": "new-generation-only",
            "unknown_onset": "integrity-unresolved",
            "hard_stop": ("clock", "loss"),
            "callbacks": "one-per-fault-clock-loss-transition",
            "close": "explicit-at-end",
            "terminal_grace_ns": MAX_LAG,
        },
    }


@dataclass(frozen=True, slots=True)
class Delivery:
    lo: int
    hi: int
    channel: str
    generation: int
    ordinal: int
    received: int
    published: int
    raw: bytes


@dataclass(frozen=True, slots=True)
class Health:
    lo: int
    hi: int
    channel: str
    generation: int
    seq: int
    kind: str
    stages: int = 7
    onset: int | None = None
    observed: int | None = None


@dataclass(frozen=True, slots=True)
class Callback:
    lo: int
    hi: int
    channel: str
    generation: int
    seq: int


@dataclass(frozen=True, slots=True)
class Review:
    lo: int
    hi: int
    channel: str
    start: int
    stop: int
    reason: str


@dataclass(frozen=True, slots=True)
class Work:
    lo: int
    hi: int
    j: int
    wake: int
    lanes: tuple[str, ...] = LANES
    shadow: bool = True


@dataclass(frozen=True, slots=True)
class Mark:
    lo: int
    hi: int
    j: int


@dataclass(frozen=True, slots=True)
class ProducerEnd:
    lo: int
    hi: int
    count: int
    root: str


type Event = Delivery | Health | Callback | Review | Work | Mark | ProducerEnd


@dataclass(frozen=True, slots=True)
class Touch:
    received: int | None
    bid: int | None
    ask: int | None
    reason: str | None
    ordinal: int | None = None


@dataclass(frozen=True, slots=True)
class Bin:
    buy: int
    sell: int
    count: int
    reason: str | None


@dataclass(frozen=True, slots=True)
class Path:
    generation: int
    since: int | None
    until: int | None
    reason: str | None


@dataclass(frozen=True, slots=True)
class Point:
    cut: int
    prefix: str
    seq: int
    touch: Touch
    book: Path
    tape: Path
    stale_ns: int | None


@dataclass(frozen=True, slots=True)
class Decision:
    j: int
    point: Point
    wake: int
    lo: int
    hi: int
    bins: tuple[Bin, ...]
    input_status: str
    compute_status: str
    trigger_status: str
    shadow_status: str
    reasons: tuple[str, ...]
    ready: tuple[str, ...]
    x: int | None
    lag_x: int | None
    lag_touch: Touch | None
    inputs: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class Row:
    j: int
    decision: Decision | None
    entry: Point | None
    exit: Point | None
    outcome_status: str
    audit_status: str
    reasons: tuple[str, ...]
    q: bool
    joint: bool
    y: Fraction | None
    scored: tuple[str, ...]
    stale_ns: int | None
    f_input_audit: str = "not_applicable"
    quiet_audit: str = "not_applicable"

    def __post_init__(self) -> None:
        _choice(
            self.f_input_audit,
            ("supported", "impaired", "integrity_unresolved", "not_applicable"),
            "row_f_input_audit",
        )
        _choice(
            self.quiet_audit,
            ("confirmed", "impaired", "integrity_unresolved", "not_applicable"),
            "row_quiet_audit",
        )


@dataclass(frozen=True, slots=True)
class Run:
    plan: Plan
    rows: tuple[Row, ...]
    issues: tuple[str, ...]
    prefix: str
    events: int


_EVENT_TYPES: dict[str, type[Event]] = {
    "delivery": Delivery,
    "health": Health,
    "callback": Callback,
    "review": Review,
    "work": Work,
    "mark": Mark,
    "producer_end": ProducerEnd,
}
_EVENT_TAGS = {cls: tag for tag, cls in _EVENT_TYPES.items()}
_EVENT_NAMES = {
    tag: tuple(f.name for f in fields(cls)) for tag, cls in _EVENT_TYPES.items()
}
_EVENT_FIELDS = {tag: frozenset(names) for tag, names in _EVENT_NAMES.items()}


def validate_event(event: Event) -> None:
    """Validate one event; stateful owners enforce continuity and prefix order."""
    if type(event) not in _EVENT_TAGS:
        raise EvidenceError("event_type")
    terminal = isinstance(event, (Callback, Review, ProducerEnd)) or (
        isinstance(event, Health) and event.kind == "close"
    )
    maximum = END + MAX_LAG if terminal else END - 1
    _integer(event.lo, 0, maximum, "event_clock")
    _integer(event.hi, event.lo, maximum, "event_bracket")
    if isinstance(event, (Delivery, Health, Callback, Review)):
        _choice(event.channel, _CHANNELS, "event_channel")
    if isinstance(event, (Delivery, Health, Callback)):
        _integer(event.generation, 1, MAX_SEQUENCE, "event_generation")
    if isinstance(event, Delivery):
        _integer(event.ordinal, 1, MAX_SEQUENCE, "delivery_ordinal")
        _integer(event.received, 0, event.lo, "delivery_received")
        _integer(event.published, event.received, event.lo, "delivery_published")
        if type(event.raw) is not bytes or not 0 < len(event.raw) <= MAX_RAW_BYTES:
            raise EvidenceError("delivery_raw")
        try:
            event.raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise EvidenceError("delivery_utf8") from exc
    elif isinstance(event, Health):
        _integer(event.seq, 1, MAX_SEQUENCE, "health_seq")
        _choice(event.kind, _KINDS, "health_kind")
        _integer(event.stages, 1 if event.kind == "renew" else 0, 7, "health_stages")
        if event.hi - event.lo > MAX_LAG:
            raise EvidenceError("health_uncertainty")
        if event.observed is not None:
            _integer(
                event.observed, max(0, event.hi - MAX_LAG), event.lo, "health_observed"
            )
        if event.onset is not None:
            if event.kind not in _FAILURES:
                raise EvidenceError("health_onset")
            _integer(event.onset, 0, event.lo, "health_onset")
        if event.kind == "close" and event.lo < END:
            raise EvidenceError("health_close")
    elif isinstance(event, Callback):
        _integer(event.seq, 1, MAX_SEQUENCE, "callback_seq")
        if event.hi - event.lo > MAX_LAG:
            raise EvidenceError("callback_uncertainty")
    elif isinstance(event, Review):
        _integer(event.start, 0, event.lo, "review_start")
        _integer(event.stop, event.start + 1, event.lo, "review_stop")
        _code(event.reason, "review_reason")
    elif isinstance(event, ProducerEnd):
        if event.lo < END or event.lo != event.hi:
            raise EvidenceError("producer_end_clock")
        _integer(event.count, 0, MAX_SEQUENCE, "producer_end_count")
        if type(event.root) is not str or _ROOT.fullmatch(event.root) is None:
            raise EvidenceError("producer_end_root")
    else:
        _integer(event.j, 0, SLOTS - 1, "event_slot")
        cut = event.j * STEP
        if event.hi >= cut + STEP:
            raise EvidenceError("event_window")
        if isinstance(event, Work):
            _integer(event.wake, cut, event.lo, "work_wake")
            if type(event.shadow) is not bool:
                raise EvidenceError("work_shadow")
            if type(event.lanes) is not tuple or len(event.lanes) > len(LANES):
                raise EvidenceError("work_lanes")
            for lane in event.lanes:
                _choice(lane, LANES, "work_lanes")
            if len(set(event.lanes)) != len(event.lanes):
                raise EvidenceError("work_lanes")
        elif event.lo < cut + DELAY:
            raise EvidenceError("mark_early")


def _canonical_types(value: Any, depth: int = 0) -> None:
    """Check types without materializing a second tree or copying dataclasses."""
    if depth > _MAX_CANONICAL_DEPTH:
        raise EvidenceError("canonical_depth")
    kind = type(value)
    if value is None or kind in (str, int, bool, bytes) or isinstance(value, Fraction):
        return
    if kind is float:
        if not math.isfinite(value):
            raise EvidenceError("canonical_nonfinite")
        return
    if kind is dict:
        for key, item in value.items():
            if type(key) is not str:
                raise EvidenceError("canonical_key")
            _canonical_types(item, depth + 1)
        return
    if kind in (tuple, list):
        for item in value:
            _canonical_types(item, depth + 1)
        return
    if not isinstance(value, type) and is_dataclass(value):
        if not getattr(kind, "__dataclass_params__").frozen:
            raise EvidenceError("canonical_mutable")
        for field in fields(value):
            _canonical_types(getattr(value, field.name), depth + 1)
        return
    raise EvidenceError("canonical_type")


def _json_default(value: Any) -> Any:
    if isinstance(value, Fraction):
        return {"numerator": value.numerator, "denominator": value.denominator}
    if type(value) is bytes:
        return base64.b64encode(value).decode("ascii")
    if not isinstance(value, type) and is_dataclass(value):
        return {field.name: getattr(value, field.name) for field in fields(value)}
    raise EvidenceError("canonical_type")


def _dump_json(value: Any) -> bytes:
    """Serialize a validated value without walking its types a second time."""
    try:
        return json.dumps(
            value,
            default=_json_default,
            sort_keys=True,
            ensure_ascii=True,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("ascii")
    except (TypeError, ValueError, RecursionError) as exc:
        raise EvidenceError("canonical_value") from exc


def canonical(value: Any) -> bytes:
    """Encode compact sorted ASCII JSON, retaining exact rational quantities."""
    _canonical_types(value)
    return _dump_json(value)


def _encode_validated_event(event: Event) -> bytes:
    tag = _EVENT_TAGS[type(event)]
    payload = {name: getattr(event, name) for name in _EVENT_NAMES[tag]}
    payload["type"] = tag
    return _dump_json(payload)


def encode_event(event: Event) -> bytes:
    validate_event(event)
    return _encode_validated_event(event)


def witnessed(plan: Plan, events: Iterable[Event]) -> Iterator[Event]:
    """Author a complete stream at its producer, never repair incoming evidence.

    Exceptions or cancellation leave the yielded prefix without a terminal.
    A commitment detects transport loss, not unauthenticated upstream omissions.
    """
    provenance = scope(plan)
    if plan.status != "started":
        raise EvidenceError("producer_end_status")
    digest = sha256(canonical(provenance))
    count = 0
    last_hi = END
    for event in events:
        if isinstance(event, ProducerEnd):
            raise EvidenceError("producer_end_nested")
        raw = encode_event(event)
        if count == MAX_SEQUENCE:
            raise EvidenceError("producer_end_count")
        digest.update(len(raw).to_bytes(4, "big"))
        digest.update(raw)
        count += 1
        last_hi = event.hi
        yield event
    end = max(END, last_hi)
    yield ProducerEnd(end, end, count, digest.hexdigest())


def _pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise EvidenceError("event_duplicate_key")
        result[key] = value
    return result


def _parse_int(text: str) -> int:
    if len(text) > 20:
        raise EvidenceError("event_integer")
    value = int(text)
    if not -MAX_SEQUENCE <= value <= MAX_SEQUENCE:
        raise EvidenceError("event_integer")
    return value


def _reject_number(text: str) -> Any:
    raise EvidenceError("event_number")


def decode_event(raw: bytes) -> Event:
    """Decode only bounded, canonical, exactly typed records of this protocol."""
    if type(raw) is not bytes or not 0 < len(raw) <= MAX_EVENT_BYTES:
        raise EvidenceError("event_size")
    try:
        payload = json.loads(
            raw.decode("ascii"),
            object_pairs_hook=_pairs,
            parse_int=_parse_int,
            parse_float=_reject_number,
            parse_constant=_reject_number,
        )
    except EvidenceError:
        raise
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise EvidenceError("event_json") from exc
    if type(payload) is not dict:
        raise EvidenceError("event_object")
    tag = payload.pop("type", None)
    if type(tag) is not str or tag not in _EVENT_TYPES:
        raise EvidenceError("event_type")
    if payload.keys() != _EVENT_FIELDS[tag]:
        raise EvidenceError("event_fields")
    if tag == "delivery":
        encoded = payload["raw"]
        if type(encoded) is not str or len(encoded) > 4 * ((MAX_RAW_BYTES + 2) // 3):
            raise EvidenceError("delivery_raw")
        try:
            payload["raw"] = base64.b64decode(encoded, validate=True)
        except ValueError as exc:
            raise EvidenceError("delivery_base64") from exc
    elif tag == "work":
        if type(payload["lanes"]) is not list or len(payload["lanes"]) > len(LANES):
            raise EvidenceError("work_lanes")
        payload["lanes"] = tuple(payload["lanes"])
    event = _EVENT_TYPES[tag](**payload)
    validate_event(event)
    if _encode_validated_event(event) != raw:
        raise EvidenceError("event_noncanonical")
    return event
