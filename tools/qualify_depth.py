"""Read-only, normalized-delivery audit of one completed native BTC capture.

No network access, raw re-decoding, fitting, replay-effect or trading claims.
Synthetic identities exercise the machinery only, never native qualification.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from decimal import Decimal
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3
import sys
from typing import Sequence, cast

from src.workstation.adapters.hyperliquid import (
    CONTRACT_SPECIFICATION_SOURCE,
    INFO_URL,
    MONETARY_RULE_REVISION,
    WS_URL,
    validate_price,
)
from src.workstation.depth_study import DepthStudy, Snapshot
from src.workstation.events import (
    BookUpdate,
    Control,
    EventEnvelope,
    Gap,
    RawFrame,
    Trade,
    is_local_control,
)
from src.workstation.projection import RecordingProjection
from src.workstation.recording import (
    RecordedBatch,
    RecordingError,
    RecordingReader,
    SessionManifest,
    StreamSpec,
)
from src.workstation.replay import ReplayClock
from src.workstation.wire import dumps


PROTOCOL = "native-depth-v1"
_NATIVE_DECLARATION = "Actual public exchange bytes; discovered immutable metadata; no synthetic overlays."
_UUID4 = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
)
_SOURCE_REVISION = re.compile(r"workstation-source-sha256:[0-9a-f]{64}")


class _InsufficientEvidence(ValueError):
    """An intact capture does not supply this protocol's required evidence."""


def _digest(value: str) -> str:
    return sha256(value.encode("utf-8")).hexdigest()


class _Provenance:
    """Recognize recorder attestations, not authenticate their authorship.

    Absence of suspicious prose is never positive evidence. Only the complete
    recorder declaration, its identity conventions and observed source linkage
    can support native attribution; unknown or conflicting evidence fails closed.
    """

    def __init__(
        self, manifest: SessionManifest, book: StreamSpec, trades: StreamSpec
    ) -> None:
        instrument = book.instrument
        metadata_pattern = (
            r"[0-9a-f]{64}:"
            + str(instrument.metadata_asof_wall_ns)
            + ":"
            + re.escape(MONETARY_RULE_REVISION)
        )
        self.checks = {
            "recorder_declaration": manifest.provenance == _NATIVE_DECLARATION,
            "session_identity": _UUID4.fullmatch(manifest.session_id) is not None,
            "clock_identity": _UUID4.fullmatch(manifest.clock_id) is not None,
            "source_revision": _SOURCE_REVISION.fullmatch(manifest.code_revision)
            is not None,
            "stream_identities": all(
                _UUID4.fullmatch(spec.stream_id) is not None
                for spec in manifest.streams
            ),
            "metadata_identity": re.fullmatch(
                metadata_pattern, instrument.metadata_version
            )
            is not None,
        }
        self.raw_streams = {book.stream_id: 0, trades.stream_id: 0}
        self.counts: Counter[str] = Counter()

    def observe(self, batch: RecordedBatch, frame: RawFrame | None) -> None:
        first = batch.events[0]
        # Every delivery contributes to the study frontier, not just BTC data.
        if any(event.source_mode == "demo" for event in batch.events) or (
            frame is not None and frame.transport == "synthetic"
        ):
            self.counts["synthetic_deliveries"] += 1
        if not all(
            _UUID4.fullmatch(event.connection_id) is not None
            and _UUID4.fullmatch(event.segment_id) is not None
            for event in batch.events
        ):
            self.counts["unattributed_identity_deliveries"] += 1
        if first.stream_id not in self.raw_streams:
            return
        if any(event.source_mode != "ws_snapshot" for event in batch.events):
            self.counts["unsupported_mode_deliveries"] += 1
        if is_local_control(first):
            self.counts["local_control_deliveries"] += 1
            return
        if frame is None:
            raise RecordingError("missing_verified_raw_provenance")
        if frame.transport == "ws" and frame.endpoint_id == WS_URL:
            self.raw_streams[first.stream_id] += 1
            self.counts["native_endpoint_deliveries"] += 1
        elif (
            frame.transport == "local"
            and frame.endpoint_id == "ws_pong"
            and len(batch.events) == 1
            and first.payload == Control("heartbeat", "ws_pong")
        ):
            self.counts["protocol_pong_deliveries"] += 1
        else:
            self.counts["unattributed_raw_deliveries"] += 1

    @property
    def synthetic(self) -> bool:
        return self.counts["synthetic_deliveries"] > 0

    @property
    def native(self) -> bool:
        return (
            all(self.checks.values())
            and all(self.raw_streams.values())
            and not self.synthetic
            and not self.counts["unattributed_identity_deliveries"]
            and not self.counts["unattributed_raw_deliveries"]
            and not self.counts["unsupported_mode_deliveries"]
        )

    def report(self) -> dict[str, object]:
        if self.native:
            attribution = "native_attested"
        elif self.synthetic:
            attribution = (
                "mixed"
                if self.checks["recorder_declaration"]
                or self.counts["native_endpoint_deliveries"]
                else "synthetic"
            )
        else:
            attribution = "unknown_or_unattributed"
        return {
            "attribution": attribution,
            "checks": self.checks,
            "both_selected_streams_have_native_raw": all(self.raw_streams.values()),
            "observations": dict(sorted(self.counts.items())),
            "scope": (
                "synthetic evidence and identity conventions across all "
                "clock-contributing deliveries; "
                "endpoint and mode attestations for selected BTC streams; "
                "declared stream identities"
            ),
            "source_authenticated": False,
            "limit": (
                "recorder attestation and observed conventions only; "
                "hashes identify stored content, not exchange origin or authorship; "
                "raw payloads are not re-decoded"
            ),
        }


def _select(streams: tuple[StreamSpec, ...]) -> tuple[StreamSpec, StreamSpec]:
    candidates = tuple(
        spec
        for spec in streams
        if spec.instrument.venue == "hyperliquid"
        and spec.instrument.native_symbol == "BTC"
        and spec.instrument.market_type == "perpetual"
        and spec.key.channel in ("book", "trades")
    )
    books = tuple(spec for spec in candidates if spec.key.channel == "book")
    trades = tuple(spec for spec in candidates if spec.key.channel == "trades")
    if len(books) != 1 or len(trades) != 1:
        raise _InsufficientEvidence("missing_or_ambiguous_btc_streams")
    book, trade = books[0], trades[0]
    instrument = book.instrument
    if dumps(instrument, canonical=False) != dumps(trade.instrument, canonical=False):
        raise _InsufficientEvidence("metadata_not_common_and_pinned")
    if (
        instrument.instrument_id != "hyperliquid:info:perpetual:BTC"
        or instrument.api_family != "info"
        or instrument.dex_namespace != "default"
        or instrument.base.asset_id != "BTC"
        or instrument.quote.asset_id != "USDT"
        or instrument.settlement is None
        or instrument.settlement.ticker != "USDC"
        or instrument.metadata_status != "verified"
        or instrument.status != "active"
        or instrument.data_access in ("blocked", "unsupported")
        or instrument.quantity_unit != "base"
        or instrument.inverse
        or instrument.contract_multiplier != Decimal(1)
        or instrument.contract_value_currency != "BTC"
        or instrument.settlement_conversion != "quanto_no_fx"
        or instrument.contract_specification_source != CONTRACT_SPECIFICATION_SOURCE
        or instrument.constraints.price_rule != "hyperliquid_significant_digits"
        or instrument.metadata_source != INFO_URL
        or instrument.metadata_asof_wall_ns <= 0
    ):
        raise _InsufficientEvidence("unsupported_btc_metadata")
    if any(dict(spec.adapter_config).get("dex", "") for spec in candidates):
        raise _InsufficientEvidence("unsupported_namespace")
    return book, trade


@dataclass
class _Range:
    first: int | None = None
    last: int | None = None
    minimum: int | None = None
    maximum: int | None = None
    missing: int = 0
    regressions: int = 0

    def observe(self, value: int | None) -> None:
        if value is None:
            self.missing += 1
            return
        if self.first is None:
            self.first = value
        if self.last is not None and value < self.last:
            self.regressions += 1
        self.last = value
        self.minimum = value if self.minimum is None else min(self.minimum, value)
        self.maximum = value if self.maximum is None else max(self.maximum, value)

    def report(self) -> dict[str, int | None]:
        return {
            "first": self.first,
            "last": self.last,
            "min": self.minimum,
            "max": self.maximum,
            "missing": self.missing,
            "regressions": self.regressions,
        }


@dataclass
class _StreamAudit:
    deliveries: int = 0
    events: int = 0
    receive_mono: _Range = field(default_factory=_Range)
    receive_wall: _Range = field(default_factory=_Range)
    exchange_wall: _Range = field(default_factory=_Range)
    epochs: int = 0
    identity: tuple[int, str] | None = None
    modes: Counter[str] = field(default_factory=Counter)

    def observe(self, batch: RecordedBatch) -> bool:
        first = batch.events[0]
        identity = (first.connection_epoch, str(first.segment_id))
        changed = self.identity is not None and self.identity != identity
        if self.identity != identity:
            self.epochs += 1
        self.identity = identity
        self.deliveries += 1
        self.events += len(batch.events)
        self.receive_mono.observe(first.receive_mono_ns)
        self.receive_wall.observe(first.receive_wall_ns)
        self.modes[first.source_mode] += 1
        for event in batch.events:
            self.exchange_wall.observe(event.exchange_event_wall_ns)
        return changed

    def report(self) -> dict[str, object]:
        return {
            "deliveries": self.deliveries,
            "events": self.events,
            "epoch_segments": self.epochs,
            "source_modes": dict(sorted(self.modes.items())),
            "receive_monotonic_ns": self.receive_mono.report(),
            "receive_wall_ns": self.receive_wall.report(),
            "exchange_wall_ns": self.exchange_wall.report(),
        }


class _Audit:
    def __init__(
        self, book: StreamSpec, trades: StreamSpec, provenance: _Provenance
    ) -> None:
        # Recorded trade exclusions are authoritative. This scoped projection
        # does not infer hidden global dedup history or reorder receive ordinals.
        self.projection = RecordingProjection((book, trades))
        self.provenance = provenance
        self.book_spec = book
        self.trade_spec = trades
        self.streams = {
            book.stream_id: _StreamAudit(),
            trades.stream_id: _StreamAudit(),
        }
        self.clock = ReplayClock()
        self.study = DepthStudy()
        self.counts: Counter[str] = Counter()
        self.boundaries: Counter[str] = Counter()
        self.receive_mono = _Range()
        self.receive_wall = _Range()
        self.ordinals = _Range()
        self.frontier = _Range()
        self.bid_levels = _Range()
        self.ask_levels = _Range()
        self.last_delivery = 0
        self.fenced = False

    def _loss(self, event: EventEnvelope) -> str | None:
        payload = event.payload
        selected = event.stream_id in self.streams
        if isinstance(payload, Gap):
            self.counts["gap_events_all_streams"] += 1
            relevant = (
                selected
                or not payload.affected_streams
                or any(stream in self.streams for stream in payload.affected_streams)
            )
            if relevant:
                self.counts["gap_events_selected_scope"] += 1
                self.counts["capture_loss_events"] += int(payload.capture_lost)
                self.counts["continuity_loss_events"] += int(payload.continuity_lost)
                if payload.capture_lost:
                    self.fenced = True
                if payload.capture_lost or payload.continuity_lost:
                    return "gap"
        if selected and isinstance(payload, Control):
            self.counts["control_" + payload.kind] += 1
            if payload.kind in ("reset", "disconnect", "rejection", "source_change"):
                if payload.kind == "rejection":
                    self.fenced = True
                if (
                    payload.kind == "source_change"
                    and payload.detail == "capture_incomplete"
                ):
                    self.fenced = True
                    self.counts["capture_incomplete_controls"] += 1
                return payload.kind
            if payload.reason_code == "duplicate_trade":
                self.counts["duplicate_trade_exclusions"] += 1
            elif payload.reason_code == "unaccepted_trade_sequence":
                self.counts["unaccepted_trade_exclusions"] += 1
        return None

    def observe(self, reader: RecordingReader, batch: RecordedBatch) -> None:
        if not batch.events or batch.delivery_index != self.last_delivery + 1:
            raise RecordingError("invalid_delivery_sequence")
        first = batch.events[0]
        previous = self.clock.reading
        self.clock.advance(first)  # EVERY delivery, including unrelated controls.
        now = self.clock.reading
        if now is None:
            raise RuntimeError("missing_replay_clock")
        self.last_delivery = batch.delivery_index
        self.receive_mono.observe(first.receive_mono_ns)
        self.receive_wall.observe(first.receive_wall_ns)
        self.ordinals.observe(first.ingest_ordinal)
        self.frontier.observe(now.mono_ns)
        self.counts["events_all_streams"] += len(batch.events)
        boundary: str | None = None
        if previous is not None and previous.clock_id != now.clock_id:
            boundary = "clock_change"
            self.fenced = True
        for event in batch.events:
            loss = self._loss(event)
            if loss is not None:
                boundary = boundary or loss
        snapshot: Snapshot | None = None
        trades = 0
        frame = None
        if not is_local_control(first):
            frame = reader.raw_frame(first.stream_id, first.ingest_ordinal)
            if frame is None:
                raise RecordingError("missing_verified_raw_provenance")
        self.provenance.observe(batch, frame)
        audit = self.streams.get(first.stream_id)
        if audit is not None:
            if audit.observe(batch):
                boundary = boundary or "epoch_or_segment"
            if frame is not None:
                protocol_pong = (
                    frame.transport == "local"
                    and frame.endpoint_id == "ws_pong"
                    and len(batch.events) == 1
                    and first.payload == Control("heartbeat", "ws_pong")
                )
                if frame.transport not in ("ws", "synthetic") and not protocol_pong:
                    self.counts["unsupported_transport_deliveries"] += 1
                    self.fenced = True
                    boundary = boundary or "unsupported_transport"
            delivered = self.projection.apply_batch(batch)
            reduction = self.projection.last_reduction
            accepted_trades = (
                {
                    event.order_key
                    for event in reduction.events
                    if isinstance(event.payload, Trade)
                }
                if reduction is not None and reduction.recovery is None
                else set()
            )
            reducer = self.projection.reducers[first.stream_id]
            acceptable_mode = first.source_mode == "ws_snapshot"
            if not acceptable_mode:
                self.counts["unsupported_mode_deliveries"] += 1
                boundary = boundary or "unsupported_source_mode"
                self.fenced = True
            invalid = (
                reduction is not None
                and reduction.recovery is not None
                or reducer.quality.integrity == "invalid"
                or reducer.epoch != first.connection_epoch
                or reducer.segment_id != first.segment_id
                or not reducer.quality.capture_complete
            )
            updates = sum(isinstance(event.payload, BookUpdate) for event in delivered)
            self.counts["book_update_events"] += updates
            if invalid:
                self.counts["invalid_reducer_deliveries"] += 1
                boundary = boundary or "invalid_reducer"
                # Expected loss controls invalidate their reducer, not the audit.
                if updates or any(
                    isinstance(event.payload, Trade) for event in delivered
                ):
                    self.fenced = True
            for event in delivered:
                payload = event.payload
                if (
                    not isinstance(payload, (BookUpdate, Trade, Control, Gap))
                    or isinstance(payload, BookUpdate)
                    and (
                        first.stream_id != self.book_spec.stream_id
                        or payload.kind != "snapshot"
                    )
                ):
                    self.counts["unsupported_payload_exclusions"] += 1
                    self.fenced = True
                    boundary = boundary or "unsupported_payload"
                if isinstance(payload, BookUpdate) and payload.reset_reason is not None:
                    boundary = boundary or "snapshot_reset"
                if isinstance(payload, Trade):
                    self.counts["trade_events"] += 1
                    if event.order_key not in accepted_trades:
                        self.counts["reducer_rejected_trade_exclusions"] += 1
                        self.fenced = True
                        boundary = boundary or "rejected_trade"
                        continue
                    try:
                        validate_price(self.trade_spec.instrument, payload.price)
                        self.trade_spec.instrument.validate_quantity(payload.quantity)
                    except (ValueError, ArithmeticError):
                        self.counts["invalid_trade_value_exclusions"] += 1
                        self.fenced = True
                        boundary = boundary or "invalid_trade_value"
                        continue
                    if payload.is_subscription_history:
                        self.counts["subscription_history_exclusions"] += 1
                    elif (
                        first.stream_id != self.trade_spec.stream_id
                        or payload.quantity_unit
                        != self.trade_spec.instrument.quantity_unit
                    ):
                        self.counts["unsupported_trade_exclusions"] += 1
                        self.fenced = True
                        boundary = boundary or "unsupported_trade"
                    elif not invalid and acceptable_mode and boundary is None:
                        trades += 1
                    else:
                        self.counts["ineligible_trade_exclusions"] += 1
            if updates:
                book = reducer.book
                if (
                    first.stream_id == self.book_spec.stream_id
                    and not invalid
                    and acceptable_mode
                    and book is not None
                    and book.quality.integrity == "valid"
                    and book.quality.lifecycle == "live"
                    and book.asof == batch.events[-1].ref()
                    and book.metadata_version
                    == self.book_spec.instrument.metadata_version
                    and book.quality.clock_id == now.clock_id
                    and now.mono_ns == book.asof.receive_mono_ns
                    and boundary in (None, "snapshot_reset")
                ):
                    snapshot = (
                        tuple((level.price, level.quantity) for level in book.bids),
                        tuple((level.price, level.quantity) for level in book.asks),
                    )
                    self.bid_levels.observe(len(book.bids))
                    self.ask_levels.observe(len(book.asks))
                    self.counts["admitted_book_deliveries"] += 1
                else:
                    self.counts["excluded_book_deliveries"] += 1
                    if first.receive_mono_ns < now.mono_ns:
                        # The study API dates samples by delivery frontier. Do
                        # not retime an older source observation and thereby
                        # extend its strict five-second freshness budget.
                        self.counts["book_receive_behind_frontier_exclusions"] += 1
                    boundary = boundary or "ineligible_book"
            if boundary is not None and trades:
                self.counts["ineligible_trade_exclusions"] += trades
                trades = 0
            self.counts["admitted_nonhistory_trades"] += trades
        else:
            self.counts["unselected_deliveries"] += 1
        if boundary is not None:
            self.boundaries[boundary] += 1
            self.counts["boundary_deliveries"] += 1
        self.study.observe(now.mono_ns, book=snapshot, trades=trades, boundary=boundary)


def audit_capture(path: str | Path) -> dict[str, object]:
    """Verify fully, then stream recorded deliveries; failures publish no partial study."""
    with RecordingReader(path) as reader:
        manifest = reader.manifest
        book, trades = _select(manifest.streams)
        instrument = book.instrument
        provenance = _Provenance(manifest, book, trades)
        audit = _Audit(book, trades, provenance)
        with (reader.path / "manifest.json").open("rb") as handle:
            digest = sha256()
            for chunk in iter(lambda: handle.read(64 * 1024), b""):
                digest.update(chunk)
        for batch in reader.iter_batches():
            audit.observe(reader, batch)
        if audit.last_delivery != manifest.batch_count:
            raise RecordingError("incomplete_delivery_audit")
        study = audit.study.report()
        native_eligible = (
            provenance.native
            and not audit.fenced
            and audit.counts["admitted_book_deliveries"] > 0
            and audit.counts["admitted_nonhistory_trades"] > 0
        )
        return {
            "protocol": PROTOCOL,
            "status": "fenced" if audit.fenced else "audited",
            "integrity_verified": True,
            "native_capture_eligible": native_eligible,
            "synthetic_machinery_only": provenance.synthetic,
            "provenance": provenance.report(),
            "evidence_status": (
                "supported"
                if native_eligible and cast(int, study["fully_supported_origins"]) > 0
                else "insufficient"
            ),
            "study_eligible": native_eligible
            and cast(int, study["fully_supported_origins"]) > 0,
            "research_qualified": False,
            "claim": "data audit only; no signal, forecast, causality, alpha or replay-effect claim",
            "reconstruction": "authoritative normalized deliveries; reducer validated; not raw re-decoded",
            "receipt": {
                "manifest_sha256": digest.hexdigest(),
                "session_id": manifest.session_id,
                "storage_schema_version": manifest.schema_version,
                "wire_schema_version": manifest.wire_schema_version,
                "code_revision_sha256": _digest(manifest.code_revision),
                "provenance_sha256": _digest(manifest.provenance),
                "merge_order": manifest.merge_order,
                "capture_scope": manifest.capture_scope,
                "declared_stream_count": len(manifest.streams),
                "recorded_batch_count": manifest.batch_count,
                "recorded_event_count": manifest.event_count,
                "created_wall_ns": manifest.created_wall_ns,
                "finalized_wall_ns": manifest.finalized_wall_ns,
                "identity_limit": "recorded declarations and integrity hashes are not source authentication",
            },
            "metadata": {
                "instrument_id": str(instrument.instrument_id),
                "metadata_version_sha256": _digest(instrument.metadata_version),
                "metadata_status": instrument.metadata_status,
                "metadata_source": instrument.metadata_source,
                "metadata_asof_wall_ns": instrument.metadata_asof_wall_ns,
                "namespace": "default",
                "market_type": "perpetual",
                "price_unit": "USDT per BTC",
                "quantity_unit": "BTC base",
                "settlement_ticker": "USDC",
                "settlement_asset_sha256": _digest(str(instrument.settlement)),
                "settlement_conversion": instrument.settlement_conversion,
                "contract_multiplier": str(instrument.contract_multiplier),
                "lot_size": str(instrument.lot_size),
                "tick_size": None
                if instrument.tick_size is None
                else str(instrument.tick_size),
                "price_rule": instrument.constraints.price_rule,
            },
            "coverage": {
                "book_stream_sha256": _digest(str(book.stream_id)),
                "trade_stream_sha256": _digest(str(trades.stream_id)),
                "book_adapter_revision": book.adapter_revision,
                "book_config_hash": book.config_hash,
                "trade_adapter_revision": trades.adapter_revision,
                "trade_config_hash": trades.config_hash,
                "subscribed_depth": book.key.depth,
                "effective_native_depth": 5
                if dict(book.key.aggregation).get("fast") == "true"
                else 20,
                "aggregation": dict(book.key.aggregation),
                "observed_bid_levels": audit.bid_levels.report(),
                "observed_ask_levels": audit.ask_levels.report(),
                "full_depth_claim": False,
                "event_ofi_claim": False,
                "unrecorded_history_inferred": False,
                "book_admission": (
                    "fresh validated updates at the receive highwater only; "
                    "lagged source books excluded, never retimed"
                ),
                "book": audit.streams[book.stream_id].report(),
                "trades": audit.streams[trades.stream_id].report(),
            },
            "clocks": {
                "clock_id_sha256": _digest(manifest.clock_id),
                "eligibility": "recorded receive-monotonic highwater in delivery order",
                "wall_alignment_inferred": False,
                "clock_switches": audit.clock.discontinuities,
                "virtual_elapsed_ns": audit.clock.virtual_mono_ns,
                "delivery_first": 1 if audit.last_delivery else None,
                "delivery_last": audit.last_delivery or None,
                "ingest_ordinal": audit.ordinals.report(),
                "source_receive_monotonic_ns": audit.receive_mono.report(),
                "source_receive_wall_ns": audit.receive_wall.report(),
                "eligibility_monotonic_ns": audit.frontier.report(),
            },
            "counts": dict(sorted(audit.counts.items())),
            "loss_boundaries": dict(sorted(audit.boundaries.items())),
            "study": study,
        }


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    if len(arguments) != 1:
        result: dict[str, object] = {
            "protocol": PROTOCOL,
            "status": "failed",
            "error": "usage: python -m tools.qualify_depth CAPTURE",
            "native_capture_eligible": False,
            "research_qualified": False,
        }
        code = 2
    else:
        try:
            result = audit_capture(arguments[0])
            code = 0 if result["status"] == "audited" else 1
        except _InsufficientEvidence as exc:
            # These fixed protocol reasons follow successful capture verification.
            result = {
                "protocol": PROTOCOL,
                "status": "insufficient",
                "evidence_status": "insufficient",
                "error": str(exc),
                "integrity_verified": True,
                "native_capture_eligible": False,
                "research_qualified": False,
            }
            code = 1
        except (RecordingError, OSError, sqlite3.Error) as exc:
            # Known storage failures publish no partial study or private paths.
            # Unexpected programming errors must propagate, not masquerade as
            # corrupt captures or insufficient research evidence.
            unavailable = isinstance(exc, OSError)
            result = {
                "protocol": PROTOCOL,
                "status": "failed",
                "evidence_status": "unavailable"
                if unavailable
                else "corrupt_or_unverifiable",
                "error": "capture_unavailable"
                if unavailable
                else "capture_verification_failed",
                "integrity_verified": False,
                "native_capture_eligible": False,
                "research_qualified": False,
            }
            code = 1
    sys.stdout.write(json.dumps(result, sort_keys=True, allow_nan=False) + "\n")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
