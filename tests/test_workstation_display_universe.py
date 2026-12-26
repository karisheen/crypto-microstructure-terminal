"""Exact authored native listings and bounded quote ownership; no provider inputs."""

import asyncio
import base64
from dataclasses import replace
from decimal import Decimal
import json
import zlib

import pytest

from src.workstation.adapters.hyperliquid import HyperliquidAdapter, validate_price
from src.workstation.events import (
    AssetContext,
    BookUpdate,
    ReferencePrice,
    SubscriptionKey,
    Trade,
    synthetic_frame,
)
from src.workstation.instruments import AssetId, canonical_asset_id
from src.workstation.quote_monitor import QuoteMonitor
from src.workstation.quote_protocol import QuoteProtocol
from tests.test_workstation_display_isolation import (
    isolated_network,  # noqa: F401 -- reuse the autouse loopback-only guard
)
from tests.test_workstation_display_live import (
    PRIMARY,
    STARTERS,
    action,
    create,
    current_quotes,
    display,
    frame_for,
    market_scope,
    observed,
    post,
    quote_epochs,
    quotes,
    ready,
    scopes,
)
from tools import display_prices
from tools.display_fixture import AuthoredMarkets
from tools.display_wire import _Market


PERPETUAL = "hyperliquid:info:perpetual:HYPE"
SPOT = "hyperliquid:info:spot:@107"
HYPE = (PERPETUAL, SPOT)
AUTHORED_NS = 1_700_000_000_000_000_000


class _Messages:
    def __init__(self):
        self.values = []

    async def send(self, payload):
        self.values.append(payload)


def test_hype_metadata_keeps_native_token_and_perpetual_economics_distinct():
    fixture = AuthoredMarkets()
    perpetual, spot = (fixture.instruments[identity] for identity in HYPE)
    assert {
        str(item.instrument_id)
        for item in fixture.instruments.values()
        if item.base.ticker == "HYPE"
    } == set(HYPE)
    assert perpetual.native_symbol == "HYPE"
    assert perpetual.market_type == "perpetual"
    assert perpetual.dex_namespace == "default"
    assert perpetual.quote.asset_id == "USDC"
    assert perpetual.settlement_conversion == "none"
    assert perpetual.settlement == spot.quote
    assert perpetual.base.asset_id != spot.base.asset_id
    assert spot.native_symbol == "@107"
    assert spot.market_type == "spot"
    assert spot.native_asset_id == "10107"
    assert spot.base.native_token_id == "150"
    assert spot.quote.native_token_id == "0"
    assert spot.base.asset_id == "hyperliquid:hypercore:token:authored-hype-token"
    assert spot.quote.asset_id == "hyperliquid:hypercore:token:authored-usdc-collateral"
    assert spot.base.asset_id != "HYPE" and spot.quote.asset_id != "USDC"
    assert not fixture.instruments["kraken:spot-v2:spot:ADA/USD"].streamable
    for instrument in (perpetual, spot):
        assert instrument.streamable and instrument.data_access == "available"
        assert instrument.tick_size is None
        assert instrument.lot_size == Decimal("0.01")
        assert instrument.constraints.price_rule == "hyperliquid_significant_digits"
        validate_price(instrument, Decimal("28.125"))
        with pytest.raises(ValueError):
            validate_price(instrument, Decimal("28.12345"))


@pytest.mark.asyncio
@pytest.mark.parametrize("identity", HYPE)
async def test_hype_native_quote_context_depth_tape_reference_and_candles(identity):
    fixture = AuthoredMarkets()
    instrument = fixture.instruments[identity]
    other = fixture.instruments[SPOT if identity == PERPETUAL else PERPETUAL]
    instruments = {item.native_symbol: item for item in (instrument, other)}
    messages = _Messages()
    market = _Market(messages, "hyperliquid", instruments)
    protocol = QuoteProtocol((instrument,))
    for request in protocol.requests:
        await market.request(request.body)
    for payload in messages.values:
        assert protocol.decode(payload) == ()
    messages.values.clear()
    await market.publish(AUTHORED_NS)
    updates = [
        update for payload in messages.values for update in protocol.decode(payload)
    ]
    touch = next(update for update in updates if update.lane == "touch")
    context = next(update for update in updates if update.lane == "context")
    expected = "activeSpotAssetCtx" if identity == SPOT else "activeAssetCtx"
    assert touch.instrument_id == context.instrument_id == identity
    assert touch.channel == "bbo" and touch.exchange_ns == AUTHORED_NS
    assert Decimal(touch.values["bid"]) < Decimal(touch.values["ask"])
    assert "last" not in touch.values
    assert context.channel == expected and context.exchange_ns is None
    assert Decimal(context.values["mark"]) > 0
    frames = (json.loads(payload) for payload in messages.values)
    raw_context = next(frame for frame in frames if frame["channel"] == expected)
    assert set(raw_context["data"]) == {"coin", "ctx"}
    ctx = raw_context["data"]["ctx"]
    assert isinstance(ctx["dayNtlVlm"], str)
    assert ctx["dayNtlVlm"] == "1234567.890000"
    assert Decimal(ctx["dayNtlVlm"]) >= 0
    derivative_fields = {"oraclePx", "funding", "openInterest"}
    if identity == SPOT:
        assert not derivative_fields & ctx.keys()
        assert not {"oracle", "funding", "open_interest"} & context.values.keys()
    else:
        assert derivative_fields <= ctx.keys()
    # The response discriminator is not an alternate native subscription type.
    with pytest.raises(ValueError):
        await market.request(
            json.dumps(
                {
                    "method": "subscribe",
                    "subscription": {
                        "type": "activeSpotAssetCtx",
                        "coin": instrument.native_symbol,
                    },
                }
            )
        )

    adapter = HyperliquidAdapter()
    for channel, payload_type in (
        ("book", BookUpdate),
        ("trades", Trade),
        ("reference", ReferencePrice),
        ("context", AssetContext),
    ):
        # Each native channel owns its own socket; quote traffic must never
        # manufacture analytical book/trade or reference/context subscriptions.
        messages = _Messages()
        market = _Market(messages, "hyperliquid", instruments)
        key = SubscriptionKey.for_instrument(instrument, channel=channel)
        for request in adapter.subscription_requests(instrument, key):
            await market.request(request.body)
        for payload in messages.values:
            decoded = adapter.decode(synthetic_frame(payload.encode()), instrument, key)
            assert decoded.error is None and not decoded.events
        messages.values.clear()
        await market.publish(AUTHORED_NS)
        for payload in messages.values:
            raw = synthetic_frame(payload.encode())
            decoded = adapter.decode(raw, instrument, key)
            assert decoded.error is None and decoded.events
            assert all(
                isinstance(event.payload, payload_type) for event in decoded.events
            )
            for event in decoded.events:
                if channel == "book":
                    assert event.exchange_event_wall_ns == AUTHORED_NS
                    for level in event.payload.changes:
                        validate_price(instrument, level.price)
                        instrument.validate_quantity(level.quantity)
                elif channel == "trades":
                    assert event.exchange_event_wall_ns == AUTHORED_NS
                    validate_price(instrument, event.payload.price)
                    instrument.validate_quantity(event.payload.quantity)
                else:
                    assert event.exchange_event_wall_ns is None
                if channel == "reference":
                    assert event.payload.currency == instrument.quote.asset_id
                    assert event.payload.price > 0
            if channel != "reference":
                wrong_key = SubscriptionKey.for_instrument(other, channel=channel)
                assert adapter.decode(raw, other, wrong_key).error is not None

    candles = await fixture.candles(instrument, "1m", 8)
    assert candles["status"] == "ready"
    assert candles["instrument_id"] == identity
    assert candles["source"] == "venue_ohlcv"
    assert "synthetic_authored_display_only" in candles["reasons"]
    assert candles["candles"]
    for candle in candles["candles"]:
        values = {
            name: Decimal(candle[name]) for name in ("open", "high", "low", "close")
        }
        assert values["low"] <= min(values["open"], values["close"])
        assert values["high"] >= max(values["open"], values["close"])
        for price in values.values():
            validate_price(instrument, price)
        assert Decimal(candle["volume"]) >= 0


@pytest.mark.asyncio
async def test_authored_compact_depth_matches_independently_observed_snapshots():
    fixture = AuthoredMarkets()
    instrument = fixture.instruments[PERPETUAL]
    instruments = {instrument.native_symbol: instrument}
    request = {
        "method": "subscribe",
        "subscription": {"type": "l2", "c": instrument.native_symbol},
    }
    messages = _Messages()
    market = _Market(messages, "hyperliquid", instruments)
    # An idle authored connection never chooses or starts this feed itself.
    await market.publish(AUTHORED_NS)
    assert messages.values == []
    await market.request(json.dumps(request))
    assert [json.loads(payload) for payload in messages.values] == [
        {"channel": "subscriptionResponse", "data": request}
    ]
    messages.values.clear()

    # Observe the existing full-snapshot lane independently of compact decoding.
    adapter = HyperliquidAdapter()
    key = SubscriptionKey.for_instrument(instrument, channel="book")
    for subscription in adapter.subscription_requests(instrument, key):
        assert json.loads(subscription.body)["subscription"] == {
            "type": "l2Book",
            "coin": instrument.native_symbol,
        }
        await market.request(subscription.body)
    messages.values.clear()
    previous = ([], [])
    stamps = []
    removed = replaced = inserted = False
    first_snapshot = None
    for index in range(17):
        ns = AUTHORED_NS + index * 7_000_000_000
        await market.publish(ns)
        frames = [json.loads(payload) for payload in messages.values]
        messages.values.clear()
        full = next(frame["data"] for frame in frames if frame["channel"] == "l2Book")
        compact = next(frame["data"] for frame in frames if frame["channel"] == "l2")
        expected = tuple(
            [(Decimal(row["px"]), Decimal(row["sz"])) for row in side]
            for side in full["levels"]
        )
        assert all(len(side) == 20 for side in expected)
        if index == 0:
            assert set(compact) == {"s"}
            assert compact["s"] == full
            first_snapshot = compact
            current = expected
            stamp = compact["s"]["time"]
        else:
            variant = "u" if index % 2 else "c"
            assert set(compact) == {variant}
            if variant == "c":
                compressed = base64.b64decode(compact["c"], validate=True)
                inflater = zlib.decompressobj(wbits=-15)
                inflated = inflater.decompress(compressed) + inflater.flush()
                assert inflater.eof and not inflater.unused_data
                diff = json.loads(inflated)
            else:
                diff = compact["u"]
            assert set(diff) == {"c", "t", "r", "l"}
            assert diff["c"] == instrument.native_symbol
            assert len(diff["r"]) == len(diff["l"]) == 2
            current = []
            for side, before in enumerate(previous):
                removals = diff["r"][side]
                assert len(set(removals)) == len(removals)
                assert all(type(i) is int and 0 <= i < len(before) for i in removals)
                removed |= bool(removals)
                remaining = {
                    price: size
                    for position, (price, size) in enumerate(before)
                    if position not in removals
                }
                for row in diff["l"][side]:
                    assert set(row) == {"p", "s"}
                    price, size = Decimal(row["p"]), Decimal(row["s"])
                    assert size > 0
                    replaced |= price in remaining
                    inserted |= price not in remaining
                    remaining[price] = size
                current.append(sorted(remaining.items(), reverse=side == 0))
            current = tuple(current)
            stamp = diff["t"]
        assert current == expected
        assert stamp == full["time"] == ns // 1_000_000
        stamps.append(stamp)
        previous = current
    assert removed and replaced and inserted
    assert all(left < right for left, right in zip(stamps, stamps[1:]))

    # A fresh connection resets the baseline and compression phase.
    messages.values.clear()
    reconnected = _Market(messages, "hyperliquid", instruments)
    await reconnected.request(json.dumps(request))
    messages.values.clear()
    await reconnected.publish(AUTHORED_NS)
    assert json.loads(messages.values.pop()) == {
        "channel": "l2",
        "data": first_snapshot,
    }
    await reconnected.publish(AUTHORED_NS)
    repeated = json.loads(messages.values.pop())["data"]
    assert set(repeated) == {"u"}
    assert repeated["u"] == {
        "c": instrument.native_symbol,
        "t": AUTHORED_NS // 1_000_000 + 1,
        "r": [[], []],
        "l": [[], []],
    }
    await reconnected.publish(AUTHORED_NS - 1)
    backwards = json.loads(messages.values.pop())["data"]
    assert set(backwards) == {"c"}
    diff = json.loads(zlib.decompress(base64.b64decode(backwards["c"]), wbits=-15))
    assert diff["t"] == AUTHORED_NS // 1_000_000 + 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "subscription",
    (
        {"type": "l2", "c": "HYPE", "s": None},
        {"type": "l2", "c": "HYPE", "m": 1},
        {"type": "l2", "c": "HYPE", "fast": False},
        {"type": "l2", "c": "HYPE", "coin": "HYPE"},
        {"type": "l2", "c": "HYPE", "params": {"user": "secret"}},
        {"type": "l2", "c": "@107"},
        {"type": "l2", "c": "xyz:HYPE"},
        {"type": "l2", "c": "UNKNOWN"},
        {"type": "l2", "c": None},
        {"type": "l2", "c": ["HYPE"]},
        {"type": "l2", "c": {"coin": "HYPE"}},
        {"type": "l2", "coin": "HYPE"},
        [{"type": "l2", "c": "HYPE"}],
        None,
    ),
)
async def test_authored_compact_depth_rejects_nonexact_subscriptions(subscription):
    fixture = AuthoredMarkets()
    instruments = {
        fixture.instruments[identity].native_symbol: fixture.instruments[identity]
        for identity in HYPE
    }
    messages = _Messages()
    market = _Market(messages, "hyperliquid", instruments)
    with pytest.raises(ValueError):
        await market.request(
            json.dumps({"method": "subscribe", "subscription": subscription})
        )
    await market.publish(AUTHORED_NS)
    assert messages.values == []


@pytest.mark.asyncio
async def test_exact_nonstarter_watches_survive_rapid_selection_and_owner_release():
    async with display() as (_, profile, _, client):
        assert set(profile.starter_ids) == STARTERS
        assert len(profile.starter_ids) == 12
        active = [
            item
            for item in profile.registry.catalog.instruments.list()
            if item.streamable
        ]
        assert len(active) == 51
        assert not scopes(profile)
        left, right = await create(client), await create(client)
        assert set(quotes(left)) == set(quotes(right)) == STARTERS
        left, right = await asyncio.gather(
            post(
                client,
                "display/watch",
                {**action(left), "instrument_ids": list(HYPE)},
            ),
            post(
                client,
                "display/watch",
                {**action(right), "instrument_ids": [PERPETUAL]},
            ),
        )
        left = await observed(
            client, left, lambda item: current_quotes(item, HYPE) and ready(item)
        )
        right = await observed(
            client,
            right,
            lambda item: current_quotes(item, (PERPETUAL,)) and ready(item),
        )
        assert set(quotes(left)) == set(HYPE)
        assert set(quotes(right)) == {PERPETUAL}
        assert left["monitor"]["subscriptions"] == 2
        assert quote_epochs(left)[PERPETUAL] == quote_epochs(right)[PERPETUAL]
        assert scopes(profile) == market_scope(PRIMARY)
        epochs = quote_epochs(left)
        attempts = left["monitor"]["attempts"]
        for identity in (PERPETUAL, SPOT, PERPETUAL, SPOT):
            previous_generation = int(left["generation"])
            left = await post(
                client,
                "subscriptions",
                {**action(left), "instrument_id": identity},
            )
            assert left["selection"]["instrument_id"] == identity
            assert int(left["generation"]) == previous_generation + 1
            assert scopes(profile) == market_scope(PRIMARY, identity)
            assert set(quotes(left)) == set(HYPE)
            assert quote_epochs(left) == epochs
            assert left["monitor"]["attempts"] == attempts
        left = await observed(client, left, ready)
        assert left["selection"]["instrument_id"] == SPOT
        right = await frame_for(client, right)
        assert right["selection"]["instrument_id"] == PRIMARY
        assert ready(right)
        response = await client.delete("/api/v1/sessions/" + left["session_id"])
        assert response.status_code == 200
        assert profile.monitor.snapshot(left["session_id"])["rows"] == []
        assert scopes(profile) == market_scope(PRIMARY)
        right = await observed(
            client,
            right,
            lambda item: current_quotes(item, (PERPETUAL,)) and ready(item),
        )
        assert set(quotes(right)) == {PERPETUAL}
        assert right["monitor"]["subscriptions"] == 1
        right = await post(
            client, "display/watch", {**action(right), "instrument_ids": []}
        )
        assert not quotes(right)
        assert right["monitor"]["connections"] == 0
        assert scopes(profile) == market_scope(PRIMARY)
        response = await client.delete("/api/v1/sessions/" + right["session_id"])
        assert response.status_code == 200
        assert not scopes(profile)
        assert profile.transport.status()["connections"] == 0


class _QuoteCapacityMarkets(AuthoredMarkets):
    """Test-only native symbol population; the production fixture stays at 51."""

    def __init__(self, venue):
        self.capacity_venue = venue
        super().__init__()

    def _metadata(self, venue):
        snapshot = super()._metadata(venue)
        if venue != self.capacity_venue:
            return snapshot
        template = next(
            item for item in snapshot.instruments if item.base.ticker == "BTC"
        )
        symbols = {
            "kraken": "BTC{}/USD",
            "coinbase": "BTC{}-USD",
            "binance-us": "BTC{}USDT",
            "hyperliquid": "BTC{}",
        }
        instruments = []
        for index in range(64):
            base = f"BTC{index}"
            symbol = symbols[venue].format(index)
            base_identity = replace(
                template.base,
                asset_id=(
                    AssetId(base)
                    if venue == "hyperliquid"
                    else canonical_asset_id(venue, base)
                ),
                ticker=base,
                native_token_id=(
                    base if template.base.native_token_id is not None else None
                ),
            )
            native_asset_id = {
                "kraken": f"{base}USD",
                "coinbase": symbol,
                "binance-us": symbol,
                "hyperliquid": str(index),
            }[venue]
            instruments.append(
                replace(
                    template,
                    instrument_id=(
                        f"{venue}:{template.api_family}:{template.market_type}:{symbol}"
                    ),
                    native_symbol=symbol,
                    base=base_identity,
                    native_asset_id=native_asset_id,
                    contract_value_currency=(
                        base_identity.asset_id
                        if template.contract_value_currency is not None
                        else None
                    ),
                )
            )
        return replace(snapshot, instruments=tuple(instruments))


@pytest.mark.asyncio
@pytest.mark.parametrize("venue", ("kraken", "coinbase", "binance-us", "hyperliquid"))
async def test_native_quote_socket_accepts_64_union_but_never_49_for_one_owner(
    venue, monkeypatch
):
    monkeypatch.setattr(
        display_prices,
        "_PRICES",
        {
            **display_prices._PRICES,
            **{f"BTC{index}": 10_000 + index * 50 for index in range(64)},
        },
    )
    fixture = _QuoteCapacityMarkets(venue)
    instruments = tuple(
        item for item in fixture.instruments.values() if item.venue == venue
    )
    monitor = QuoteMonitor(fixture.connect)
    await fixture.start()
    try:
        async with asyncio.timeout(4):
            await asyncio.gather(
                monitor.replace("left", instruments[:48]),
                monitor.replace("right", instruments[32:]),
            )
            while True:
                left, right = monitor.snapshot("left"), monitor.snapshot("right")
                if all(
                    row["state"] == "current"
                    and row["touch"] is not None
                    and row["touch"].get("bid") is not None
                    and row["touch"].get("ask") is not None
                    and (venue != "hyperliquid" or row["context"] is not None)
                    for row in (*left["rows"], *right["rows"])
                ):
                    break
                await asyncio.sleep(0)
            assert {
                row["instrument_id"] for row in (*left["rows"], *right["rows"])
            } == {str(item.instrument_id) for item in instruments}
            assert left["subscriptions"] == right["subscriptions"] == 64
            assert left["connections"] == right["connections"] == 1
            assert left["limit"] == right["limit"] == 48
            epochs = {row["instrument_id"]: row["epoch"] for row in left["rows"]}
            assert all(
                epochs[row["instrument_id"]] == row["epoch"]
                for row in right["rows"][:16]
            )
            attempts = left["attempts"]
            with pytest.raises(ValueError):
                await monitor.replace("left", instruments[:49])
            unchanged = monitor.snapshot("left")
            assert unchanged["attempts"] == attempts
            assert {row["instrument_id"] for row in unchanged["rows"]} == set(epochs)
            await monitor.release("left")
            assert monitor.snapshot("left")["rows"] == []
            assert monitor.snapshot("right")["subscriptions"] == 32
            await monitor.release("right")
            assert monitor.snapshot("right")["subscriptions"] == 0
            assert monitor.snapshot("right")["connections"] == 0
    finally:
        await monitor.close()
        await fixture.close()
