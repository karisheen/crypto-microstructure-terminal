"""Temporary, authored capture files only; all prices and identities are synthetic."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from decimal import Decimal
from hashlib import sha256
import json
from pathlib import Path
from typing import Any

import pytest

from src.workstation.adapters.hyperliquid import WS_URL, HyperliquidAdapter
from src.workstation.events import (
    BookUpdate,
    Control,
    EventEnvelope,
    EventPayload,
    Gap,
    LevelChange,
    StreamId,
    SubscriptionKey,
    Trade,
    synthetic_envelope,
    synthetic_frame,
)
from src.workstation.instruments import Instrument
from src.workstation.recording import (
    Recorder,
    RecordingError,
    RecordingReader,
    StreamSpec,
)
from tools.qualify_depth import audit_capture, main


SECOND = 1_000_000_000
# Authored attestations exercise recognition, never authenticate these test bytes.
NATIVE_DECLARATION = "Actual public exchange bytes; discovered immutable metadata; no synthetic overlays."
SESSION = "00000000-0000-4000-8000-000000000001"
CLOCK = "00000000-0000-4000-8000-000000000002"
CONNECTION = "00000000-0000-4000-8000-000000000003"
SEGMENT = "00000000-0000-4000-8000-000000000004"


def _instrument() -> Instrument:
    return (
        HyperliquidAdapter()
        .parse_metadata(
            {"collateralToken": 0, "universe": [{"name": "BTC", "szDecimals": 5}]},
            {
                "tokens": [
                    {
                        "name": "USDC",
                        "index": 0,
                        "tokenId": "fixture-usdc",
                        "szDecimals": 8,
                    }
                ],
                "universe": [],
            },
            fetch_wall_ns=123,
            payload_hash="synthetic-metadata",
        )
        .instruments[0]
    )


def _spec(
    channel: str, instrument: Instrument, stream_id: str | None = None
) -> StreamSpec:
    key = SubscriptionKey.for_instrument(
        instrument, channel=channel, depth=20 if channel == "book" else None
    )
    reducer = HyperliquidAdapter().new_reducer(instrument, key)
    return StreamSpec(
        StreamId(stream_id or channel),
        instrument,
        key,
        reducer.adapter_revision,
        reducer.config_hash,
    )


def _book(*, crossed: bool = False) -> BookUpdate:
    return BookUpdate(
        "snapshot",
        (
            LevelChange("bid", Decimal("60000"), Decimal("1")),
            LevelChange("bid", Decimal("59980"), Decimal("2")),
            LevelChange("ask", Decimal("59990" if crossed else "60002"), Decimal("1")),
            LevelChange("ask", Decimal("60020"), Decimal("2")),
        ),
        20,
    )


def _trade(identity: str = "1", *, history: bool = False) -> Trade:
    return Trade(
        identity,
        "synthetic-trade-" + identity,
        Decimal("60001"),
        Decimal("0.01"),
        is_subscription_history=history,
    )


class _Capture:
    def __init__(
        self,
        root: Path,
        specs: tuple[StreamSpec, ...] | None = None,
        *,
        native_conventions: bool = False,
        provenance: str | None = None,
        code_revision: str | None = None,
    ) -> None:
        instrument = _instrument()
        self.native_conventions = native_conventions
        if native_conventions:
            instrument = replace(
                instrument,
                metadata_version="0" * 64 + ":123:hyperliquid-denomination-v2",
            )
            defaults = (
                _spec("book", instrument, "00000000-0000-4000-8000-000000000005"),
                _spec("trades", instrument, "00000000-0000-4000-8000-000000000006"),
            )
        else:
            defaults = (_spec("book", instrument), _spec("trades", instrument))
        self.specs = specs or defaults
        self.recorder = Recorder(
            root,
            session_id=SESSION if native_conventions else "synthetic-qualification",
            clock_id=CLOCK if native_conventions else "synthetic-clock",
            streams=self.specs,
            provenance=provenance
            if provenance is not None
            else (
                NATIVE_DECLARATION
                if native_conventions
                else "synthetic locally authored qualification fixtures"
            ),
            code_revision=code_revision
            if code_revision is not None
            else (
                "workstation-source-sha256:" + "1" * 64
                if native_conventions
                else "synthetic-test"
            ),
            license="CC0-1.0",
        )
        self.ordinal = 0

    def event(
        self,
        channel: str,
        payload: EventPayload,
        at_ns: int,
        *,
        epoch: int = 0,
        source_mode: str = "ws_snapshot",
        deliver: bool = True,
        transport: str | None = None,
        endpoint: str | None = None,
        connection: str | None = None,
        segment: str | None = None,
    ) -> EventEnvelope:
        spec = next(spec for spec in self.specs if spec.key.channel == channel)
        self.ordinal += 1
        local = (
            isinstance(payload, Gap)
            or isinstance(payload, Control)
            and payload.kind in ("source_change", "clock_tick", "reset", "disconnect")
        )
        options: dict[str, object] = {}
        if self.native_conventions:
            options.update(
                connection_id=CONNECTION,
                clock_id=CLOCK,
            )
        if connection is not None:
            options["connection_id"] = connection
        if not local:
            # Actual capture storage and linkage, but deliberately authored bytes.
            # This audit must not claim equivalence to a fresh exchange decode.
            raw = synthetic_frame(
                json.dumps({"synthetic_authored_event": self.ordinal}).encode(),
                ordinal=self.ordinal,
                mono_ns=at_ns,
                epoch=epoch,
                stream_id=spec.stream_id,
                session_id=self.recorder.session_id,
                transport=transport
                or ("ws" if self.native_conventions else "synthetic"),
                endpoint_id=endpoint
                or (WS_URL if self.native_conventions else "synthetic"),
                **options,
            )
            self.recorder.append_raw(raw)
            options["raw_ref"] = raw.ref()
        event = synthetic_envelope(
            spec.instrument,
            payload,
            ordinal=self.ordinal,
            mono_ns=at_ns,
            epoch=epoch,
            key=spec.key,
            stream_id=spec.stream_id,
            session_id=self.recorder.session_id,
            segment_id=segment
            if segment is not None
            else SEGMENT
            if self.native_conventions
            else f"synthetic-segment-{epoch}",
            source_mode=source_mode,
            **options,
        )
        if deliver:
            self.recorder.append_events((event,))
        return event

    def finish(self) -> Path:
        manifest = asyncio.run(self.recorder.finalize())
        assert manifest.complete, manifest.incomplete_reasons
        return self.recorder.path


def _audit(path: Path) -> dict[str, Any]:
    return audit_capture(path)


def _contents(path: Path) -> dict[str, str]:
    return {
        str(file.relative_to(path)): sha256(file.read_bytes()).hexdigest()
        for file in path.rglob("*")
        if file.is_file()
    }


def test_real_capture_receipt_is_readonly_bounded_and_synthetic(tmp_path: Path) -> None:
    capture = _Capture(tmp_path)
    for second in range(182):
        at_ns = second * SECOND + 1
        capture.event("book", _book(), at_ns)
        capture.event("trades", _trade(str(second)), at_ns)
    path = capture.finish()
    before = _contents(tmp_path)
    result = _audit(path)
    assert _contents(tmp_path) == before
    assert result["integrity_verified"] is True
    assert result["status"] == "audited"
    assert result["synthetic_machinery_only"] is True
    assert result["native_capture_eligible"] is False
    assert result["study_eligible"] is False
    assert result["research_qualified"] is False
    assert (
        result["receipt"]["manifest_sha256"]
        == sha256((path / "manifest.json").read_bytes()).hexdigest()
    )
    assert result["counts"]["admitted_book_deliveries"] == 182
    assert result["counts"]["admitted_nonhistory_trades"] == 182
    assert result["study"]["fully_supported_origins"] >= 1
    assert result["metadata"]["price_unit"] == "USDT per BTC"
    assert result["metadata"]["quantity_unit"] == "BTC base"
    assert result["coverage"]["full_depth_claim"] is False
    encoded = json.dumps(result, allow_nan=False)
    assert str(tmp_path) not in encoded
    assert "synthetic-trade-" not in encoded
    assert len(encoded) < 30_000


def test_exact_recorder_declaration_supports_attested_not_authenticated_source(
    tmp_path: Path,
) -> None:
    capture = _Capture(tmp_path, native_conventions=True)
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 2)
    capture.event(
        "book",
        Control("heartbeat", "ws_pong"),
        3,
        transport="local",
        endpoint="ws_pong",
    )
    result = _audit(capture.finish())
    assert result["native_capture_eligible"] is True
    assert result["synthetic_machinery_only"] is False
    assert result["provenance"]["attribution"] == "native_attested"
    assert result["provenance"]["source_authenticated"] is False
    assert result["provenance"]["observations"]["protocol_pong_deliveries"] == 1
    # Native provenance does not supply the missing minutes of study support.
    assert result["integrity_verified"] is True
    assert result["evidence_status"] == "insufficient"
    assert result["study_eligible"] is False


@pytest.mark.parametrize(
    "declaration",
    [
        "public market data",
        "Locally authored synthetic capture.",
        NATIVE_DECLARATION + " Synthetic observations were appended.",
        "Actual public exchange bytes; discovered immutable metadata.",
    ],
)
def test_unrecognized_or_mixed_declaration_cannot_qualify(
    tmp_path: Path,
    declaration: str,
) -> None:
    capture = _Capture(tmp_path, native_conventions=True, provenance=declaration)
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 2)
    result = _audit(capture.finish())
    assert result["integrity_verified"] is True
    assert result["native_capture_eligible"] is False
    assert result["provenance"]["checks"]["recorder_declaration"] is False
    assert result["evidence_status"] == "insufficient"


@pytest.mark.parametrize(
    ("transport", "endpoint", "connection", "mode"),
    [
        ("synthetic", WS_URL, CONNECTION, "ws_snapshot"),
        ("ws", "wss://unattributed.invalid/ws", CONNECTION, "ws_snapshot"),
        ("ws", WS_URL, "authored-connection", "ws_snapshot"),
        ("ws", WS_URL, CONNECTION, "demo"),
        ("local", "ws_pong", CONNECTION, "ws_snapshot"),
    ],
)
def test_native_declaration_does_not_waive_conflicting_delivery_evidence(
    tmp_path: Path,
    transport: str,
    endpoint: str,
    connection: str,
    mode: str,
) -> None:
    capture = _Capture(tmp_path, native_conventions=True)
    capture.event("book", _book(), 1)
    capture.event(
        "trades",
        _trade(),
        2,
        transport=transport,
        endpoint=endpoint,
        connection=connection,
        source_mode=mode,
    )
    result = _audit(capture.finish())
    assert result["integrity_verified"] is True
    assert result["native_capture_eligible"] is False
    assert result["evidence_status"] == "insufficient"
    if transport == "synthetic" or mode == "demo":
        assert result["provenance"]["attribution"] == "mixed"


def test_native_declaration_alone_does_not_promote_authored_capture(
    tmp_path: Path,
) -> None:
    capture = _Capture(tmp_path, provenance=NATIVE_DECLARATION)
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 2)
    result = _audit(capture.finish())
    assert result["native_capture_eligible"] is False
    assert result["synthetic_machinery_only"] is True
    assert result["provenance"]["attribution"] == "mixed"


def test_source_revision_requires_recorder_convention(tmp_path: Path) -> None:
    capture = _Capture(tmp_path, native_conventions=True, code_revision="unattributed")
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 2)
    result = _audit(capture.finish())
    assert result["native_capture_eligible"] is False
    assert result["provenance"]["checks"]["source_revision"] is False


def test_declared_but_unobserved_trade_stream_is_insufficient(tmp_path: Path) -> None:
    capture = _Capture(tmp_path, native_conventions=True)
    capture.event("book", _book(), 1)
    result = _audit(capture.finish())
    assert result["native_capture_eligible"] is False
    assert result["provenance"]["both_selected_streams_have_native_raw"] is False
    assert result["evidence_status"] == "insufficient"


def test_native_declaration_does_not_waive_authored_metadata_identity(
    tmp_path: Path,
) -> None:
    instrument = _instrument()
    capture = _Capture(
        tmp_path,
        (
            _spec("book", instrument, "00000000-0000-4000-8000-000000000005"),
            _spec("trades", instrument, "00000000-0000-4000-8000-000000000006"),
        ),
        native_conventions=True,
    )
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 2)
    result = _audit(capture.finish())
    assert result["native_capture_eligible"] is False
    assert result["provenance"]["checks"]["metadata_identity"] is False


def test_cross_stream_receive_regression_never_rewinds_eligibility(
    tmp_path: Path,
) -> None:
    capture = _Capture(tmp_path)
    older_trade = capture.event("trades", _trade(), 10 * SECOND, deliver=False)
    newer_book = capture.event("book", _book(), 20 * SECOND, deliver=False)
    capture.recorder.append_events((newer_book,))
    capture.recorder.append_events((older_trade,))
    result = _audit(capture.finish())
    assert result["clocks"]["source_receive_monotonic_ns"]["regressions"] == 1
    assert result["clocks"]["ingest_ordinal"]["regressions"] == 1
    assert result["clocks"]["eligibility_monotonic_ns"]["regressions"] == 0
    assert result["clocks"]["eligibility_monotonic_ns"]["last"] == 20 * SECOND
    assert result["counts"]["admitted_nonhistory_trades"] == 1
    assert result["counts"]["admitted_book_deliveries"] == 1


@pytest.mark.parametrize("later_accepted_trade", [False, True])
def test_same_stream_obsolete_trade_cannot_supply_native_tape(
    tmp_path: Path, later_accepted_trade: bool
) -> None:
    capture = _Capture(tmp_path, native_conventions=True)
    capture.event("book", _book(), 1)
    obsolete = capture.event("trades", _trade(), SECOND, deliver=False)
    capture.event("trades", Control("heartbeat", "alive"), 2 * SECOND)
    capture.recorder.append_events((obsolete,))
    if later_accepted_trade:
        capture.event("trades", _trade("accepted"), 3 * SECOND)
    result = _audit(capture.finish())
    assert result["integrity_verified"] is True
    assert result["counts"]["reducer_rejected_trade_exclusions"] == 1
    assert result["counts"]["admitted_nonhistory_trades"] == int(later_accepted_trade)
    assert result["status"] == "fenced"
    assert result["native_capture_eligible"] is False
    assert result["study_eligible"] is False
    assert result["research_qualified"] is False


@pytest.mark.parametrize("mixed_mode", [False, True])
def test_atomic_trade_admission_requires_successful_reduction(
    tmp_path: Path, mixed_mode: bool
) -> None:
    capture = _Capture(tmp_path, native_conventions=True)
    capture.event("book", _book(), 1)
    first = capture.event("trades", _trade("first"), SECOND, deliver=False)
    second = replace(
        first,
        event_index=1,
        payload=_trade("second"),
        source_mode="ws_delta" if mixed_mode else first.source_mode,
    )
    capture.recorder.append_events((first, second))
    result = _audit(capture.finish())
    assert result["integrity_verified"] is True
    assert result["counts"]["admitted_nonhistory_trades"] == (0 if mixed_mode else 2)
    assert result["counts"].get("reducer_rejected_trade_exclusions", 0) == (
        2 if mixed_mode else 0
    )
    assert result["native_capture_eligible"] is not mixed_mode
    assert result["status"] == ("fenced" if mixed_mode else "audited")


@pytest.mark.parametrize(
    ("price", "quantity", "valid"),
    [
        ("60001", "0.000001", False),
        ("60000.1", "0.01", False),
        ("600.01", "0.01", False),
        ("6000.1", "0.00001", True),
        ("123456", "0.010000", True),
    ],
)
def test_normalized_trades_require_native_price_and_quantity_rules(
    tmp_path: Path, price: str, quantity: str, valid: bool
) -> None:
    capture = _Capture(tmp_path, native_conventions=True)
    capture.event("book", _book(), 1)
    capture.event(
        "trades",
        replace(_trade(), price=Decimal(price), quantity=Decimal(quantity)),
        2,
    )
    result = _audit(capture.finish())
    assert result["integrity_verified"] is True
    assert result["counts"]["admitted_nonhistory_trades"] == int(valid)
    assert result["counts"].get("invalid_trade_value_exclusions", 0) == int(not valid)
    assert result["native_capture_eligible"] is valid
    assert result["status"] == ("audited" if valid else "fenced")
    assert result["research_qualified"] is False


def test_invalid_print_fences_other_prints_in_its_atomic_delivery(
    tmp_path: Path,
) -> None:
    capture = _Capture(tmp_path, native_conventions=True)
    capture.event("book", _book(), 1)
    first = capture.event("trades", _trade("valid"), SECOND, deliver=False)
    capture.recorder.append_events(
        (
            first,
            replace(
                first,
                event_index=1,
                payload=replace(_trade("invalid"), quantity=Decimal("0.000001")),
            ),
        )
    )
    result = _audit(capture.finish())
    assert result["counts"]["admitted_nonhistory_trades"] == 0
    assert result["counts"]["invalid_trade_value_exclusions"] == 1
    assert result["native_capture_eligible"] is False
    assert result["study_eligible"] is False


def test_older_book_is_not_redated_to_extend_source_freshness(tmp_path: Path) -> None:
    capture = _Capture(tmp_path)
    older_book = capture.event("book", _book(), 10 * SECOND, deliver=False)
    newer_trade = capture.event("trades", _trade(), 20 * SECOND, deliver=False)
    capture.recorder.append_events((newer_trade,))
    capture.recorder.append_events((older_book,))
    result = _audit(capture.finish())
    assert result["counts"]["book_receive_behind_frontier_exclusions"] == 1
    assert result["study"]["fully_supported_origins"] == 0


def test_unrelated_delivery_advances_clock_without_refreshing_book(
    tmp_path: Path,
) -> None:
    instrument = _instrument()
    capture = _Capture(
        tmp_path,
        (
            _spec("book", instrument),
            _spec("trades", instrument),
            _spec("reference", instrument),
        ),
    )
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 1)
    capture.event("reference", Control("clock_tick", "synthetic_idle"), 180 * SECOND)
    result = _audit(capture.finish())
    assert result["clocks"]["delivery_last"] == 3
    assert result["clocks"]["eligibility_monotonic_ns"]["last"] == 180 * SECOND
    assert result["counts"]["unselected_deliveries"] == 1
    assert result["counts"]["admitted_book_deliveries"] == 1
    assert result["study"]["fully_supported_origins"] == 0


@pytest.mark.parametrize(
    ("mode", "transport", "local", "connection", "segment", "native"),
    [
        ("ws_snapshot", "synthetic", False, CONNECTION, SEGMENT, False),
        ("demo", "ws", False, CONNECTION, SEGMENT, False),
        ("demo", "local", True, CONNECTION, SEGMENT, False),
        ("ws_snapshot", "ws", False, CONNECTION, SEGMENT, True),
        ("rest_snapshot", "http", False, CONNECTION, SEGMENT, True),
        ("ws_snapshot", "local", True, CONNECTION, SEGMENT, True),
        ("ws_snapshot", "ws", False, "synthetic-connection", SEGMENT, False),
        ("ws_snapshot", "ws", False, CONNECTION, "synthetic-segment", False),
        ("ws_snapshot", "local", True, "synthetic-connection", SEGMENT, False),
    ],
)
def test_all_clock_contributors_exclude_synthetic_overlays(
    tmp_path: Path,
    mode: str,
    transport: str,
    local: bool,
    connection: str,
    segment: str,
    native: bool,
) -> None:
    instrument = replace(
        _instrument(), metadata_version="0" * 64 + ":123:hyperliquid-denomination-v2"
    )
    capture = _Capture(
        tmp_path,
        (
            _spec("book", instrument, "00000000-0000-4000-8000-000000000005"),
            _spec("trades", instrument, "00000000-0000-4000-8000-000000000006"),
            _spec("reference", instrument, "00000000-0000-4000-8000-000000000007"),
        ),
        native_conventions=True,
    )
    for second in range(180):
        at_ns = second * SECOND + 1
        capture.event("book", _book(), at_ns)
        capture.event("trades", _trade(str(second)), at_ns)
    capture.event(
        "reference",
        Control("clock_tick" if local else "heartbeat", "reference_frontier"),
        180 * SECOND + 1,
        source_mode=mode,
        transport=transport,
        endpoint="https://reference.invalid/clock",
        connection=connection,
        segment=segment,
    )
    result = _audit(capture.finish())
    assert result["integrity_verified"] is True
    assert result["counts"]["unselected_deliveries"] == 1
    assert result["clocks"]["eligibility_monotonic_ns"]["last"] == 180 * SECOND + 1
    assert result["study"]["fully_supported_origins"] >= 1
    assert result["native_capture_eligible"] is native
    assert result["study_eligible"] is native
    synthetic = mode == "demo" or transport == "synthetic"
    assert result["synthetic_machinery_only"] is synthetic
    assert result["provenance"]["attribution"] == (
        "native_attested"
        if native
        else "mixed"
        if synthetic
        else "unknown_or_unattributed"
    )
    assert result["provenance"]["observations"].get(
        "unattributed_identity_deliveries", 0
    ) == int(connection != CONNECTION or segment != SEGMENT)
    assert result["evidence_status"] == ("supported" if native else "insufficient")
    assert result["research_qualified"] is False


def test_unrelated_scoped_gap_invalidates_selected_history(tmp_path: Path) -> None:
    instrument = _instrument()
    capture = _Capture(
        tmp_path,
        (
            _spec("book", instrument),
            _spec("trades", instrument),
            _spec("reference", instrument),
        ),
    )
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 1)
    capture.event(
        "reference",
        Gap("synthetic_scoped_loss", affected_streams=(StreamId("book"),)),
        SECOND,
    )
    capture.event("book", Control("heartbeat", "synthetic_alive"), 120 * SECOND)
    result = _audit(capture.finish())
    assert result["counts"]["gap_events_selected_scope"] == 1
    assert result["loss_boundaries"]["gap"] == 1
    assert result["counts"]["admitted_book_deliveries"] == 1
    assert result["study"]["fully_supported_origins"] == 0


def test_subscription_history_and_duplicate_exclusions_are_authoritative(
    tmp_path: Path,
) -> None:
    capture = _Capture(tmp_path)
    capture.event("book", _book(), 1)
    capture.event("trades", _trade("history", history=True), 2)
    capture.event("trades", Control("ack", "duplicate_trade", "synthetic-trade-1"), 3)
    capture.event("trades", _trade("accepted"), 4)
    result = _audit(capture.finish())
    assert result["counts"]["subscription_history_exclusions"] == 1
    assert result["counts"]["duplicate_trade_exclusions"] == 1
    assert result["counts"]["admitted_nonhistory_trades"] == 1


@pytest.mark.parametrize("channel", ["book", "trades"])
def test_gap_clears_both_channels_until_new_observations(
    tmp_path: Path, channel: str
) -> None:
    capture = _Capture(tmp_path)
    for second in range(182):
        at_ns = second * SECOND + 1
        if second == 100:
            capture.event(channel, Gap("synthetic_loss"), at_ns)
        else:
            capture.event("book", _book(), at_ns)
            capture.event("trades", _trade(str(second)), at_ns)
    result = _audit(capture.finish())
    assert result["counts"]["gap_events_selected_scope"] == 1
    assert result["loss_boundaries"]["gap"] == 1
    assert result["study"]["fully_supported_origins"] == 0


@pytest.mark.parametrize("kind", ["disconnect", "reset", "rejection"])
def test_controls_cannot_refresh_retained_book(tmp_path: Path, kind: str) -> None:
    capture = _Capture(tmp_path)
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 1)
    capture.event("book", Control(kind, "synthetic_loss"), SECOND)
    capture.event("book", Control("heartbeat", "synthetic_heartbeat"), 120 * SECOND)
    result = _audit(capture.finish())
    assert result["counts"]["admitted_book_deliveries"] == 1
    assert result["loss_boundaries"][kind] == 1
    assert result["study"]["fully_supported_origins"] == 0


def test_reducer_rejects_crossed_snapshot_and_fences_audit(tmp_path: Path) -> None:
    capture = _Capture(tmp_path)
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 1)
    capture.event("book", _book(crossed=True), SECOND)
    capture.event("book", _book(), 2 * SECOND)
    result = _audit(capture.finish())
    assert result["status"] == "fenced"
    assert result["counts"]["admitted_book_deliveries"] == 2
    assert result["counts"]["excluded_book_deliveries"] == 1
    assert result["native_capture_eligible"] is False
    assert main([str(capture.recorder.path)]) == 1


def test_source_change_starts_fresh_epoch_without_reusing_book(tmp_path: Path) -> None:
    capture = _Capture(tmp_path)
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 1)
    capture.event("book", Control("source_change", "ws_connect"), SECOND, epoch=1)
    capture.event("book", _book(), 2 * SECOND, epoch=1)
    result = _audit(capture.finish())
    assert result["status"] == "audited"
    assert result["loss_boundaries"]["source_change"] == 1
    assert result["coverage"]["book"]["epoch_segments"] == 2
    assert result["counts"]["admitted_book_deliveries"] == 2


def test_unannounced_epoch_and_rest_fallback_cannot_qualify(tmp_path: Path) -> None:
    capture = _Capture(tmp_path)
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 1)
    capture.event("book", _book(), SECOND, epoch=1)
    capture.event(
        "book",
        Control("source_change", "rest_fallback"),
        2 * SECOND,
        epoch=2,
        source_mode="rest_snapshot",
    )
    capture.event("book", _book(), 3 * SECOND, epoch=2, source_mode="rest_snapshot")
    result = _audit(capture.finish())
    assert result["status"] == "fenced"
    assert result["counts"]["unsupported_mode_deliveries"] == 2
    assert result["native_capture_eligible"] is False


def test_lexically_distinct_pinned_lot_scales_are_not_common_metadata(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    instrument = _instrument()
    capture = _Capture(
        tmp_path,
        (
            _spec("book", instrument),
            _spec("trades", replace(instrument, lot_size=Decimal("0.000010"))),
        ),
    )
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 2)
    path = capture.finish()
    with pytest.raises(ValueError, match="metadata_not_common_and_pinned"):
        audit_capture(path)
    assert main([str(path)]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["integrity_verified"] is True
    assert result["error"] == "metadata_not_common_and_pinned"
    assert result["native_capture_eligible"] is False
    assert "study" not in result


@pytest.mark.parametrize("problem", ["missing", "ambiguous", "metadata"])
def test_unsupported_or_ambiguous_metadata_fails_closed(
    tmp_path: Path, problem: str
) -> None:
    instrument = _instrument()
    specs = [_spec("book", instrument)]
    if problem != "missing":
        trade_instrument = (
            replace(instrument, metadata_version="synthetic-other-version")
            if problem == "metadata"
            else instrument
        )
        specs.append(_spec("trades", trade_instrument))
    if problem == "ambiguous":
        specs.append(_spec("book", instrument, "second-book"))
    capture = _Capture(tmp_path, tuple(specs))
    capture.event("book", _book(), 1)
    path = capture.finish()
    with pytest.raises(ValueError):
        audit_capture(path)


def test_corrupt_capture_fails_before_publishing_study_or_paths(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    capture = _Capture(tmp_path)
    capture.event("book", _book(), 1)
    capture.event("trades", _trade(), 1)
    path = capture.finish()
    with RecordingReader(path) as reader:
        raw_path = next(
            file.path for file in reader.manifest.files if file.kind == "raw"
        )
    with (path / raw_path).open("ab") as handle:
        handle.write(b"synthetic corruption")
    with pytest.raises(RecordingError):
        audit_capture(path)
    before = _contents(tmp_path)
    assert main([str(path)]) == 1
    assert _contents(tmp_path) == before
    output = capsys.readouterr()
    result = json.loads(output.out)
    assert result["status"] == "failed"
    assert result["integrity_verified"] is False
    assert result["evidence_status"] == "corrupt_or_unverifiable"
    assert "study" not in result
    assert str(tmp_path) not in output.out + output.err
    assert "synthetic corruption" not in output.out + output.err


def test_unsupported_intact_capture_is_insufficient_not_corrupt(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    capture = _Capture(tmp_path, (_spec("book", _instrument()),))
    capture.event("book", _book(), 1)
    assert main([str(capture.finish())]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["status"] == "insufficient"
    assert result["evidence_status"] == "insufficient"
    assert result["integrity_verified"] is True
    assert result["error"] == "missing_or_ambiguous_btc_streams"
    assert "study" not in result


@pytest.mark.parametrize("error", [RuntimeError("bug"), ValueError("bug")])
def test_programming_errors_are_not_silenced_as_capture_failures(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    error: Exception,
) -> None:
    def fail(_path: str) -> dict[str, object]:
        raise error

    monkeypatch.setattr("tools.qualify_depth.audit_capture", fail)
    with pytest.raises(type(error), match="bug"):
        main(["unused-authored-path"])
    assert capsys.readouterr().out == ""
