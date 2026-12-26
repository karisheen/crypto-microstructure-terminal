"""Authored compact inputs through real owners; no provider or display activation."""

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import replace
from decimal import Decimal, localcontext
import json
import threading
import zlib

import pytest

from src.workstation.adapters.hyperliquid import WS_URL
from src.workstation.adapters.hyperliquid_l2 import CompactBookAdapter
from src.workstation.events import BookUpdate, Control, Gap, SubscriptionKey
from src.workstation.ingestion import FeedCallbacks, FeedFault, FeedSupervisor
from src.workstation.quality import ClockReading, evaluate


_STAMP = 1_700_000_000_000
_SECOND = 1_000_000_000


def _encode(message):
    return json.dumps(message, separators=(",", ":")).encode("ascii")


def _snapshot(*, stamp=_STAMP, depth=20, bid=60000, ask=60100):
    return {
        "s": {
            "coin": "BTC",
            "time": stamp,
            "levels": [
                [
                    {"px": str(bid - level), "sz": "0.12345", "n": level + 1}
                    for level in range(depth)
                ],
                [
                    {"px": str(ask + level), "sz": "0.23456", "n": level + 2}
                    for level in range(depth)
                ],
            ],
        }
    }


def _diff(*, stamp=_STAMP + 1, changed=False, compressed=False):
    payload = {
        "c": "BTC",
        "t": stamp,
        "r": [[0, 19], []] if changed else [[], []],
        "l": [
            [{"p": "60001.0", "s": "0.34567"}, {"p": "59980", "s": "0.45678"}],
            [{"p": "60100", "s": "0.56789"}],
        ]
        if changed
        else [[], []],
    }
    if not compressed:
        return {"u": payload}
    compressor = zlib.compressobj(wbits=-zlib.MAX_WBITS)
    packed = compressor.compress(_encode(payload)) + compressor.flush()
    return {"c": base64.b64encode(packed).decode("ascii")}


def _wire(data):
    return _encode({"channel": "l2", "data": data})


def _ack(subscription=None):
    return _encode(
        {
            "channel": "subscriptionResponse",
            "data": {
                "method": "subscribe",
                "subscription": (
                    {"type": "l2", "c": "BTC"} if subscription is None else subscription
                ),
            },
        }
    )


@pytest.fixture
def display_book_executor():
    # As in DisplayProfile, the display owns and joins this private worker.
    with ThreadPoolExecutor(max_workers=1) as executor:
        yield executor


def _no_socket(*args, **kwargs):
    raise AssertionError("test must supply an authored websocket")


async def _no_http(request):
    raise AssertionError("compact depth must not fetch a REST baseline")


def _feed(executor, *, callbacks=None, ws_connect=_no_socket, start=True):
    adapter = CompactBookAdapter()
    (instrument,) = adapter.parse_metadata(
        {"collateralToken": 0, "universe": [{"name": "BTC", "szDecimals": 5}]},
        {
            "tokens": [
                {"name": "USDC", "index": 0, "tokenId": "0x01", "szDecimals": 8}
            ],
            "universe": [],
        },
        fetch_wall_ns=1,
        payload_hash="authored-compact-lifecycle",
    ).instruments
    instrument = replace(instrument, data_access="available")
    feed = FeedSupervisor(
        adapter,
        instrument,
        SubscriptionKey.for_instrument(instrument, channel="book", depth=20),
        callbacks=callbacks,
        ws_connect=ws_connect,
        http_fetch=_no_http,
        display_book_executor=executor,
    )
    if start:
        feed._start_epoch(False)
    return feed


def _frame(feed, payload, mono_ns):
    frame = feed.boundary.frame(
        feed.stream_id, feed.connection_id, feed.epoch, "ws", WS_URL, payload
    )
    return replace(frame, receive_mono_ns=mono_ns, receive_wall_ns=10 * _SECOND)


def _eligibility(feed, now, purpose="comparison"):
    return evaluate(
        feed.book,
        feed.instrument,
        purpose,
        ClockReading(feed.boundary.clock_id, now),
    )


async def _seed(feed):
    await feed._process(_frame(feed, _ack(), _SECOND))
    await feed._process(_frame(feed, _wire(_snapshot()), 2 * _SECOND))


class _AuthoredSocket:
    """Only the supervisor's actual reader/consumer move these in-memory inputs."""

    def __init__(self):
        self.incoming = asyncio.Queue()
        self.sent = asyncio.Queue()
        self.closed = asyncio.Event()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        self.closed.set()

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.incoming.get()

    async def send(self, payload):
        self.sent.put_nowait(json.loads(payload))


@asynccontextmanager
async def _session(executor):
    socket = _AuthoredSocket()
    publications = asyncio.Queue()
    feed = _feed(
        executor,
        start=False,
        ws_connect=lambda *args, **kwargs: socket,
        callbacks=FeedCallbacks(
            processed=lambda events, book: publications.put_nowait((events, book))
        ),
    )
    owner = asyncio.create_task(feed._ws_session())
    try:
        # Watchdogs bound broken tests; there are no latency requirements.
        request = await asyncio.wait_for(socket.sent.get(), timeout=2)
        events, book = await asyncio.wait_for(publications.get(), timeout=2)
        assert book is None
        assert events[0].payload.kind == "source_change"
        yield feed, socket, publications, owner, request
    finally:
        if not owner.done():
            owner.cancel()
        await asyncio.gather(owner, return_exceptions=True)


async def _send(socket, publications, payload):
    socket.incoming.put_nowait(payload)
    return await asyncio.wait_for(publications.get(), timeout=2)


def test_subscription_ack_and_pong_do_not_establish_a_compact_book(
    display_book_executor,
):
    async def scenario():
        async with _session(display_book_executor) as (
            feed,
            socket,
            publications,
            owner,
            request,
        ):
            assert request == {
                "method": "subscribe",
                "subscription": {"type": "l2", "c": "BTC"},
            }
            assert feed.key.aggregation == ()
            original_valid = feed.last_valid
            for payload, kind in (
                (_ack(request["subscription"]), "ack"),
                (b'{"channel":"pong"}', "heartbeat"),
            ):
                events, book = await _send(socket, publications, payload)
                assert len(events) == 1
                assert isinstance(events[0].payload, Control)
                assert events[0].payload.kind == kind
                assert book is None and feed.book is None
                assert feed._acked and not feed._valid
                assert feed.lifecycle == "waiting_snapshot"
                assert feed.last_valid == original_valid
                assert feed.reducer.quality.last_book_observation_mono_ns is None
                assert feed.reducer.quality.last_healthy_observation_mono_ns is None
            events, book = await _send(socket, publications, _wire(_snapshot()))
            assert isinstance(events[0].payload, BookUpdate)
            assert events[0].exchange_time_kind == "book_snapshot"
            assert book is feed.book
            assert feed._valid and feed.lifecycle == "live"
            assert book.quality.source_mode == "ws_delta"
            assert not owner.done()

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "payload",
    [_ack({"type": "l2Book", "coin": "BTC"}), _wire(_snapshot())],
    ids=["wrong-wire-ack", "snapshot-before-ack"],
)
def test_unmatched_subscription_never_publishes_depth(display_book_executor, payload):
    async def scenario():
        async with _session(display_book_executor) as (
            feed,
            socket,
            publications,
            owner,
            request,
        ):
            socket.incoming.put_nowait(payload)
            with pytest.raises(FeedFault, match="^decode:compact_ack$"):
                await asyncio.wait_for(asyncio.shield(owner), timeout=2)
            assert feed.book is None
            assert not feed._acked and not feed._valid
            assert feed.lifecycle == "resynchronizing"
            assert feed._fault.is_set()
            assert socket.closed.is_set()
            assert not feed._producer_tasks
            events, book = publications.get_nowait()
            assert book is None
            assert isinstance(events[0].payload, Gap)

    asyncio.run(scenario())


@pytest.mark.parametrize("compressed", [False, True], ids=["plain", "compressed"])
def test_compact_observations_have_exact_freshness_without_event_permission(
    monkeypatch, display_book_executor, compressed
):
    async def scenario():
        delivered = []
        feed = _feed(
            display_book_executor,
            callbacks=FeedCallbacks(events=delivered.extend),
        )
        loop = asyncio.get_running_loop()
        dispatch = loop.run_in_executor
        submitted = []
        decode = feed.adapter.decode
        owner = threading.get_ident()

        def observe_dispatch(executor, *args):
            submitted.append(executor)
            return dispatch(executor, *args)

        def observe_decode(*args):
            assert threading.get_ident() != owner
            return decode(*args)

        monkeypatch.setattr(loop, "run_in_executor", observe_dispatch)
        monkeypatch.setattr(feed.adapter, "decode", observe_decode)
        await _seed(feed)
        initial = feed.book
        assert initial.quality.last_book_change_mono_ns == 2 * _SECOND
        # A source-confirmed no-op advances freshness, not the last state change.
        await feed._process(
            _frame(feed, _wire(_diff(compressed=compressed)), 3 * _SECOND)
        )
        unchanged = feed.book
        assert unchanged.bids == initial.bids and unchanged.asks == initial.asks
        assert unchanged.revision == initial.revision + 1
        assert unchanged.asof.receive_mono_ns == 3 * _SECOND
        assert unchanged.quality.last_book_change_mono_ns == 2 * _SECOND
        assert unchanged.quality.last_healthy_observation_mono_ns == 3 * _SECOND
        assert _eligibility(feed, 8 * _SECOND).eligible
        assert _eligibility(feed, 8 * _SECOND + 1).reasons == ("stale",)
        last_valid = feed.last_valid
        await feed._process(_frame(feed, b'{"channel":"pong"}', 9 * _SECOND))
        assert feed.last_valid == last_valid
        assert feed.book.asof == unchanged.asof
        assert feed.book.revision == unchanged.revision
        assert feed.book.quality.last_transport_mono_ns == 9 * _SECOND
        assert feed.book.quality.last_book_observation_mono_ns == 3 * _SECOND
        assert feed.book.quality.last_healthy_observation_mono_ns == 3 * _SECOND
        assert _eligibility(feed, 9 * _SECOND).reasons == ("stale",)
        with localcontext() as context:
            context.prec = 2
            await feed._process(
                _frame(
                    feed,
                    _wire(_diff(stamp=_STAMP + 2, changed=True, compressed=compressed)),
                    10 * _SECOND,
                )
            )
        updated = feed.book
        assert tuple(level.price for level in updated.bids) == (
            Decimal("60001.0"),
            *(Decimal(price) for price in range(59999, 59981, -1)),
            Decimal("59980"),
        )
        assert updated.bids[0].quantity == Decimal("0.34567")
        assert updated.bids[-1].quantity == Decimal("0.45678")
        assert updated.asks[0].quantity == Decimal("0.56789")
        assert updated.quality.last_book_change_mono_ns == 10 * _SECOND
        assert updated.quality.last_healthy_observation_mono_ns == 10 * _SECOND
        assert updated.asof.exchange_event_wall_ns == (_STAMP + 2) * 1_000_000
        assert updated.asof.receive_wall_ns == 10 * _SECOND
        assert _eligibility(feed, 15 * _SECOND).eligible
        assert _eligibility(feed, 15 * _SECOND + 1).reasons == ("stale",)
        coverage = updated.quality.coverage
        assert coverage.subscribed_depth == 20
        assert coverage.retained_bid_levels == coverage.retained_ask_levels == 20
        assert ("feed", "l2") in coverage.source_aggregation
        assert ("order_counts", "unavailable") in coverage.source_aggregation
        assert not coverage.full_depth
        assert not updated.quality.capabilities.exact_event_flow
        denied = _eligibility(feed, 10 * _SECOND, "event_ofi")
        assert not denied.eligible
        assert "missing_exact_event_flow" in denied.reasons
        books = [event for event in delivered if isinstance(event.payload, BookUpdate)]
        assert [event.exchange_time_kind for event in books] == [
            "book_snapshot",
            "book_reconstructed",
            "book_reconstructed",
        ]
        assert submitted == [display_book_executor] * 5
        assert feed.capture_complete and not feed._fault.is_set()

    asyncio.run(scenario())


def _invalid_payload(case):
    if case == "malformed":
        return b'{"channel":"l2","data":'
    if case == "ambiguous-union":
        return _wire({**_snapshot(stamp=_STAMP + 1), **_diff()})
    if case == "duplicate-json-time":
        return (
            b'{"channel":"l2","data":{"u":{"c":"BTC",'
            b'"t":1700000000001,"t":1700000000002,"r":[[],[]],"l":[[],[]]}}}'
        )
    if case == "repeated-snapshot-time":
        return _wire(_snapshot())
    return _wire(_diff(stamp=_STAMP if case == "repeated-diff-time" else _STAMP - 1))


@pytest.mark.parametrize(
    "case",
    [
        "malformed",
        "ambiguous-union",
        "duplicate-json-time",
        "repeated-snapshot-time",
        "repeated-diff-time",
        "backward-time",
    ],
)
def test_bad_compact_input_invalidates_presentation_and_blocks_later_diffs(
    display_book_executor, case
):
    async def scenario():
        async with _session(display_book_executor) as (
            feed,
            socket,
            publications,
            owner,
            request,
        ):
            await _send(socket, publications, _ack(request["subscription"]))
            await _send(socket, publications, _wire(_snapshot()))
            original = feed.book
            socket.incoming.put_nowait(_invalid_payload(case))
            with pytest.raises(FeedFault, match="^decode:compact_"):
                await asyncio.wait_for(asyncio.shield(owner), timeout=2)
            assert socket.closed.is_set() and not feed._producer_tasks
            assert feed.book.quality.integrity == "invalid"
            assert feed.lifecycle == "resynchronizing"
            assert feed.book.bids == original.bids and feed.book.asks == original.asks
            assert feed.book.asof == original.asof
            assert feed.book.revision == original.revision
            assert (
                "integrity_invalid"
                in _eligibility(feed, original.asof.receive_mono_ns).reasons
            )
            events, invalid = publications.get_nowait()
            assert isinstance(events[0].payload, Gap)
            assert invalid is feed.book
            before = feed.processed_frames
            with pytest.raises(FeedFault):
                await feed._process(
                    _frame(
                        feed, _wire(_diff(changed=True)), events[0].receive_mono_ns + 1
                    )
                )
            assert feed.processed_frames == before
            assert feed.book is invalid

    asyncio.run(scenario())


def test_gap_cannot_relabel_a_compact_diff_as_a_replacement_snapshot(
    display_book_executor,
):
    async def scenario():
        delivered = []
        feed = _feed(
            display_book_executor, callbacks=FeedCallbacks(events=delivered.extend)
        )
        await _seed(feed)
        original = feed.book
        feed._gap("authored_missing_compact_input")
        gap = delivered[-1]
        assert isinstance(gap.payload, Gap)
        assert feed.book.quality.integrity == "invalid"
        assert not feed._valid
        assert "integrity_invalid" in _eligibility(feed, gap.receive_mono_ns).reasons
        # Use the gap's real receive clock, not a smaller synthetic timestamp:
        # this must reject the broken chain, not accidentally fail clock ordering.
        with pytest.raises(FeedFault):
            await feed._process(
                _frame(feed, _wire(_diff(changed=True)), gap.receive_mono_ns + 1)
            )
        assert feed.book.quality.integrity == "invalid"
        assert feed.book.asof == original.asof
        assert feed.book.revision == original.revision
        assert feed.book.bids == original.bids
        feed._start_epoch(False)
        await feed._process(_frame(feed, _ack(), _SECOND))
        await feed._process(
            _frame(
                feed,
                _wire(_snapshot(stamp=1, depth=1, bid=50000, ask=50100)),
                2 * _SECOND,
            )
        )
        assert tuple(level.price for level in feed.book.bids) == (Decimal("50000"),)
        assert tuple(level.price for level in feed.book.asks) == (Decimal("50100"),)
        assert _eligibility(feed, 2 * _SECOND).eligible

    asyncio.run(scenario())


def test_reconnect_retires_processor_before_ack_and_ignores_old_epoch_input(
    display_book_executor,
):
    async def scenario():
        feed = _feed(display_book_executor)
        await _seed(feed)
        old_processor = feed.adapter._depth
        old_ack = _frame(feed, _ack(), 3 * _SECOND)
        old_diff = _frame(feed, _wire(_diff(changed=True)), 4 * _SECOND)
        old_snapshot = _frame(feed, _wire(_snapshot(stamp=_STAMP + 2)), 5 * _SECOND)
        feed._start_epoch(False)
        assert feed.book is None and not feed._valid and not feed._acked
        assert feed.adapter._depth is not old_processor
        assert feed.adapter._depth is None or feed.adapter._depth.levels == ((), ())
        processed = feed.processed_frames
        await feed._process(old_ack)
        assert feed.processed_frames == processed
        assert not feed._acked and feed.book is None
        await feed._process(_frame(feed, _ack(), _SECOND))
        assert feed._acked and not feed._valid and feed.book is None
        with pytest.raises(FeedFault, match="^decode:compact_missing_snapshot$"):
            await feed._process(_frame(feed, _wire(_diff()), 2 * _SECOND))
        assert feed.book is None
        # The failed connection is retired; only an actual s seeds the next one.
        feed._gap("authored_missing_initial_snapshot")
        feed._start_epoch(False)
        await feed._process(_frame(feed, _ack(), _SECOND))
        await feed._process(
            _frame(
                feed,
                _wire(_snapshot(stamp=1, depth=1, bid=50000, ask=50100)),
                2 * _SECOND,
            )
        )
        baseline = feed.book
        processed = feed.processed_frames
        for obsolete in (old_ack, old_diff, old_snapshot):
            await feed._process(obsolete)
            assert feed.book is baseline
            assert feed.processed_frames == processed
            assert feed._acked and feed._valid
        # Acceptance at the new baseline's time proves old input did not poison
        # adapter state even when its former timestamp was much larger.
        await feed._process(_frame(feed, _wire(_diff(stamp=2)), 3 * _SECOND))
        assert feed.book.bids == baseline.bids and feed.book.asks == baseline.asks
        assert feed.book.asof.exchange_event_wall_ns == 2_000_000
        assert _eligibility(feed, 3 * _SECOND).eligible

    asyncio.run(scenario())


def test_repeated_ws_failures_never_activate_rest_fallback(
    monkeypatch, display_book_executor
):
    async def scenario():
        attempts = []
        rest_attempts = []

        def fail_connect(endpoint, **kwargs):
            attempts.append((endpoint, kwargs["max_size"]))
            raise OSError("authored websocket refusal")

        feed = _feed(display_book_executor, ws_connect=fail_connect, start=False)
        feed.config = replace(feed.config, ws_failures_before_rest=2)

        async def forbidden_rest():
            rest_attempts.append(feed.epoch)
            raise FeedFault("authored_forbidden_rest")

        async def advance_retry(delay):
            # Exercise the real run/reconnect decision without timer backoffs.
            if len(attempts) >= 3:
                feed.request_stop()

        monkeypatch.setattr(feed, "_rest_session", forbidden_rest)
        monkeypatch.setattr(feed, "_cooldown", advance_retry)
        await asyncio.wait_for(feed.run(), timeout=2)
        assert attempts == [(WS_URL, 128 * 1024)] * 3
        assert not rest_attempts
        assert feed.book is None
        assert feed.lifecycle == "disconnected"
        assert not feed._running and feed._session_task is None
        assert not feed._producer_tasks

    asyncio.run(scenario())


def test_cancelled_compact_worker_is_joined_before_reseeding(
    monkeypatch, display_book_executor
):
    async def scenario():
        delivered = []
        feed = _feed(
            display_book_executor, callbacks=FeedCallbacks(events=delivered.extend)
        )
        await _seed(feed)
        original = feed.book
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        release = threading.Event()
        finished = threading.Event()
        owner = threading.get_ident()
        decode_reduce = feed._decode_reduce

        def hold(frame):
            assert threading.get_ident() != owner
            loop.call_soon_threadsafe(entered.set)
            release.wait()
            try:
                return decode_reduce(frame)
            finally:
                finished.set()

        monkeypatch.setattr(feed, "_decode_reduce", hold)
        pending = None
        try:
            frame = _frame(feed, _wire(_diff(changed=True)), 3 * _SECOND)
            pending = asyncio.create_task(feed._process(frame))
            await asyncio.wait_for(entered.wait(), timeout=2)
            for _ in range(2):
                pending.cancel()
                await asyncio.sleep(0)
                assert not pending.done() and not finished.is_set()
                assert feed.book is original
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await pending
            assert finished.is_set()
            assert feed.book is original
            assert not any(
                isinstance(event.payload, BookUpdate)
                and event.ingest_ordinal == frame.ingest_ordinal
                for event in delivered
            )
            feed._gap("authored_cancelled_compact_input")
            gap = delivered[-1].payload
            assert isinstance(gap, Gap) and gap.capture_lost
            assert (
                gap.first_missing_ordinal
                == gap.last_missing_ordinal
                == frame.ingest_ordinal
            )
            assert feed.book.quality.integrity == "invalid"
            assert feed._pending_ordinal is None
            feed._start_epoch(False)
            await feed._process(_frame(feed, _ack(), _SECOND))
            await feed._process(
                _frame(
                    feed,
                    _wire(_snapshot(stamp=1, depth=1, bid=50000, ask=50100)),
                    2 * _SECOND,
                )
            )
            await feed._process(_frame(feed, _wire(_diff(stamp=2)), 3 * _SECOND))
            assert tuple(level.price for level in feed.book.bids) == (Decimal("50000"),)
            assert tuple(level.price for level in feed.book.asks) == (Decimal("50100"),)
            assert feed.book.quality.integrity == "valid"
            assert not feed.book.quality.capture_complete
        finally:
            release.set()
            if pending is not None:
                await asyncio.gather(pending, return_exceptions=True)

    asyncio.run(scenario())
