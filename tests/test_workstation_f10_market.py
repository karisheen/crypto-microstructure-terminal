"""Hostile synthetic market boundaries; no transport or archived observations."""

from dataclasses import replace
from decimal import Inexact, Rounded, localcontext
from hashlib import sha256
import json

import pytest

from src.workstation.f10 import market as market_module
from src.workstation.f10.market import Market, burst
from src.workstation.f10.schema import (
    Bin,
    DELAY,
    Delivery,
    EvidenceError,
    MS,
    SECOND,
    STEP,
    decode_event,
    encode_event,
)


def _delivery(
    channel, raw, ordinal, *, at, generation=1, received=None, lo=None, hi=None
):
    receipt = at if received is None else received
    return Delivery(
        lo=at if lo is None else lo,
        hi=at if hi is None else hi,
        channel=channel,
        generation=generation,
        ordinal=ordinal,
        received=receipt,
        published=receipt,
        raw=json.dumps(raw, separators=(",", ":")).encode(),
    )


def _book(stamp, bid="64000", ask="64002"):
    def level(price):
        return None if price is None else {"px": price, "sz": "0.001", "n": 1}

    return {
        "channel": "bbo",
        "data": {
            "coin": "BTC",
            "time": stamp,
            "bbo": [level(bid), level(ask)],
        },
    }


def _trade(stamp, tid, *, side="B", sz="0.0001"):
    return {
        "time": stamp,
        "coin": "BTC",
        "tid": tid,
        "side": side,
        "px": "64000",
        "sz": sz,
    }


def _tape(*prints):
    return {"channel": "trades", "data": list(prints)}


@pytest.fixture
def conversion_caches():
    caches = (market_module._price_text, market_module._quantity_text)
    for cache in caches:
        cache.cache_clear()
    try:
        yield caches
    finally:
        for cache in caches:
            cache.cache_clear()


@pytest.mark.parametrize(
    ("convert", "text", "expected"),
    [
        (market_module._price, "9999.9", (99999, "9999.9")),
        (
            market_module._price,
            "123456789012345678901234567890",
            (1234567890123456789012345678900, "123456789012345678901234567890"),
        ),
        (market_module._quantity, "0.0000100", (1, "0.00001")),
        (market_module._quantity, "1e30", (10**35, "1" + "0" * 30)),
    ],
)
def test_cold_and_cached_conversion_preserve_exactness_and_decimal_flags(
    conversion_caches, convert, text, expected
):
    pinned_flags = market_module.DECIMAL_CONTEXT.flags.copy()
    for precision in (2, 1):
        with localcontext() as context:
            context.prec = precision
            context.Emin = -2
            context.Emax = 2
            for signal in context.traps:
                context.traps[signal] = True
            context.clear_flags()
            if precision == 1:
                context.flags[Inexact] = True
                context.flags[Rounded] = True
            flags = context.flags.copy()
            assert convert(text) == expected
            assert context.flags == flags
            assert context.prec == precision
        assert market_module.DECIMAL_CONTEXT.flags == pinned_flags


def test_conversion_caches_retain_only_bounded_validated_numeric_text(
    conversion_caches,
):
    for convert, cache, scale, off_grid in (
        (market_module._price, conversion_caches[0], 10, "0.01"),
        (market_module._quantity, conversion_caches[1], 100_000, "0.000001"),
    ):
        for bad in ("NaN", "1e39", "1" * 129, "0", off_grid, [], {}):
            with pytest.raises((ValueError, EvidenceError)):
                convert(bad)
        assert cache.cache_info().currsize == 0
        for number in range(1, market_module._MAX_CONVERSIONS + 2):
            assert convert(str(number)) == (number * scale, str(number))
        assert cache.cache_info().currsize <= market_module._MAX_CONVERSIONS
        # Eviction cannot alter an exact conversion when the value returns.
        assert convert("1") == (scale, "1")


def test_latest_invalid_book_never_falls_back_and_duplicate_never_renews_age():
    market = Market()
    market.reset("book", 1, 0)
    original = _book(100)
    digest = market.apply(_delivery("book", original, 1, at=100 * MS))
    assert len(digest) == 64
    assert (
        market.touch(100 * MS).reason == "no_book"
    )  # Application equality is excluded.
    assert market.touch(100 * MS + SECOND - 1).reason is None
    assert market.touch(100 * MS + SECOND).reason == "stale_book"
    assert market.apply(_delivery("book", original, 2, at=1100 * MS)) == digest
    assert market.touch(1100 * MS).received == 100 * MS
    assert market.touch(1100 * MS).reason == "stale_book"
    assert market.stale(1100 * MS) == 0
    assert market.stale(1200 * MS) == 100 * MS
    market.apply(_delivery("book", _book(1200, None), 3, at=1200 * MS))
    assert market.touch(1200 * MS).reason == "stale_book"
    assert market.touch(1300 * MS).reason == "incomplete_book"
    assert market.touch(1300 * MS).bid is None
    assert market.stale(1300 * MS) == 100 * MS
    assert market.stale(1150 * MS) == 50 * MS  # Query after a later state was applied.
    market.apply(_delivery("book", _book(1400, "64003", "64002"), 4, at=1400 * MS))
    assert market.touch(1500 * MS).reason == "crossed_book"


def test_venue_wall_time_and_decimal_spelling_are_not_consumer_clock_or_age():
    market = Market()
    market.reset("book", 1, 0)
    wall_ms = 1_700_000_000_000
    digest = market.apply(_delivery("book", _book(wall_ms), 1, at=MS))
    assert (
        market.apply(
            _delivery("book", _book(wall_ms, "64000.0", "64002.0"), 2, at=900 * MS)
        )
        == digest
    )
    assert market.touch(999 * MS).received == MS
    assert market.touch(SECOND + MS).reason == "stale_book"


def test_conversion_eviction_preserves_book_identity_and_raw_provenance(
    conversion_caches,
):
    market = Market()
    market.reset("book", 1, 0)
    first = _delivery("book", _book(1), 1, at=MS)
    raw_digest = sha256(first.raw).hexdigest()
    digest = market.apply(first)
    for number in range(1, market_module._MAX_CONVERSIONS + 2):
        market_module._price(str(number))
        market_module._quantity(str(number))
    equivalent = _book(1, "6.4000e4", "64002.00")
    for level in equivalent["data"]["bbo"]:
        level["sz"] = "1e-3"
    repeated = _delivery("book", equivalent, 2, at=900 * MS)
    assert market.apply(repeated) == digest
    assert market.touch(999 * MS).ordinal == 1
    assert market.touch(999 * MS).received == MS
    assert market.touch(SECOND + MS).reason == "stale_book"
    # Normalized identity is shared, but the serialized source keeps exact bytes.
    restored = decode_event(encode_event(first))
    restored_repeat = decode_event(encode_event(repeated))
    assert restored.raw == first.raw
    assert restored_repeat.raw == repeated.raw
    assert sha256(restored.raw).hexdigest() == raw_digest
    assert sha256(restored_repeat.raw).hexdigest() != raw_digest


def test_book_receipt_and_ordinal_checks_survive_reconnect():
    market = Market()
    market.reset("book", 1, 0)
    first = _delivery("book", _book(1), 1, at=MS)
    market.apply(first)
    market.reset("book", 2, 2 * MS)
    market.apply(_delivery("book", _book(1), 2, at=3 * MS, generation=2))
    assert market.touch(3 * MS).reason == "no_book"
    for ordinal, receipt in ((1, 3 * MS), (2, MS - 1)):
        invalid = Market()
        invalid.reset("book", 1, 0)
        invalid.apply(first)
        invalid.reset("book", 2, 2 * MS)
        with pytest.raises(EvidenceError):
            invalid.apply(
                _delivery(
                    "book", _book(2), ordinal, at=3 * MS, received=receipt, generation=2
                )
            )


def test_empty_quarantine_has_no_watermark_and_mixed_later_array_taints_bin():
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(), 1, at=MS))
    market.apply(_delivery("tape", _tape(_trade(2, 1)), 2, at=2 * MS))
    market.apply(
        _delivery("tape", _tape(_trade(2, 1), _trade(11, 3)), 3, at=11 * SECOND)
    )
    assert market.bins(2)[1].reason == "mixed_tape"
    assert market.bins(2)[1].count == 1
    market.apply(
        _delivery("tape", _tape(_trade(12, 4, side="?")), 4, at=12 * SECOND - MS)
    )
    assert market.bins(2)[1].reason == "unknown_side"
    market.reset("tape", 2, 12 * SECOND)
    market.apply(
        _delivery("tape", _tape(_trade(11, 3)), 5, at=13 * SECOND, generation=2)
    )
    assert market.bins(2)[1].reason == "tape_reset"
    with pytest.raises(EvidenceError):
        market.apply(
            _delivery(
                "tape",
                _tape(_trade(11, 3, sz="0.0002")),
                6,
                at=14 * SECOND,
                generation=2,
            )
        )


def test_repeated_trade_inside_one_array_counts_once_and_ambiguous_cut_taints_both_bins():
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(1, 1)), 1, at=MS))
    repeated = _trade(12, 2)
    market.apply(_delivery("tape", _tape(repeated, repeated), 2, at=12 * SECOND))
    assert market.bins(2)[1].count == 1
    pending = _delivery(
        "tape",
        _tape(_trade(20, 3)),
        3,
        at=20 * SECOND + MS,
        received=20 * SECOND - 2 * MS,
        lo=20 * SECOND - MS,
    )
    market.ambiguous(pending, 20 * SECOND)
    assert market.bins(3)[1].reason == "ambiguous_application"
    assert market.bins(3)[2].reason == "ambiguous_application"


def test_exact_burst_thresholds_without_floating_point():
    past = (Bin(10, 0, 1, None),) * 4
    assert burst(past + (Bin(14, 6, 3, None),)) == 1  # equality at 2x and 70%
    assert burst(past + (Bin(6, 14, 3, None),)) == -1
    assert burst(past + (Bin(13, 7, 3, None),)) == 0
    assert burst(past + (Bin(14, 5, 3, None),)) == 0
    assert burst(past + (Bin(14, 6, 2, None),)) == 0
    with pytest.raises(EvidenceError):
        burst(past + (Bin(14, 6, 3, "ambiguous_tape"),))


@pytest.mark.parametrize(
    "bad",
    [
        _book(1, "64000.01"),
        {
            "channel": "bbo",
            "data": {
                "coin": "BTC",
                "time": 1,
                "bbo": [{"px": "64000", "sz": "0.000001", "n": 1}, None],
            },
        },
    ],
)
def test_market_rejects_off_grid_decimals_without_rounding(bad):
    market = Market()
    market.reset("book", 1, 0)
    assert market.touch(2 * MS).reason == "no_book"
    with pytest.raises(EvidenceError):
        market.apply(_delivery("book", bad, 1, at=MS))


def test_unknown_side_is_not_a_zero_flow_print_and_book_ambiguity_is_cut_local():
    market = Market()
    market.reset("tape", 1, 0)
    market.reset("book", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(1, 1)), 1, at=MS))
    market.apply(_delivery("tape", _tape(_trade(11, 2, side="?")), 2, at=11 * SECOND))
    assert market.bins(2)[1].reason == "unknown_side"
    market.apply(_delivery("book", _book(100), 1, at=100 * MS))
    uncertain = _delivery(
        "book", _book(200), 2, at=200 * MS, received=198 * MS, lo=199 * MS, hi=201 * MS
    )
    market.ambiguous(uncertain, 200 * MS)
    assert market.touch(200 * MS).reason == "ambiguous_application"
    assert market.touch(201 * MS).reason is None


def test_same_stamp_books_use_sequence_but_equality_keeps_group_predecessor():
    market = Market()
    market.reset("book", 1, 0)
    market.apply(_delivery("book", _book(1), 1, at=MS))
    market.apply(_delivery("book", _book(2, "64001", "64003"), 2, at=2 * MS))
    market.apply(_delivery("book", _book(2, "64002", "64004"), 3, at=2 * MS))
    assert market.touch(2 * MS).ordinal == 1
    latest = market.touch(2 * MS + 1)
    assert (latest.ordinal, latest.bid, latest.ask) == (3, 640020, 640040)
    # Repeating an earlier identity must not revert the latest state or its age.
    market.apply(_delivery("book", _book(2, "64001", "64003"), 4, at=3 * MS))
    assert market.touch(3 * MS) == latest


def test_same_stamp_reconnect_excludes_reset_and_all_new_book_changes_at_equality():
    market = Market()
    market.reset("book", 1, 0)
    market.apply(_delivery("book", _book(1), 1, at=MS))
    market.reset("book", 2, 2 * MS)
    market.apply(
        _delivery("book", _book(2, "64001", "64003"), 2, at=2 * MS, generation=2)
    )
    assert market.touch(2 * MS).ordinal == 1
    assert market.touch(2 * MS + 1).ordinal == 2
    with pytest.raises(EvidenceError, match="historical_touch_unavailable"):
        market.touch(MS)


@pytest.mark.parametrize(
    ("price", "deci"),
    [
        ("0.1", 1),
        ("9999.9", 99999),
        ("10000", 100000),
        ("64000.000", 640000),
        ("1234567", 12345670),
        ("6.4e4", 640000),
    ],
)
def test_native_variable_price_rule_accepts_integer_exception_and_exact_spelling(
    price, deci
):
    market = Market()
    market.reset("book", 1, 0)
    market.apply(_delivery("book", _book(1, price), 1, at=MS))
    assert market.touch(MS + 1).bid == deci


@pytest.mark.parametrize(
    "price",
    [
        "10000.1",
        "9999.99",
        "0.01",
        "0",
        "-1",
        "NaN",
        "Infinity",
        "1e39",
        "1e-39",
        "1e31",
        "1" * 39,
        "0" * 129 + "1",
        " 1",
        "1 ",
        64000,
        64000.0,
        True,
        None,
        [],
        {},
    ],
)
def test_native_prices_reject_wrong_types_precision_and_nonpositive_values(price):
    market = Market()
    market.reset("book", 1, 0)
    payload = _book(1)
    payload["data"]["bbo"][0]["px"] = price
    with pytest.raises(EvidenceError):
        market.apply(_delivery("book", payload, 1, at=MS))
    assert market.touch(2 * MS).reason == "no_book"


@pytest.mark.parametrize(
    "size",
    [
        "0.000001",
        "0",
        "-1",
        "NaN",
        "Infinity",
        "1e-39",
        "1e31",
        "1" * 39,
        "0" * 129 + "1",
        " 1",
        "1 ",
        1,
        0.001,
        True,
        None,
        [],
        {},
    ],
)
def test_native_trade_sizes_require_positive_text_lots(size):
    market = Market()
    market.reset("tape", 1, 0)
    with pytest.raises(EvidenceError):
        market.apply(_delivery("tape", _tape(_trade(1, 1, sz=size)), 1, at=MS))
    assert market.bins(1)[0].reason == "tape_startup"


@pytest.mark.parametrize("tid", [-1, True, 1.0, "1", 1 << 50])
def test_trade_id_requires_native_unsigned_fifty_bit_integer(tid):
    market = Market()
    market.reset("tape", 1, 0)
    with pytest.raises(EvidenceError):
        market.apply(_delivery("tape", _tape(_trade(1, tid)), 1, at=MS))


def test_maximum_native_trade_id_and_minimum_lot_are_not_rounded():
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(1, 0)), 1, at=MS))
    market.apply(
        _delivery(
            "tape", _tape(_trade(2, (1 << 50) - 1, sz="0.00001")), 2, at=11 * SECOND
        )
    )
    assert market.bins(2)[1] == Bin(1, 0, 1, None)


@pytest.mark.parametrize(
    "stamp",
    [
        -1,
        True,
        "1",
        1.0,
        253_402_300_800_000,
        1_700_000_000_000_000,
        1_700_000_000_000_000_000,
    ],
)
@pytest.mark.parametrize("channel", ["book", "tape"])
def test_source_timestamp_rejects_wrong_types_and_epoch_units(stamp, channel):
    market = Market()
    market.reset(channel, 1, 0)
    payload = _book(stamp) if channel == "book" else _tape(_trade(stamp, 1))
    with pytest.raises(EvidenceError):
        market.apply(_delivery(channel, payload, 1, at=MS))


@pytest.mark.parametrize(
    "payload",
    [
        {"channel": "bbo", "data": {"coin": "BTC", "time": 1, "bbo": []}},
        {"channel": "bbo", "data": {"coin": "ETH", "time": 1, "bbo": [None, None]}},
        {
            "channel": "bbo",
            "data": {"coin": "BTC", "time": 1, "bbo": [None, None]},
            "units": "deci-USDT",
        },
        {
            "channel": "bbo",
            "data": {
                "coin": "BTC",
                "time": 1,
                "bbo": [{"px": "64000", "sz": "0.001", "n": 0}, None],
            },
        },
        {
            "channel": "bbo",
            "data": {
                "coin": "BTC",
                "time": 1,
                "bbo": [{"px": "64000", "sz": "0.001", "n": True}, None],
            },
        },
        {"channel": "trades", "data": []},
    ],
)
def test_malformed_book_envelopes_are_not_incomplete_book_observations(payload):
    market = Market()
    market.reset("book", 1, 0)
    with pytest.raises(EvidenceError):
        market.apply(_delivery("book", payload, 1, at=MS))
    assert market.touch(2 * MS).reason == "no_book"


@pytest.mark.parametrize(
    "raw",
    [
        b'{"channel":"bbo","channel":"bbo","data":{}}',
        b'{"channel":"bbo","data":{"coin":"BTC","time":NaN,"bbo":[null,null]}}',
        b"{'channel':'bbo','data':{}}",
        '{"channel":"bbo","data":{"coin":“BTC”,"time":2,"bbo":[null,null]}}'.encode(),
        b'{"channel":"bbo","data":{"coin":"BTC,"time":2,"bbo":[null,null]}}',
        b"\xff",
        b"[]",
        b"{}",
        b"",
        b" " * (65536 + 1),
    ],
)
def test_invalid_raw_json_cannot_change_existing_quote(raw):
    market = Market()
    market.reset("book", 1, 0)
    market.apply(_delivery("book", _book(1), 1, at=MS))
    event = replace(_delivery("book", _book(2), 2, at=2 * MS), raw=raw)
    with pytest.raises(EvidenceError):
        market.apply(event)
    assert market.touch(3 * MS).ordinal == 1


@pytest.mark.parametrize(
    "encoding",
    [
        "utf-16-le",
        "utf-16-be",
        "utf-32-le",
        "utf-32-be",
        "utf-16",
        "utf-32",
        "utf-8-sig",
    ],
)
@pytest.mark.parametrize("channel", ["book", "tape"])
def test_alternate_json_encodings_cannot_refresh_or_admit_market_state(
    encoding, channel
):
    market = Market()
    market.reset(channel, 1, 0)
    initial = _book(1) if channel == "book" else _tape(_trade(1, 1))
    market.apply(_delivery(channel, initial, 1, at=MS))
    before_quote = market.touch(12 * SECOND)
    before_bins = market.bins(2)
    payload = _book(2, "64001", "64003") if channel == "book" else _tape(_trade(2, 2))
    event = _delivery(channel, payload, 2, at=11 * SECOND)
    event = replace(event, raw=event.raw.decode("utf-8").encode(encoding))
    with pytest.raises(EvidenceError):
        market.apply(event)
    assert market.touch(12 * SECOND) == before_quote
    assert market.bins(2) == before_bins


@pytest.mark.parametrize(
    "changes",
    [
        {"received": -1},
        {"received": True},
        {"published": 0},
        {"lo": -1},
        {"hi": 0},
        {"ordinal": True},
        {"generation": True},
        {"channel": "trades"},
        {"raw": "not-bytes"},
    ],
)
def test_programmatic_delivery_reuses_strict_envelope_validation(changes):
    market = Market()
    market.reset("book", 1, 0)
    event = replace(_delivery("book", _book(1), 1, at=MS), **changes)
    with pytest.raises(EvidenceError):
        market.apply(event)
    assert market.touch(2 * MS).reason == "no_book"


def test_nonduplicate_at_and_below_watermark_taint_mixed_array_without_counting():
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(), 1, at=MS))
    market.apply(_delivery("tape", _tape(_trade(10, 1)), 2, at=2 * MS))
    market.apply(
        _delivery(
            "tape",
            _tape(
                _trade(10, 2),
                _trade(9, 3),
                _trade(11, 4),
            ),
            3,
            at=11 * SECOND,
        )
    )
    assert market.bins(2)[1] == Bin(10, 0, 1, "mixed_tape")
    market.apply(_delivery("tape", _tape(_trade(11, 4)), 4, at=21 * SECOND))
    assert market.bins(3)[2] == Bin(0, 0, 0, "quiet_tape")


def test_trade_identity_survives_generation_and_cannot_be_counted_again():
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(1, 1)), 1, at=MS))
    market.apply(_delivery("tape", _tape(_trade(100, 2)), 2, at=11 * SECOND))
    market.reset("tape", 2, 12 * SECOND)
    market.apply(
        _delivery("tape", _tape(_trade(2, 3)), 3, at=13 * SECOND, generation=2)
    )
    market.apply(
        _delivery(
            "tape",
            _tape(_trade(100, 2) | {"px": "6.4000e4", "sz": "0.0001000"}),
            4,
            at=21 * SECOND,
            generation=2,
        )
    )
    assert market.bins(3)[2] == Bin(0, 0, 0, "quiet_tape")
    market.apply(
        _delivery("tape", _tape(_trade(101, 4)), 5, at=22 * SECOND, generation=2)
    )
    assert market.bins(3)[2] == Bin(10, 0, 1, None)


@pytest.mark.parametrize(
    ("seed_at", "first_reason"),
    [
        (STEP, None),
        (STEP + 1, "tape_startup"),
    ],
)
def test_quarantine_boundary_starts_only_full_subsequent_bins(seed_at, first_reason):
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(1, 1)), 1, at=seed_at))
    # A following delivery at precisely the same stamp has evidenced order.
    market.apply(_delivery("tape", _tape(_trade(2, 2)), 2, at=seed_at))
    result = market.bins(2)[1]
    assert result.reason == first_reason
    assert result.count == (1 if first_reason is None else 0)


@pytest.mark.parametrize(
    "conflict",
    [
        {"side": "A"},
        {"px": "64001"},
        {"sz": "0.0002"},
    ],
)
@pytest.mark.parametrize("within_batch", [False, True])
def test_conflicting_trade_content_rejects_whole_batch(conflict, within_batch):
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(1, 1)), 1, at=MS))
    original = _trade(2, 2)
    if not within_batch:
        market.apply(_delivery("tape", _tape(original), 2, at=11 * SECOND))
    before = market.bins(2)
    altered = original | conflict
    prints = (
        [_trade(3, 3), original, altered] if within_batch else [_trade(3, 3), altered]
    )
    with pytest.raises(EvidenceError, match="conflicting_trade_key"):
        market.apply(
            _delivery("tape", _tape(*prints), 2 if within_batch else 3, at=12 * SECOND)
        )
    assert market.bins(2) == before


def test_unknown_side_is_distinct_even_below_watermark_and_with_known_volume():
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(10, 1)), 1, at=MS))
    market.apply(
        _delivery(
            "tape", _tape(_trade(9, 2, side="?"), _trade(11, 3)), 2, at=11 * SECOND
        )
    )
    assert market.bins(2)[1] == Bin(10, 0, 1, "unknown_side")


def test_tape_straddling_a_does_not_taint_later_d_bin_history():
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(1, 1)), 1, at=MS))
    a = 2 * STEP + DELAY
    event = _delivery(
        "tape", _tape(_trade(2, 2)), 2, at=a + MS, received=a - 2 * MS, lo=a - MS
    )
    market.ambiguous(event, a)
    assert market.bins(3)[2].reason == "quiet_tape"
    market.apply(event)
    assert market.bins(3)[2] == Bin(10, 0, 1, None)


@pytest.mark.parametrize("channel", ["book", "tape"])
def test_dedup_byte_capacity_fences_before_any_state_change(monkeypatch, channel):
    monkeypatch.setattr(market_module, "_MAX_DEDUP_BYTES", 1)
    market = Market()
    market.reset(channel, 1, 0)
    payload = _book(1) if channel == "book" else _tape(_trade(1, 1))
    reason = "book_dedup_capacity" if channel == "book" else "trade_dedup_capacity"
    with pytest.raises(EvidenceError, match=reason):
        market.apply(_delivery(channel, payload, 1, at=MS))
    assert market.touch(2 * MS).reason == "no_book"
    assert market.bins(1)[0].reason == "tape_startup"


def test_key_capacity_is_shared_and_duplicates_do_not_consume_or_refresh_it(
    monkeypatch,
):
    monkeypatch.setattr(market_module, "_MAX_KEYS", 2)
    market = Market()
    market.reset("book", 1, 0)
    market.reset("tape", 1, 0)
    market.apply(_delivery("book", _book(1), 1, at=MS))
    market.apply(_delivery("tape", _tape(_trade(1, 1)), 1, at=MS))
    market.apply(_delivery("book", _book(1), 2, at=2 * MS))
    assert market.touch(3 * MS).received == MS
    with pytest.raises(EvidenceError, match="book_dedup_capacity"):
        market.apply(_delivery("book", _book(2), 3, at=3 * MS))
    assert market.touch(4 * MS).ordinal == 1


def test_trade_capacity_rejection_does_not_admit_part_of_an_array(monkeypatch):
    monkeypatch.setattr(market_module, "_MAX_KEYS", 2)
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(1, 1)), 1, at=MS))
    with pytest.raises(EvidenceError, match="trade_dedup_capacity"):
        market.apply(
            _delivery("tape", _tape(_trade(2, 2), _trade(3, 3)), 2, at=11 * SECOND)
        )
    assert market.bins(2)[1] == Bin(0, 0, 0, "quiet_tape")


def test_stale_intervals_merge_without_losing_backward_exact_durations(monkeypatch):
    monkeypatch.setattr(market_module, "_MAX_STALE_INTERVALS", 1)
    market = Market()
    market.reset("book", 1, 0)
    for ordinal in range(1, 4):
        market.apply(
            _delivery(
                "book",
                _book(ordinal),
                ordinal,
                at=(ordinal + 1) * SECOND,
                received=(ordinal - 1) * MS,
            )
        )
    assert market.stale(SECOND) == 0
    assert market.stale(2500 * MS) == 500 * MS
    assert market.stale(3500 * MS) == 1500 * MS
    assert market.stale(4500 * MS) == 2500 * MS


def test_stale_history_capacity_fences_before_quote_replacement(monkeypatch):
    monkeypatch.setattr(market_module, "_MAX_STALE_INTERVALS", 1)
    market = Market()
    market.reset("book", 1, 0)
    market.apply(_delivery("book", _book(1), 1, at=MS))
    market.apply(_delivery("book", _book(2), 2, at=2001 * MS))
    with pytest.raises(EvidenceError, match="stale_history_capacity"):
        market.apply(_delivery("book", _book(3), 3, at=4001 * MS))
    assert market.touch(4001 * MS).ordinal == 2
    assert market.stale(1501 * MS) == 500 * MS
    assert market.stale(3501 * MS) == 1500 * MS


@pytest.mark.parametrize(
    "invalid",
    [
        _trade(2, 2) | {"coin": "ETH"},
        _trade(2, 2) | {"units": "lots"},
        _trade(2, 2) | {"users": ["synthetic"]},
        _trade(2, 2) | {"side": None},
        _trade(2, 2) | {"side": ""},
        _trade(2, 2) | {"side": " "},
        _trade(2, 2) | {"side": "\n"},
        _trade(2, 2) | {"side": "非"},
        _trade(2, 2) | {"px": 64000},
    ],
)
def test_malformed_tail_print_rejects_whole_native_array(invalid):
    market = Market()
    market.reset("tape", 1, 0)
    market.apply(_delivery("tape", _tape(_trade(1, 1)), 1, at=MS))
    with pytest.raises(EvidenceError):
        market.apply(_delivery("tape", _tape(_trade(3, 3), invalid), 2, at=11 * SECOND))
    assert market.bins(2)[1] == Bin(0, 0, 0, "quiet_tape")


@pytest.mark.parametrize("channel", ["book", "tape"])
def test_reset_cannot_move_channel_clock_backwards_without_a_delivery(channel):
    market = Market()
    market.reset(channel, 1, 2 * MS)
    with pytest.raises(EvidenceError, match="invalid_reset_time"):
        market.reset(channel, 2, MS)
