"""Independent producer/consumer persistence and quarantine adversaries."""

from hashlib import sha256
import itertools
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from threading import Event as ThreadEvent
from threading import Thread, local
import time
from types import SimpleNamespace
import weakref

import pytest

from src.workstation.f10 import ledger, market
from src.workstation.f10.ledger import Limits, record, recover
from src.workstation.f10.schema import (
    END,
    MS,
    SECOND,
    STEP,
    EvidenceError,
    Health,
    Mark,
    ProducerEnd,
    Review,
    Work,
    canonical,
    decode_event,
    encode_event,
    witnessed,
)
from tools.flow_fixtures import book, fixture, trade


def _small_session():
    """Real cold prefix, then explicitly unwitnessed inputs, not invented work."""
    _, events = fixture("cold")
    health_seq = {}
    for event in events:
        if event.lo >= 141 * SECOND:
            break
        if isinstance(event, Health):
            health_seq[event.channel] = event.seq
        yield event
    for j in range(15, 360):
        cut = j * STEP
        yield Work(cut + 50 * MS, cut + 50 * MS, j, cut + 20 * MS)
        yield Mark(cut + 270 * MS, cut + 270 * MS, j)
    for channel in ("book", "tape"):
        yield Health(END, END, channel, 1, health_seq[channel] + 1, "close")


def _sparse_session():
    """Witness every job and mark without renewing unavailable tail inputs."""
    yield Health(0, 0, "book", 1, 1, "open")
    yield Health(0, 0, "tape", 1, 1, "open")
    yield Work(50 * MS, 50 * MS, 0, 20 * MS)
    yield book(100 * MS, 1)
    yield Mark(270 * MS, 270 * MS, 0)
    yield trade(300 * MS, 1)
    for j in range(1, 360):
        cut = j * STEP
        yield Work(cut + 50 * MS, cut + 50 * MS, j, cut + 20 * MS)
        yield Mark(cut + 270 * MS, cut + 270 * MS, j)
    for channel in ("book", "tape"):
        yield Health(END, END, channel, 1, 2, "close")


@pytest.fixture(scope="module")
def sparse_sealed(tmp_path_factory):
    plan, _ = fixture("cold")
    directory = tmp_path_factory.mktemp("f10-sparse-ledger") / "attempt"
    run, metrics = record(
        directory, plan, witnessed(plan, _sparse_session()), pull=True
    )
    assert metrics["sealed"]
    return directory, run


@pytest.fixture(scope="module")
def sealed(tmp_path_factory):
    directory = tmp_path_factory.mktemp("f10-ledger") / "attempt"
    plan, _ = fixture("cold")
    run, metrics = record(directory, plan, witnessed(plan, _small_session()), pull=True)
    assert metrics["sealed"] is True
    assert metrics["records"] == run.events
    assert metrics["peak_items"] >= 1
    assert metrics["bytes_written"] > 0
    assert metrics["physical_bytes"] > 0
    assert metrics["work_ack_latency_ns"]["samples"] > 0
    assert metrics["durability_boundary"] == "batch_fsync"
    assert not run.issues
    assert all(row.decision is not None for row in run.rows)
    first_trigger = run.rows[13].decision
    assert first_trigger is not None
    assert first_trigger.trigger_status in ("buy", "sell")
    assert run.rows[13].joint
    terminal = json.loads((directory / "source-terminal.json").read_bytes())
    assert terminal["highwater"]["work"] == terminal["highwater"]["mark"] == 360
    return directory, run


def _clone(sealed, tmp_path):
    path = tmp_path / "attempt"
    shutil.copytree(sealed[0], path)
    return path


def _flip_field(path, field):
    with path.open("r+b") as file:
        header = bytearray(file.read(ledger._HEADER.size))
        header[{"seq": 4, "crc": 12, "hash": 16}[field]] ^= 1
        file.seek(0)
        file.write(header)


def _remove_source_health(path):
    source = path / "source.bin"
    replacement = path / "source-replacement"
    removed = False
    with source.open("rb") as original, replacement.open("wb") as output:
        while header := original.read(ledger._HEADER.size):
            assert len(header) == ledger._HEADER.size
            length, _, _, _ = ledger._HEADER.unpack(header)
            payload = original.read(length)
            assert len(payload) == length
            # Removing one late renewal leaves every quote and trade intact.
            if not removed and b'"kind":"renew"' in payload:
                removed = True
                continue
            output.write(header)
            output.write(payload)
    assert removed
    os.replace(replacement, source)


def _truncate_last_frame(path):
    with path.open("r+b") as file:
        last = 0
        while header := file.read(ledger._HEADER.size):
            assert len(header) == ledger._HEADER.size
            last = file.tell() - ledger._HEADER.size
            length, _, _, _ = ledger._HEADER.unpack(header)
            file.seek(length, os.SEEK_CUR)
        file.truncate(last)


def test_full_cold_roundtrip(tmp_path):
    plan, events = fixture("cold")
    directory = tmp_path / "cold"
    original, metrics = record(directory, plan, events, pull=True)
    assert metrics["sealed"]
    assert not original.issues
    assert len(original.rows) == 360
    assert all(row.decision is not None for row in original.rows)
    assert (
        sum(
            row.decision is not None and row.decision.trigger_status in ("buy", "sell")
            for row in original.rows
        )
        == 20
    )
    assert metrics["ack_latency_ns"]["samples"] == original.events
    assert metrics["unacknowledged_items"] == metrics["unacknowledged_bytes"] == 0
    assert recover(directory) == (
        original,
        {"sealed": True, "records": original.events},
    )


def test_exact_seal_and_read_only_recovery(sealed):
    directory, original = sealed
    before = {
        name: (directory / name).stat().st_mtime_ns
        for name in ("source.bin", "consumer.bin", "binding.json")
    }
    recovered, metrics = recover(directory)
    assert metrics == {"sealed": True, "records": original.events}
    assert recovered == original
    assert before == {name: (directory / name).stat().st_mtime_ns for name in before}


@pytest.mark.parametrize("lane", ["source", "consumer"])
@pytest.mark.parametrize("field", ["seq", "crc", "hash"])
def test_frame_integrity_mutations_quarantine(sealed, tmp_path, lane, field):
    directory = _clone(sealed, tmp_path)
    _flip_field(directory / f"{lane}.bin", field)
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "binding_mismatch" in run.issues or f"{lane}_corrupt" in run.issues
    assert len(run.rows) == 360


def test_missing_health_transition_not_hidden_by_intact_deliveries(sealed, tmp_path):
    directory = _clone(sealed, tmp_path)
    _remove_source_health(directory)
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "source_terminal" in run.issues
    assert len(run.rows) == 360


@pytest.mark.parametrize("lane", ["source", "consumer"])
def test_asymmetric_tail_never_manufactures_decisions(sealed, tmp_path, lane):
    directory = _clone(sealed, tmp_path)
    _truncate_last_frame(directory / f"{lane}.bin")
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "asymmetric_prefix" in run.issues
    assert 0 <= metrics["records"] < sealed[1].events
    assert len(run.rows) == 360
    assert sum(
        row.decision is not None and row.decision.trigger_status in ("buy", "sell")
        for row in run.rows
    ) == sum(
        row.decision is not None and row.decision.trigger_status in ("buy", "sell")
        for row in sealed[1].rows
    )


@pytest.mark.parametrize(
    "name",
    ["binding.json", "source-terminal.json", "consumer-terminal.json", "failure.json"],
)
def test_missing_terminal_binding_or_metadata_quarantines(sealed, tmp_path, name):
    directory = _clone(sealed, tmp_path)
    (directory / name).unlink()
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert len(run.rows) == 360
    assert run.issues


def test_missing_binding_preserves_triggered_prefix(sealed, tmp_path):
    directory = _clone(sealed, tmp_path)
    (directory / "binding.json").unlink()
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "binding_missing" in run.issues
    assert [row.decision for row in run.rows] == [
        row.decision for row in sealed[1].rows
    ]
    assert not any(row.joint for row in run.rows)


def test_changed_policy_or_terminal_bytes_cannot_be_sealed(sealed, tmp_path):
    directory = _clone(sealed, tmp_path)
    path = directory / "plan.json"
    metadata = json.loads(path.read_bytes())
    metadata["policy"]["protocol"] = "mutated"
    path.write_bytes(
        json.dumps(metadata, sort_keys=True, separators=(",", ":")).encode("ascii")
    )
    with pytest.raises(EvidenceError, match="plan_invalid"):
        recover(directory)

    other = _clone(sealed, tmp_path / "different")
    path = other / "source-terminal.json"
    terminal = json.loads(path.read_bytes())
    terminal["highwater"]["health_book"] += 1
    path.write_bytes(
        json.dumps(terminal, sort_keys=True, separators=(",", ":")).encode("ascii")
    )
    run, metrics = recover(other)
    assert not metrics["sealed"]
    assert "source_terminal" in run.issues


def test_reserved_failure_record_exact_length(sealed, tmp_path):
    directory = _clone(sealed, tmp_path)
    path = directory / "failure.json"
    with path.open("r+b") as file:
        file.truncate(4095)
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "failure_record" in run.issues


def test_missing_plan_metadata_cannot_invent_session(sealed, tmp_path):
    directory = _clone(sealed, tmp_path)
    (directory / "plan.json").unlink()
    with pytest.raises(EvidenceError, match="plan_missing"):
        recover(directory)


@pytest.mark.parametrize(
    "limits,stall,reason",
    [
        (Limits(items=1), 0.03, "writer_items"),
        (Limits(bytes=1), 0.03, "writer_bytes"),
        (Limits(age_ns=1_000_000), 0.03, "writer_age"),
    ],
)
def test_stalled_writer_refuses_count_bytes_and_inflight_age(
    tmp_path, limits, stall, reason
):
    plan, events = fixture("cold")
    run, metrics = record(
        tmp_path / "attempt",
        plan,
        itertools.islice(events, 3),
        limits=limits,
        stall=stall,
        pull=False,
    )
    assert metrics["sealed"] is False
    assert reason in run.issues
    assert len(run.rows) == 360
    assert recover(tmp_path / "attempt")[1]["sealed"] is False
    assert (tmp_path / "attempt" / "failure.json").stat().st_size == 4096


def test_exclusive_private_directory_never_overwrites(sealed):
    directory, run = sealed
    plan, events = fixture("cold")
    with pytest.raises(FileExistsError):
        record(directory, plan, itertools.islice(events, 1))
    assert recover(directory)[0] == run


@pytest.mark.parametrize(
    "values",
    [
        {"items": True},
        {"items": 4097},
        {"items": 1.0},
        {"bytes": 16 * 1024 * 1024 + 1},
        {"age_ns": 2_000_000_001},
        {"age_ns": float("inf")},
        {"age_ns": -1},
    ],
)
def test_limits_cannot_disable_finite_reservations(values):
    with pytest.raises(ValueError, match="invalid ledger limits"):
        Limits(**values)


@pytest.mark.parametrize("stall", [True, float("nan"), float("inf"), 60.01, -1])
def test_invalid_stall_cannot_create_attempt(tmp_path, stall):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    with pytest.raises(ValueError, match="invalid ledger configuration"):
        record(directory, plan, (), stall=stall)
    assert not directory.exists()


@pytest.mark.parametrize("pull", [None, 0, 1, "true"])
def test_invalid_pull_cannot_create_attempt(tmp_path, pull):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    with pytest.raises(ValueError, match="invalid ledger configuration"):
        record(directory, plan, (), pull=pull)
    assert not directory.exists()


def _capture_writer(monkeypatch):
    writers = []

    class CapturedWriter(ledger._Writer):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            writers.append(self)

    monkeypatch.setattr(ledger, "_Writer", CapturedWriter)
    return writers


@pytest.mark.parametrize(
    "failure", [RuntimeError("private guard context"), KeyboardInterrupt()]
)
def test_input_failure_closes_writer_and_reserves_failure(
    tmp_path, monkeypatch, failure
):
    writers = _capture_writer(monkeypatch)
    plan, events = fixture("cold")
    directory = tmp_path / "attempt"

    def broken():
        yield next(iter(events))
        raise failure

    if isinstance(failure, KeyboardInterrupt):
        with pytest.raises(KeyboardInterrupt):
            record(directory, plan, broken())
        reason = "interrupted"
    else:
        run, metrics = record(directory, plan, broken())
        reason = "producer_error"
        assert reason in run.issues
        assert metrics["sealed"] is False
        assert len(run.rows) == 360
    writer = writers[0]
    assert writer.finished
    assert not writer.thread.is_alive()
    assert all(file.closed for file in writer.files.values())
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": reason,
    }
    assert (directory / "failure.json").stat().st_size == 4096
    assert not (directory / "binding.json").exists()
    assert recover(directory)[1]["sealed"] is False


def test_producer_failure_preserves_earlier_trigger_without_inventing_work(tmp_path):
    plan, events = fixture("cold")

    def broken():
        for event in events:
            if isinstance(event, Work) and event.j == 14:
                raise RuntimeError("guard sampler refused admission")
            yield event

    directory = tmp_path / "attempt"
    run, metrics = record(directory, plan, broken(), pull=True)
    assert not metrics["sealed"]
    assert "producer_error" in run.issues
    decision = run.rows[13].decision
    assert decision is not None
    assert decision.trigger_status in ("buy", "sell")
    assert all(row.decision is None for row in run.rows[14:])
    assert not any(row.joint for row in run.rows)
    restored, recovered = recover(directory)
    assert not recovered["sealed"]
    assert [row.decision for row in restored.rows] == [row.decision for row in run.rows]


def test_partial_writer_open_failure_closes_already_open_stream(tmp_path, monkeypatch):
    create = ledger._create
    opened = []

    def partial_create(path):
        if path.name == "consumer.bin":
            raise OSError("private open failure")
        file = create(path)
        if path.name == "source.bin":
            opened.append(file)
        return file

    monkeypatch.setattr(ledger, "_create", partial_create)
    plan, events = fixture("cold")
    directory = tmp_path / "attempt"
    run, metrics = record(directory, plan, itertools.islice(events, 1))
    assert "writer_error" in run.issues
    assert not metrics["sealed"]
    assert opened and all(file.closed for file in opened)
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "writer_error",
    }


def test_iterable_initialization_failure_still_releases_writer(tmp_path, monkeypatch):
    writers = _capture_writer(monkeypatch)
    plan, _ = fixture("cold")

    class BrokenIterable:
        def __iter__(self):
            raise RuntimeError("guard sampler startup failed")

    run, metrics = record(tmp_path / "attempt", plan, BrokenIterable())
    assert "producer_error" in run.issues
    assert not metrics["sealed"]
    assert metrics["records"] == 0
    assert writers[0].finished
    assert all(file.closed for file in writers[0].files.values())


@pytest.mark.parametrize(
    "error", [OSError("private path"), RuntimeError("private writer context")]
)
def test_worker_failure_retains_unacknowledged_reservations(
    tmp_path, monkeypatch, error
):
    create = ledger._create

    class FailedFile:
        def __init__(self, file):
            self.file = file

        def write(self, data):
            raise error

        def __getattr__(self, name):
            return getattr(self.file, name)

    def failed_create(path):
        file = create(path)
        return FailedFile(file) if path.name == "source.bin" else file

    monkeypatch.setattr(ledger, "_create", failed_create)
    writers = _capture_writer(monkeypatch)
    plan, events = fixture("cold")
    directory = tmp_path / "attempt"
    run, metrics = record(directory, plan, itertools.islice(events, 1))
    assert "writer_error" in run.issues
    assert not metrics["sealed"]
    assert metrics["records"] == 0
    assert metrics["bytes_written"] == 0
    assert metrics["unacknowledged_items"] > 0
    assert metrics["unacknowledged_bytes"] > 0
    assert writers[0].finished
    assert all(file.closed for file in writers[0].files.values())
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "writer_error",
    }


def test_long_simulated_stall_expires_once_and_releases_worker(tmp_path, monkeypatch):
    writers = _capture_writer(monkeypatch)
    plan, events = fixture("cold")
    started = time.monotonic()
    run, metrics = record(
        tmp_path / "attempt",
        plan,
        itertools.islice(events, 3),
        limits=Limits(age_ns=10_000_000),
        stall=60,
        pull=False,
    )
    assert time.monotonic() - started < 1
    assert "writer_age" in run.issues
    assert not metrics["sealed"]
    assert metrics["max_age_ns"] >= 10_000_000
    assert metrics["bytes_written"] == 0
    assert metrics["unacknowledged_items"] > 0
    assert metrics["unacknowledged_bytes"] > 0
    assert writers[0].finished
    assert not writers[0].thread.is_alive()
    assert all(file.closed for file in writers[0].files.values())


def test_stuck_writer_timeout_never_closes_owned_streams_or_seals(
    tmp_path, monkeypatch
):
    release = ThreadEvent()
    entered = ThreadEvent()
    original_run = ledger._Writer._run

    def stuck(self):
        entered.set()
        release.wait()
        original_run(self)

    monkeypatch.setattr(ledger._Writer, "_run", stuck)
    writers = _capture_writer(monkeypatch)
    plan, events = fixture("cold")
    directory = tmp_path / "attempt"
    try:
        started = time.monotonic()
        run, metrics = record(
            directory,
            plan,
            itertools.islice(events, 1),
            limits=Limits(age_ns=10_000_000),
            pull=False,
        )
        assert entered.is_set()
        assert time.monotonic() - started < 1
        writer = writers[0]
        assert writer.thread.is_alive()
        assert all(not file.closed for file in writer.files.values())
        assert not metrics["sealed"]
        assert not metrics["writer_finished"]
        assert metrics["unacknowledged_items"] == 2
        assert metrics["unacknowledged_bytes"] == writer.used_bytes > 0
        assert "writer_age" in run.issues
        assert not (directory / "binding.json").exists()
        assert not (directory / "source-terminal.json").exists()
        assert (
            json.loads((directory / "failure.json").read_bytes())["status"] == "failed"
        )
    finally:
        release.set()
        for writer in writers:
            writer.thread.join(1)
    assert writer.finished
    assert all(file.closed for file in writer.files.values())
    assert writer.used_bytes == metrics["unacknowledged_bytes"]
    assert recover(directory)[1]["sealed"] is False


@pytest.mark.parametrize("elapsed,admitted", [(99, True), (100, False), (101, False)])
def test_oldest_reservation_age_boundary(tmp_path, monkeypatch, elapsed, admitted):
    release = ThreadEvent()
    original_run = ledger._Writer._run

    def paused(self):
        release.wait()
        original_run(self)

    monkeypatch.setattr(ledger._Writer, "_run", paused)
    writer = ledger._Writer(tmp_path, Limits(age_ns=100), 0)
    try:
        clock = [1_000]
        with monkeypatch.context() as local:
            local.setattr(
                ledger, "time", SimpleNamespace(monotonic_ns=lambda: clock[0])
            )
            writer.offer("source", b"first")
            clock[0] += elapsed
            if admitted:
                writer.offer("consumer", b"second")
                assert writer.used_bytes == 11
            else:
                with pytest.raises(EvidenceError, match="writer_age"):
                    writer.offer("consumer", b"second")
                assert writer.used_bytes == 5
            assert writer.max_age_ns == elapsed
            assert len(writer.pending) == (2 if admitted else 1)
    finally:
        release.set()
        with pytest.raises(EvidenceError, match="writer_age"):
            writer.close()
        writer.thread.join(1)
    assert all(file.closed for file in writer.files.values())


@pytest.mark.parametrize("kind", ["items", "bytes"])
def test_capacity_includes_write_inflight_until_durable_ack(
    tmp_path, monkeypatch, kind
):
    entered = ThreadEvent()
    release = ThreadEvent()
    create = ledger._create

    class BlockedFile:
        def __init__(self, file):
            self.file = file

        def write(self, data):
            entered.set()
            release.wait()
            return self.file.write(data)

        def __getattr__(self, name):
            return getattr(self.file, name)

    def blocked_create(path):
        file = create(path)
        return BlockedFile(file) if path.name == "source.bin" else file

    monkeypatch.setattr(ledger, "_create", blocked_create)
    limits = Limits(items=1) if kind == "items" else Limits(bytes=4)
    writer = ledger._Writer(tmp_path, limits, 0)
    try:
        writer.offer("source", b"1234")
        assert entered.wait(1)
        with pytest.raises(EvidenceError, match=f"writer_{kind}"):
            writer.offer("consumer", b"x")
        assert len(writer.pending) == 1
        assert not writer.waiting
        assert writer.used_bytes == 4
        assert writer.peak_items == 1
        assert writer.peak_bytes == 4
    finally:
        release.set()
        with pytest.raises(EvidenceError, match=f"writer_{kind}"):
            writer.close()
        writer.thread.join(1)
    assert writer.used_bytes == 4
    assert writer.latency.samples == 0


@pytest.mark.parametrize("pull", [False, True])
def test_pull_waits_before_source_advance_but_pressure_refuses(
    tmp_path, monkeypatch, pull
):
    release = ThreadEvent()
    writers = []
    consumed = []

    class GatedWriter(ledger._Writer):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            writers.append(self)

        def _run(self):
            release.wait()
            super()._run()

        def wait_for_credit(self, *, cancelled=None):
            with self.cv:
                if self.pending:
                    release.set()
                super().wait_for_credit(cancelled=cancelled)

        def offer(self, *args, **kwargs):
            try:
                super().offer(*args, **kwargs)
            except EvidenceError:
                release.set()
                raise

    monkeypatch.setattr(ledger, "_Writer", GatedWriter)
    plan, _ = fixture("cold")
    events = tuple(witnessed(plan, _sparse_session()))

    def source():
        for event in events:
            if pull:
                with writers[0].cv:
                    assert not writers[0].pending
            consumed.append(event)
            yield event

    directory = tmp_path / "attempt"
    try:
        run, metrics = record(
            directory, plan, source(), limits=Limits(items=2), pull=pull
        )
        assert metrics["sealed"] is pull
        assert metrics["pull"] is pull
        assert metrics["peak_items"] == 2
        if pull:
            assert consumed == list(events)
            assert metrics["pull_wait_count"] >= 1
            assert metrics["pull_wait_ns"] > 0
            assert not run.issues
            assert metrics["records"] == run.events == len(events)
            assert sum(isinstance(event, Work) for event in consumed) == 360
            assert sum(isinstance(event, Mark) for event in consumed) == 360
            assert len(run.rows) == 360
            for j, row in enumerate(run.rows):
                assert row.j == j
                assert row.decision is not None
                assert row.decision.j == j
                assert row.decision.input_status == "unknown"
                assert row.decision.inputs == row.decision.ready == ()
                assert row.decision.compute_status == "not_completed"
                assert row.decision.trigger_status == "unclassified"
                assert row.decision.shadow_status == "not_applicable"
                assert row.decision.x is None
                assert row.entry is not None
                assert row.entry.cut == j * STEP + 250 * MS
                assert not row.q and not row.joint
                assert row.y is None
                assert row.scored == ()
                assert row.outcome_status == (
                    "right_censored" if j == 359 else "missing"
                )
            assert metrics["ack_latency_ns"]["samples"] == len(events)
            restored, recovery = recover(directory)
            assert recovery["sealed"] is True
            assert recovery["records"] == len(events)
            assert restored == run
        else:
            assert consumed == list(events[:2])
            assert "writer_items" in run.issues
            assert metrics["pull_wait_count"] == metrics["pull_wait_ns"] == 0
            assert metrics["unacknowledged_items"] == 2
            assert metrics["ack_latency_ns"]["samples"] == 0
            assert not (directory / "binding.json").exists()
    finally:
        release.set()
        for writer in writers:
            writer.thread.join(1)


def test_terminal_health_cannot_seal_missing_job_witnesses(tmp_path):
    plan, _ = fixture("cold")
    events = tuple(
        event
        for event in _sparse_session()
        if not isinstance(event, (Work, Mark)) or event.j == 0
    )
    directory = tmp_path / "attempt"
    run, metrics = record(directory, plan, events, pull=True)
    assert metrics["sealed"] is False
    assert metrics["records"] == run.events == len(events) == 8
    assert metrics["ack_latency_ns"]["samples"] == len(events)
    assert {"missing_work", "missing_mark", "reconciliation"} <= set(run.issues)
    assert len(run.rows) == 360
    assert run.rows[0].decision is not None
    assert run.rows[0].entry is not None
    assert all(row.decision is None for row in run.rows[1:])
    assert all(row.entry is None for row in run.rows[1:])
    assert all(row.y is None and not row.q and not row.joint for row in run.rows)
    assert not (directory / "binding.json").exists()
    restored, recovery = recover(directory)
    assert recovery["sealed"] is False
    assert recovery["records"] == len(events)
    assert restored == run


@pytest.mark.parametrize("kind", ["items", "bytes"])
def test_pull_deadline_counts_write_inflight(tmp_path, monkeypatch, kind):
    entered = ThreadEvent()
    release = ThreadEvent()
    create = ledger._create

    class BlockedFile:
        def __init__(self, file):
            self.file = file

        def write(self, data):
            entered.set()
            release.wait()
            return self.file.write(data)

        def __getattr__(self, name):
            return getattr(self.file, name)

    def blocked_create(path):
        file = create(path)
        return BlockedFile(file) if path.name == "source.bin" else file

    monkeypatch.setattr(ledger, "_create", blocked_create)
    limits = (
        Limits(items=2, age_ns=SECOND)
        if kind == "items"
        else Limits(bytes=len(b"sourceconsumer"), age_ns=SECOND)
    )
    writer = ledger._Writer(tmp_path, limits, 0)
    try:
        with writer.cv:
            writer.offer("source", b"source")
            writer.offer("consumer", b"consumer", started=time.monotonic_ns())
        assert entered.wait(1)
        assert not writer.waiting
        clock = [writer.pending[0].admitted]
        with monkeypatch.context() as local:
            local.setattr(
                ledger, "time", SimpleNamespace(monotonic_ns=lambda: clock[0])
            )

            def expire(timeout):
                assert timeout == 1
                clock[0] += SECOND

            local.setattr(writer.cv, "wait", expire)
            with pytest.raises(EvidenceError, match="writer_age"):
                writer.wait_for_credit()
        assert writer.pull_wait_count == 1
        assert writer.pull_wait_ns == writer.max_age_ns == SECOND
        assert len(writer.pending) == 2
        assert writer.used_bytes == len(b"sourceconsumer")
    finally:
        release.set()
        with pytest.raises(EvidenceError, match="writer_age"):
            writer.close()
        writer.thread.join(1)
    assert writer.finished
    assert writer.latency.samples == 0
    assert all(file.closed for file in writer.files.values())


@pytest.mark.parametrize(
    "limits,reason,offered",
    [
        (Limits(items=1), "writer_items", ["source", "consumer"]),
        (Limits(bytes=1), "writer_bytes", ["source"]),
        (Limits(age_ns=0), "writer_age", ["source"]),
    ],
)
def test_pull_never_retries_a_refused_reservation(
    tmp_path, monkeypatch, limits, reason, offered
):
    release = ThreadEvent()
    writers = []
    attempts = []
    consumed = []

    class GatedWriter(ledger._Writer):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            writers.append(self)

        def _run(self):
            release.wait()
            super()._run()

        def offer(self, lane, *args, **kwargs):
            attempts.append(lane)
            try:
                super().offer(lane, *args, **kwargs)
            except EvidenceError:
                release.set()
                raise

    monkeypatch.setattr(ledger, "_Writer", GatedWriter)
    plan, events = fixture("cold")

    def source():
        for event in events:
            consumed.append(event)
            yield event

    directory = tmp_path / "attempt"
    try:
        run, metrics = record(directory, plan, source(), limits=limits, pull=True)
        assert not metrics["sealed"]
        assert reason in run.issues
        assert attempts == offered
        assert len(consumed) == 1
        assert metrics["pull_wait_count"] == metrics["pull_wait_ns"] == 0
        assert not (directory / "binding.json").exists()
        assert not recover(directory)[1]["sealed"]
    finally:
        release.set()
        for writer in writers:
            writer.thread.join(1)


def test_cancelled_pull_wait_does_not_advance_source_or_seal(tmp_path, monkeypatch):
    release = ThreadEvent()
    writers = []
    consumed = []

    class CancelledWriter(ledger._Writer):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            writers.append(self)

        def _run(self):
            release.wait()
            super()._run()

        def wait_for_credit(self, *, cancelled=None):
            with self.cv:
                if not self.pending:
                    return super().wait_for_credit(cancelled=cancelled)

                def cancel(timeout):
                    raise KeyboardInterrupt

                try:
                    with monkeypatch.context() as local:
                        local.setattr(self.cv, "wait", cancel)
                        super().wait_for_credit(cancelled=cancelled)
                finally:
                    release.set()

    monkeypatch.setattr(ledger, "_Writer", CancelledWriter)
    plan, events = fixture("cold")

    def source():
        for event in events:
            consumed.append(event)
            yield event

    directory = tmp_path / "attempt"
    try:
        with pytest.raises(KeyboardInterrupt):
            record(directory, plan, source(), limits=Limits(items=2), pull=True)
    finally:
        release.set()
        for writer in writers:
            writer.thread.join(1)
    assert len(consumed) == 1
    assert writers[0].pull_wait_count == 1
    assert writers[0].finished
    assert all(file.closed for file in writers[0].files.values())
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "interrupted",
    }
    assert not (directory / "source-terminal.json").exists()
    assert not (directory / "binding.json").exists()
    assert not recover(directory)[1]["sealed"]


@pytest.mark.parametrize("fail_consumer", [False, True])
def test_backlog_batch_acknowledges_only_after_both_lane_fsyncs(
    tmp_path, monkeypatch, fail_consumer
):
    release = ThreadEvent()
    original_run = ledger._Writer._run
    fsync = ledger.os.fsync
    synced = []

    def paused(self):
        release.wait()
        original_run(self)

    monkeypatch.setattr(ledger._Writer, "_run", paused)
    writer = ledger._Writer(tmp_path, Limits(), 0)
    descriptors = {file.fileno(): lane for lane, file in writer.files.items()}

    def sync(fd):
        lane = descriptors[fd]
        with writer.cv:
            assert len(writer.pending) == 512
            assert writer.latency.samples == 0
        synced.append(lane)
        if fail_consumer and lane == "consumer":
            raise OSError("synthetic fsync failure")
        fsync(fd)

    monkeypatch.setattr(ledger.os, "fsync", sync)
    try:
        for i in range(256):
            writer.offer("source", i.to_bytes(2, "big"))
            writer.offer("consumer", i.to_bytes(2, "big"), started=time.monotonic_ns())
        release.set()
        if fail_consumer:
            with pytest.raises(EvidenceError, match="writer_error"):
                writer.close()
            assert len(writer.pending) == 512
            assert writer.used_bytes == 1024
            assert writer.latency.samples == 0
        else:
            writer.close()
            assert not writer.pending
            assert writer.used_bytes == 0
            assert writer.latency.samples == 256
        assert synced == ["source", "consumer"]
        assert writer.bytes_written == 1024
        expected = b"".join(i.to_bytes(2, "big") for i in range(256))
        assert (tmp_path / "source.bin").read_bytes() == expected
        assert (tmp_path / "consumer.bin").read_bytes() == expected
    finally:
        release.set()
        writer.thread.join(1)
    assert writer.finished
    assert all(file.closed for file in writer.files.values())


@pytest.mark.parametrize(
    "name", ["source-terminal.json", "consumer-terminal.json", "binding.json"]
)
@pytest.mark.parametrize("kind", ["float", "bool"])
def test_canonical_metadata_never_equates_integers_with_other_types(
    sealed, tmp_path, name, kind
):
    directory = _clone(sealed, tmp_path)
    path = directory / name
    value = json.loads(path.read_bytes())
    target = value["source"] if name == "binding.json" else value
    if kind == "float":
        target["records"] = float(target["records"])
    elif name == "consumer-terminal.json":
        # Zero is an admissible terminal count, but false is not a count.
        empty = tmp_path / "empty"
        empty.mkdir()
        (empty / "consumer.bin").touch()
        (empty / name).write_bytes(
            canonical(
                {
                    "records": False,
                    "chain": ledger._ZERO,
                    "bytes": 0,
                }
            )
        )
        reader = ledger._Reader(empty, "consumer.bin")
        try:
            assert ledger._terminal(empty, "consumer", reader) is False
        finally:
            reader.close()
        return
    else:
        assert target["highwater"]["generation_book"] == 1
        target["highwater"]["generation_book"] = True
    path.write_bytes(canonical(value))
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert (
        "binding_mismatch"
        if name == "binding.json"
        else name.removesuffix(".json").replace("-", "_")
    ) in run.issues


@pytest.mark.parametrize(
    "counter",
    [
        "events",
        "health_book",
        "delivery_tape",
        "work",
        "mark",
        "producer_end",
        "producer_count",
    ],
)
def test_independent_producer_counter_mutation_rejects_seal(sealed, tmp_path, counter):
    directory = _clone(sealed, tmp_path)
    path = directory / "source-terminal.json"
    terminal = json.loads(path.read_bytes())
    terminal["highwater"][counter] += 1
    path.write_bytes(canonical(terminal))
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "source_terminal" in run.issues
    assert [row.decision for row in run.rows] == [
        row.decision for row in sealed[1].rows
    ]
    assert not any(row.joint for row in run.rows)


@pytest.mark.parametrize(
    "raw",
    [
        b'{"reason":[],"status":"failed"}',
        b'{"reason":{},"status":"failed"}',
        b'{"reason":["writer_error"],"status":"failed"}',
        b'{"reason":"writer_error","status":["failed"]}',
        b'{"reason":"writer_error","status":"failed","extra":0}',
        b'{"reason":' + b"[" * 1200 + b"0" + b"]" * 1200 + b',"status":"failed"}',
    ],
)
def test_malformed_failure_record_is_sanitized(sealed, tmp_path, raw):
    directory = _clone(sealed, tmp_path)
    (directory / "failure.json").write_bytes(raw.ljust(4096, b" "))
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "failure_record" in run.issues
    assert [row.decision for row in run.rows] == [
        row.decision for row in sealed[1].rows
    ]


@pytest.mark.parametrize(
    "name",
    [
        "plan.json",
        "source.bin",
        "consumer.bin",
        "failure.json",
        "source-terminal.json",
        "binding.json",
    ],
)
def test_fifo_evidence_is_rejected_without_waiting_for_a_writer(sealed, tmp_path, name):
    directory = _clone(sealed, tmp_path)
    path = directory / name
    path.unlink()
    os.mkfifo(path, 0o600)
    started = time.monotonic()
    if name == "plan.json":
        with pytest.raises(EvidenceError, match="plan_missing"):
            recover(directory)
    else:
        run, metrics = recover(directory)
        assert not metrics["sealed"]
        assert run.issues
    assert time.monotonic() - started < 5


def _work_after_first_trigger(directory, run):
    first = next(
        row.j
        for row in run.rows
        if row.decision is not None and row.decision.trigger_status in ("buy", "sell")
    )
    reader = ledger._Reader(directory, "source.bin")
    try:
        while (raw := reader.next()) is not None:
            event = decode_event(raw)
            if isinstance(event, Work) and event.j > first:
                return reader.count, event.j
    finally:
        reader.close()
    raise AssertionError("fixture lacks a later Work")


def _rewrite_frame(directory, lane, index, *, discard):
    reader = ledger._Reader(directory, f"{lane}.bin")
    replacement = directory / f"{lane}.replacement"
    root = ledger._ZERO
    count = 0
    try:
        with replacement.open("wb") as output:
            while (payload := reader.next()) is not None:
                if reader.count == index:
                    if discard:
                        continue
                    value = json.loads(payload)
                    value["source_sha256"] = "0" * 64
                    payload = canonical(value)
                count += 1
                frame, root = ledger._frame(count, root, payload)
                output.write(frame)
    finally:
        reader.close()
    os.replace(replacement, directory / f"{lane}.bin")


@pytest.mark.parametrize(
    "lane,discard",
    [("consumer", True), ("source", True), ("consumer", False)],
)
def test_middle_work_loss_or_mismatch_never_recreates_discarded_decisions(
    sealed, tmp_path, lane, discard
):
    directory = _clone(sealed, tmp_path)
    index, j = _work_after_first_trigger(directory, sealed[1])
    _rewrite_frame(directory, lane, index, discard=discard)
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert {"consumer_mismatch", "consumer_invalid"} & set(run.issues)
    assert metrics["records"] == index - 1
    assert [row.decision for row in run.rows[:j]] == [
        row.decision for row in sealed[1].rows[:j]
    ]
    assert any(
        row.decision is not None and row.decision.trigger_status in ("buy", "sell")
        for row in run.rows[:j]
    )
    assert all(row.decision is None for row in run.rows[j:])
    assert not any(row.joint for row in run.rows)


def test_rebuild_cannot_restore_source_only_after_consumer_disappears(
    sealed, tmp_path, monkeypatch
):
    directory = _clone(sealed, tmp_path)
    index, _ = _work_after_first_trigger(directory, sealed[1])
    _rewrite_frame(directory, "consumer", index, discard=False)
    rebuild = ledger._rebuild

    def disappearing_consumer(
        directory, plan, count, source_root, consumer_root, *, cancelled=None
    ):
        (directory / "consumer.bin").unlink()
        return rebuild(
            directory, plan, count, source_root, consumer_root, cancelled=cancelled
        )

    monkeypatch.setattr(ledger, "_rebuild", disappearing_consumer)
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert metrics["records"] == 0
    assert "prefix_changed" in run.issues
    assert all(row.decision is None for row in run.rows)


def _cancel_reader_after(monkeypatch, stopped, count, *, source_pass=1):
    readers = []
    passes = 0

    class CancellingReader(ledger._Reader):
        def __init__(self, directory, name):
            nonlocal passes
            super().__init__(directory, name)
            if name == "source.bin":
                passes += 1
            self.cancel_here = name == "source.bin" and passes == source_pass
            readers.append(self)

        def next(self):
            result = super().next()
            if self.cancel_here and self.count == count:
                stopped.set()
            return result

    monkeypatch.setattr(ledger, "_Reader", CancellingReader)
    return readers


def test_cancelled_validation_stops_before_seal_and_secondary_recovery(
    tmp_path, monkeypatch
):
    stopped = ThreadEvent()
    readers = _cancel_reader_after(monkeypatch, stopped, 9)
    writers = _capture_writer(monkeypatch)
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        record(
            directory,
            plan,
            witnessed(plan, _sparse_session()),
            pull=True,
            cancelled=stopped.is_set,
        )
    assert len(readers) == 2
    assert all(reader.count == 9 for reader in readers)
    assert all(reader.file.closed for reader in readers)
    assert writers[0].finished
    assert all(file.closed for file in writers[0].files.values())
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "host_guard_stop",
    }
    assert not (directory / "binding.json").exists()
    assert (directory / "source-terminal.json").exists()


def test_cancelled_recovery_preserves_sealed_evidence_read_only(sealed, monkeypatch):
    directory, _ = sealed
    before = {
        path.name: (path.stat().st_mtime_ns, path.read_bytes())
        for path in directory.iterdir()
    }
    stopped = ThreadEvent()
    readers = _cancel_reader_after(monkeypatch, stopped, 9)
    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        recover(directory, cancelled=stopped.is_set)
    assert len(readers) == 2
    assert all(reader.count == 9 for reader in readers)
    assert all(reader.file.closed for reader in readers)
    assert before == {
        path.name: (path.stat().st_mtime_ns, path.read_bytes())
        for path in directory.iterdir()
    }


def test_cancellation_in_rebuild_is_not_downgraded_to_prefix_changed(
    sealed, tmp_path, monkeypatch
):
    directory = _clone(sealed, tmp_path)
    index, _ = _work_after_first_trigger(directory, sealed[1])
    _rewrite_frame(directory, "consumer", index, discard=False)
    stopped = ThreadEvent()
    readers = _cancel_reader_after(monkeypatch, stopped, 9, source_pass=2)
    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        recover(directory, cancelled=stopped.is_set)
    assert len(readers) == 4
    assert all(reader.count == 9 for reader in readers[2:])
    assert all(reader.file.closed for reader in readers)


def test_cancelled_failure_scan_persists_guard_without_another_scan(
    tmp_path, monkeypatch
):
    stopped = ThreadEvent()
    readers = _cancel_reader_after(monkeypatch, stopped, 9)
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"

    def failed_source():
        yield from itertools.islice(_sparse_session(), 12)
        raise RuntimeError("synthetic source refusal")

    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        record(directory, plan, failed_source(), pull=True, cancelled=stopped.is_set)
    assert len(readers) == 2
    assert all(reader.count == 9 for reader in readers)
    assert all(reader.file.closed for reader in readers)
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "host_guard_stop",
    }
    assert not (directory / "binding.json").exists()


def test_guard_after_validation_refuses_joint_binding(tmp_path, monkeypatch):
    inspect = ledger._inspect
    stopped = ThreadEvent()
    validations = []

    def stop_after_validation(*args, **kwargs):
        result = inspect(*args, **kwargs)
        assert result[1]["sealed"]
        validations.append(result[1]["records"])
        stopped.set()
        return result

    monkeypatch.setattr(ledger, "_inspect", stop_after_validation)
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        record(
            directory,
            plan,
            witnessed(plan, _sparse_session()),
            pull=True,
            cancelled=stopped.is_set,
        )
    assert len(validations) == 1
    assert validations[0] > 720
    assert not (directory / "binding.json").exists()
    assert json.loads((directory / "failure.json").read_bytes())["reason"] == (
        "host_guard_stop"
    )


def test_cooperative_credit_wait_stops_before_pulling_another_event(
    tmp_path, monkeypatch
):
    stopped = ThreadEvent()
    release = ThreadEvent()
    consumed = []
    waits = []
    writers = []

    class GuardedWriter(ledger._Writer):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            writers.append(self)

        def _run(self):
            release.wait()
            super()._run()

        def wait_for_credit(self, *, cancelled=None):
            if not self.pending:
                return super().wait_for_credit(cancelled=cancelled)

            def guard(timeout):
                waits.append(timeout)
                stopped.set()
                release.set()

            with monkeypatch.context() as patch:
                patch.setattr(self.cv, "wait", guard)
                return super().wait_for_credit(cancelled=cancelled)

    monkeypatch.setattr(ledger, "_Writer", GuardedWriter)
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"

    def source():
        for event in _sparse_session():
            consumed.append(event)
            yield event

    try:
        with pytest.raises(EvidenceError, match="^host_guard_stop$"):
            record(
                directory,
                plan,
                source(),
                limits=Limits(items=2),
                pull=True,
                cancelled=stopped.is_set,
            )
    finally:
        release.set()
        for writer in writers:
            writer.thread.join(1)
    assert len(consumed) == 1
    assert waits and all(0 < timeout <= 0.1 for timeout in waits)
    assert writers[0].finished
    assert all(file.closed for file in writers[0].files.values())
    assert not (directory / "binding.json").exists()
    assert json.loads((directory / "failure.json").read_bytes())["reason"] == (
        "host_guard_stop"
    )


def test_guard_during_drain_uses_cleanup_not_the_remaining_age_budget(
    tmp_path, monkeypatch
):
    stopped = ThreadEvent()
    release = ThreadEvent()
    run_writer = ledger._Writer._run

    def gated(self):
        release.wait()
        run_writer(self)

    monkeypatch.setattr(ledger._Writer, "_run", gated)
    writer = ledger._Writer(tmp_path, Limits(), 0)
    joins = []
    join = writer.thread.join

    def guard_on_join(timeout):
        joins.append(timeout)
        stopped.set()
        # The next bounded close iteration must fence, not drain, this backlog.
        if len(joins) > 1:
            release.set()
            join(timeout)

    monkeypatch.setattr(writer.thread, "join", guard_on_join)
    try:
        writer.offer("source", b"source")
        with pytest.raises(EvidenceError, match="^host_guard_stop$"):
            writer.close(cancelled=stopped.is_set)
    finally:
        release.set()
        join(1)
    assert len(joins) == 2
    assert all(0 <= timeout <= 0.1 for timeout in joins)
    assert writer.finished
    assert writer.bytes_written == 0
    assert writer.used_bytes == len(b"source")
    assert all(file.closed for file in writer.files.values())


@pytest.mark.parametrize("failure", ["none", "producer", "consumer"])
def test_record_releases_engine_before_any_rescan(tmp_path, monkeypatch, failure):
    engines = []

    class ExclusiveEngine(ledger.Engine):
        def __init__(self, plan):
            assert all(reference() is None for reference in engines)
            super().__init__(plan)
            engines.append(weakref.ref(self))

    monkeypatch.setattr(ledger, "Engine", ExclusiveEngine)
    plan, _ = fixture("cold")

    def source():
        yield from witnessed(plan, _sparse_session())
        if failure == "producer":
            raise RuntimeError("synthetic producer failure")
        if failure == "consumer":
            # Valid event encoding but overlapping a previously applied close.
            yield Work(50 * MS, 50 * MS, 0, 20 * MS)

    run, metrics = record(tmp_path / "attempt", plan, source(), pull=True)
    assert metrics["sealed"] is (failure == "none")
    assert len(engines) == 2
    assert all(reference() is None for reference in engines)
    assert all(row.decision is not None for row in run.rows)
    if failure != "none":
        assert (
            "producer_error" if failure == "producer" else "evidence_invalid"
        ) in run.issues


def test_rebuild_releases_mismatched_engine_before_replaying(
    sealed, tmp_path, monkeypatch
):
    directory = _clone(sealed, tmp_path)
    index, _ = _work_after_first_trigger(directory, sealed[1])
    _rewrite_frame(directory, "consumer", index, discard=False)
    engines = []

    class ExclusiveEngine(ledger.Engine):
        def __init__(self, plan):
            assert all(reference() is None for reference in engines)
            super().__init__(plan)
            engines.append(weakref.ref(self))

    monkeypatch.setattr(ledger, "Engine", ExclusiveEngine)
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "consumer_mismatch" in run.issues
    assert metrics["records"] == index - 1
    assert len(engines) == 2
    assert all(reference() is None for reference in engines)


def test_streamed_binding_digests_preserve_existing_canonical_evidence(sealed):
    run = sealed[1]
    assert ledger._run_digests(run, None) == (
        sha256(canonical(run)).hexdigest(),
        sha256(canonical(run.rows)).hexdigest(),
    )


def test_binding_row_hashing_is_cooperatively_cancellable(sealed):
    calls = 0

    def cancelled():
        nonlocal calls
        calls += 1
        return calls == 20

    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        ledger._run_digests(sealed[1], cancelled)
    assert calls == 20


def test_work_service_is_separate_from_durable_ack_latency(tmp_path, monkeypatch):
    clock = local()
    monotonic_ns = time.monotonic_ns

    def service_clock():
        forced = getattr(clock, "forced", None)
        if forced is not None:
            clock.forced = None
            return forced
        clock.last = monotonic_ns()
        return clock.last

    class TimedEngine(ledger.Engine):
        def push(self, event, raw=None):
            started = getattr(clock, "last", 0)
            result = super().push(event, raw=raw)
            if isinstance(event, Work):
                clock.forced = started + 17
            return result

    monkeypatch.setattr(ledger, "time", SimpleNamespace(monotonic_ns=service_clock))
    monkeypatch.setattr(ledger, "Engine", TimedEngine)
    plan, _ = fixture("cold")
    _, metrics = record(
        tmp_path / "attempt", plan, witnessed(plan, _sparse_session()), pull=True
    )
    assert metrics["sealed"]
    assert metrics["work_service_boundary"] == "consumer_push_before_durability"
    assert metrics["work_service_ns"] == {
        "samples": 360,
        "p50_upper": 31,
        "p99_upper": 31,
        "max": 17,
    }
    assert metrics["work_ack_latency_ns"]["samples"] == 360
    assert metrics["work_ack_latency_ns"]["max"] > 17
    for name in ("ack_latency_ns", "work_ack_latency_ns"):
        assert set(metrics[name]) == {"samples", "p50_upper", "p99_upper", "max"}


def test_cancellation_stops_unmatched_suffix_scan_before_rebuild(
    sealed, tmp_path, monkeypatch
):
    directory = _clone(sealed, tmp_path)
    _rewrite_frame(directory, "consumer", 3, discard=False)
    stopped = ThreadEvent()
    readers = _cancel_reader_after(monkeypatch, stopped, 9)
    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        recover(directory, cancelled=stopped.is_set)
    assert len(readers) == 2
    assert all(reader.count == 9 for reader in readers)
    assert all(reader.file.closed for reader in readers)


def test_already_cancelled_record_persists_refusal_without_consuming(tmp_path):
    plan, _ = fixture("cold")
    consumed = []

    def source():
        consumed.append(True)
        yield from _sparse_session()

    directory = tmp_path / "attempt"
    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        record(directory, plan, source(), cancelled=lambda: True)
    assert not consumed
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "host_guard_stop",
    }
    assert not (directory / "binding.json").exists()
    assert not (directory / "source.bin").exists()


@pytest.mark.parametrize("lane", ["source", "consumer"])
@pytest.mark.parametrize(
    "damage", ["zero_size", "oversized", "short_header", "short_payload", "reordered"]
)
def test_binary_frame_damage_quarantines(sealed, tmp_path, lane, damage):
    directory = _clone(sealed, tmp_path)
    path = directory / f"{lane}.bin"
    with path.open("r+b") as file:
        header = file.read(ledger._HEADER.size)
        size, seq, crc, digest = ledger._HEADER.unpack(header)
        if damage in ("zero_size", "oversized"):
            invalid_size = 0 if damage == "zero_size" else ledger._FRAME_MAX + 1
            file.seek(0)
            file.write(ledger._HEADER.pack(invalid_size, seq, crc, digest))
        elif damage == "short_header":
            file.truncate(ledger._HEADER.size - 1)
        elif damage == "short_payload":
            file.truncate(ledger._HEADER.size + size - 1)
        else:
            payload = file.read(size)
            next_header = file.read(ledger._HEADER.size)
            next_size, _, _, _ = ledger._HEADER.unpack(next_header)
            next_payload = file.read(next_size)
            file.seek(0)
            file.write(next_header + next_payload + header + payload)
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert f"{lane}_corrupt" in run.issues
    assert metrics["records"] == 0
    assert all(row.decision is None for row in run.rows)
    assert not any(row.joint or row.scored for row in run.rows)


@pytest.mark.parametrize("version", [None, "legacy-json"])
def test_outer_frame_version_is_required(sealed, tmp_path, version):
    directory = _clone(sealed, tmp_path)
    path = directory / "plan.json"
    metadata = json.loads(path.read_bytes())
    assert metadata["framing"] == "f10-binary-v1"
    if version is None:
        del metadata["framing"]
    else:
        metadata["framing"] = version
    path.write_bytes(canonical(metadata))
    reason = "plan_missing" if version is None else "plan_invalid"
    with pytest.raises(EvidenceError, match=f"^{reason}$"):
        recover(directory)


def test_private_binding_is_not_recoverable_before_fsync(tmp_path, monkeypatch):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    create = ledger._create
    observed = []

    class PrivateFile:
        def __init__(self, file):
            self.file = file

        def __enter__(self):
            return self

        def __exit__(self, *args):
            self.file.close()

        def __getattr__(self, name):
            return getattr(self.file, name)

        def flush(self):
            self.file.flush()
            assert not (directory / "binding.json").exists()
            run, metrics = recover(directory)
            observed.append(metrics["sealed"])
            assert "binding_missing" in run.issues
            assert all(row.decision is not None for row in run.rows)
            assert not any(row.joint for row in run.rows)

    def private_create(path):
        file = create(path)
        return PrivateFile(file) if path.name == ".binding.pending" else file

    monkeypatch.setattr(ledger, "_create", private_create)
    run, metrics = record(
        directory, plan, witnessed(plan, _sparse_session()), pull=True
    )
    assert observed == [False]
    assert metrics["sealed"]
    assert recover(directory)[0] == run
    assert not (directory / ".binding.pending").exists()


def _on_binding_flush(monkeypatch, callback, *, on_exit=None):
    create = ledger._create

    class StagedFile:
        def __init__(self, file, path):
            self.file = file
            self.path = path

        def __enter__(self):
            return self

        def __exit__(self, *args):
            self.file.close()
            if on_exit is not None:
                on_exit(self.path)

        def __getattr__(self, name):
            return getattr(self.file, name)

        def flush(self):
            self.file.flush()
            callback(self.path)

    def staged_create(path):
        file = create(path)
        return StagedFile(file, path) if path.name == ".binding.pending" else file

    monkeypatch.setattr(ledger, "_create", staged_create)


def _at_final_validation(monkeypatch, point, callback):
    """Inject after a successful check, while both publication names exist."""
    snapshot = ledger._snapshot
    valid = ledger._binding_valid
    hits = []

    def reached(directory):
        assert (directory / ".binding.pending").exists()
        hits.append(point)
        callback()

    def final_snapshot(directory, **kwargs):
        result = snapshot(directory, **kwargs)
        if point == "snapshot" and (directory / "binding.json").exists():
            reached(directory)
        return result

    def final_valid(directory, name, *args):
        result = valid(directory, name, *args)
        if result and name == point and (directory / "binding.json").exists():
            reached(directory)
        return result

    monkeypatch.setattr(ledger, "_snapshot", final_snapshot)
    monkeypatch.setattr(ledger, "_binding_valid", final_valid)
    return hits


@pytest.mark.parametrize("point", ["snapshot", ".binding.pending", "binding.json"])
@pytest.mark.parametrize(
    "guard,interrupted",
    [
        ("stop", False),
        ("exception", False),
        ("stop", True),
        ("exception", True),
        ("none", False),
    ],
)
def test_final_publication_validation_observes_guard_before_commit(
    sparse_sealed, tmp_path, monkeypatch, point, guard, interrupted
):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    armed = ThreadEvent()
    durable_failures = []
    failure = ledger._failure
    fsync = ledger.os.fsync

    def probe():
        if armed.is_set() and guard == "exception":
            raise RuntimeError("synthetic final guard failure")
        return armed.is_set() and guard == "stop"

    def failed_persistence(file, status, reason=""):
        if interrupted and status == "failed":
            raise OSError("synthetic failure persistence interruption")
        return failure(file, status, reason)

    def observed_fsync(fd):
        fsync(fd)
        reserved = directory / "failure.json"
        if reserved.exists():
            actual = os.fstat(fd)
            expected = reserved.stat()
            if (actual.st_dev, actual.st_ino) == (expected.st_dev, expected.st_ino):
                status = json.loads(reserved.read_bytes())
                if status["status"] == "failed":
                    durable_failures.append(status)

    with monkeypatch.context() as patch:
        hits = _at_final_validation(patch, point, armed.set)
        patch.setattr(ledger, "_failure", failed_persistence)
        patch.setattr(ledger.os, "fsync", observed_fsync)
        if guard == "none":
            run, metrics = record(
                directory,
                plan,
                witnessed(plan, _sparse_session()),
                pull=True,
                cancelled=probe,
            )
            assert metrics["sealed"]
            assert run == sparse_sealed[1]
        else:
            with pytest.raises(EvidenceError, match="^host_guard_stop$"):
                record(
                    directory,
                    plan,
                    witnessed(plan, _sparse_session()),
                    pull=True,
                    cancelled=probe,
                )
    assert hits == [point]
    pending = directory / ".binding.pending"
    public = directory / "binding.json"
    status = json.loads((directory / "failure.json").read_bytes())
    restored, metrics = recover(directory)
    assert [row.decision for row in restored.rows] == [
        row.decision for row in sparse_sealed[1].rows
    ]
    if guard == "none":
        assert metrics["sealed"]
        assert public.exists() and not pending.exists()
        assert restored == sparse_sealed[1]
        assert status == {"status": "complete", "reason": ""}
        assert not durable_failures
    else:
        assert not metrics["sealed"]
        assert not any(row.joint or row.scored for row in restored.rows)
        if interrupted:
            assert public.exists() and pending.exists()
            assert status == {"status": "complete", "reason": ""}
            assert "binding_pending" in restored.issues
            assert not durable_failures
        else:
            assert not public.exists() and not pending.exists()
            assert status == {"status": "failed", "reason": "host_guard_stop"}
            assert durable_failures and all(item == status for item in durable_failures)
            assert "host_guard_stop" in restored.issues


@pytest.mark.parametrize("guard", ["stop", "exception"])
def test_guard_after_pending_unlink_does_not_revoke_commit(
    sparse_sealed, tmp_path, monkeypatch, guard
):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    stopped = ThreadEvent()
    unlink = Path.unlink

    def committed(path, *args, **kwargs):
        result = unlink(path, *args, **kwargs)
        if path == directory / ".binding.pending":
            stopped.set()
        return result

    def probe():
        if stopped.is_set() and guard == "exception":
            raise RuntimeError("synthetic late guard failure")
        return stopped.is_set()

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", committed)
        run, metrics = record(
            directory,
            plan,
            witnessed(plan, _sparse_session()),
            pull=True,
            cancelled=probe,
        )
    assert stopped.is_set()
    assert metrics["sealed"]
    assert run == sparse_sealed[1]
    assert recover(directory)[0] == run
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "complete",
        "reason": "",
    }


@pytest.mark.parametrize(
    "fault", ["staged_exit", "unlink_after_effect", "directory_sync"]
)
def test_postcommit_command_error_never_revokes_visible_seal(
    sparse_sealed, tmp_path, monkeypatch, fault
):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    unlink = Path.unlink
    sync = ledger._directory_sync
    observed = []

    def fail_after_commit():
        assert (directory / "binding.json").exists()
        assert not (directory / ".binding.pending").exists()
        observed.append((directory / "binding.json").read_bytes())
        raise OSError("synthetic postcommit command failure")

    def exited(path):
        if fault == "staged_exit":
            fail_after_commit()

    def committed(path, *args, **kwargs):
        result = unlink(path, *args, **kwargs)
        if fault == "unlink_after_effect" and path == directory / ".binding.pending":
            fail_after_commit()
        return result

    def synced(path):
        if (
            fault == "directory_sync"
            and path == directory
            and (directory / "binding.json").exists()
            and not (directory / ".binding.pending").exists()
        ):
            fail_after_commit()
        return sync(path)

    with monkeypatch.context() as patch:
        _on_binding_flush(patch, lambda path: None, on_exit=exited)
        patch.setattr(Path, "unlink", committed)
        patch.setattr(ledger, "_directory_sync", synced)
        with pytest.raises((EvidenceError, OSError)):
            record(directory, plan, witnessed(plan, _sparse_session()), pull=True)
    assert len(observed) == 1
    assert (directory / "binding.json").read_bytes() == observed[0]
    assert not (directory / ".binding.pending").exists()
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "complete",
        "reason": "",
    }
    restored, metrics = recover(directory)
    assert metrics["sealed"]
    assert restored == sparse_sealed[1]


@pytest.mark.parametrize("winner", ["stop", "commit"])
def test_publication_stop_serializes_acceptance_with_pending_unlink(
    sparse_sealed, tmp_path, monkeypatch, winner
):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    token = ledger.PublicationStop()
    attempted = ThreadEvent()
    accepted = ThreadEvent()
    unlink = Path.unlink
    setters = []
    unlinked = []

    def stop():
        attempted.set()
        token.set()
        accepted.set()

    def start_setter():
        thread = Thread(target=stop, daemon=True)
        setters.append(thread)
        thread.start()
        assert attempted.wait(2)

    def stop_first():
        start_setter()
        assert accepted.wait(2)
        assert token.is_set() and token() and token.wait(0)

    def commit_first(path, *args, **kwargs):
        if path == directory / ".binding.pending":
            start_setter()
            # Give the entered setter a bounded opportunity to complete; an
            # unlocked implementation must not pass merely by thread scheduling.
            assert not accepted.wait(0.1)
            result = unlink(path, *args, **kwargs)
            unlinked.append(True)
            assert not accepted.is_set()
            return result
        return unlink(path, *args, **kwargs)

    assert not token.is_set() and not token() and not token.wait(0)
    try:
        with monkeypatch.context() as patch:
            if winner == "stop":
                hits = _at_final_validation(patch, "binding.json", stop_first)
                with pytest.raises(EvidenceError, match="^host_guard_stop$"):
                    record(
                        directory,
                        plan,
                        witnessed(plan, _sparse_session()),
                        pull=True,
                        cancelled=token,
                    )
                assert hits == ["binding.json"]
            else:
                patch.setattr(Path, "unlink", commit_first)
                run, metrics = record(
                    directory,
                    plan,
                    witnessed(plan, _sparse_session()),
                    pull=True,
                    cancelled=token,
                )
                assert metrics["sealed"]
                assert run == sparse_sealed[1]
                assert unlinked == [True]
    finally:
        for thread in setters:
            thread.join(2)
    assert len(setters) == 1 and not setters[0].is_alive()
    assert accepted.is_set() and token.wait(0)
    token.set()
    assert token.is_set() and token()
    restored, metrics = recover(directory)
    assert metrics["sealed"] is (winner == "commit")
    assert [row.decision for row in restored.rows] == [
        row.decision for row in sparse_sealed[1].rows
    ]
    assert not (directory / ".binding.pending").exists()
    if winner == "stop":
        assert not (directory / "binding.json").exists()
        assert "host_guard_stop" in restored.issues
        assert not any(row.joint or row.scored for row in restored.rows)


@pytest.mark.parametrize("operation", ["reader", "publisher"])
def test_guarded_lock_wait_stops_before_contending_holder_releases(
    sparse_sealed, tmp_path, monkeypatch, operation
):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    token = ledger.PublicationStop()
    attempted = ThreadEvent()
    finished = ThreadEvent()
    flock = ledger.fcntl.flock
    holders = []
    errors = []
    results = []
    before = {}

    def hold(path):
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        holders.append(fd)
        lock = ledger.fcntl.LOCK_EX if operation == "reader" else ledger.fcntl.LOCK_SH
        flock(fd, lock)

    def observed_flock(fd, flags):
        wanted = ledger.fcntl.LOCK_SH if operation == "reader" else ledger.fcntl.LOCK_EX
        if flags & wanted:
            attempted.set()
        return flock(fd, flags)

    def contend():
        try:
            if operation == "reader":
                results.append(recover(directory, cancelled=token))
            else:
                results.append(
                    record(
                        directory,
                        plan,
                        witnessed(plan, _sparse_session()),
                        pull=True,
                        cancelled=token,
                    )
                )
        except BaseException as exc:
            errors.append(exc)
        finally:
            finished.set()

    if operation == "reader":
        shutil.copytree(sparse_sealed[0], directory)
        before = {
            path.name: (path.read_bytes(), path.stat().st_mtime_ns)
            for path in directory.iterdir()
        }
        hold(directory)
    thread = Thread(target=contend, daemon=True)
    try:
        with monkeypatch.context() as patch:
            if operation == "publisher":
                _on_binding_flush(patch, hold)
            patch.setattr(ledger.fcntl, "flock", observed_flock)
            thread.start()
            assert attempted.wait(2)
            token.set()
            # The cancellation must finish while the competing lock is still held.
            assert finished.wait(2)
            assert not results
            assert len(errors) == 1
            assert isinstance(errors[0], EvidenceError)
            assert str(errors[0]) == "host_guard_stop"
    finally:
        for fd in holders:
            flock(fd, ledger.fcntl.LOCK_UN)
            os.close(fd)
        thread.join(2)
    assert not thread.is_alive()
    restored, metrics = recover(directory)
    assert metrics["sealed"] is (operation == "reader")
    assert [row.decision for row in restored.rows] == [
        row.decision for row in sparse_sealed[1].rows
    ]
    if operation == "reader":
        assert before == {
            path.name: (path.read_bytes(), path.stat().st_mtime_ns)
            for path in directory.iterdir()
        }
    else:
        assert "host_guard_stop" in restored.issues
        assert not any(row.joint or row.scored for row in restored.rows)
        assert not (directory / "binding.json").exists()
        assert json.loads((directory / "failure.json").read_bytes()) == {
            "status": "failed",
            "reason": "host_guard_stop",
        }


@pytest.mark.parametrize("point", ["staged", "linked", "synced"])
def test_cancellation_during_publication_revokes_binding(tmp_path, monkeypatch, point):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    stopped = ThreadEvent()
    link = ledger.os.link
    sync = ledger._directory_sync

    def guarded_flush(path):
        if point == "staged":
            stopped.set()

    def guarded_link(*args, **kwargs):
        link(*args, **kwargs)
        if point == "linked":
            stopped.set()

    def guarded_sync(path):
        sync(path)
        if point == "synced" and (path / "binding.json").exists():
            stopped.set()

    _on_binding_flush(monkeypatch, guarded_flush)
    monkeypatch.setattr(ledger.os, "link", guarded_link)
    monkeypatch.setattr(ledger, "_directory_sync", guarded_sync)
    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        record(
            directory,
            plan,
            witnessed(plan, _sparse_session()),
            pull=True,
            cancelled=stopped.is_set,
        )
    assert not (directory / "binding.json").exists()
    assert not (directory / ".binding.pending").exists()
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "host_guard_stop",
    }
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "host_guard_stop" in run.issues
    assert not any(row.joint for row in run.rows)


def test_recovery_waits_for_publication_guard_and_directory_sync(tmp_path, monkeypatch):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    stopped = ThreadEvent()
    attempted = ThreadEvent()
    recovered = ThreadEvent()
    outcomes = []
    readers = []
    flock = ledger.fcntl.flock
    sync = ledger._directory_sync

    def observed_lock(fd, operation):
        if operation & ledger.fcntl.LOCK_SH:
            attempted.set()
        flock(fd, operation)

    def reader():
        try:
            outcomes.append(recover(directory))
        finally:
            recovered.set()

    def guarded_sync(path):
        sync(path)
        if (path / "binding.json").exists():
            thread = Thread(target=reader, daemon=True)
            readers.append(thread)
            thread.start()
            assert attempted.wait(1)
            assert not recovered.is_set()
            stopped.set()

    monkeypatch.setattr(ledger.fcntl, "flock", observed_lock)
    monkeypatch.setattr(ledger, "_directory_sync", guarded_sync)
    try:
        with pytest.raises(EvidenceError, match="^host_guard_stop$"):
            record(
                directory,
                plan,
                witnessed(plan, _sparse_session()),
                pull=True,
                cancelled=stopped.is_set,
            )
    finally:
        for thread in readers:
            thread.join(2)
    assert recovered.is_set()
    assert len(outcomes) == 1
    run, metrics = outcomes[0]
    assert not metrics["sealed"]
    assert "host_guard_stop" in run.issues
    assert not any(row.joint for row in run.rows)


@pytest.mark.parametrize("point", ["digest", "publication"])
@pytest.mark.parametrize(
    "name",
    [
        "plan.json",
        "source.bin",
        "consumer.bin",
        "source-terminal.json",
        "consumer-terminal.json",
        "failure.json",
    ],
)
def test_changed_evidence_after_scan_cannot_publish(tmp_path, monkeypatch, point, name):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    digests = ledger._run_digests
    removed = False

    def remove_once():
        nonlocal removed
        if not removed:
            removed = True
            (directory / name).unlink()

    def changed_digests(run, cancelled):
        result = digests(run, cancelled)
        if point == "digest":
            remove_once()
        return result

    def changed_flush(path):
        if point == "publication":
            remove_once()

    monkeypatch.setattr(ledger, "_run_digests", changed_digests)
    _on_binding_flush(monkeypatch, changed_flush)
    if name == "plan.json":
        with pytest.raises(EvidenceError, match="^writer_error$"):
            record(directory, plan, witnessed(plan, _sparse_session()), pull=True)
    else:
        run, metrics = record(
            directory, plan, witnessed(plan, _sparse_session()), pull=True
        )
        assert not metrics["sealed"]
        assert run.issues
        assert not any(row.joint for row in run.rows)
        assert not recover(directory)[1]["sealed"]
    assert removed
    assert not (directory / "binding.json").exists()


@pytest.mark.parametrize("mutation", ["replace", "truncate", "overwrite"])
def test_journal_identity_size_and_change_are_rechecked_at_publish(
    tmp_path, monkeypatch, mutation
):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"

    def changed_flush(path):
        journal = directory / "consumer.bin"
        before = journal.stat()
        if mutation == "replace":
            replacement = directory / "consumer.replacement"
            shutil.copyfile(journal, replacement)
            os.utime(replacement, ns=(before.st_atime_ns, before.st_mtime_ns))
            os.replace(replacement, journal)
        elif mutation == "truncate":
            with journal.open("r+b") as file:
                file.truncate(before.st_size - 1)
        else:
            _flip_field(journal, "crc")
            os.utime(journal, ns=(before.st_atime_ns, before.st_mtime_ns))

    _on_binding_flush(monkeypatch, changed_flush)
    run, metrics = record(
        directory, plan, witnessed(plan, _sparse_session()), pull=True
    )
    assert not metrics["sealed"]
    assert "evidence_changed" in run.issues
    assert not (directory / "binding.json").exists()
    assert not any(row.joint or row.scored for row in run.rows)
    assert not recover(directory)[1]["sealed"]


def test_publication_directory_sync_failure_revokes_binding(tmp_path, monkeypatch):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    sync = ledger._directory_sync

    def failed_sync(path):
        if (path / "binding.json").exists():
            raise OSError("synthetic directory sync failure")
        sync(path)

    monkeypatch.setattr(ledger, "_directory_sync", failed_sync)
    run, metrics = record(
        directory, plan, witnessed(plan, _sparse_session()), pull=True
    )
    assert not metrics["sealed"]
    assert "writer_error" in run.issues
    assert not (directory / "binding.json").exists()
    assert not recover(directory)[1]["sealed"]


def test_existing_binding_is_never_overwritten(tmp_path, monkeypatch):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    sentinel = b'{"foreign":true}'

    def competing_binding(path):
        (directory / "binding.json").write_bytes(sentinel)

    _on_binding_flush(monkeypatch, competing_binding)
    run, metrics = record(
        directory, plan, witnessed(plan, _sparse_session()), pull=True
    )
    assert not metrics["sealed"]
    assert "writer_error" in run.issues
    assert (directory / "binding.json").read_bytes() == sentinel
    assert not recover(directory)[1]["sealed"]


@pytest.mark.parametrize(
    "kind",
    ["linked", "orphan", "empty", "torn", "symlink", "directory", "fifo", "fault"],
)
def test_any_pending_entry_quarantines_valid_binding(
    sealed, tmp_path, monkeypatch, kind
):
    directory = _clone(sealed, tmp_path)
    pending = directory / ".binding.pending"
    if kind == "linked":
        os.link(directory / "binding.json", pending)
    elif kind == "symlink":
        pending.symlink_to(directory / "absent")
    elif kind == "directory":
        pending.mkdir()
    elif kind == "fifo":
        os.mkfifo(pending)
    else:
        pending.write_bytes(
            b"" if kind == "empty" else b'{"plan":' if kind == "torn" else b"orphan"
        )
    if kind == "fault":
        lstat = Path.lstat

        def faulted_lstat(path, *args, **kwargs):
            if path == pending:
                raise PermissionError("synthetic pending metadata failure")
            return lstat(path, *args, **kwargs)

        monkeypatch.setattr(Path, "lstat", faulted_lstat)
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "binding_pending" in run.issues
    assert not any(row.joint or row.scored for row in run.rows)
    assert [row.decision for row in run.rows] == [
        row.decision for row in sealed[1].rows
    ]


def test_existing_pending_is_never_removed(tmp_path, monkeypatch):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    publish = ledger._publish
    sentinel = b"unowned pending publication"

    def competing_pending(path, *args):
        (path / ".binding.pending").write_bytes(sentinel)
        return publish(path, *args)

    monkeypatch.setattr(ledger, "_publish", competing_pending)
    run, metrics = record(
        directory, plan, witnessed(plan, _sparse_session()), pull=True
    )
    assert not metrics["sealed"]
    assert "writer_error" in run.issues
    assert (directory / ".binding.pending").read_bytes() == sentinel
    assert not (directory / "binding.json").exists()
    assert not recover(directory)[1]["sealed"]


@pytest.mark.parametrize(
    "point,name",
    [
        ("staged", ".binding.pending"),
        ("linked", ".binding.pending"),
        ("linked", "binding.json"),
        ("synced", ".binding.pending"),
        ("synced", "binding.json"),
    ],
)
@pytest.mark.parametrize("damage", ["truncate", "overwrite", "replace"])
def test_binding_bytes_and_owned_inode_are_required_at_commit(
    tmp_path, monkeypatch, point, name, damage
):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    link = ledger.os.link
    sync = ledger._directory_sync
    changed = False

    def mutate():
        nonlocal changed
        if changed:
            return
        changed = True
        path = directory / name
        raw = path.read_bytes()
        if damage == "replace":
            replacement = directory / "foreign.binding"
            replacement.write_bytes(raw)
            os.replace(replacement, path)
        elif damage == "truncate":
            path.write_bytes(b"")
        else:
            path.write_bytes(b" " + raw[1:])

    def staged(path):
        if point == "staged":
            mutate()

    def linked(*args, **kwargs):
        link(*args, **kwargs)
        if point == "linked":
            mutate()

    def synced(path):
        sync(path)
        if point == "synced" and (path / "binding.json").exists():
            mutate()

    _on_binding_flush(monkeypatch, staged)
    monkeypatch.setattr(ledger.os, "link", linked)
    monkeypatch.setattr(ledger, "_directory_sync", synced)
    run, metrics = record(
        directory, plan, witnessed(plan, _sparse_session()), pull=True
    )
    assert changed
    assert not metrics["sealed"]
    assert "evidence_changed" in run.issues
    assert not any(row.joint or row.scored for row in run.rows)
    assert not (directory / "binding.json").exists()
    pending = directory / ".binding.pending"
    if damage == "replace" and name == ".binding.pending":
        # Cleanup must not unlink a replacement owned by somebody else.
        assert pending.exists()
    else:
        assert not pending.exists()
    assert not recover(directory)[1]["sealed"]


def test_interrupted_link_revokes_the_owned_public_entry(tmp_path, monkeypatch):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    link = ledger.os.link

    def interrupted_link(*args, **kwargs):
        link(*args, **kwargs)
        raise OSError("synthetic interruption after link creation")

    monkeypatch.setattr(ledger.os, "link", interrupted_link)
    run, metrics = record(
        directory, plan, witnessed(plan, _sparse_session()), pull=True
    )
    assert not metrics["sealed"]
    assert "writer_error" in run.issues
    assert not (directory / "binding.json").exists()
    assert not (directory / ".binding.pending").exists()
    assert not recover(directory)[1]["sealed"]


def test_failed_revocation_keeps_pending_when_failure_write_is_interrupted(
    tmp_path, monkeypatch
):
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    failure = ledger._failure
    sync = ledger._directory_sync

    def failed_sync(path):
        sync(path)
        if (path / "binding.json").exists():
            raise OSError("synthetic publication fault")

    def interrupted_failure(file, status, reason=""):
        if status == "failed":
            raise OSError("synthetic failure write interruption")
        failure(file, status, reason)

    monkeypatch.setattr(ledger, "_directory_sync", failed_sync)
    monkeypatch.setattr(ledger, "_failure", interrupted_failure)
    with pytest.raises(EvidenceError, match="^writer_error$"):
        record(directory, plan, witnessed(plan, _sparse_session()), pull=True)
    assert (directory / "binding.json").exists()
    assert (directory / ".binding.pending").exists()
    assert json.loads((directory / "failure.json").read_bytes())["status"] == "complete"
    run, metrics = recover(directory)
    assert not metrics["sealed"]
    assert "binding_pending" in run.issues
    assert not any(row.joint or row.scored for row in run.rows)


@pytest.mark.parametrize("point", ["commit", "revocation", "committed"])
def test_process_death_at_publication_boundary(tmp_path, point):
    plan, _ = fixture("cold")
    events_path = tmp_path / "events.jsonl"
    with events_path.open("wb") as file:
        for event in witnessed(plan, _sparse_session()):
            file.write(encode_event(event) + b"\n")
    directory = tmp_path / "attempt"
    # Isolate the real publisher and kill it without Python cleanup. This tests
    # process death only; it makes no claim about filesystem power-loss behavior.
    script = """
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, sys.argv[1])
from src.workstation.f10 import ledger
from src.workstation.f10.schema import decode_event
from tools.flow_fixtures import fixture

directory = Path(sys.argv[2])
point = sys.argv[4]
sync = ledger._directory_sync
failure = ledger._failure
unlink = Path.unlink
linked_synced = False
stopped = False

def synced(path):
    global linked_synced, stopped
    sync(path)
    if (path / "binding.json").exists():
        linked_synced = True
        stopped = point == "revocation"

def committing(path, *args, **kwargs):
    if path == directory / ".binding.pending":
        assert point in ("commit", "committed") and linked_synced and not stopped
        assert json.loads((directory / "failure.json").read_bytes())["status"] == "complete"
        if point == "committed":
            unlink(path, *args, **kwargs)
            os._exit(93)
        os._exit(91)
    return unlink(path, *args, **kwargs)

def revoking(file, status, reason=""):
    if status == "failed" and point == "revocation":
        assert linked_synced and stopped and reason == "host_guard_stop"
        os._exit(92)
    return failure(file, status, reason)

ledger._directory_sync = synced
ledger._failure = revoking
Path.unlink = committing
plan, _ = fixture("cold")
with open(sys.argv[3], "rb") as file:
    ledger.record(
        directory, plan,
        (decode_event(line.rstrip(b"\\n")) for line in file),
        pull=True, cancelled=lambda: stopped,
    )
raise AssertionError("publisher passed the requested death point")
"""
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            script,
            str(Path(__file__).resolve().parents[1]),
            str(directory),
            str(events_path),
            point,
        ],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    expected = {"commit": 91, "revocation": 92, "committed": 93}
    assert result.returncode == expected[point], result.stderr
    assert (directory / "binding.json").exists()
    assert (directory / ".binding.pending").exists() is (point != "committed")
    assert json.loads((directory / "failure.json").read_bytes())["status"] == "complete"
    run, metrics = recover(directory)
    assert metrics["sealed"] is (point == "committed")
    if point != "committed":
        assert "binding_pending" in run.issues
        assert not any(row.joint or row.scored for row in run.rows)
    else:
        assert not run.issues
    # The deliberately generated small proof is otherwise complete and valid:
    # only a surviving precommit marker keeps a killed attempt quarantined.
    committed = tmp_path / "committed-control"
    shutil.copytree(directory, committed)
    if point != "committed":
        (committed / ".binding.pending").unlink()
    control, recovered = recover(committed)
    assert recovered["sealed"]
    assert not control.issues
    assert all(row.decision is not None for row in control.rows)
    assert [row.decision for row in run.rows] == [row.decision for row in control.rows]


def test_throwing_guard_is_sticky_and_always_releases_writer(tmp_path, monkeypatch):
    writers = _capture_writer(monkeypatch)
    plan, _ = fixture("cold")
    directory = tmp_path / "attempt"
    calls = 0

    def probe():
        nonlocal calls
        calls += 1
        if calls == 1:
            return False
        raise RuntimeError("private guard failure")

    with pytest.raises(EvidenceError, match="^host_guard_stop$"):
        record(directory, plan, _sparse_session(), cancelled=probe)
    assert calls == 2
    assert writers[0].finished
    assert not writers[0].thread.is_alive()
    assert all(file.closed for file in writers[0].files.values())
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "host_guard_stop",
    }
    assert not recover(directory)[1]["sealed"]


@pytest.mark.parametrize("keep_end", [False, True])
def test_omitted_known_combined_review_suffix_cannot_seal(tmp_path, keep_end):
    plan, events = fixture("combined")

    def truncated():
        for event in events:
            if isinstance(event, Review):
                if not keep_end:
                    break
                continue
            yield event

    directory = tmp_path / "attempt"
    run, metrics = record(directory, plan, truncated(), pull=True)
    assert not metrics["sealed"]
    assert ("evidence_invalid" if keep_end else "missing_producer_end") in run.issues
    assert all(row.decision is not None for row in run.rows)
    assert not any(row.joint or row.scored for row in run.rows)
    assert not (directory / "binding.json").exists()
    restored, recovery = recover(directory)
    assert not recovery["sealed"]
    assert [row.decision for row in restored.rows] == [row.decision for row in run.rows]


def test_ledger_headers_cannot_substitute_for_producer_completion(tmp_path):
    plan, _ = fixture("cold")
    # Author independently, then lose only the final producer witness in transit.
    events = (
        event
        for event in witnessed(plan, _sparse_session())
        if not isinstance(event, ProducerEnd)
    )
    directory = tmp_path / "attempt"
    run, metrics = record(directory, plan, events, pull=True)
    assert not metrics["sealed"]
    assert "missing_producer_end" in run.issues
    source = json.loads((directory / "source-terminal.json").read_bytes())
    consumer = json.loads((directory / "consumer-terminal.json").read_bytes())
    assert source["records"] == consumer["records"] == run.events
    assert source["highwater"]["work"] == source["highwater"]["mark"] == 360
    assert "producer_end" not in source["highwater"]
    assert not (directory / "binding.json").exists()
    restored, recovery = recover(directory)
    assert not recovery["sealed"]
    assert "missing_producer_end" in restored.issues


@pytest.mark.parametrize("channel", ["book", "trade"])
def test_dedup_capacity_reason_survives_record_and_recovery(
    tmp_path, monkeypatch, channel
):
    monkeypatch.setattr(market, "_MAX_KEYS", 0)
    plan, _ = fixture("cold")
    event = book(100 * MS, 1) if channel == "book" else trade(100 * MS, 1)
    health_channel = "book" if channel == "book" else "tape"
    events = (Health(0, 0, health_channel, 1, 1, "open"), event)
    directory = tmp_path / "attempt"
    run, metrics = record(directory, plan, events, pull=True)
    reason = f"{channel}_dedup_capacity"
    assert not metrics["sealed"]
    assert reason in run.issues
    assert json.loads((directory / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": reason,
    }
    restored, recovery = recover(directory)
    assert not recovery["sealed"]
    assert reason in restored.issues


def test_latency_histogram_saturated_bucket_still_reports_an_upper_bound():
    histogram = ledger._Latency()
    value = 1 << 70
    histogram.add(value)
    assert len(histogram.buckets) == 64
    assert histogram.report() == {
        "samples": 1,
        "p50_upper": value,
        "p99_upper": value,
        "max": value,
    }
