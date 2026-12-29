"""Synthetic contract boundaries reject ambiguous and untyped wire evidence."""

from dataclasses import FrozenInstanceError, dataclass, replace
from fractions import Fraction
from hashlib import sha256
import json
from struct import pack

import pytest

from src.workstation.f10.schema import (
    DELAY,
    END,
    LANES,
    LEASE,
    MAX_EVENT_BYTES,
    MAX_LAG,
    MAX_RAW_BYTES,
    MAX_SEQUENCE,
    MS,
    PROTOCOL,
    SECOND,
    SLOTS,
    STEP,
    Bin,
    Callback,
    Decision,
    Delivery,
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
    decode_event,
    encode_event,
    scope,
    validate_event,
    witnessed,
)


_RAW = b'{"channel":"trades","data":[]}'
_DELIVERY = Delivery(2 * MS, 3 * MS, "tape", 1, 1, 0, MS, _RAW)


@pytest.mark.parametrize(
    "event",
    [
        _DELIVERY,
        Delivery(0, 0, "tape", 1, 1, 0, 0, _RAW),
        Delivery(
            END - 1,
            END - 1,
            "tape",
            MAX_SEQUENCE,
            MAX_SEQUENCE,
            END - 1,
            END - 1,
            _RAW,
        ),
        Health(0, 0, "book", 1, 1, "open"),
        Health(SECOND, SECOND, "tape", 1, 2, "renew", 3, observed=0),
        Health(SECOND, SECOND, "tape", 1, 3, "fault", 0, onset=0),
        Health(SECOND, SECOND, "book", 1, 4, "clock"),
        Health(SECOND, SECOND, "book", 1, 5, "loss"),
        Health(END, END + MAX_LAG, "book", 1, 6, "close"),
        Callback(END, END + MAX_LAG, "book", 1, 3),
        Review(END, END + MAX_LAG, "book", 0, END, "desk-review_7"),
        Work(STEP + MS, STEP + 2 * MS, 1, STEP, ("M0",), False),
        Work(0, 0, 0, 0),
        Work(0, 0, 0, 0, ()),
        Mark(DELAY, DELAY, 0),
        Mark(END - STEP + DELAY, END - 1, SLOTS - 1),
        ProducerEnd(END, END, 0, "0" * 64),
        ProducerEnd(END + MAX_LAG, END + MAX_LAG, MAX_SEQUENCE, "abcdef01" * 8),
    ],
)
def test_event_roundtrip_preserves_exact_types_defaults_and_bounds(event):
    encoded = encode_event(event)
    decoded = decode_event(encoded)
    assert type(decoded) is type(event)
    assert decoded == event
    assert encode_event(decoded) == encoded
    if isinstance(decoded, Work):
        assert type(decoded.lanes) is tuple
    if isinstance(decoded, Delivery):
        assert type(decoded.raw) is bytes
        assert decoded.raw == _RAW


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("lo", True),
        ("hi", False),
        ("received", False),
        ("published", True),
        ("generation", True),
        ("ordinal", False),
        ("ordinal", 0),
        ("ordinal", MAX_SEQUENCE + 1),
        ("generation", 0),
        ("generation", MAX_SEQUENCE + 1),
        ("received", -1),
        ("received", 2 * MS),
        ("published", 3 * MS),
        ("hi", MS),
        ("lo", END),
        ("hi", END),
        ("channel", "bbo"),
        ("channel", "BTC"),
        ("channel", ["tape"]),
        ("raw", "not-bytes"),
        ("raw", b""),
        ("raw", b"\xff"),
        ("raw", b"x" * (MAX_RAW_BYTES + 1)),
    ],
)
def test_programmatic_deliveries_reject_wrong_domains(field, value):
    with pytest.raises(EvidenceError):
        validate_event(replace(_DELIVERY, **{field: value}))


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("lo", True),
        ("hi", 3.0),
        ("received", False),
        ("published", None),
        ("generation", "1"),
        ("ordinal", []),
        ("ordinal", MAX_SEQUENCE + 1),
        ("channel", "book/../../tape"),
        ("raw", "!!!!"),
        ("raw", ["eA=="]),
    ],
)
def test_mutated_wire_fields_fail_before_reconstruction(field, value):
    payload = json.loads(encode_event(_DELIVERY))
    payload[field] = value
    with pytest.raises(EvidenceError):
        decode_event(canonical(payload))


@pytest.mark.parametrize(
    "mutate",
    [
        lambda payload: payload.pop("published"),
        lambda payload: payload.pop("lo"),
        lambda payload: payload.update(extra=0),
        lambda payload: payload.update(type="Delivery"),
        lambda payload: payload.update(type=[]),
        lambda payload: payload.update(protocol="native-depth-v1"),
    ],
)
def test_wrong_envelopes_and_missing_application_evidence_are_rejected(mutate):
    payload = json.loads(encode_event(_DELIVERY))
    mutate(payload)
    with pytest.raises(EvidenceError):
        decode_event(canonical(payload))


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"[]",
        b"null",
        b"true",
        b'{"type":"mark","type":"mark","lo":250000000,"hi":250000000,"j":0}',
        b'{"type":"mark","lo":NaN,"hi":250000000,"j":0}',
        b'{"type":"mark","lo":Infinity,"hi":250000000,"j":0}',
        b'{"type":"mark","lo":-Infinity,"hi":250000000,"j":0}',
        b'{"type":"mark","lo":2.5e8,"hi":250000000,"j":0}',
        b"\xff",
        b"[" * 2000 + b"0" + b"]" * 2000,
        b" " * (MAX_EVENT_BYTES + 1),
        b'{"type":"mark","lo":' + b"9" * 5000 + b',"hi":0,"j":0}',
    ],
)
def test_malformed_nonfinite_nested_and_oversized_wire_is_bounded(raw):
    with pytest.raises(EvidenceError):
        decode_event(raw)


def test_noncanonical_whitespace_order_and_base64_are_rejected():
    encoded = encode_event(_DELIVERY)
    with pytest.raises(EvidenceError, match="event_noncanonical"):
        decode_event(encoded + b"\n")
    payload = json.loads(encoded)
    with pytest.raises(EvidenceError, match="event_noncanonical"):
        decode_event(json.dumps(payload, indent=2).encode("ascii"))
    payload["raw"] = "eB=="  # Nonzero padding bits also decode to b"x".
    with pytest.raises(EvidenceError, match="event_noncanonical"):
        decode_event(canonical(payload))


def test_raw_byte_limit_preserves_native_bytes_without_normalizing():
    raw = _RAW + b" " * (MAX_RAW_BYTES - len(_RAW))
    event = replace(_DELIVERY, raw=raw)
    assert decode_event(encode_event(event)).raw == raw


@pytest.mark.parametrize(
    "event",
    [
        Health(0, 0, "book", 1, True, "open"),
        Health(0, 0, "book", 1, 0, "open"),
        Health(0, 0, "book", 1, MAX_SEQUENCE + 1, "open"),
        Health(0, 0, "book", 1, 1, "renew", 0),
        Health(0, 0, "book", 1, 1, "renew", 8),
        Health(0, 0, "book", 1, 1, "renew", True),
        Health(3 * SECOND, 3 * SECOND, "book", 1, 1, "renew", observed=SECOND - 1),
        Health(SECOND, SECOND, "book", 1, 1, "renew", observed=SECOND + 1),
        Health(SECOND, SECOND, "book", 1, 1, "renew", observed=False),
        Health(SECOND, SECOND, "book", 1, 1, "renew", onset=0),
        Health(SECOND, SECOND, "book", 1, 1, "fault", onset=SECOND + 1),
        Health(SECOND, SECOND, "book", 1, 1, "fault", onset=-1),
        Health(SECOND, SECOND, "book", 1, 1, "fault", onset=True),
        Health(END - 1, END, "book", 1, 1, "renew"),
        Health(END - 1, END, "book", 1, 1, "close"),
        Health(END, END + MAX_LAG + 1, "book", 1, 1, "close"),
        Callback(0, 0, "book", 1, False),
        Callback(0, 0, "book", 1, 0),
        Callback(END, END + MAX_LAG + 1, "book", 1, 1),
        Review(SECOND, SECOND, "book", 0, SECOND + 1, "audit"),
        Review(SECOND, SECOND, "book", SECOND, SECOND, "audit"),
        Review(SECOND, SECOND, "book", 0, SECOND, "private/path"),
        Review(SECOND, SECOND, "book", 0, SECOND, "bad\nreason"),
        Review(SECOND, SECOND, "book", 0, SECOND, "x" * 65),
        Review(SECOND, SECOND, "book", True, SECOND, "audit"),
    ],
)
def test_health_review_and_callback_clock_and_identity_edges(event):
    with pytest.raises(EvidenceError):
        encode_event(event)


def test_stage_absence_and_exact_maximum_observation_lag_are_representable():
    for event in (
        Health(0, 0, "book", 1, 1, "open", 0),
        Health(MAX_LAG, MAX_LAG, "book", 1, 2, "renew", 1, observed=0),
        Health(0, 0, "book", 1, 2, "pong", 0),
    ):
        assert decode_event(encode_event(event)) == event


@pytest.mark.parametrize(
    "event",
    [
        Work(STEP, STEP, 1, STEP - 1),
        Work(STEP, STEP, 1, STEP + 1),
        Work(STEP, 2 * STEP, 1, STEP),
        Work(STEP, STEP, True, STEP),
        Work(0, 0, -1, 0),
        Work(0, 0, SLOTS, 0),
        Work(0, 0, 0, False),
        Work(0, 0, 0, 0, ["F"]),
        Work(0, 0, 0, 0, ("F", "F")),
        Work(0, 0, 0, 0, ("unknown",)),
        Work(0, 0, 0, 0, (False,)),
        Work(0, 0, 0, 0, LANES, 1),
        Mark(DELAY - 1, DELAY, 0),
        Mark(DELAY, STEP, 0),
        Mark(END, END, SLOTS - 1),
        Mark(DELAY, DELAY, False),
    ],
)
def test_scheduled_witnesses_never_move_the_cut_or_cross_next_cut(event):
    with pytest.raises(EvidenceError):
        encode_event(event)


def test_delayed_work_remains_evidence_not_an_encoding_error():
    event = Work(DELAY, STEP - 1, 0, DELAY)
    assert decode_event(encode_event(event)) == event


def test_cross_channel_receipt_order_does_not_replace_application_order():
    book_raw = (
        b'{"channel":"bbo","data":{"coin":"BTC","time":1,"bbo":['
        b'{"px":"64000","sz":"1","n":1},{"px":"64002","sz":"1","n":1}]}}'
    )
    first = Delivery(5 * MS, 5 * MS, "book", 1, 1, 4 * MS, 4 * MS, book_raw)
    second = Delivery(6 * MS, 6 * MS, "tape", 1, 1, MS, 2 * MS, _RAW)
    assert second.received < first.received
    assert tuple(decode_event(encode_event(event)) for event in (first, second)) == (
        first,
        second,
    )


@pytest.mark.parametrize(
    "kwargs",
    [
        {"slot": True},
        {"slot": -1},
        {"slot": 5},
        {"slot": 1.0},
        {"session": "../private"},
        {"session": "/tmp/session"},
        {"session": "host:session"},
        {"session": ""},
        {"session": "x" * 65},
        {"session": "synthetic\n"},
        {"clock": "mach_absolute_time"},
        {"clock": True},
        {"boot": "actual-host-boot"},
        {"epoch": False},
        {"epoch": 0},
        {"epoch": MAX_SEQUENCE + 1},
        {"status": "healthy"},
        {"status": ["started"]},
    ],
)
def test_plan_rejects_real_clock_identity_paths_and_wrong_types(kwargs):
    with pytest.raises(EvidenceError):
        Plan(**kwargs)


def test_hypothetical_slots_and_provenance_are_pinned_independently_of_status():
    dates = ("2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-10")
    weekdays = ("Monday", "Tuesday", "Wednesday", "Thursday", "Saturday")
    hours = (0, 6, 12, 18, 3)
    identities = set()
    for slot, (day, weekday, hour) in enumerate(
        zip(dates, weekdays, hours, strict=True)
    ):
        plan = Plan(slot=slot)
        provenance = scope(plan)
        schedule = provenance["schedule"]
        assert (schedule["date"], schedule["weekday"], schedule["hour_utc"]) == (
            day,
            weekday,
            hour,
        )
        assert schedule["utc_start"] == f"{day}T{hour:02d}:00:00Z"
        assert provenance["anchor"]["monotonic_lo_ns"] == 0
        assert provenance["anchor"]["monotonic_hi_ns"] == 0
        assert provenance["source"]["szDecimals"] == 5
        assert provenance["units"]["price"] == "deci-USDT"
        assert provenance["protocol"] == PROTOCOL
        assert provenance["hardware_evidence"] is False
        assert provenance["authorized"] is False
        assert provenance["health"]["lease_ns"] == LEASE
        assert provenance["health"]["maximum_observation_lag_ns"] == MAX_LAG
        assert provenance["policy"]["quote_age_exclusive_ns"] == SECOND
        identities.add(canonical(provenance["identity"]))
        for status in ("unstarted", "failed_start", "interrupted", "unknown"):
            terminal_plan = replace(plan, status=status)
            assert scope(terminal_plan) == provenance
            assert canonical(terminal_plan) != canonical(plan)
    assert len(identities) == 5


def test_scope_revalidates_tampered_identity_and_does_not_share_mutable_policy():
    first = scope(Plan())
    first["source"]["szDecimals"] = 6
    assert scope(Plan())["source"]["szDecimals"] == 5
    forged = Plan()
    object.__setattr__(forged, "clock", "real-hardware-clock")
    with pytest.raises(EvidenceError, match="plan_clock"):
        scope(forged)


def test_canonical_nested_results_keep_exact_rationals_and_ascii():
    touch = Touch(0, 640000, 640020, None, 1)
    path = Path(1, 0, LEASE, None)
    point = Point(STEP, "a" * 64, 3, touch, path, path, 0)
    decision = Decision(
        1,
        point,
        STEP,
        STEP,
        STEP + MS,
        (Bin(1, 2, 3, None),),
        "eligible",
        "on_time",
        "sell",
        "not_applicable",
        (),
        ("F",),
        -1,
        None,
        None,
        inputs=("F", "M0"),
    )
    row = Row(
        1,
        decision,
        point,
        point,
        "observed_nonzero",
        "supported",
        (),
        True,
        True,
        Fraction(1, 3),
        ("F",),
        0,
    )
    run = Run(Plan(), (row,), (), "b" * 64, 4)
    encoded = canonical({"run": run, "label": "\u00e9", "raw": b"\xff"})
    decoded = json.loads(encoded)
    assert encoded.isascii()
    assert decoded["run"]["rows"][0]["y"] == {"numerator": 1, "denominator": 3}
    assert decoded["run"]["rows"][0]["decision"]["point"]["touch"]["ordinal"] == 1
    assert decoded["run"]["rows"][0]["decision"]["inputs"] == ["F", "M0"]
    assert decoded["run"]["rows"][0]["decision"]["ready"] == ["F"]
    assert decoded["run"]["rows"][0]["f_input_audit"] == "not_applicable"
    assert decoded["run"]["rows"][0]["quiet_audit"] == "not_applicable"
    assert decoded["raw"] == "/w=="
    assert canonical({"b": (1, 2), "a": Fraction(2, 6)}) == (
        b'{"a":{"denominator":3,"numerator":1},"b":[1,2]}'
    )
    for frozen in (run, row, decision, point, touch, path, Bin(1, 0, 1, None), Plan()):
        assert not hasattr(frozen, "__dict__")
    with pytest.raises(FrozenInstanceError):
        touch.bid = 1


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -float("inf")])
def test_canonical_rejects_nonfinite_values_in_nested_containers(value):
    with pytest.raises(EvidenceError, match="canonical_nonfinite"):
        canonical({"summary": (value,)})


def test_canonical_rejects_coercible_keys_mutable_records_and_cycles():
    @dataclass
    class Mutable:
        value: int

    for value in ({1: "coerced"}, {False: 1}, Mutable(1), {"unsupported": object()}):
        with pytest.raises(EvidenceError):
            canonical(value)
    cycle = []
    cycle.append(cycle)
    with pytest.raises(EvidenceError, match="canonical_depth"):
        canonical(cycle)


@pytest.mark.parametrize("missing", ["lo", "hi", "received", "published"])
def test_application_bounds_cannot_be_reconstructed_from_other_stamps(missing):
    payload = json.loads(encode_event(_DELIVERY))
    del payload[missing]
    with pytest.raises(EvidenceError, match="event_fields"):
        decode_event(canonical(payload))


@pytest.mark.parametrize("channel", ["book", "tape"])
@pytest.mark.parametrize("kind", ["open", "renew", "pong", "fault", "clock", "loss"])
def test_health_uncertainty_bounds_include_commit_upper_stamp(channel, kind):
    lo = 5 * SECOND
    event = Health(lo, lo + MAX_LAG, channel, 1, 1, kind)
    assert decode_event(encode_event(event)) == event
    with pytest.raises(EvidenceError, match="health_uncertainty"):
        encode_event(replace(event, hi=event.hi + 1))

    # Individually small observation and commit delays cannot add up past the bound.
    event = replace(event, hi=lo + SECOND, observed=lo - SECOND)
    assert decode_event(encode_event(event)) == event
    with pytest.raises(EvidenceError, match="health_observed"):
        encode_event(replace(event, observed=lo - SECOND - 1))


@pytest.mark.parametrize("channel", ["book", "tape"])
def test_callback_bracket_bound_does_not_infer_fault_onset_age(channel):
    fault = Health(10 * SECOND, 10 * SECOND + MS, channel, 1, 1, "fault", onset=0)
    callback = Callback(fault.hi, fault.lo + MAX_LAG, channel, 1, 1)
    # Remote, known onset is an audit restriction, not a fabricated detection stamp.
    for event in (fault, callback):
        assert decode_event(encode_event(event)) == event
    wide = Callback(SECOND, SECOND + MAX_LAG, channel, 1, 1)
    assert decode_event(encode_event(wide)) == wide
    with pytest.raises(EvidenceError, match="callback_uncertainty"):
        encode_event(replace(wide, hi=wide.hi + 1))


@pytest.mark.parametrize("channel", ["book", "tape"])
def test_close_observation_uncertainty_includes_terminal_grace(channel):
    event = Health(END, END + MAX_LAG, channel, 1, 2, "close", observed=END)
    assert decode_event(encode_event(event)) == event
    with pytest.raises(EvidenceError, match="health_observed"):
        encode_event(replace(event, observed=END - 1))


@pytest.mark.parametrize(
    "raw",
    [
        b'{"type":"mark","hi":250000000,"j":0,"lo":9223372036854775808}',
        b'{"type":"mark","hi":250000000,"j":0,"lo":-9223372036854775809}',
        b'{"type":"mark","hi":250000000,"j":0,"lo":true}',
        b'{"type":"mark","hi":250000000,"j":0,"lo":1e10000}',
        b'{"type":"mark","hi":250000000,"j":0,"lo":250000000,"lo":250000000}',
        b'{"type":"mark","hi":250000000,"j":0,"lo":{"x":0,"x":1}}',
        b'{"type":"mark","hi":250000000,"j":0,"lo":[' + b"0," * 20000 + b"0]}",
        b'{"type":"work","hi":0,"j":0,"lo":0,"wake":0,"shadow":true,"lanes":['
        + b'"F",' * 10000
        + b'"M0"]}',
        b'{"type":"mark","hi":250000000,"j":0,"lo":'
        + b"[" * 2000
        + b"0"
        + b"]" * 2000
        + b"}",
    ],
)
def test_bounded_malformed_records_never_escape_as_native_exceptions(raw):
    assert len(raw) <= MAX_EVENT_BYTES
    with pytest.raises(EvidenceError):
        decode_event(raw)


@pytest.mark.parametrize(
    "raw", [0, True, None, "{}", bytearray(b"{}"), memoryview(b"{}")]
)
def test_event_decoder_rejects_nonbyte_record_types(raw):
    with pytest.raises(EvidenceError, match="event_size"):
        decode_event(raw)


def test_event_fast_encoding_keeps_exact_canonical_bytes():
    for event in (
        _DELIVERY,
        Health(SECOND, 2 * SECOND, "book", 1, 2, "renew", observed=0),
        Callback(SECOND, 2 * SECOND, "book", 1, 1),
        Work(0, MS, 0, 0, ("K", "M0"), False),
        Mark(DELAY, DELAY + MS, 0),
        Review(SECOND, 2 * SECOND, "tape", 0, SECOND, "audit"),
        ProducerEnd(END, END, 2, "abcdef01" * 8),
    ):
        encoded = encode_event(event)
        assert encoded == canonical(json.loads(encoded))
        assert encode_event(decode_event(encoded)) == encoded


def test_synthetic_scope_pins_denomination_timing_and_evidence_limits():
    provenance = scope(Plan())
    source = provenance["source"]
    assert source["price_denomination"] == "USDT"
    assert source["settlement_denomination"] == "USDC"
    assert source["settlement_model"] == "quanto_no_fx"
    assert (
        source["side_attribution"] == "provider-proxy-not-independent-aggressor-proof"
    )
    assert provenance["units"]["fx_conversion"] is False
    assert provenance["units"]["usd_cash_equivalence"] is False
    assert provenance["evidence"]["application"] == "fully-synthetic-explicit-brackets"
    assert (
        provenance["evidence"]["historical_application"] == "unknown-not-reconstructed"
    )
    assert provenance["timing"]["retroactive_inference"] is False
    assert provenance["health"]["retroactive_renewal"] is False
    assert provenance["builds"]["provenance"] == (
        "synthetic-version-identifiers-not-measured-binaries"
    )
    policy = provenance["policy"]
    assert policy["max_raw_bytes"] == MAX_RAW_BYTES
    assert policy["max_event_bytes"] == MAX_EVENT_BYTES
    assert policy["max_sequence"] == MAX_SEQUENCE
    assert policy["max_work_lanes"] == len(LANES)
    for channel in ("book", "tape"):
        bounds = provenance["health"]["per_channel"][channel]
        assert bounds["stages"] == ("reader", "reducer", "consumer")
        assert bounds["maximum_detection_bracket_ns"] == MAX_LAG
        assert bounds["maximum_observation_to_hi_ns"] == MAX_LAG
        assert bounds["maximum_callback_bracket_ns"] == MAX_LAG
        assert bounds["maximum_unacknowledged_ns"] == MAX_LAG
        assert bounds["callback_deadline"] == "detection-lo-plus-bound-inclusive"
    assert scope(replace(Plan(), status="interrupted")) == provenance


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("lo", True),
        ("hi", False),
        ("lo", END - 1),
        ("hi", END - 1),
        ("lo", END + MAX_LAG + 1),
        ("hi", END + MAX_LAG + 1),
        ("hi", END + 1),
        ("count", True),
        ("count", None),
        ("count", 1.0),
        ("count", -1),
        ("count", MAX_SEQUENCE + 1),
        ("root", None),
        ("root", 0),
        ("root", []),
        ("root", b"0" * 64),
        ("root", ""),
        ("root", "0" * 63),
        ("root", "0" * 65),
        ("root", "A" * 64),
        ("root", "g" * 64),
        ("root", "0" * 64 + "\n"),
        ("root", "\u0660" * 64),
    ],
)
def test_producer_end_rejects_wrong_domains_in_memory_and_wire(field, value):
    end = ProducerEnd(END, END, 0, "0" * 64)
    with pytest.raises(EvidenceError):
        encode_event(replace(end, **{field: value}))
    payload = json.loads(encode_event(end))
    payload[field] = value
    with pytest.raises(EvidenceError):
        decode_event(canonical(payload))


@pytest.mark.parametrize("missing", ["lo", "hi", "count", "root"])
def test_producer_end_never_reconstructs_missing_terminal_fields(missing):
    payload = json.loads(encode_event(ProducerEnd(END, END, 0, "0" * 64)))
    del payload[missing]
    with pytest.raises(EvidenceError, match="event_fields"):
        decode_event(canonical(payload))


@pytest.mark.parametrize("tag", [None, [], 0, "ProducerEnd", "mark", "health"])
def test_producer_end_requires_explicit_exact_terminal_type(tag):
    payload = json.loads(encode_event(ProducerEnd(END, END, 0, "0" * 64)))
    if tag is None:
        del payload["type"]
    else:
        payload["type"] = tag
    with pytest.raises(EvidenceError):
        decode_event(canonical(payload))


@pytest.mark.parametrize("stamp", [0, END - 1])
def test_producer_end_cannot_complete_before_scheduled_end(stamp):
    with pytest.raises(EvidenceError, match="producer_end_clock"):
        encode_event(ProducerEnd(stamp, stamp, 0, "0" * 64))


def test_witnessed_commitment_matches_independent_length_framed_arithmetic():
    plan = Plan(slot=2, session="independent-producer")
    events = (
        _DELIVERY,
        Work(STEP, STEP + MS, 1, STEP, ("F",), False),
        Review(END, END + MAX_LAG, "tape", 0, SECOND, "audit"),
    )
    payloads = (
        {
            "type": "delivery",
            "lo": 2 * MS,
            "hi": 3 * MS,
            "channel": "tape",
            "generation": 1,
            "ordinal": 1,
            "received": 0,
            "published": MS,
            "raw": "eyJjaGFubmVsIjoidHJhZGVzIiwiZGF0YSI6W119",
        },
        {
            "type": "work",
            "lo": STEP,
            "hi": STEP + MS,
            "j": 1,
            "wake": STEP,
            "lanes": ["F"],
            "shadow": False,
        },
        {
            "type": "review",
            "lo": END,
            "hi": END + MAX_LAG,
            "channel": "tape",
            "start": 0,
            "stop": SECOND,
            "reason": "audit",
        },
    )
    genesis = json.dumps(
        scope(plan), sort_keys=True, ensure_ascii=True, separators=(",", ":")
    ).encode("ascii")
    raw_events = [
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("ascii")
        for payload in payloads
    ]
    expected = sha256(
        genesis + b"".join(pack(">I", len(raw)) + raw for raw in raw_events)
    ).hexdigest()
    authored = list(witnessed(plan, iter(events)))
    assert all(
        actual is original
        for actual, original in zip(authored[:-1], events, strict=True)
    )
    assert authored[-1] == ProducerEnd(END + MAX_LAG, END + MAX_LAG, 3, expected)
    assert [encode_event(event) for event in events] == raw_events
    assert list(witnessed(replace(plan, slot=3), events))[-1].root != expected
    assert list(witnessed(plan, events[:-1]))[-1].root != expected


def test_witnessed_empty_stream_commits_genesis_without_claiming_health():
    plan = Plan()
    (end,) = witnessed(plan, ())
    assert end == ProducerEnd(END, END, 0, sha256(canonical(scope(plan))).hexdigest())
    assert not hasattr(end, "__dict__")
    with pytest.raises(FrozenInstanceError):
        end.count = 1


def test_witnessed_emits_terminal_only_after_clean_exhaustion():
    def interrupted():
        yield _DELIVERY
        raise RuntimeError("producer-interrupted")

    stream = witnessed(Plan(), interrupted())
    assert next(stream) is _DELIVERY
    with pytest.raises(RuntimeError, match="producer-interrupted"):
        next(stream)
    with pytest.raises(StopIteration):
        next(stream)

    invalid = witnessed(Plan(), (_DELIVERY, replace(_DELIVERY, lo=True)))
    assert next(invalid) is _DELIVERY
    with pytest.raises(EvidenceError):
        next(invalid)
    with pytest.raises(StopIteration):
        next(invalid)


def test_witnessed_does_not_consume_or_seal_a_cancelled_prefix():
    consumed = []

    def source():
        consumed.append("first")
        yield _DELIVERY
        consumed.append("second")
        yield Mark(DELAY, DELAY, 0)

    stream = witnessed(Plan(), source())
    assert consumed == []
    assert next(stream) is _DELIVERY
    assert consumed == ["first"]
    stream.close()
    assert consumed == ["first"]
    with pytest.raises(StopIteration):
        next(stream)


def test_witnessed_rejects_nested_or_preexisting_terminals():
    end = ProducerEnd(END, END, 0, "0" * 64)
    with pytest.raises(EvidenceError, match="producer_end_nested"):
        list(witnessed(Plan(), (end,)))
    stream = witnessed(Plan(), witnessed(Plan(), (_DELIVERY,)))
    assert next(stream) is _DELIVERY
    with pytest.raises(EvidenceError, match="producer_end_nested"):
        next(stream)
    with pytest.raises(StopIteration):
        next(stream)


@pytest.mark.parametrize(
    "status", ["unknown", "unstarted", "failed_start", "interrupted"]
)
def test_witnessed_nonstarted_plans_never_consume_or_attest_events(status):
    def source():
        pytest.fail("nonstarted producer consumed an event")
        yield _DELIVERY

    with pytest.raises(EvidenceError, match="producer_end_status"):
        next(witnessed(Plan(status=status), source()))


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("f_input_audit", "supported"),
        ("f_input_audit", "impaired"),
        ("f_input_audit", "integrity_unresolved"),
        ("quiet_audit", "confirmed"),
        ("quiet_audit", "impaired"),
        ("quiet_audit", "integrity_unresolved"),
    ],
)
def test_row_audits_preserve_independent_legal_statuses(field, value):
    row = Row(
        0,
        None,
        None,
        None,
        "unobserved",
        "not_applicable",
        (),
        False,
        False,
        None,
        (),
        None,
    )
    updated = replace(row, **{field: value})
    payload = json.loads(canonical(updated))
    assert payload[field] == value
    other = "quiet_audit" if field == "f_input_audit" else "f_input_audit"
    assert payload[other] == "not_applicable"


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("f_input_audit", "confirmed"),
        ("quiet_audit", "supported"),
        ("f_input_audit", True),
        ("quiet_audit", None),
        ("f_input_audit", []),
        ("quiet_audit", "unknown"),
    ],
)
def test_row_audits_reject_ambiguous_or_wrong_domain_statuses(field, value):
    row = Row(
        0,
        None,
        None,
        None,
        "unobserved",
        "not_applicable",
        (),
        False,
        False,
        None,
        (),
        None,
    )
    with pytest.raises(EvidenceError, match=f"row_{field}"):
        replace(row, **{field: value})
