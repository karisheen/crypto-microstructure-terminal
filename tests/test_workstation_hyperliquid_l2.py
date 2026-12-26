"""Synthetic compact payloads only; no provider or continuity qualification."""

import base64
from dataclasses import replace
from decimal import Decimal, localcontext
import json
import zlib

import pytest

from src.workstation.adapters.base import DecodedEvent, wrap_decoded
from src.workstation.adapters.hyperliquid import (
    HyperliquidAdapter,
    HyperliquidBookReducer,
    WS_URL,
)
from src.workstation.adapters.hyperliquid_l2 import (
    CompactBookAdapter,
    CompactDepth,
    MAX_COMPRESSED_BYTES,
    MAX_ENCODED_BYTES,
    MAX_ENVELOPE_BYTES,
    MAX_INFLATED_BYTES,
)
from src.workstation.events import (
    BookUpdate,
    LevelChange,
    SubscriptionKey,
    synthetic_frame,
)
from src.workstation.instruments import AssetIdentity, Instrument, OrderConstraints
from src.workstation.precision import exact_json_loads

D = Decimal


@pytest.fixture
def instrument():
    return Instrument(
        "hyperliquid:info:perpetual:BTC",
        "synthetic",
        "hyperliquid",
        "info",
        "BTC",
        AssetIdentity("BTC", "BTC"),
        AssetIdentity("USDT", "USDT"),
        None,
        D("0.00001"),
        dex_namespace="default",
        market_type="perpetual",
        constraints=OrderConstraints(price_rule="hyperliquid_significant_digits"),
    )


def snapshot(time=100, depth=4):
    return {
        "s": {
            "coin": "BTC",
            "time": time,
            "levels": [
                [
                    {"px": str(100 - i), "sz": "1.00000", "n": i + 1}
                    for i in range(depth)
                ],
                [
                    {"px": str(101 + i), "sz": "2.00000", "n": i + 2}
                    for i in range(depth)
                ],
            ],
        }
    }


def diff(time=101):
    return {"u": {"c": "BTC", "t": time, "r": [[], []], "l": [[], []]}}


def compress_bytes(payload, *, level=-1):
    compressor = zlib.compressobj(level=level, wbits=-zlib.MAX_WBITS)
    return compressor.compress(payload) + compressor.flush()


def compressed(payload):
    return {"c": base64.b64encode(compress_bytes(payload)).decode("ascii")}


def wire(data):
    return exact_json_loads(json.dumps(data))


def reject_and_reseed(processor, invalid):
    with pytest.raises(ValueError, match="^compact_depth_invalid_payload$"):
        processor.apply(invalid)
    assert processor.levels == ((), ())
    assert processor.last_timestamp_ms is None
    with pytest.raises(ValueError):
        processor.apply(diff(200))
    # A fresh baseline starts a new chain; the retired chain's time is not a
    # continuity constraint on that new baseline.
    event = processor.apply(snapshot(1, depth=1))
    assert event.exchange_event_wall_ns == 1_000_000
    assert processor.last_timestamp_ms == 1
    assert processor.levels == (((D("100"), D("1")),), ((D("101"), D("2")),))


def compact_key(instrument):
    return SubscriptionKey.for_instrument(instrument, depth=20)


def compact_frame(data, *, channel="l2", ordinal=1, epoch=0, **overrides):
    return synthetic_frame(
        json.dumps({"channel": channel, "data": data}).encode(),
        ordinal=ordinal,
        epoch=epoch,
        mono_ns=ordinal,
        transport="ws",
        endpoint_id=WS_URL,
        **overrides,
    )


def compact_ack(**options):
    return {
        "method": "subscribe",
        "subscription": {"type": "l2", "c": "BTC", **options},
    }


def acknowledge(adapter, instrument, *, epoch=0, ordinal=1, **options):
    result = adapter.decode(
        compact_frame(
            compact_ack(**options),
            channel="subscriptionResponse",
            ordinal=ordinal,
            epoch=epoch,
        ),
        instrument,
        compact_key(instrument),
    )
    assert result.error is None
    assert not result.events
    assert result.controls[0].kind == "ack"
    return result


@pytest.mark.parametrize("encoding", ["plain", "compressed"])
def test_equal_price_upsert_keeps_latest_decimal_spelling(instrument, encoding):
    processor = CompactDepth(instrument)
    initial = snapshot(depth=1)
    initial["s"]["levels"][0][0]["px"] = "100.00"
    processor.apply(initial)
    update = diff()
    update["u"]["l"][0] = [{"p": "0100.0000", "s": "3.00000"}]
    if encoding == "compressed":
        update = compressed(json.dumps(update["u"]).encode())
    event = processor.apply(update)
    assert processor.levels[0][0][0].as_tuple() == D("0100.0000").as_tuple()
    assert event.payload.changes[0].price.as_tuple() == D("0100.0000").as_tuple()
    assert event.payload.changes[0].quantity.as_tuple() == D("3.00000").as_tuple()


def test_compact_subscription_and_reducer_contract(instrument):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    (request,) = adapter.subscription_requests(instrument, key)
    assert adapter.ws_endpoint(instrument, key) == WS_URL
    assert request.method == "WS"
    assert request.endpoint_id == WS_URL
    assert exact_json_loads(request.body) == {
        "method": "subscribe",
        "subscription": {"type": "l2", "c": "BTC"},
    }
    assert adapter.snapshot_request(instrument, key) is None
    capabilities = adapter.capabilities(instrument, key)
    assert capabilities.snapshot and capabilities.deltas
    assert not capabilities.exact_event_flow
    assert capabilities.sequence_scope is None
    assert capabilities.checksum_scope is None
    reducer = adapter.new_reducer(instrument, key)
    ordinary = HyperliquidAdapter().new_reducer(instrument, key)
    assert type(reducer) is HyperliquidBookReducer
    assert reducer.strategy_id != ordinary.strategy_id
    assert reducer.adapter_revision != ordinary.adapter_revision
    assert reducer.max_levels == reducer.effective_depth == 20
    reducer.reset(1, "next")
    assert reducer.quality.source_mode == "ws_delta"
    assert reducer.quality.coverage.source_aggregation == (
        ("feed", "l2"),
        ("order_counts", "unavailable"),
    )
    assert reducer.quality.coverage.expected_cadence_ns is None
    assert ordinary.quality.coverage.source_aggregation == (("fast", "false"),)
    assert ordinary.quality.coverage.expected_cadence_ns == 500_000_000


@pytest.mark.parametrize(
    "changes",
    [
        {"channel": "trades"},
        {"depth": None},
        {"depth": 5},
        {"aggregation": (("fast", "false"),)},
        {"aggregation": (("s", "5"),)},
        {"api_family": "other"},
        {"instrument_id": "other"},
    ],
)
def test_compact_refuses_non_native_book_keys(instrument, changes):
    adapter = CompactBookAdapter()
    key = replace(compact_key(instrument), **changes)
    for method in (
        adapter.subscription_requests,
        adapter.snapshot_request,
        adapter.ws_endpoint,
        adapter.capabilities,
        adapter.new_reducer,
    ):
        with pytest.raises(ValueError):
            method(instrument, key)


@pytest.mark.parametrize(
    "changes",
    [
        {"market_type": "spot"},
        {
            "metadata_status": "streaming_only",
            "tick_size": None,
            "lot_size": None,
            "constraints": OrderConstraints(
                price_rule="unconstrained", size_rule="unconstrained"
            ),
        },
        {"dex_namespace": "xyz"},
        {"native_symbol": "xyz:BTC"},
        {"api_family": "other"},
    ],
)
def test_compact_adapter_refuses_other_instruments(instrument, changes):
    unsupported = replace(instrument, **changes)
    with pytest.raises(ValueError):
        CompactBookAdapter().new_reducer(unsupported, compact_key(unsupported))
    with pytest.raises(ValueError):
        CompactBookAdapter(dex="xyz")


@pytest.mark.parametrize(
    "options", [{}, {"s": None}, {"m": None}, {"s": None, "m": None}]
)
def test_compact_ack_nullable_options_are_controls_only(instrument, options):
    adapter = CompactBookAdapter()
    acknowledge(adapter, instrument, **options)
    result = adapter.decode(
        compact_frame(snapshot(), ordinal=2), instrument, compact_key(instrument)
    )
    assert result.error is None
    assert result.events[0].exchange_time_kind == "book_snapshot"


@pytest.mark.parametrize(
    "data",
    [
        {},
        {"subscription": {"type": "l2", "c": "BTC"}},
        {"method": "unsubscribe", "subscription": {"type": "l2", "c": "BTC"}},
        compact_ack(c="ETH"),
        compact_ack(type="l2Book"),
        compact_ack(s=5),
        compact_ack(m=False),
        compact_ack(coin="BTC"),
        {**compact_ack(), "extra": "provider-secret"},
    ],
)
def test_compact_invalid_ack_cannot_qualify_data(instrument, data):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    result = adapter.decode(
        compact_frame(data, channel="subscriptionResponse"), instrument, key
    )
    assert result.error.code == result.error.detail == "compact_ack"
    result = adapter.decode(compact_frame(snapshot(), ordinal=2), instrument, key)
    assert result.error.code == "compact_ack"
    assert not result.events


def test_compact_missing_duplicate_ack_and_pong_are_not_books(instrument):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    result = adapter.decode(compact_frame(snapshot()), instrument, key)
    assert result.error.code == "compact_ack"
    pong = adapter.decode(
        compact_frame(None, channel="pong", ordinal=2), instrument, key
    )
    assert not pong.events
    assert pong.controls[0].kind == "heartbeat"
    acknowledge(adapter, instrument, ordinal=3)
    duplicate = adapter.decode(
        compact_frame(compact_ack(), channel="subscriptionResponse", ordinal=4),
        instrument,
        key,
    )
    assert duplicate.error.code == "compact_ack"
    assert (
        adapter.decode(compact_frame(snapshot(), ordinal=5), instrument, key).error.code
        == "compact_ack"
    )


def test_compact_epochs_require_new_ack_and_snapshot(instrument):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    acknowledge(adapter, instrument)
    assert (
        adapter.decode(compact_frame(snapshot(), ordinal=2), instrument, key).error
        is None
    )
    assert (
        adapter.decode(
            compact_frame(diff(), ordinal=3, epoch=1), instrument, key
        ).error.code
        == "compact_ack"
    )
    acknowledge(adapter, instrument, epoch=1, ordinal=4)
    assert (
        adapter.decode(
            compact_frame(diff(), ordinal=5, epoch=1), instrument, key
        ).error.code
        == "compact_missing_snapshot"
    )
    assert (
        adapter.decode(
            compact_frame(snapshot(1), ordinal=6, epoch=1), instrument, key
        ).error
        is None
    )
    assert (
        adapter.decode(
            compact_frame(diff(2), ordinal=7, epoch=0), instrument, key
        ).error.code
        == "compact_epoch"
    )
    assert (
        adapter.decode(
            compact_frame(diff(2), ordinal=8, epoch=1), instrument, key
        ).error.code
        == "compact_ack"
    )
    acknowledge(adapter, instrument, epoch=1, ordinal=9)
    assert (
        adapter.decode(
            compact_frame(diff(2), ordinal=10, epoch=1), instrument, key
        ).error.code
        == "compact_missing_snapshot"
    )


@pytest.mark.parametrize("ordinal", [1, 2])
def test_compact_epoch_transition_requires_global_ordinals(instrument, ordinal):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    acknowledge(adapter, instrument)
    assert (
        adapter.decode(compact_frame(snapshot(), ordinal=2), instrument, key).error
        is None
    )
    result = adapter.decode(
        compact_frame(
            compact_ack(), channel="subscriptionResponse", ordinal=ordinal, epoch=1
        ),
        instrument,
        key,
    )
    assert result.error.code == "compact_order"
    assert not result.events and not result.controls
    assert (
        adapter.decode(compact_frame(diff(), ordinal=3), instrument, key).error.code
        == "compact_epoch"
    )
    acknowledge(adapter, instrument, epoch=1, ordinal=4)
    assert (
        adapter.decode(
            compact_frame(diff(), ordinal=5, epoch=1), instrument, key
        ).error.code
        == "compact_missing_snapshot"
    )
    assert (
        adapter.decode(
            compact_frame(snapshot(1), ordinal=6, epoch=1), instrument, key
        ).error
        is None
    )


@pytest.mark.parametrize("field", ["session_id", "stream_id", "clock_id"])
def test_compact_epoch_transition_preserves_stream_identity(instrument, field):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    acknowledge(adapter, instrument)
    assert (
        adapter.decode(compact_frame(snapshot(), ordinal=2), instrument, key).error
        is None
    )
    frame = replace(
        compact_frame(
            compact_ack(), channel="subscriptionResponse", ordinal=3, epoch=1
        ),
        **{field: "different"},
    )
    result = adapter.decode(frame, instrument, key)
    assert result.error.code == "compact_epoch"
    assert not result.events and not result.controls
    assert (
        adapter.decode(compact_frame(diff(), ordinal=4), instrument, key).error.code
        == "compact_ack"
    )
    acknowledge(adapter, instrument, ordinal=5)
    assert (
        adapter.decode(compact_frame(diff(), ordinal=6), instrument, key).error.code
        == "compact_missing_snapshot"
    )


def test_compact_reconnection_keeps_stream_clock_and_requires_snapshot(instrument):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    acknowledge(adapter, instrument)
    assert (
        adapter.decode(compact_frame(snapshot(), ordinal=2), instrument, key).error
        is None
    )

    def reconnect_frame(data, ordinal, channel="l2"):
        return replace(
            compact_frame(data, channel=channel, ordinal=ordinal, epoch=1),
            connection_id="next",
        )

    result = adapter.decode(
        reconnect_frame(compact_ack(), 3, "subscriptionResponse"), instrument, key
    )
    assert result.error is None
    assert result.controls[0].kind == "ack"
    assert (
        adapter.decode(reconnect_frame(diff(), 4), instrument, key).error.code
        == "compact_missing_snapshot"
    )
    result = adapter.decode(reconnect_frame(snapshot(1), 5), instrument, key)
    assert result.error is None
    assert result.events[0].exchange_event_wall_ns == 1_000_000


@pytest.mark.parametrize(
    "data,reason",
    [
        (diff(100), "compact_ambiguous_time"),
        ({"u": {**diff()["u"], "r": [[99], []]}}, "compact_invalid_indices"),
        ({"u": {**diff()["u"], "r": [[0, 0], []]}}, "compact_invalid_indices"),
        ({"u": {**diff()["u"], "r": [[False], []]}}, "compact_invalid_indices"),
        ({"u": {**diff()["u"], "r": [[-1], []]}}, "compact_invalid_indices"),
        ({"u": {**diff()["u"], "c": "provider-secret"}}, "compact_symbol"),
        ({"u": {**diff()["u"], "extra": "provider-secret"}}, "compact_schema"),
    ],
)
def test_compact_faults_are_sanitized_and_drop_chain(instrument, data, reason):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    acknowledge(adapter, instrument)
    adapter.decode(compact_frame(snapshot(), ordinal=2), instrument, key)
    result = adapter.decode(compact_frame(data, ordinal=3), instrument, key)
    assert result.error.code == result.error.detail == reason
    assert not result.events and not result.controls
    assert (
        adapter.decode(compact_frame(diff(102), ordinal=4), instrument, key).error.code
        == "compact_missing_snapshot"
    )
    assert (
        adapter.decode(compact_frame(snapshot(1), ordinal=5), instrument, key).error
        is None
    )


@pytest.mark.parametrize(
    "payload",
    [
        b'{"channel":"l2","channel":"l2","data":{}}',
        b'{"channel":"l2","data":{"s":NaN}}',
        b'{"channel":"l2","data":{},"extra":"provider-secret"}',
        b'{"channel":"l2","data":',
        b"[" * 2000 + b"0" + b"]" * 2000,
        b'{"channel":"pong","data":"provider-secret"}',
        b"\xff",
        b" " * (MAX_ENVELOPE_BYTES + 1),
        '{"channel":"pong"}'.encode("utf-16"),
    ],
)
def test_compact_envelope_is_bounded_exact_utf8(instrument, payload):
    adapter = CompactBookAdapter()
    acknowledge(adapter, instrument)
    frame = replace(compact_frame(None, ordinal=2), payload=payload, payload_sha256="")
    result = adapter.decode(frame, instrument, compact_key(instrument))
    assert result.error.code == result.error.detail == "compact_schema"
    assert not result.events and not result.controls


@pytest.mark.parametrize(
    "changes,reason",
    [
        ({"transport": "rest"}, "compact_transport"),
        ({"endpoint_id": "wss://example.invalid/ws"}, "compact_transport"),
        ({"connection_id": "different"}, "compact_epoch"),
        ({"session_id": "different"}, "compact_epoch"),
        ({"stream_id": "different"}, "compact_epoch"),
        ({"clock_id": "different"}, "compact_epoch"),
        ({"ingest_ordinal": 1}, "compact_order"),
    ],
)
def test_compact_rejects_other_frame_provenance(instrument, changes, reason):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    acknowledge(adapter, instrument)
    frame = replace(compact_frame(snapshot(), ordinal=2), **changes)
    result = adapter.decode(frame, instrument, key)
    assert result.error.code == result.error.detail == reason
    assert not result.events and not result.controls


def test_compact_channel_fault_retires_reconstruction(instrument):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    acknowledge(adapter, instrument)
    adapter.decode(compact_frame(snapshot(), ordinal=2), instrument, key)
    result = adapter.decode(
        compact_frame(snapshot()["s"], channel="l2Book", ordinal=3), instrument, key
    )
    assert result.error.code == "compact_channel"
    assert (
        adapter.decode(compact_frame(diff(), ordinal=4), instrument, key).error.code
        == "compact_missing_snapshot"
    )


def test_compact_instances_do_not_share_ack_or_baseline(instrument):
    first, second = CompactBookAdapter(), CompactBookAdapter()
    key = compact_key(instrument)
    acknowledge(first, instrument)
    first.decode(compact_frame(snapshot(), ordinal=2), instrument, key)
    assert (
        second.decode(compact_frame(diff(), ordinal=3), instrument, key).error.code
        == "compact_ack"
    )
    acknowledge(second, instrument, ordinal=4)
    assert (
        second.decode(compact_frame(diff(), ordinal=5), instrument, key).error.code
        == "compact_missing_snapshot"
    )
    result = first.decode(
        compact_frame(compressed(json.dumps(diff()["u"]).encode()), ordinal=3),
        instrument,
        key,
    )
    assert result.error is None
    assert result.events[0].exchange_time_kind == "book_reconstructed"
    assert result.events[0].sequence is None
    assert result.events[0].checksum is None


def test_compact_native_precision_and_quality_integration(instrument):
    adapter = CompactBookAdapter()
    key = compact_key(instrument)
    reducer = adapter.new_reducer(instrument, key)
    reducer.reset(0, "compact-segment")

    def apply(data, ordinal, channel="l2"):
        frame = compact_frame(data, ordinal=ordinal, channel=channel)
        decoded = adapter.decode(frame, instrument, key)
        assert decoded.error is None
        events = wrap_decoded(
            frame, instrument, key, decoded, "compact-segment", "ws_delta"
        )
        return reducer.apply(events)

    apply(compact_ack(), 1, "subscriptionResponse")
    apply(None, 2, "pong")
    assert reducer.book is None
    assert not reducer.initialized
    assert reducer.quality.last_book_observation_mono_ns is None
    initial = snapshot(depth=1)
    initial["s"]["levels"][0][0]["px"] = "100.00"
    result = apply(initial, 3)
    assert result.book.quality.integrity == "valid"
    assert result.book.quality.source_mode == "ws_delta"
    assert not result.book.quality.coverage.full_depth
    assert result.book.quality.last_book_observation_mono_ns == 3
    update = diff()
    update["u"]["l"][0] = [{"p": "0100.0000", "s": "3.00000"}]
    with localcontext() as context:
        context.prec = 2
        result = apply(update, 4)
    assert result.book.bids[0].price.as_tuple() == D("0100.0000").as_tuple()
    assert result.book.bids[0].quantity.as_tuple() == D("3.00000").as_tuple()
    assert result.book.quality.coverage.source_aggregation == (
        ("feed", "l2"),
        ("order_counts", "unavailable"),
    )
    assert not result.book.quality.capabilities.exact_event_flow
    before = result.book.quality.last_book_observation_mono_ns
    healthy_before = result.book.quality.last_healthy_observation_mono_ns
    revision_before = result.book.revision
    apply(None, 5, "pong")
    assert reducer.quality.last_book_observation_mono_ns == before
    assert reducer.quality.last_healthy_observation_mono_ns == healthy_before
    assert reducer.book.revision == revision_before
    invalid = diff(102)
    invalid["u"]["l"][0] = [{"p": "99.99", "s": "1"}]
    result = adapter.decode(compact_frame(invalid, ordinal=6), instrument, key)
    assert result.error.code == "compact_schema"


def test_initial_and_replacement_snapshot_are_full_books(instrument):
    processor = CompactDepth(instrument)
    assert processor.levels == ((), ())
    assert processor.last_timestamp_ms is None
    event = processor.apply(wire(snapshot(depth=20)))
    expected = tuple(
        LevelChange(side, D(price), D(size))
        for side, prices, size in (
            ("bid", range(100, 80, -1), "1"),
            ("ask", range(101, 121), "2"),
        )
        for price in prices
    )
    assert event == DecodedEvent(
        BookUpdate("snapshot", expected, 20),
        exchange_event_wall_ns=100_000_000,
        exchange_time_kind="book_snapshot",
    )
    old_levels = processor.levels
    processor.apply(snapshot(101, depth=1))
    assert processor.levels == (((D("100"), D("1")),), ((D("101"), D("2")),))
    assert old_levels[0][-1] == (D("81"), D("1"))
    assert old_levels[1][-1] == (D("120"), D("2"))
    with pytest.raises(TypeError):
        processor.levels[0][0] = (D("99"), D("1"))
    with pytest.raises(AttributeError):
        processor.last_timestamp_ms = 99


@pytest.mark.parametrize("encoding", ["plain", "compressed"])
def test_old_indices_are_atomic_and_upserts_replace_then_sort(instrument, encoding):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    data = diff()
    data["u"]["r"] = [[2, 0], [3, 1]]
    data["u"]["l"] = [
        [{"p": "96", "s": "8"}, {"p": "100.0", "s": "7"}],
        [{"p": "105", "s": "10"}, {"p": "102", "s": "9"}],
    ]
    data = (
        compressed(json.dumps(data["u"]).encode())
        if encoding == "compressed"
        else wire(data)
    )
    event = processor.apply(data)
    expected = (
        ((D("100"), D("7")), (D("99"), D("1")), (D("97"), D("1")), (D("96"), D("8"))),
        (
            (D("101"), D("2")),
            (D("102"), D("9")),
            (D("103"), D("2")),
            (D("105"), D("10")),
        ),
    )
    assert processor.levels == expected
    assert event.payload == BookUpdate(
        "snapshot",
        tuple(
            LevelChange(side, price, size)
            for side, levels in zip(("bid", "ask"), expected)
            for price, size in levels
        ),
        20,
    )
    assert event.exchange_event_wall_ns == 101_000_000
    assert event.exchange_time_kind == "book_reconstructed"
    assert event.sequence is None and event.checksum is None
    assert processor.last_timestamp_ms == 101
    # The next positional removal must use the newly sorted book.
    followup = diff(102)
    followup["u"]["r"] = [[1], [2]]
    processor.apply(followup)
    assert processor.levels == (
        (expected[0][0], expected[0][2], expected[0][3]),
        (expected[1][0], expected[1][1], expected[1][3]),
    )


def test_remove_all_then_repopulate_and_replace_existing_price(instrument):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    data = diff()
    data["u"]["r"] = [[3, 1, 0, 2], []]
    data["u"]["l"] = [
        [{"p": "100", "s": "3"}],
        [{"p": "101.0", "s": "4"}],
    ]
    processor.apply(data)
    assert processor.levels == (
        ((D("100"), D("3")),),
        (
            (D("101"), D("4")),
            (D("102"), D("2")),
            (D("103"), D("2")),
            (D("104"), D("2")),
        ),
    )


@pytest.mark.parametrize("encoded", [False, True])
def test_diff_requires_initial_snapshot_and_connection_local_state(instrument, encoded):
    first, second = CompactDepth(instrument), CompactDepth(instrument)
    first.apply(snapshot())
    data = diff()
    if encoded:
        data = compressed(json.dumps(data["u"]).encode())
    reject_and_reseed(second, data)
    assert first.last_timestamp_ms == 100
    assert first.levels[0][-1] == (D("97"), D("1"))


@pytest.mark.parametrize("variant", ["s", "u", "c"])
@pytest.mark.parametrize("timestamp", [100, 99, 0])
def test_equal_or_backward_time_retires_chain(instrument, variant, timestamp):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    data = snapshot(timestamp) if variant == "s" else diff(timestamp)
    if variant == "c":
        data = compressed(json.dumps(data["u"]).encode())
    reject_and_reseed(processor, data)


def test_equal_time_after_accepted_diff_is_also_ambiguous(instrument):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    processor.apply(diff())
    reject_and_reseed(processor, diff())


@pytest.mark.parametrize(
    "invalid",
    [
        None,
        [],
        {},
        {"s": None},
        {"u": None},
        {"c": None},
        {"x": {}},
        {"s": {}, "u": {}},
        {"u": {}, "c": ""},
        {"channel": "pong"},
        {"channel": "subscriptionResponse", "data": {}},
        {"channel": "l2", "data": snapshot()},
        {"method": "ping"},
        {"s": {"coin": "BTC", "time": 101}},
        {"u": {"c": "BTC", "t": 101, "r": [[], []]}},
    ],
)
def test_union_controls_and_missing_fields_fail_closed(instrument, invalid):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    reject_and_reseed(processor, invalid)


@pytest.mark.parametrize(
    "variant,field,value",
    [
        ("s", "coin", "ETH"),
        ("s", "coin", "BTC\x00"),
        ("u", "c", "xyz:BTC"),
        ("u", "c", 1),
        ("s", "time", True),
        ("u", "t", False),
        ("s", "time", "101"),
        ("u", "t", D("101")),
        ("u", "t", 101.0),
        ("u", "t", -1),
        ("u", "t", 1 << 129),
        ("s", "levels", []),
        ("s", "levels", [[], [], []]),
        ("s", "levels", [None, []]),
        ("s", "levels", [[], []]),
        ("u", "r", [[], [], []]),
        ("u", "r", [[True], []]),
        ("u", "r", [[False], []]),
        ("u", "r", [[D("1")], []]),
        ("u", "r", [[1.0], []]),
        ("u", "r", [["1"], []]),
        ("u", "r", [[-1], []]),
        ("u", "r", [[4], []]),
        ("u", "r", [[0, 0], []]),
        ("u", "r", [[], [0, 0]]),
        ("u", "r", [[0], [9]]),
        ("u", "r", [[0] * 21, []]),
        ("u", "r", [[0, 1, 2, 3], []]),
        ("u", "l", None),
        ("u", "l", [[], None]),
        ("u", "l", [[{"p": "100", "s": "1"}] * 21, []]),
        ("u", "l", [[{"p": "100", "s": "1"}, {"p": "1e2", "s": "2"}], []]),
        ("u", "l", [[], [{"p": "101", "s": "1"}, {"p": "101.0", "s": "2"}]]),
        ("u", "l", [[{"p": "101", "s": "1"}], []]),
        ("u", "l", [[{"p": "105", "s": "1"}], []]),
        ("u", "l", [[], [{"p": "100", "s": "1"}]]),
        ("u", "l", [[{"p": "100", "s": "0"}], []]),
        ("u", "l", [[{"p": "100", "s": "1", "n": 1}], []]),
        ("u", "l", [[{"p": "100"}], []]),
        ("u", "unknown", "PRIVATE_PAYLOAD"),
    ],
)
def test_malformed_vectors_numbers_and_books_reset(instrument, variant, field, value):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    data = snapshot(101) if variant == "s" else diff()
    data[variant][field] = value
    reject_and_reseed(processor, data)


@pytest.mark.parametrize(
    "field,value",
    [
        ("px", "NaN"),
        ("px", "Infinity"),
        ("px", "0"),
        ("px", "-1"),
        ("px", "1e999"),
        ("px", "1" * 129),
        ("px", " 100"),
        ("px", "100\n"),
        ("px", "1_00"),
        ("px", "１００"),
        ("px", "100.01"),
        ("px", "12345.6"),
        ("px", 100),
        ("px", D("100")),
        ("px", 100.0),
        ("px", True),
        ("sz", "0"),
        ("sz", "-1"),
        ("sz", "0.000001"),
        ("sz", "NaN"),
        ("sz", "1e-999"),
        ("sz", False),
        ("sz", "2\x00"),
        ("sz", None),
        ("n", True),
        ("n", -1),
        ("n", "1"),
        ("n", 1.5),
        ("n", D("1")),
        ("n", 1 << 129),
    ],
)
def test_snapshot_level_schema_and_native_precision(instrument, field, value):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    data = snapshot(101)
    data["s"]["levels"][0][0][field] = value
    reject_and_reseed(processor, data)


@pytest.mark.parametrize("side", [0, 1])
@pytest.mark.parametrize(
    "fault", ["empty", "unsorted", "duplicate", "missing_count", "overflow"]
)
def test_snapshot_sides_require_native_order_and_bounded_unique_levels(
    instrument, side, fault
):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    data = snapshot(101)
    levels = data["s"]["levels"][side]
    if fault == "empty":
        levels.clear()
    elif fault == "unsorted":
        levels.reverse()
    elif fault == "duplicate":
        levels[1]["px"] = levels[0]["px"] + ".0"
    elif fault == "missing_count":
        del levels[0]["n"]
    else:
        data["s"]["levels"][side] = snapshot(depth=21)["s"]["levels"][side]
    reject_and_reseed(processor, data)


@pytest.mark.parametrize("ask", ["100", "99"])
def test_locked_or_crossed_snapshot_is_not_repaired(instrument, ask):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    data = snapshot(101, depth=1)
    data["s"]["levels"][1][0]["px"] = ask
    reject_and_reseed(processor, data)


@pytest.mark.parametrize(
    "field,value",
    [
        ("p", "100.01"),
        ("p", "NaN"),
        ("p", 100.0),
        ("s", "0.000001"),
        ("s", "-1"),
        ("s", "1\n"),
        ("s", D("1")),
    ],
)
def test_diff_levels_use_native_exact_validation(instrument, field, value):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    update = {"p": "100", "s": "1"}
    update[field] = value
    data = diff()
    data["u"]["l"][0] = [update]
    reject_and_reseed(processor, data)


@pytest.mark.parametrize("side,price", [(0, "80"), (1, "121")])
def test_diff_depth_overflow_is_not_silently_clipped(instrument, side, price):
    processor = CompactDepth(instrument)
    processor.apply(snapshot(depth=20))
    data = diff()
    data["u"]["l"][side] = [{"p": price, "s": "1"}]
    reject_and_reseed(processor, data)


@pytest.mark.parametrize(
    "payload",
    [
        b'{"c":"BTC","t":101,"t":102,"r":[[],[]],"l":[[],[]]}',
        b'{"c":"BTC","t":101,"r":[[],[]],"l":[[{"p":"100","s":"1","s":"2"}],[]]}',
        b'{"c":"BTC","t":NaN,"r":[[],[]],"l":[[],[]]}',
        b'{"c":"BTC","t":101.0,"r":[[],[]],"l":[[],[]]}',
        b'{"c":"BTC","t":1e999,"r":[[],[]],"l":[[],[]]}',
        b'{"c":"BTC","t":101,"r":[[],[]],"l":[[],[]]} {}',
        b'{"c":"BTC","t":101,"r":[[],[]],"l":[[],[]]',
        b'{"c":"BTC\x00","t":101,"r":[[],[]],"l":[[],[]]}',
        b"\xff",
        b"{}",
        b"[]",
        b"null",
        b"[" * 2000 + b"0" + b"]" * 2000,
        json.dumps(diff()["u"]).encode("utf-16"),
        json.dumps(diff()["u"]).encode("utf-32"),
        json.dumps({**diff()["u"], "c": "ETH"}).encode(),
    ],
)
def test_compressed_exact_json_utf8_and_schema_rejections(instrument, payload):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    reject_and_reseed(processor, compressed(payload))


@pytest.mark.parametrize(
    "fault",
    [
        "empty",
        "non_ascii",
        "whitespace",
        "alphabet",
        "extra_padding",
        "pad_bits",
        "truncated",
        "trailing",
        "concatenated",
        "zlib",
        "gzip",
        "encoded_limit",
        "compressed_limit",
        "inflated_limit",
    ],
)
def test_compression_is_strict_and_bounded(instrument, fault):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    payload = json.dumps(diff()["u"]).encode()
    raw = compress_bytes(payload)
    value = base64.b64encode(raw).decode("ascii")
    if fault == "empty":
        value = ""
    elif fault == "non_ascii":
        value = "é" * 4
    elif fault == "whitespace":
        value += "\n"
    elif fault == "alphabet":
        value = "!!!!"
    elif fault == "extra_padding":
        value += "===="
    elif fault == "pad_bits":
        # A stored block's size grows with its input. Force one padding byte,
        # then alter only the unused bits in the last base64 character.
        raw = compress_bytes(payload, level=0)
        payload += b" " * ((2 - len(raw)) % 3)
        raw = compress_bytes(payload, level=0)
        value = base64.b64encode(raw).decode("ascii")
        alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        value = value[:-2] + alphabet[alphabet.index(value[-2]) | 1] + "="
    elif fault == "truncated":
        value = base64.b64encode(raw[:-1]).decode("ascii")
    elif fault == "trailing":
        value = base64.b64encode(raw + b"unexpected").decode("ascii")
    elif fault == "concatenated":
        value = base64.b64encode(raw + raw).decode("ascii")
    elif fault == "zlib":
        value = base64.b64encode(zlib.compress(payload)).decode("ascii")
    elif fault == "gzip":
        compressor = zlib.compressobj(wbits=zlib.MAX_WBITS + 16)
        value = base64.b64encode(
            compressor.compress(payload) + compressor.flush()
        ).decode("ascii")
    elif fault == "encoded_limit":
        value = "A" * (MAX_ENCODED_BYTES + 4)
    elif fault == "compressed_limit":
        value = base64.b64encode(b"x" * (MAX_COMPRESSED_BYTES + 1)).decode("ascii")
    else:
        value = compressed(payload + b" " * (MAX_INFLATED_BYTES + 1 - len(payload)))[
            "c"
        ]
    reject_and_reseed(processor, {"c": value})


def test_inflated_byte_limit_inclusive_and_noop_diff_advances_only_time(instrument):
    processor = CompactDepth(instrument)
    processor.apply(snapshot())
    old_levels = processor.levels
    payload = json.dumps(diff()["u"]).encode()
    event = processor.apply(
        compressed(payload + b" " * (MAX_INFLATED_BYTES - len(payload)))
    )
    assert processor.levels == old_levels
    assert processor.last_timestamp_ms == 101
    assert event.exchange_time_kind == "book_reconstructed"


def test_exact_prices_above_float_integer_precision_under_small_context(instrument):
    processor = CompactDepth(instrument)
    data = snapshot(depth=1)
    data["s"]["levels"][0][0]["px"] = "9007199254740992"
    data["s"]["levels"][1][0]["px"] = "9007199254740994"
    update = diff()
    update["u"]["l"][0] = [
        {"p": "9007199254740992.0", "s": "0.12345"},
        {"p": "9007199254740993", "s": "0.00001"},
    ]
    with localcontext() as context:
        context.prec = 2
        processor.apply(wire(data))
        processor.apply(wire(update))
    assert processor.levels == (
        ((D("9007199254740993"), D("0.00001")), (D("9007199254740992"), D("0.12345"))),
        ((D("9007199254740994"), D("2")),),
    )


@pytest.mark.parametrize(
    "changes",
    [
        {"venue": "other"},
        {"api_family": "other"},
        {"market_type": "spot"},
        {"dex_namespace": "xyz"},
        {"dex_namespace": None},
        {"native_symbol": "xyz:BTC"},
    ],
)
def test_only_exact_default_perpetual_instruments_are_supported(instrument, changes):
    with pytest.raises(ValueError, match="compact_depth_requires_default_perpetual"):
        CompactDepth(replace(instrument, **changes))
