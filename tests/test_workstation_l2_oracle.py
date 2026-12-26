"""Authored target books, not a second compact-diff decoder.

Protocol: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/subscriptions.md
Targets exist before their wire diffs: removals name previous-side positions,
upserts are absolute, and compressed diffs use raw RFC 1951 DEFLATE. Neither
monotone timestamps nor this oracle establish lossless upstream continuity.
"""

import base64
from decimal import Decimal, localcontext
import json
import random
import zlib

import pytest

from src.workstation.adapters.base import DecodedEvent
from src.workstation.adapters.hyperliquid_l2 import CompactDepth
from src.workstation.events import BookUpdate, LevelChange
from src.workstation.instruments import AssetIdentity, Instrument, OrderConstraints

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


def target_book(bids, asks):
    """The reference model is the desired full ladder, never decoded mutations."""
    return tuple(
        tuple(sorted(side, key=lambda level: D(level[0]), reverse=index == 0))
        for index, side in enumerate((bids, asks))
    )


def lexical_level(level):
    return tuple(D(value).as_tuple() for value in level)


def snapshot(target, timestamp):
    return {
        "s": {
            "coin": "BTC",
            "time": timestamp,
            "levels": [
                [{"px": price, "sz": size, "n": 1} for price, size in side]
                for side in target
            ],
        }
    }


def transition(previous, target, timestamp, encoding):
    """Encode the difference between two already-complete reference books.

    Do not apply removals/upserts here or consult CompactDepth's state. Pairwise
    target membership supplies old indices; changed target records supply the
    absolute upserts. Reversed upsert order exercises the consumer's sorting.
    """
    removals, upserts = [], []
    for before, after in zip(previous, target):
        removals.append(
            [
                index
                for index, (price, _) in enumerate(before)
                if all(D(price) != D(next_price) for next_price, _ in after)
            ]
        )
        old_records = tuple(lexical_level(level) for level in before)
        upserts.append(
            [
                {"p": price, "s": size}
                for price, size in reversed(after)
                if lexical_level((price, size)) not in old_records
            ]
        )
    payload = {"c": "BTC", "t": timestamp, "r": removals, "l": upserts}
    if encoding == "u":
        return {"u": payload}
    assert encoding == "c"
    compressor = zlib.compressobj(wbits=-15)
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    compressed = compressor.compress(raw) + compressor.flush()
    return {"c": base64.b64encode(compressed).decode("ascii")}


def assert_book(processor, event, target, timestamp, *, baseline=False):
    expected = tuple(
        tuple((D(price), D(size)) for price, size in side) for side in target
    )
    changes = tuple(
        LevelChange(name, price, size)
        for name, side in zip(("bid", "ask"), expected)
        for price, size in side
    )
    assert event == DecodedEvent(
        BookUpdate("snapshot", changes, 20),
        exchange_event_wall_ns=timestamp * 1_000_000,
        exchange_time_kind="book_snapshot" if baseline else "book_reconstructed",
    )
    assert processor.levels == expected
    assert processor.last_timestamp_ms == timestamp
    # Decimal equality alone misses trailing-zero/precision loss in either the
    # public state or the emitted full book. Check every price and quantity.
    assert tuple(
        tuple(lexical_level(level) for level in side) for side in processor.levels
    ) == tuple(tuple(lexical_level(level) for level in side) for side in target)
    assert tuple(
        (change.price.as_tuple(), change.quantity.as_tuple())
        for change in event.payload.changes
    ) == tuple(lexical_level(level) for side in target for level in side)


def generated_targets(seed, full_depth):
    rng = random.Random(seed)
    targets = []
    for step in range(49):
        sides = []
        for side in range(2):
            if step and step % 4 == side + 1:
                sides.append(targets[-1][side])
                continue
            depth = 20 if full_depth else (1, 3, 7, 2, 5)[(step + side) % 5]
            levels = []
            for rank in rng.sample(range(48), depth):
                # A retained numeric price can arrive with a new exponent;
                # the target keeps the latest spelling, not the old dict key.
                ticks = (900 if side == 0 else 1050) + rank
                price = f"{ticks // 10}.{ticks % 10}" + "0" * ((rank + step) % 3)
                size = f"{rng.randrange(1, 10)}.{rng.randrange(100000):05d}"
                levels.append((price, size))
            sides.append(levels)
        targets.append(target_book(*sides))
    return targets


@pytest.mark.parametrize("seed", [13, 67, 997])
@pytest.mark.parametrize("full_depth", [False, True], ids=["sparse", "twenty-per-side"])
def test_generated_target_streams_compare_every_level(instrument, seed, full_depth):
    targets = generated_targets(seed, full_depth)
    processor = CompactDepth(instrument)
    for step, target in enumerate(targets):
        timestamp = 1_700_000_000_000 + step * (step + 1)
        baseline = step % 16 == 0
        data = (
            snapshot(target, timestamp)
            if baseline
            else transition(
                targets[step - 1], target, timestamp, "u" if step % 2 else "c"
            )
        )
        assert_book(
            processor, processor.apply(data), target, timestamp, baseline=baseline
        )


@pytest.mark.parametrize("first_encoding", ["u", "c"])
def test_previous_indices_simultaneous_inserts_and_prices_changing_sides(
    instrument, first_encoding
):
    targets = [
        target_book(
            [("100.0", "1"), ("99.00", "2"), ("98", "3"), ("97", "4")],
            [("101", "1"), ("102.00", "2"), ("103", "3"), ("104", "4")],
        ),
        target_book(
            [("99.00", "5"), ("97", "6"), ("96", "7"), ("95", "8")],
            [("102.00", "5"), ("104", "6"), ("105", "7"), ("106", "8")],
        ),
        target_book(
            [("104", "9"), ("102.00", "8"), ("99.00", "7")],
            [("105", "6"), ("107", "5")],
        ),
        target_book(
            [("92", "4")],
            [("95", "3"), ("99.00", "2"), ("102.00", "1")],
        ),
    ]
    processor = CompactDepth(instrument)
    assert_book(
        processor,
        processor.apply(snapshot(targets[0], 100)),
        targets[0],
        100,
        baseline=True,
    )
    for step, target in enumerate(targets[1:], 1):
        encoding = (
            first_encoding if step % 2 else ("c" if first_encoding == "u" else "u")
        )
        event = processor.apply(
            transition(targets[step - 1], target, 100 + step, encoding)
        )
        assert_book(processor, event, target, 100 + step)


@pytest.mark.parametrize("encoding", ["u", "c"])
def test_numeric_equivalent_prices_keep_latest_lexical_price_and_size(
    instrument, encoding
):
    targets = [
        target_book([("100.00", "1.00000")], [("101.00", "2.00000")]),
        target_book([("0100.0000", "3.0000000")], [("101000e-3", "2.0000000")]),
        # Both quantities are numerically unchanged, and the bid's entire
        # quantity spelling is unchanged. Price-only lexical updates still
        # replace the old Decimal, as a core BookReducer Level replacement does.
        target_book([("1e2", "3.0000000")], [("101.0", "2.0000000")]),
        target_book([("99.0", "1.23456")], [("102.0", "2.34567")]),
        target_book([("100.0000", "3.45678")], [("101.0000", "4.56789")]),
    ]
    processor = CompactDepth(instrument)
    for step, target in enumerate(targets):
        data = (
            snapshot(target, 200 + step)
            if step == 0
            else transition(targets[step - 1], target, 200 + step, encoding)
        )
        assert_book(
            processor, processor.apply(data), target, 200 + step, baseline=step == 0
        )


def test_large_adjacent_integer_prices_remain_exact_under_small_context(instrument):
    targets = [
        target_book(
            [("9007199254740993.00", "1.00000")],
            [("9007199254741001.000", "2.00000")],
        ),
        target_book(
            [("9007199254740993.00", "3.45678"), ("9007199254740992.0000", "4.56789")],
            [("9007199254741001.000", "5.67890"), ("9007199254741002.00", "6.78901")],
        ),
        target_book(
            [("9007199254740992.0000", "7.89012")],
            [("9007199254741002.00", "8.90123")],
        ),
    ]
    processor = CompactDepth(instrument)
    with localcontext() as context:
        context.prec = 6
        for step, target in enumerate(targets):
            data = (
                snapshot(target, 300 + step)
                if step == 0
                else transition(
                    targets[step - 1], target, 300 + step, "u" if step == 1 else "c"
                )
            )
            assert_book(
                processor, processor.apply(data), target, 300 + step, baseline=step == 0
            )


@pytest.mark.parametrize("encoding", ["u", "c"])
def test_lost_valid_diff_can_be_undetectable_without_sequence_or_checksum(
    instrument, encoding
):
    initial = target_book([("100", "1"), ("99", "2")], [("101", "3")])
    middle = target_book([("100", "9"), ("99", "2")], [("101", "3")])
    final = target_book([("100", "9"), ("99", "2")], [("101", "7")])
    stale = target_book([("100", "1"), ("99", "2")], [("101", "7")])
    complete, lossy = CompactDepth(instrument), CompactDepth(instrument)
    for processor in (complete, lossy):
        assert_book(
            processor,
            processor.apply(snapshot(initial, 400)),
            initial,
            400,
            baseline=True,
        )
    dropped = transition(initial, middle, 401, encoding)
    assert_book(complete, complete.apply(dropped), middle, 401)
    following = transition(middle, final, 402, encoding)
    assert_book(complete, complete.apply(following), final, 402)
    # The missing bid-only update leaves a plausible book. The next ask-only
    # update has a later time but no sequence/checksum attesting the missing bid.
    assert_book(lossy, lossy.apply(following), stale, 402)
    assert lossy.levels != complete.levels
    assert_book(lossy, lossy.apply(snapshot(final, 403)), final, 403, baseline=True)
    assert lossy.levels == complete.levels


def assert_invalidation_and_recovery(processor, invalid, recovery, following, encoding):
    with pytest.raises(ValueError, match="^compact_depth_invalid_payload$"):
        processor.apply(invalid)
    assert processor.levels == ((), ())
    assert processor.last_timestamp_ms is None
    with pytest.raises(ValueError, match="^compact_depth_invalid_payload$"):
        processor.apply(transition(recovery, following, 999, encoding))
    assert processor.levels == ((), ())
    assert processor.last_timestamp_ms is None
    # New baseline, not a patch against the invalidated chain; older time is
    # allowed only after retirement. Subsequent diffs use this baseline alone.
    assert_book(
        processor, processor.apply(snapshot(recovery, 1)), recovery, 1, baseline=True
    )
    assert_book(
        processor,
        processor.apply(transition(recovery, following, 2, encoding)),
        following,
        2,
    )


@pytest.mark.parametrize("encoding", ["u", "c"])
def test_lost_diff_with_impossible_previous_index_retires_chain(instrument, encoding):
    initial = target_book([("100", "1"), ("99", "2")], [("101", "3")])
    middle = target_book([("100", "1"), ("99", "2"), ("98", "4")], [("101", "3")])
    final = target_book([("100", "1"), ("99", "2")], [("101", "5")])
    complete, lossy = CompactDepth(instrument), CompactDepth(instrument)
    for processor in (complete, lossy):
        assert_book(
            processor,
            processor.apply(snapshot(initial, 500)),
            initial,
            500,
            baseline=True,
        )
    assert_book(
        complete,
        complete.apply(transition(initial, middle, 501, encoding)),
        middle,
        501,
    )
    following = transition(middle, final, 502, encoding)
    assert_book(complete, complete.apply(following), final, 502)
    # Removing previous index 2 is valid after the missing insertion, impossible
    # against the lossy baseline. Reject rather than guessing a corrected index.
    assert_invalidation_and_recovery(lossy, following, middle, final, encoding)


@pytest.mark.parametrize("encoding", ["u", "c"])
def test_equal_time_distinct_diffs_are_ambiguous_and_require_new_baseline(
    instrument, encoding
):
    initial = target_book([("100", "1")], [("101", "2")])
    middle = target_book([("100", "3")], [("101", "2")])
    final = target_book([("100", "3")], [("101", "4")])
    processor = CompactDepth(instrument)
    assert_book(
        processor, processor.apply(snapshot(initial, 600)), initial, 600, baseline=True
    )
    assert_book(
        processor,
        processor.apply(transition(initial, middle, 601, encoding)),
        middle,
        601,
    )
    # Distinct bid/ask updates may be genuine, but the equal time cannot prove
    # whether a same-time diff was already included. Do not infer ordering.
    ambiguous = transition(middle, final, 601, encoding)
    assert_invalidation_and_recovery(processor, ambiguous, middle, final, encoding)
