"""Production compact selection/recovery over admitted, authored loopback inputs."""

import asyncio
import base64
from contextlib import asynccontextmanager
from dataclasses import replace
from decimal import Decimal
import ipaddress
import json
import socket
import threading
import zlib

import pytest
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from src.workstation.adapters.hyperliquid import HyperliquidAdapter, WS_URL
from src.workstation.adapters.hyperliquid_l2 import CompactBookAdapter
from src.workstation.display_profile import DisplayProfile, _DisplaySupervisor
from src.workstation.events import BookUpdate, Control, Gap, SubscriptionKey
from src.workstation.ingestion import FeedCallbacks, FeedSupervisor
from src.workstation.quality import ClockReading, evaluate
from tools.display_fixture import AuthoredMarkets
from tools.measure_hyperliquid_l2 import _ObservedSupervisor


PRIMARY = "hyperliquid:info:perpetual:BTC"
STAMP = 1_700_000_000_000


def _encoded(value):
    return json.dumps(value, separators=(",", ":")).encode("ascii")


def _snapshot(*, coin="BTC", stamp=STAMP, bid=60000):
    return {
        "coin": coin,
        "time": stamp,
        "levels": [
            [{"px": str(bid - i), "sz": "0.123", "n": i + 1} for i in range(20)],
            [{"px": str(bid + 100 + i), "sz": "0.234", "n": i + 2} for i in range(20)],
        ],
    }


def _compact(data):
    return _encoded({"channel": "l2", "data": data})


def _diff(*, stamp=STAMP + 1):
    return {"u": {"c": "BTC", "t": stamp, "r": [[], []], "l": [[], []]}}


@pytest.fixture(autouse=True)
def loopback_only(monkeypatch):
    attempts = []
    original_connect = socket.socket.connect
    original_connect_ex = socket.socket.connect_ex
    original_resolve = socket.getaddrinfo

    def check(host):
        try:
            allowed = ipaddress.ip_address(host).is_loopback
        except ValueError:
            allowed = False
        if not allowed:
            attempts.append(host)
            raise AssertionError("compact display attempted non-loopback I/O")

    def guarded_connect(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6):
            check(address[0])
        return original_connect(sock, address)

    def guarded_connect_ex(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6):
            check(address[0])
        return original_connect_ex(sock, address)

    def guarded_resolve(host, *args, **kwargs):
        if host is not None:
            check(host)
        return original_resolve(host, *args, **kwargs)

    monkeypatch.setattr(socket.socket, "connect", guarded_connect)
    monkeypatch.setattr(socket.socket, "connect_ex", guarded_connect_ex)
    monkeypatch.setattr(socket, "getaddrinfo", guarded_resolve)
    yield
    assert attempts == []


class _Wire:
    def __init__(self):
        self.requests = asyncio.Queue()
        self.subscriptions = []
        self.events = []
        self.raw = []
        self.publications = asyncio.Queue()
        self.port = None

    async def handle(self, ws):
        payload = await ws.recv()
        self.subscriptions.append(
            payload.encode("utf-8") if isinstance(payload, str) else payload
        )
        request = json.loads(payload)
        await self.requests.put((ws, request))
        await ws.wait_closed()

    def connect(self, endpoint, **kwargs):
        assert endpoint == WS_URL
        return connect(
            f"ws://127.0.0.1:{self.port}/", proxy=None, compression=None, **kwargs
        )

    def processed(self, events, books):
        self.events.extend(events)
        self.publications.put_nowait((events, books))

    async def request(self, kind="l2", coin="BTC"):
        ws, request = await asyncio.wait_for(self.requests.get(), timeout=3)
        assert request == {
            "method": "subscribe",
            "subscription": {"type": kind, "c" if kind == "l2" else "coin": coin},
        }
        return ws, request

    async def observed(self, predicate):
        async with asyncio.timeout(3):
            while True:
                events, books = await self.publications.get()
                for event in events:
                    if predicate(event):
                        return event, books

    async def book(self, epoch, key=None):
        event, books = await self.observed(
            lambda event: (
                isinstance(event.payload, BookUpdate)
                and event.connection_epoch == epoch
                and (key is None or event.key == key)
            )
        )
        book = next(book for book in books if book.key == event.key)
        assert book.quality.integrity == "valid"
        return book

    async def ack(self, ws, request):
        await ws.send(_encoded({"channel": "subscriptionResponse", "data": request}))
        await self.observed(
            lambda event: (
                isinstance(event.payload, Control) and event.payload.kind == "ack"
            )
        )

    async def seed(self, ws, request, epoch, *, bid=60000, stamp=STAMP):
        await self.ack(ws, request)
        compact = request["subscription"]["type"] == "l2"
        coin = request["subscription"].get("c", request["subscription"].get("coin"))
        payload = _snapshot(coin=coin, bid=bid, stamp=stamp)
        await ws.send(
            _compact({"s": payload})
            if compact
            else _encoded({"channel": "l2Book", "data": payload})
        )
        return await self.book(epoch)


@asynccontextmanager
async def _profile(monkeypatch, tmp_path, *, synthetic=False, config=None):
    authored = AuthoredMarkets()
    wire = _Wire()
    profile = DisplayProfile(
        ("hyperliquid", "kraken"),
        PRIMARY,
        fixture=authored if synthetic else None,
    )
    if not synthetic:
        # Replace only external metadata/transport boundaries, never selection.
        async def discover(venue):
            authored.populate(profile.registry.catalog)
            return profile.registry.catalog.statuses[venue]

        monkeypatch.setattr(profile.registry.catalog, "discover_venue", discover)
        profile.registry._lock_path = tmp_path / "collector.lock"
        monkeypatch.setattr(profile.transport, "_connector", wire.connect)
        monkeypatch.setattr(profile.transport, "_paced", False)
    profile.registry.config = replace(
        profile.registry.config,
        **{
            "backoff_base": 0.01,
            "backoff_max": 0.02,
            "ack_timeout": 1,
            "snapshot_timeout": 1,
            "heartbeat_interval": 60,
            **(config or {}),
        },
    )
    profile.registry.subscribe_processed(wire.processed)
    profile.registry.subscribe_raw(wire.raw.append)
    async with serve(wire.handle, "127.0.0.1", 0, compression=None) as server:
        wire.port = server.sockets[0].getsockname()[1]
        try:
            await profile.start()
            yield profile, wire
        finally:
            await profile.close()
    assert not profile.registry.snapshot()
    assert profile.transport.status()["connections"] == 0
    assert profile.transport.status()["opening"] == 0
    assert profile._display_book_executor is None


async def _acquire(profile, identity=PRIMARY, *, client="display", **options):
    instrument = profile.resolve((identity,))[0]
    key = SubscriptionKey.for_instrument(instrument, **options)
    lease = await profile.registry.acquire(client, key)
    return lease, profile.registry._entries[lease.key].supervisor


def _eligible(feed, book, purpose="comparison"):
    return evaluate(
        book,
        feed.instrument,
        purpose,
        ClockReading(feed.boundary.clock_id, book.asof.receive_mono_ns),
    )


def test_actual_disconnect_then_two_bad_prefixes_cut_over_once(monkeypatch, tmp_path):
    async def scenario():
        async with _profile(monkeypatch, tmp_path) as (profile, wire):
            lease, feed = await _acquire(profile)
            joined_gaps = []

            def joined(events, books):
                if (
                    isinstance(events[0].payload, Gap)
                    and not feed._producer_tasks
                    and isinstance(feed.adapter, CompactBookAdapter)
                ):
                    joined_gaps.append(
                        (
                            feed.epoch,
                            feed.adapter._depth,
                            feed.adapter._acked,
                            feed._valid,
                            feed._pending_ordinal,
                        )
                    )

            profile.registry.subscribe_processed(joined)
            ws, request = await wire.request()
            first = await wire.seed(ws, request, 1)
            private_adapter = feed.adapter
            assert isinstance(private_adapter, CompactBookAdapter)
            assert private_adapter is not profile.registry.catalog.adapter(
                "hyperliquid"
            )
            assert first.quality.source_mode == "ws_delta"
            assert first.quality.coverage.source_aggregation == (
                ("feed", "l2"),
                ("order_counts", "unavailable"),
            )
            assert not first.quality.capabilities.exact_event_flow
            assert all(event.sequence is None for event in wire.events)
            assert _eligible(feed, first).eligible
            assert not _eligible(feed, first, "event_ofi").eligible
            # A real transport failure after s is not a compact protocol fault.
            await ws.close(code=1011, reason="authored fail-after-s")
            ws, request = await wire.request()
            assert feed.epoch == 2 and feed.book is None
            assert feed._compact_faults == 0 and feed.adapter is private_adapter
            await wire.ack(ws, request)
            assert feed.book is None
            # Re-establish a valid prefix before EACH malformed compact frame.
            for epoch in (2, 3):
                await ws.send(_compact({"s": _snapshot(stamp=epoch, bid=50000)}))
                prefix = await wire.book(epoch)
                await ws.send(_compact({"u": {"c": "BTC"}}))
                gap, books = await wire.observed(
                    lambda event: (
                        isinstance(event.payload, Gap)
                        and event.payload.reason_code == "decode:compact_schema"
                        and event.connection_epoch == epoch
                    )
                )
                invalid = next(book for book in books if book.key == lease.key)
                assert invalid.quality.integrity == "invalid"
                assert invalid.asof == prefix.asof and invalid.bids == prefix.bids
                assert not _eligible(feed, invalid).eligible
                ws, request = await wire.request("l2" if epoch == 2 else "l2Book")
                assert feed.epoch == epoch + 1 and feed.book is None
                if epoch == 2:
                    assert feed._compact_faults == 1
                    await wire.ack(ws, request)
            assert feed._compact_faults == 2
            # Each real session's final gap retires the processor before the
            # following epoch: the previous seed cannot authorize another diff.
            assert joined_gaps == [
                (epoch, None, False, False, None) for epoch in (1, 2, 3)
            ]
            assert private_adapter._depth is None
            assert private_adapter._acked is False
            assert not isinstance(feed.adapter, CompactBookAdapter)
            assert feed.source_mode == "ws_snapshot"
            source, books = await wire.observed(
                lambda event: (
                    isinstance(event.payload, Control)
                    and event.payload.reason_code == "compact_protocol_fallback"
                )
            )
            assert source.connection_epoch == 4 and source.source_mode == "ws_snapshot"
            assert books == ()
            await wire.ack(ws, request)
            assert feed.book is None and not feed._valid
            # Ordinary ACK cannot expose old compact depth; a new native seed is required.
            await ws.send(
                _encoded({"channel": "l2Book", "data": _snapshot(stamp=1, bid=40000)})
            )
            fallback = await wire.book(4)
            assert fallback.segment_id != prefix.segment_id
            assert fallback.bids[0].price == Decimal("40000")
            assert fallback.quality.source_mode == "ws_snapshot"
            assert fallback.quality.coverage.source_aggregation == (("fast", "false"),)
            assert feed.adapter.snapshot_request(feed.instrument, feed.key) is None
            assert _eligible(feed, fallback).eligible
            assert not fallback.quality.capabilities.exact_event_flow
            for book in (first, fallback):
                boundary = book.asof.receive_mono_ns + 5_000_000_000
                assert evaluate(
                    book,
                    feed.instrument,
                    "comparison",
                    ClockReading(feed.boundary.clock_id, boundary),
                ).eligible
                assert (
                    "stale"
                    in evaluate(
                        book,
                        feed.instrument,
                        "comparison",
                        ClockReading(feed.boundary.clock_id, boundary + 1),
                    ).reasons
                )
            # Another actual reconnect remains ordinary for this ownership.
            await ws.close(code=1011)
            ws, request = await wire.request("l2Book")
            assert feed.epoch == 5 and feed.book is None
            await wire.seed(ws, request, 5, bid=30000, stamp=1)
            (status,) = profile.registry.snapshot()
            assert status.key == lease.key and status.stream_id == lease.stream_id
            assert status.reference_count == 1
            assert status.last_book_observation_mono_ns is not None
            budget = profile.transport.status()
            assert budget["attempts"] == budget["subscriptions"] == 5
            assert budget["connections"] == 1 and budget["http_requests"] == 0
            assert budget["payload_bytes"] == (
                sum(len(frame.payload) for frame in wire.raw)
                + sum(map(len, wire.subscriptions))
            )
            assert all(frame.transport == "ws" for frame in wire.raw)
            await profile.registry.release(lease.lease_id)
            await asyncio.wait_for(ws.wait_closed(), timeout=3)
            assert feed._session_task is None and not feed._producer_tasks
            assert feed.book.quality.integrity == "invalid"
            assert profile.transport.status()["attempts"] == 5
            assert wire.requests.empty()
            fresh, fresh_feed = await _acquire(profile)
            fresh_ws, fresh_request = await wire.request()
            assert fresh.stream_id != lease.stream_id
            assert isinstance(fresh_feed.adapter, CompactBookAdapter)
            await wire.seed(fresh_ws, fresh_request, 1)

    asyncio.run(scenario())


@pytest.mark.parametrize("fault", ["ack", "shape", "ordering", "tie", "missing-seed"])
def test_compact_protocol_faults_are_rejected_not_published(
    monkeypatch, tmp_path, fault
):
    async def scenario():
        async with _profile(monkeypatch, tmp_path) as (profile, wire):
            _, feed = await _acquire(profile)
            for epoch in (1, 2):
                ws, request = await wire.request()
                if fault == "ack":
                    bad = {
                        "method": "subscribe",
                        "subscription": {"type": "l2", "c": "ETH"},
                    }
                    payload = _encoded({"channel": "subscriptionResponse", "data": bad})
                else:
                    await wire.ack(ws, request)
                    if fault == "tie":
                        await ws.send(_compact({"s": _snapshot()}))
                        await wire.book(epoch)
                        # A non-increasing time is rejected even in the first
                        # compressed diff, never guessed into published depth.
                        compressor = zlib.compressobj(wbits=-zlib.MAX_WBITS)
                        packed = compressor.compress(_encoded(_diff(stamp=STAMP)["u"]))
                        packed += compressor.flush()
                        payload = _compact(
                            {"c": base64.b64encode(packed).decode("ascii")}
                        )
                    elif fault == "missing-seed":
                        payload = _compact(_diff())
                    else:
                        snapshot = _snapshot()
                        if fault == "ordering":
                            snapshot["levels"][0][1] = snapshot["levels"][0][0]
                        else:
                            snapshot["levels"] = [snapshot["levels"][0]]
                        payload = _compact({"s": snapshot})
                before = sum(
                    isinstance(event.payload, BookUpdate) for event in wire.events
                )
                await ws.send(payload)
                gap, _ = await wire.observed(
                    lambda event: (
                        isinstance(event.payload, Gap)
                        and event.payload.reason_code.startswith("decode:compact_")
                        and event.connection_epoch == epoch
                    )
                )
                if fault == "tie":
                    assert gap.payload.reason_code == "decode:compact_ambiguous_time"
                assert (
                    sum(isinstance(event.payload, BookUpdate) for event in wire.events)
                    == before
                )
            ws, request = await wire.request("l2Book")
            assert feed.epoch == 3 and feed.book is None
            await wire.seed(ws, request, 3, stamp=1)
            assert profile.transport.status()["http_requests"] == 0

    asyncio.run(scenario())


@pytest.mark.parametrize("timeout", ["ack_timeout", "snapshot_timeout"])
def test_initial_timeouts_have_bounded_ws_only_recovery(monkeypatch, tmp_path, timeout):
    async def scenario():
        async with _profile(monkeypatch, tmp_path, config={timeout: 0.05}) as (
            profile,
            wire,
        ):
            _, feed = await _acquire(profile)
            for _ in range(2):
                ws, request = await wire.request()
                if timeout == "snapshot_timeout":
                    await wire.ack(ws, request)
            ws, request = await wire.request("l2Book")
            assert feed.epoch == 3 and feed.book is None
            await wire.seed(ws, request, 3)
            assert profile.transport.status()["attempts"] == 3
            assert profile.transport.status()["http_requests"] == 0

    asyncio.run(scenario())


@pytest.mark.parametrize("reason", ["disconnect", "quiet"])
def test_transient_disconnect_and_quiet_do_not_switch(monkeypatch, tmp_path, reason):
    async def scenario():
        config = {"valid_data_timeout": 0.05} if reason == "quiet" else None
        async with _profile(monkeypatch, tmp_path, config=config) as (profile, wire):
            _, feed = await _acquire(profile)
            adapter = feed.adapter
            for epoch in (1, 2, 3):
                ws, request = await wire.request()
                await wire.seed(ws, request, epoch, stamp=epoch)
                if epoch < 3 and reason == "disconnect":
                    await ws.close(code=1011)
            assert feed.adapter is adapter and feed._compact_faults == 0
            assert not any(
                isinstance(event.payload, Control)
                and event.payload.reason_code == "compact_protocol_fallback"
                for event in wire.events
            )

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "denial", ["venue", "rate", "invalid-json", "expired", "exhausted"]
)
def test_denials_after_a_protocol_fault_do_not_fallback_or_retry(
    monkeypatch, tmp_path, denial
):
    async def scenario():
        async with _profile(monkeypatch, tmp_path) as (profile, wire):
            _, feed = await _acquire(profile)
            ws, request = await wire.request()
            await wire.seed(ws, request, 1)
            await ws.send(_compact({"s": {}}))
            ws, request = await wire.request()
            adapter = feed.adapter
            if denial == "venue":
                await ws.send(
                    _encoded({"channel": "error", "data": "authored refusal"})
                )
            elif denial == "rate":
                await ws.close(code=1013, reason="authored rate refusal")
            elif denial == "invalid-json":
                await ws.send(b"{")
            else:
                profile.transport._terminate(denial)
            await asyncio.wait_for(ws.wait_closed(), timeout=3)
            await wire.observed(
                lambda event: (
                    isinstance(event.payload, Gap) and event.connection_epoch == 2
                )
            )
            assert feed.adapter is adapter and feed._compact_faults == 1
            assert profile.denial_reason("hyperliquid") is not None
            assert profile.transport.status()["attempts"] == 2
            assert profile.transport.status()["http_requests"] == 0
            assert wire.requests.empty()

    asyncio.run(scenario())


def test_connection_capacity_never_counts_as_a_compact_protocol_fault(
    monkeypatch, tmp_path
):
    async def scenario():
        async with _profile(monkeypatch, tmp_path) as (profile, wire):
            lease, feed = await _acquire(profile)
            ws, request = await wire.request()
            await wire.seed(ws, request, 1)
            waiting = asyncio.Event()
            resume = asyncio.Event()
            cooldown = feed._cooldown

            async def pause(delay):
                waiting.set()
                await resume.wait()
                await cooldown(delay)

            monkeypatch.setattr(feed, "_cooldown", pause)
            try:
                await ws.send(_compact({"s": {}}))
                await asyncio.wait_for(waiting.wait(), timeout=3)
                assert feed._compact_faults == 1
                monkeypatch.setattr(profile.transport, "_max_connections", 1)
                other_lease, other = await _acquire(
                    profile, "hyperliquid:info:perpetual:ETH"
                )
                other_ws, other_request = await wire.request(coin="ETH")
                await wire.seed(other_ws, other_request, 1, bid=3000)
                resume.set()
                await wire.observed(
                    lambda event: (
                        isinstance(event.payload, Gap)
                        and event.key == lease.key
                        and event.payload.reason_code == "exhausted"
                    )
                )
                assert feed._compact_faults == 1
                assert isinstance(feed.adapter, CompactBookAdapter)
                assert other.book.quality.integrity == "valid"
                assert profile.transport.status()["state"] == "open"
                assert profile.transport.status()["attempts"] == 2
                await profile.registry.release(other_lease.lease_id)
                ws, request = await wire.request()
                await wire.seed(ws, request, feed.epoch)
                assert feed._compact_faults == 1
                assert profile.transport.status()["http_requests"] == 0
            finally:
                resume.set()

    asyncio.run(scenario())


def test_selection_is_exact_and_metadata_bound(monkeypatch, tmp_path):
    async def scenario():
        async with _profile(monkeypatch, tmp_path) as (profile, wire):
            instrument = profile.resolve((PRIMARY,))[0]
            adapter = profile.registry.catalog.adapter("hyperliquid")
            key = SubscriptionKey.for_instrument(instrument, depth=20)
            selected = profile._supervisor(adapter, instrument, key)
            assert isinstance(selected.adapter, CompactBookAdapter)
            for options in (
                {"channel": "trades"},
                {"channel": "reference"},
                {"channel": "context"},
                {"depth": 20, "aggregation": (("fast", "false"),)},
                {"depth": 20, "aggregation": (("nSigFigs", "5"),)},
                {"depth": 5, "aggregation": (("fast", "true"),)},
            ):
                ordinary = profile._supervisor(
                    adapter,
                    instrument,
                    SubscriptionKey.for_instrument(instrument, **options),
                )
                assert (
                    type(ordinary) is _DisplaySupervisor and ordinary.adapter is adapter
                )
            for identity in (
                "hyperliquid:info:spot:@107",
                "kraken:spot-v2:spot:BTC/USD",
            ):
                other = profile.resolve((identity,))[0]
                native = profile.registry.catalog.adapter(other.venue)
                ordinary = profile._supervisor(
                    native,
                    other,
                    SubscriptionKey.for_instrument(
                        other, depth=20 if other.venue == "hyperliquid" else 25
                    ),
                )
                assert (
                    type(ordinary) is _DisplaySupervisor and ordinary.adapter is native
                )
            for invalid in (
                replace(key, api_family="other"),
                replace(key, instrument_id="hyperliquid:info:perpetual:ETH"),
                replace(key, aggregation=(("feed", "l2"),)),
                replace(key, depth=19),
            ):
                with pytest.raises(ValueError):
                    profile._supervisor(adapter, instrument, invalid)
            for metadata in (
                replace(instrument, metadata_version="forged"),
                replace(instrument, status="unavailable"),
                replace(instrument, dex_namespace="xyz"),
            ):
                with pytest.raises(ValueError, match="metadata mismatch"):
                    profile._supervisor(adapter, metadata, key)
            with pytest.raises(ValueError, match="adapter mismatch"):
                profile._supervisor(CompactBookAdapter(), instrument, key)
            assert profile.transport.status()["attempts"] == 0
            assert wire.requests.empty()
        async with _profile(monkeypatch, tmp_path, synthetic=True) as (profile, _):
            instrument = profile.resolve((PRIMARY,))[0]
            adapter = profile.registry.catalog.adapter("hyperliquid")
            feed = profile._supervisor(
                adapter,
                instrument,
                SubscriptionKey.for_instrument(instrument, depth=20),
            )
            assert type(feed) is _DisplaySupervisor and feed.adapter is adapter

    asyncio.run(scenario())


def test_shared_key_reuses_owner_other_keys_have_private_compact_state(
    monkeypatch, tmp_path
):
    async def scenario():
        async with _profile(monkeypatch, tmp_path) as (profile, wire):
            first, feed = await _acquire(profile)
            same, shared = await _acquire(profile, client="another-display")
            assert shared is feed and same.stream_id == first.stream_id
            ws, request = await wire.request()
            await wire.seed(ws, request, 1)
            second, other = await _acquire(profile, "hyperliquid:info:perpetual:ETH")
            other_ws, other_request = await wire.request(coin="ETH")
            await wire.seed(other_ws, other_request, 1, bid=3000)
            assert other.adapter is not feed.adapter
            assert isinstance(other.adapter, CompactBookAdapter)
            assert other._display_book_executor is feed._display_book_executor
            assert profile.transport.status()["connections"] == 2
            assert {
                status.key: status.reference_count
                for status in profile.registry.snapshot()
            } == {
                first.key: 2,
                second.key: 1,
            }
            spot_lease, spot = await _acquire(profile, "hyperliquid:info:spot:@107")
            spot_ws, _ = await wire.request("l2Book", "@107")
            assert type(spot) is _DisplaySupervisor
            assert spot.adapter is profile.registry.catalog.adapter("hyperliquid")
            assert profile.transport.status()["connections"] == 3
            await profile.registry.release(spot_lease.lease_id)
            await asyncio.wait_for(spot_ws.wait_closed(), timeout=3)
            await profile.registry.release(first.lease_id)
            assert profile.transport.status()["connections"] == 2
            await profile.registry.release(same.lease_id)
            assert profile.transport.status()["connections"] == 1
            assert other.book.quality.integrity == "valid"
            # Released owners never lend their reconstruction baseline to a new lease.
            fresh, fresh_feed = await _acquire(profile)
            fresh_ws, fresh_request = await wire.request()
            assert (
                fresh.stream_id != first.stream_id
                and fresh_feed.adapter is not feed.adapter
            )
            await wire.seed(fresh_ws, fresh_request, 1)

    asyncio.run(scenario())


def test_stop_joins_inflight_display_worker_before_releasing_lease(
    monkeypatch, tmp_path
):
    async def scenario():
        async with _profile(monkeypatch, tmp_path) as (profile, wire):
            lease, feed = await _acquire(profile)
            ws, request = await wire.request()
            await wire.seed(ws, request, 1)
            loop = asyncio.get_running_loop()
            entered = asyncio.Event()
            release = threading.Event()
            finished = threading.Event()
            threads = []
            decode = feed._decode_reduce

            def hold(frame):
                threads.append(threading.current_thread().name)
                loop.call_soon_threadsafe(entered.set)
                release.wait()
                try:
                    return decode(frame)
                finally:
                    finished.set()

            monkeypatch.setattr(feed, "_decode_reduce", hold)
            retiring = None
            try:
                await ws.send(_compact(_diff()))
                await asyncio.wait_for(entered.wait(), timeout=3)
                retiring = asyncio.create_task(profile.registry.release(lease.lease_id))
                await asyncio.sleep(0)
                retiring.cancel()
                await asyncio.sleep(0)
                assert not retiring.done() and not finished.is_set()
                assert feed.epoch == 1 and profile.registry._entries
                release.set()
                await asyncio.gather(retiring, return_exceptions=True)
                assert finished.is_set()
                assert all(
                    name.startswith("display-hyperliquid-book") for name in threads
                )
                assert not profile.registry._entries and not feed._producer_tasks
                assert feed._session_task is None
                assert feed.book.quality.integrity == "invalid"
                assert feed.adapter._depth is None
                assert profile.transport.status()["connections"] == 0
                assert profile.transport.status()["attempts"] == 1
            finally:
                release.set()
                if retiring is not None:
                    await asyncio.gather(retiring, return_exceptions=True)

    asyncio.run(scenario())


@pytest.mark.parametrize("supervisor_type", [FeedSupervisor, _ObservedSupervisor])
@pytest.mark.parametrize("adapter_type", [HyperliquidAdapter, CompactBookAdapter])
def test_nonproduction_owner_never_activates_cutover(
    monkeypatch,
    tmp_path,
    supervisor_type,
    adapter_type,
):
    async def scenario():
        async with _profile(monkeypatch, tmp_path) as (profile, wire):
            instrument = profile.resolve((PRIMARY,))[0]
            adapter = adapter_type()
            compact = adapter_type is CompactBookAdapter
            kwargs = (
                {"authority": profile.transport}
                if supervisor_type is _ObservedSupervisor
                else {}
            )
            feed = supervisor_type(
                adapter,
                instrument,
                SubscriptionKey.for_instrument(instrument, depth=20),
                config=profile.registry.config,
                ws_connect=profile.transport.connect,
                callbacks=FeedCallbacks(
                    processed=lambda events, book: wire.processed(
                        events, () if book is None else (book,)
                    )
                ),
                **kwargs,
            )
            owner = asyncio.create_task(feed.run())
            try:
                for epoch in (1, 2, 3):
                    ws, request = await wire.request("l2" if compact else "l2Book")
                    await wire.seed(ws, request, epoch, stamp=epoch)
                    if epoch < 3:
                        await ws.send(
                            _compact({"u": {}})
                            if compact
                            else _encoded({"channel": "l2Book", "data": {}})
                        )
                assert feed.adapter is adapter
                assert profile.transport.status()["attempts"] == 3
            finally:
                feed.request_stop()
                await asyncio.wait_for(owner, timeout=3)

    asyncio.run(scenario())
