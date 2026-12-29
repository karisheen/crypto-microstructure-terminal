"""Offline, independently reconciled source and consumer journals.

This is a synthetic qualification ledger, not a feed adapter or a recorder.
A journal without its separate joint binding is always quarantined.
"""

from __future__ import annotations

from collections import deque
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import dataclass, fields
import errno
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import stat
import struct
from threading import Condition, Event as ThreadEvent, Lock, Thread
import time
from traceback import clear_frames
from typing import BinaryIO, Callable, Iterable, Iterator
import zlib

from .replay import Engine
from .schema import (
    SECOND,
    Callback,
    Delivery,
    Event,
    EvidenceError,
    Health,
    Mark,
    Plan,
    ProducerEnd,
    Review,
    Run,
    Work,
    canonical,
    decode_event,
    encode_event,
    scope,
)

_HEADER = struct.Struct(">IQI32s")
_FRAMING = "f10-binary-v1"
_FRAME_MAX = 1 << 20
_ATTEMPT_MAX = (1 << 30) - 64 * 1024
_FAILURE_SIZE = 4096
_FILES = (
    "plan.json",
    "source.bin",
    "consumer.bin",
    "source-terminal.json",
    "consumer-terminal.json",
    "failure.json",
    "binding.json",
)
_ZERO = "0" * 64
_MAX_ITEMS = 4096
_MAX_BYTES = 16 * 1024 * 1024
_MAX_AGE_NS = 2 * SECOND
_CLEANUP_NS = SECOND // 10
_BATCH_ITEMS = 1024
_BATCH_NS = 2_000_000
_FAILURES = frozenset(
    {
        "writer_age",
        "writer_bytes",
        "writer_items",
        "writer_error",
        "writer_timeout",
        "reconciliation",
        "evidence_invalid",
        "producer_error",
        "interrupted",
        "host_guard_stop",
        "evidence_changed",
        "book_dedup_capacity",
        "trade_dedup_capacity",
        "stale_history_capacity",
    }
)


class PublicationStop:
    """One-way stop ordered against the ledger's publication commit.

    set() accepts the stop under the same short mutex as the final stop recheck
    and pending unlink. Validation and arbitrary cancellation callbacks never
    run under that mutex. A stop accepted after commit cannot revoke evidence.
    """

    def __init__(self) -> None:
        self._event = ThreadEvent()
        self._mutex = Lock()

    def set(self) -> None:
        with self._mutex:
            self._event.set()

    def is_set(self) -> bool:
        return self._event.is_set()

    def wait(self, timeout: float | None = None) -> bool:
        return self._event.wait(timeout)

    def __call__(self) -> bool:
        return self.is_set()


@dataclass(slots=True)
class _Publication:
    # Once unlink may have taken effect, errors may refuse acknowledgement but
    # must not rewrite evidence that a reader could already have seen sealed.
    irreversible: bool = False


@dataclass(frozen=True, slots=True)
class Limits:
    items: int = 4096
    bytes: int = 16 * 1024 * 1024
    age_ns: int = 2 * SECOND

    def __post_init__(self) -> None:
        if any(
            type(value) is not int or not 0 <= value <= maximum
            for value, maximum in (
                (self.items, _MAX_ITEMS),
                (self.bytes, _MAX_BYTES),
                (self.age_ns, _MAX_AGE_NS),
            )
        ):
            raise ValueError("invalid ledger limits")


class _Latency:
    def __init__(self) -> None:
        self.buckets = [0] * 64
        self.samples = 0
        self.maximum = 0

    def add(self, value: int) -> None:
        self.samples += 1
        self.maximum = max(self.maximum, value)
        self.buckets[min(value.bit_length(), 63)] += 1

    def report(self) -> dict[str, int]:
        result = {
            "samples": self.samples,
            "p50_upper": 0,
            "p99_upper": 0,
            "max": self.maximum,
        }
        for label, rank in (
            ("p50_upper", (self.samples + 1) // 2),
            ("p99_upper", (99 * self.samples + 99) // 100),
        ):
            seen = 0
            for index, count in enumerate(self.buckets):
                seen += count
                if rank and seen >= rank:
                    result[label] = self.maximum if index == 63 else (1 << index) - 1
                    break
        return result


@dataclass(slots=True)
class _Offer:
    lane: str
    data: bytes
    admitted: int
    started: int = 0
    work: bool = False
    completed: int = 0


class _Writer:
    """Single writer; unacknowledged entries remain counted while in flight."""

    def __init__(self, directory: Path, limits: Limits, stall: float) -> None:
        self.limits = limits
        self.stall = stall
        self.cv = Condition()
        self.pending: deque[_Offer] = deque()
        self.waiting: deque[_Offer] = deque()
        self.used_bytes = 0
        self.peak_items = 0
        self.peak_bytes = 0
        self.max_age_ns = 0
        self.bytes_written = 0
        self.error: str | None = None
        self.closed = False
        self.finished = False
        self.drain_ns = 0
        self.pull_wait_ns = 0
        self.pull_wait_count = 0
        self.batch_items = min(_BATCH_ITEMS, max(1, limits.items))
        # Leave room for both bounded frames before pulling another event.
        # If a configured limit cannot fit that worst case, drain first;
        # the normal offer checks still refuse an actually oversized event.
        self.pull_items = max(0, min(limits.items // 2, limits.items - 2))
        self.pull_bytes = max(
            0, min(limits.bytes // 2, limits.bytes - 2 * (_FRAME_MAX + _HEADER.size))
        )
        self.close_started: int | None = None
        self.close_deadline = 0
        self.files: dict[str, BinaryIO] = {}
        self.latency = _Latency()
        self.work_latency = _Latency()
        self.thread = Thread(target=self._run, name="f10-offline-writer", daemon=True)
        try:
            for lane in ("source", "consumer"):
                self.files[lane] = _create(directory / f"{lane}.bin")
            self.thread.start()
        except BaseException:
            with self.cv:
                self.closed = True
                self.error = "writer_error"
                self.cv.notify_all()
            if self.thread.ident is None:
                # No writer has acquired the streams. A thread whose startup
                # was interrupted will see the fence before its first write.
                for file in self.files.values():
                    file.close()
            else:
                try:
                    self.close()
                except EvidenceError:
                    pass
            raise

    def _age(self, now: int) -> None:
        """Called under the condition, including for offers that are refused."""
        if self.pending:
            age = now - self.pending[0].admitted
            self.max_age_ns = max(self.max_age_ns, age)
            if age >= self.limits.age_ns:
                self.error = self.error or "writer_age"
        if self.error is not None:
            self.cv.notify_all()

    def wait_for_credit(self, *, cancelled: Callable[[], bool] | None = None) -> None:
        """Backpressure a pullable source, never a refused or reserved offer."""
        started: int | None = None
        with self.cv:
            try:
                while True:
                    if cancelled is not None and cancelled():
                        self.error = self.error or "host_guard_stop"
                        self.cv.notify_all()
                        raise EvidenceError("host_guard_stop")
                    now = time.monotonic_ns()
                    self._age(now)
                    if self.closed:
                        self.error = self.error or "writer_error"
                        self.cv.notify_all()
                    if self.error is not None:
                        raise EvidenceError(self.error)
                    if (
                        len(self.pending) <= self.pull_items
                        and self.used_bytes <= self.pull_bytes
                    ):
                        return
                    if started is None:
                        started = now
                        self.pull_wait_count += 1
                    # pending includes entries already inside write/flush/fsync.
                    remaining = self.pending[0].admitted + self.limits.age_ns - now
                    if cancelled is not None:
                        remaining = min(remaining, _CLEANUP_NS)
                    self.cv.wait(remaining / SECOND)
            finally:
                if started is not None:
                    self.pull_wait_ns += time.monotonic_ns() - started

    def offer(
        self, lane: str, data: bytes, *, started: int = 0, work: bool = False
    ) -> None:
        now = time.monotonic_ns()
        with self.cv:
            if self.error is not None:
                raise EvidenceError(self.error)
            self._age(now)
            if self.closed:
                self.error = self.error or "writer_error"
            elif self.limits.age_ns == 0:
                self.error = self.error or "writer_age"
            elif len(self.pending) >= self.limits.items:
                self.error = self.error or "writer_items"
            elif self.used_bytes + len(data) > self.limits.bytes:
                self.error = self.error or "writer_bytes"
            if self.error is not None:
                self.cv.notify_all()
                raise EvidenceError(self.error)
            entry = _Offer(lane, data, now, started, work)
            self.pending.append(entry)
            self.waiting.append(entry)
            self.used_bytes += len(data)
            self.peak_items = max(self.peak_items, len(self.pending))
            self.peak_bytes = max(self.peak_bytes, self.used_bytes)
            if len(self.waiting) in (1, self.batch_items):
                self.cv.notify()

    def _run(self) -> None:
        # Only this thread closes its streams. A timed-out caller must never
        # close a descriptor still owned by a blocked write/flush/fsync.
        try:
            while True:
                with self.cv:
                    while not self.waiting and not self.closed and self.error is None:
                        self.cv.wait()
                    self._age(time.monotonic_ns())
                    if self.error is not None or not self.waiting:
                        return
                    delayed_until = time.monotonic_ns() + int(self.stall * SECOND)
                    while self.stall and self.error is None:
                        now = time.monotonic_ns()
                        self._age(now)
                        remaining = min(
                            delayed_until - now,
                            self.pending[0].admitted + self.limits.age_ns - now,
                        )
                        if self.error is not None or remaining <= 0:
                            break
                        self.cv.wait(remaining / SECOND)
                    if self.error is not None:
                        return
                    # Coalesce small arrivals briefly, but service backlog
                    # immediately and never extend the oldest ACK deadline.
                    batch_deadline = min(
                        self.waiting[0].admitted + _BATCH_NS,
                        self.pending[0].admitted + self.limits.age_ns,
                    )
                    while (
                        len(self.waiting) < self.batch_items
                        and not self.closed
                        and self.error is None
                    ):
                        now = time.monotonic_ns()
                        self._age(now)
                        if self.error is not None or now >= batch_deadline:
                            break
                        self.cv.wait((batch_deadline - now) / SECOND)
                    if self.error is not None:
                        return
                    batch = [
                        self.waiting.popleft()
                        for _ in range(min(len(self.waiting), self.batch_items))
                    ]
                lanes: set[str] = set()
                written_bytes = 0
                try:
                    # Buffered streams already coalesce writes. Do not copy
                    # payloads or contend with the producer for each frame.
                    for entry in batch:
                        written = self.files[entry.lane].write(entry.data)
                        written_bytes += written
                        if written != len(entry.data):
                            raise OSError("short ledger write")
                        lanes.add(entry.lane)
                finally:
                    with self.cv:
                        self.bytes_written += written_bytes
                        self._age(time.monotonic_ns())
                        failed = self.error is not None
                if failed:
                    return
                for lane in ("source", "consumer"):
                    if lane in lanes:
                        self.files[lane].flush()
                        os.fsync(self.files[lane].fileno())
                completed = time.monotonic_ns()
                with self.cv:
                    self._age(completed)
                    if self.error is not None:
                        return
                    for entry in batch:
                        if entry.started and entry.lane == "consumer":
                            elapsed = completed - entry.started
                            self.latency.add(elapsed)
                            if entry.work:
                                self.work_latency.add(elapsed)
                        entry.completed = completed
                        self.pending.popleft()
                        self.used_bytes -= len(entry.data)
                    self.cv.notify_all()
        except BaseException:
            with self.cv:
                self.error = self.error or "writer_error"
                self.cv.notify_all()
        finally:
            for file in self.files.values():
                try:
                    file.close()
                except Exception:
                    with self.cv:
                        self.error = self.error or "writer_error"
            with self.cv:
                self.finished = True
                self.cv.notify_all()

    def close(self, *, cancelled: Callable[[], bool] | None = None) -> None:
        started = time.monotonic_ns()
        with self.cv:
            self.closed = True
            self._age(started)
            if self.close_started is None:
                self.close_started = started
                self.close_deadline = started + _MAX_AGE_NS
                if self.pending:
                    self.close_deadline = min(
                        self.close_deadline,
                        self.pending[0].admitted + self.limits.age_ns,
                    )
            if self.error is not None:
                self.close_deadline = min(self.close_deadline, started)
            deadline = self.close_deadline
            close_started = self.close_started
            self.cv.notify_all()
        # One drain deadline plus a short cancellation/stream-close allowance.
        # Retrying close cannot reset either budget or release in-flight bytes.
        while self.thread.is_alive():
            now = time.monotonic_ns()
            if cancelled is not None and cancelled():
                with self.cv:
                    self.error = "host_guard_stop"
                    self.close_deadline = min(self.close_deadline, now)
                    deadline = self.close_deadline
                    self.cv.notify_all()
                break
            remaining = deadline - now
            if remaining <= 0:
                break
            if cancelled is not None:
                remaining = min(remaining, _CLEANUP_NS)
            self.thread.join(remaining / SECOND)
        with self.cv:
            self._age(time.monotonic_ns())
            if not self.finished:
                self.error = self.error or "writer_timeout"
                self.cv.notify_all()
        self.thread.join(max(0, deadline + _CLEANUP_NS - time.monotonic_ns()) / SECOND)
        with self.cv:
            self._age(time.monotonic_ns())
            self.drain_ns = time.monotonic_ns() - close_started
            if self.error is not None:
                raise EvidenceError(self.error)


def _create(path: Path) -> BinaryIO:
    return os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb")


def _write_file(path: Path, data: bytes) -> None:
    with _create(path) as file:
        if file.write(data) != len(data):
            raise OSError("short ledger write")
        file.flush()
        os.fsync(file.fileno())


def _directory_open(directory: Path) -> int:
    return os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)


def _directory_sync(directory: Path) -> None:
    fd = _directory_open(directory)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextmanager
def _locked(
    directory: Path,
    *,
    exclusive: bool,
    cancelled: Callable[[], bool] | None = None,
) -> Iterator[None]:
    # Only publication takes the exclusive lock. A blocked journal writer must
    # not prevent read-only inspection of a failed, mutually witnessed prefix.
    fd = _directory_open(directory)
    try:
        operation = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        if cancelled is None:
            fcntl.flock(fd, operation)
        else:
            while True:
                try:
                    fcntl.flock(fd, operation | fcntl.LOCK_NB)
                    break
                except OSError as exc:
                    if exc.errno not in (errno.EACCES, errno.EAGAIN):
                        raise
                    _check_cancelled(cancelled)
                    time.sleep(_CLEANUP_NS / SECOND)
        # Callers check cancellation before inspecting/publishing. Acquisition
        # itself may succeed after stop so cleanup can use a free lock, but an
        # aborted wait can never turn into a blocking cleanup reacquisition.
        yield
    finally:
        os.close(fd)


def _snapshot(
    directory: Path, *, binding: bool = True
) -> dict[str, tuple[int, ...] | None]:
    result: dict[str, tuple[int, ...] | None] = {}
    for name in _FILES if binding else _FILES[:-1]:
        try:
            metadata = (directory / name).lstat()
        except OSError:
            result[name] = None
        else:
            result[name] = (
                metadata.st_dev,
                metadata.st_ino,
                metadata.st_mode,
                metadata.st_size,
                metadata.st_mtime_ns,
                metadata.st_ctime_ns,
            )
    return result


class _Guard:
    """Latch stops, including probe exceptions, without probing again in cleanup."""

    def __init__(self, probe: Callable[[], bool]) -> None:
        self.probe = probe
        self.stopped = False

    def __call__(self) -> bool:
        if not self.stopped:
            try:
                self.stopped = bool(self.probe())
            except BaseException:
                self.stopped = True
        return self.stopped


def _pending(directory: Path) -> bool:
    try:
        (directory / ".binding.pending").lstat()
    except FileNotFoundError:
        return False
    except OSError:
        # An unreadable entry is not proof that publication committed.
        pass
    return True


def _binding_owned(path: Path, identity: tuple[int, int]) -> bool:
    try:
        metadata = path.lstat()
    except OSError:
        return False
    return (
        stat.S_ISREG(metadata.st_mode)
        and (metadata.st_dev, metadata.st_ino) == identity
    )


def _binding_valid(
    directory: Path, name: str, data: bytes, identity: tuple[int, int]
) -> bool:
    file = _open_read(directory, name)
    if file is None:
        return False
    with file:
        metadata = os.fstat(file.fileno())
        return (
            (metadata.st_dev, metadata.st_ino) == identity
            and metadata.st_size == len(data)
            and file.read(len(data) + 1) == data
            and _binding_owned(directory / name, identity)
        )


def _publish(
    directory: Path,
    data: bytes,
    snapshot: object,
    failure: BinaryIO,
    cancelled: Callable[[], bool] | None,
    publication: _Publication,
) -> None:
    private = directory / ".binding.pending"
    identity = None
    published = locked = False
    with ExitStack() as stack:
        try:
            _check_cancelled(cancelled)
            # Keep the owned inode open through commit; replacement cannot reuse it.
            staged = stack.enter_context(_create(private))
            metadata = os.fstat(staged.fileno())
            identity = (metadata.st_dev, metadata.st_ino)
            if staged.write(data) != len(data):
                raise OSError("short ledger write")
            staged.flush()
            os.fsync(staged.fileno())
            stack.enter_context(_locked(directory, exclusive=True, cancelled=cancelled))
            locked = True
            _check_cancelled(cancelled)
            if _snapshot(directory, binding=False) != snapshot or not _binding_valid(
                directory, private.name, data, identity
            ):
                raise EvidenceError("evidence_changed")
            # Pending is durable before exposing the public link.
            _directory_sync(directory)
            _check_cancelled(cancelled)
            os.link(private, directory / "binding.json", follow_symlinks=False)
            published = True
            _directory_sync(directory)
            _check_cancelled(cancelled)
            if (
                _snapshot(directory, binding=False) != snapshot
                or not _binding_valid(directory, private.name, data, identity)
                or not _binding_valid(directory, "binding.json", data, identity)
            ):
                raise EvidenceError("evidence_changed")
            # Generic callbacks are cooperative: this final sticky poll is
            # after both binding validations, but cannot serialize an external
            # setter with unlink. PublicationStop supplies that stronger order.
            _check_cancelled(cancelled)
            token = cancelled.probe if isinstance(cancelled, _Guard) else cancelled
            try:
                with (
                    token._mutex
                    if isinstance(token, PublicationStop)
                    else nullcontext()
                ):
                    if isinstance(token, PublicationStop) and token._event.is_set():
                        raise EvidenceError("host_guard_stop")
                    # Mark uncertainty before the syscall: it may unlink and
                    # then raise before control returns.
                    publication.irreversible = True
                    private.unlink()
            except BaseException:
                if publication.irreversible and _binding_owned(private, identity):
                    # The owned fence positively remains: unlink did not commit.
                    publication.irreversible = False
                raise
            # Unlink commits; directory fsync is required for acknowledgement.
            # A sync/teardown error refuses success without undoing that commit.
            _directory_sync(directory)
        except BaseException as exc:
            if publication.irreversible:
                raise
            if not locked:
                stack.enter_context(
                    _locked(directory, exclusive=True, cancelled=cancelled)
                )
            reason = str(exc) if isinstance(exc, EvidenceError) else "writer_error"
            # Failure must be durable before pending can be removed. Interrupted
            # cleanup leaves pending intact, and live readers stay fenced.
            _failure(failure, "failed", reason)
            if published or (
                identity is not None
                and _binding_owned(directory / "binding.json", identity)
            ):
                (directory / "binding.json").unlink(missing_ok=True)
            _directory_sync(directory)
            if identity is not None and _binding_owned(private, identity):
                private.unlink()
            raise


def _failure(file: BinaryIO, status: str, reason: str = "") -> None:
    data = canonical({"status": status, "reason": reason})
    file.seek(0)
    file.write(data.ljust(_FAILURE_SIZE, b" "))
    file.flush()
    os.fsync(file.fileno())


def _digest(seq: int, previous: str, payload: bytes) -> bytes:
    digest = sha256(bytes.fromhex(previous))
    digest.update(seq.to_bytes(8, "big"))
    digest.update(payload)
    return digest.digest()


def _frame(seq: int, previous: str, payload: bytes) -> tuple[bytes, str]:
    if not 0 < len(payload) <= _FRAME_MAX:
        raise EvidenceError("frame_size")
    digest = _digest(seq, previous, payload)
    header = _HEADER.pack(len(payload), seq, zlib.crc32(payload), digest)
    return header + payload, digest.hex()


def _json(data: bytes, maximum: int) -> object:
    if len(data) > maximum:
        raise ValueError("oversize")
    try:
        value = json.loads(data)
        if canonical(value) != data:
            raise ValueError("noncanonical")
    except RecursionError:
        raise ValueError("json_depth") from None
    return value


def _open_read(directory: Path, name: str) -> BinaryIO | None:
    path = directory / name
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0))
    except OSError:
        return None
    try:
        metadata = os.fstat(fd)
        if stat.S_ISREG(metadata.st_mode) and metadata.st_size <= _ATTEMPT_MAX:
            return os.fdopen(fd, "rb")
    except OSError:
        pass
    os.close(fd)
    return None


def _small(directory: Path, name: str, maximum: int = 16384) -> object | None:
    file = _open_read(directory, name)
    if file is None:
        return None
    with file:
        try:
            size = os.fstat(file.fileno()).st_size
            if size > maximum or (name == "failure.json" and size != _FAILURE_SIZE):
                return None
            raw = file.read(maximum + 1)
            return _json(raw.rstrip(b" ") if name == "failure.json" else raw, maximum)
        except (OSError, ValueError, UnicodeError, TypeError, OverflowError):
            return None


class _Reader:
    def __init__(self, directory: Path, name: str) -> None:
        self.file = _open_read(directory, name)
        self.reason: str | None = None if self.file is not None else f"{name}_missing"
        self.count = 0
        self.root = _ZERO
        self.size = 0

    def next(self) -> bytes | None:
        if self.reason or self.file is None:
            return None
        try:
            return self._next()
        except OSError:
            self.reason = "frame_read"
            return None

    def _next(self) -> bytes | None:
        assert self.file is not None
        header = self.file.read(_HEADER.size)
        if not header:
            return None
        if len(header) != _HEADER.size:
            self.reason = "frame_truncated"
            return None
        size, seq, crc, digest = _HEADER.unpack(header)
        if not 0 < size <= _FRAME_MAX or self.size + _HEADER.size + size > _ATTEMPT_MAX:
            self.reason = "frame_size"
            return None
        if seq != self.count + 1:
            self.reason = "frame_integrity"
            return None
        payload = self.file.read(size)
        if len(payload) != size:
            self.reason = "frame_truncated"
            return None
        if crc != zlib.crc32(payload) or digest != _digest(seq, self.root, payload):
            self.reason = "frame_integrity"
            return None
        self.count += 1
        self.size += _HEADER.size + size
        self.root = digest.hex()
        return payload

    def close(self) -> None:
        if self.file is not None:
            self.file.close()


def _highwater(high: dict[str, int], event: Event) -> None:
    if isinstance(event, Delivery):
        high[f"delivery_{event.channel}"] = event.ordinal
        high[f"generation_{event.channel}"] = event.generation
    elif isinstance(event, Health):
        high[f"health_{event.channel}"] = event.seq
        high[f"generation_{event.channel}"] = event.generation
        if event.kind == "close":
            high[f"close_{event.channel}"] = event.seq
        if event.kind in ("fault", "clock", "loss"):
            key = f"failure_{event.channel}"
            high[key] = high.get(key, 0) + 1
    elif isinstance(event, Callback):
        key = f"callback_{event.channel}"
        high[key] = high.get(key, 0) + 1
    elif isinstance(event, Work):
        high["work"] = high.get("work", 0) + 1
    elif isinstance(event, Mark):
        high["mark"] = high.get("mark", 0) + 1
    elif isinstance(event, Review):
        high["review"] = high.get("review", 0) + 1
    elif isinstance(event, ProducerEnd):
        high["producer_end"] = high.get("producer_end", 0) + 1
        high["producer_count"] = event.count
    high["events"] = high.get("events", 0) + 1


def _plan(directory: Path) -> Plan:
    metadata = _small(directory, "plan.json")
    if not isinstance(metadata, dict) or set(metadata) != {"plan", "policy", "framing"}:
        raise EvidenceError("plan_missing")
    values = metadata["plan"]
    if not isinstance(values, dict) or set(values) != {
        field.name for field in fields(Plan)
    }:
        raise EvidenceError("plan_invalid")
    try:
        plan = Plan(**values)
        if canonical(
            {"plan": plan, "policy": scope(plan), "framing": _FRAMING}
        ) != canonical(metadata):
            raise ValueError("policy mismatch")
    except (ValueError, TypeError):
        raise EvidenceError("plan_invalid") from None
    return plan


def _terminal(
    directory: Path, lane: str, reader: _Reader, high: dict[str, int] | None = None
) -> bool:
    actual = _small(directory, f"{lane}-terminal.json")
    expected: dict[str, object] = {
        "records": reader.count,
        "chain": reader.root,
        "bytes": reader.size,
    }
    if high is not None:
        expected["highwater"] = high
    return canonical(actual) == canonical(expected) and reader.reason is None


def _check_cancelled(cancelled: Callable[[], bool] | None) -> None:
    if cancelled is not None and cancelled():
        raise EvidenceError("host_guard_stop")


def _run_digests(run: Run, cancelled: Callable[[], bool] | None) -> tuple[str, str]:
    """Hash the same canonical bytes, serializing each bounded row only once."""
    whole = sha256()
    rows = sha256()
    whole.update(b"{")
    for index, field in enumerate(sorted(fields(run), key=lambda field: field.name)):
        _check_cancelled(cancelled)
        if index:
            whole.update(b",")
        whole.update(canonical(field.name))
        whole.update(b":")
        if field.name != "rows":
            whole.update(canonical(getattr(run, field.name)))
            continue
        whole.update(b"[")
        rows.update(b"[")
        for row_index, row in enumerate(run.rows):
            _check_cancelled(cancelled)
            if row_index:
                whole.update(b",")
                rows.update(b",")
            encoded = canonical(row)
            whole.update(encoded)
            rows.update(encoded)
        whole.update(b"]")
        rows.update(b"]")
    whole.update(b"}")
    _check_cancelled(cancelled)
    return whole.hexdigest(), rows.hexdigest()


def _rebuild(
    directory: Path,
    plan: Plan,
    count: int,
    source_root: str,
    consumer_root: str,
    *,
    cancelled: Callable[[], bool] | None = None,
) -> Engine:
    """Recheck both lanes; source bytes alone never restore a past decision."""
    _check_cancelled(cancelled)
    engine = Engine(plan)
    source = _Reader(directory, "source.bin")
    consumer = _Reader(directory, "consumer.bin")
    try:
        for _ in range(count):
            _check_cancelled(cancelled)
            raw = source.next()
            output = consumer.next()
            if raw is None or output is None:
                raise EvidenceError("prefix_changed")
            if engine.push(decode_event(raw), raw=raw) != output:
                raise EvidenceError("prefix_changed")
        _check_cancelled(cancelled)
        if source.root != source_root or consumer.root != consumer_root:
            raise EvidenceError("prefix_changed")
    except BaseException:
        del engine
        raise
    finally:
        source.close()
        consumer.close()
    return engine


def _inspect(
    directory: Path,
    *,
    unbound_ok: bool = False,
    cancelled: Callable[[], bool] | None = None,
) -> tuple[Run, dict[str, object]]:
    _check_cancelled(cancelled)
    snapshot = _snapshot(directory)
    plan = _plan(directory)
    source = _Reader(directory, "source.bin")
    consumer = _Reader(directory, "consumer.bin")
    engine: Engine | None
    engine = Engine(plan)
    high: dict[str, int] = {}
    paired = 0
    paired_source = paired_consumer = _ZERO
    reasons: list[str] = ["binding_pending"] if _pending(directory) else []
    matched = True
    try:
        try:
            while True:
                _check_cancelled(cancelled)
                raw = source.next()
                output = consumer.next()
                if raw is None and output is None:
                    break
                if source.size + consumer.size > _ATTEMPT_MAX:
                    reasons.append("attempt_size")
                    break
                if raw is not None:
                    try:
                        event = decode_event(raw)
                        _highwater(high, event)
                    except (EvidenceError, ValueError, TypeError):
                        matched = False
                        if "source_invalid" not in reasons:
                            reasons.append("source_invalid")
                        event = None
                else:
                    event = None
                if raw is None or output is None:
                    matched = False
                    if "asymmetric_prefix" not in reasons:
                        reasons.append("asymmetric_prefix")
                if matched and event is not None and output is not None:
                    try:
                        expected = engine.push(event, raw=raw)
                    except EvidenceError:
                        matched = False
                        reasons.append("consumer_invalid")
                    else:
                        if expected != output:
                            matched = False
                            reasons.append("consumer_mismatch")
                        else:
                            paired += 1
                            paired_source, paired_consumer = source.root, consumer.root
                if source.reason or consumer.reason:
                    break
            _check_cancelled(cancelled)
            if source.reason:
                reasons.append("source_corrupt")
            if consumer.reason:
                reasons.append("consumer_corrupt")
            if not _terminal(directory, "source", source, high):
                reasons.append("source_terminal")
            _check_cancelled(cancelled)
            if not _terminal(directory, "consumer", consumer):
                reasons.append("consumer_terminal")
        finally:
            source.close()
            consumer.close()
        _check_cancelled(cancelled)
        if "consumer_mismatch" in reasons or "consumer_invalid" in reasons:
            # Drop the potentially advanced engine before allocating a second
            # full deduplication set for the mutually verified prefix.
            engine = None
            try:
                engine = _rebuild(
                    directory,
                    plan,
                    paired,
                    paired_source,
                    paired_consumer,
                    cancelled=cancelled,
                )
            except EvidenceError as exc:
                if str(exc) == "host_guard_stop":
                    raise
                clear_frames(exc.__traceback__)
                engine = Engine(plan)
                paired = 0
                reasons.append("prefix_changed")
            except (ValueError, TypeError) as exc:
                clear_frames(exc.__traceback__)
                engine = Engine(plan)
                paired = 0
                reasons.append("prefix_changed")
        _check_cancelled(cancelled)
        failure = _small(directory, "failure.json", _FAILURE_SIZE)
        if failure != {"status": "complete", "reason": ""}:
            if (
                isinstance(failure, dict)
                and set(failure) == {"status", "reason"}
                and failure["status"] == "failed"
                and type(failure["reason"]) is str
                and failure["reason"] in _FAILURES
            ):
                reasons.append(failure["reason"])
            else:
                reasons.append("failure_record")
        binding = _small(directory, "binding.json")
        if binding is None and not unbound_ok:
            reasons.append("binding_missing")
        _check_cancelled(cancelled)
        candidate = engine.finish()
        run_digest, rows_digest = _run_digests(candidate, cancelled)
        expected_binding = {
            "plan": sha256(canonical(plan)).hexdigest(),
            "policy": sha256(canonical(scope(plan))).hexdigest(),
            "source": {
                "records": source.count,
                "chain": source.root,
                "bytes": source.size,
                "highwater": high,
            },
            "consumer": {
                "records": consumer.count,
                "chain": consumer.root,
                "bytes": consumer.size,
            },
            "run": run_digest,
            "rows": rows_digest,
        }
        if binding is not None and canonical(binding) != canonical(expected_binding):
            reasons.append("binding_mismatch")
        if candidate.issues:
            reasons.append("run_unresolved")
        if source.size + consumer.size > _ATTEMPT_MAX:
            reasons.append("attempt_size")
        if _snapshot(directory) != snapshot:
            reasons.append("evidence_changed")
        if _pending(directory) and "binding_pending" not in reasons:
            reasons.append("binding_pending")
        sealed = not reasons and (binding is not None or unbound_ok)
        _check_cancelled(cancelled)
        if sealed:
            run = candidate
        else:
            del candidate
            run = engine.finish(tuple(dict.fromkeys(reasons)))
        _check_cancelled(cancelled)
        del snapshot["binding.json"]
        return run, {
            "sealed": sealed,
            "records": paired,
            "binding": expected_binding,
            "snapshot": snapshot,
        }
    finally:
        engine = None


def recover(
    directory: Path, *, cancelled: Callable[[], bool] | None = None
) -> tuple[Run, dict[str, object]]:
    """Read-only quarantine or exact joint validation; never fill a missing record."""
    cancelled = _Guard(cancelled) if cancelled is not None else None
    _check_cancelled(cancelled)
    directory = Path(directory)
    if directory.is_symlink() or not directory.is_dir():
        raise EvidenceError("directory_invalid")
    with _locked(directory, exclusive=False, cancelled=cancelled):
        _check_cancelled(cancelled)
        run, details = _inspect(directory, cancelled=cancelled)
    return run, {"sealed": details["sealed"], "records": details["records"]}


def record(
    directory: Path,
    plan: Plan,
    events: Iterable[Event],
    *,
    limits: Limits = Limits(),
    stall: float = 0.0,
    pull: bool = False,
    cancelled: Callable[[], bool] | None = None,
) -> tuple[Run, dict[str, object]]:
    """Record offline evidence; pull pacing is not a pressure qualification.

    PublicationStop orders accepted stops against publication. Other callable
    guards are sticky cooperative probes, including a final post-validation
    poll, not an atomic external-stop/publication ordering guarantee.
    """
    if (
        not isinstance(limits, Limits)
        or type(stall) not in (int, float)
        or not 0 <= stall <= 60
        or type(pull) is not bool
        or (cancelled is not None and not callable(cancelled))
    ):
        raise ValueError("invalid ledger configuration")
    cancelled = _Guard(cancelled) if cancelled is not None else None
    directory = Path(directory)
    directory.mkdir(mode=0o700, parents=False, exist_ok=False)
    failure = _create(directory / "failure.json")
    writer: _Writer | None = None
    engine: Engine | None = None
    work_service = _Latency()
    source_count = consumer_count = source_bytes = consumer_bytes = 0
    source_hash = consumer_hash = _ZERO
    high: dict[str, int] = {}
    reason: str | None = None
    writer_closed = False
    publication = _Publication()
    stage = "writer"
    try:
        _failure(failure, "open")
        _check_cancelled(cancelled)
        _write_file(
            directory / "plan.json",
            canonical({"plan": plan, "policy": scope(plan), "framing": _FRAMING}),
        )
        _directory_sync(directory.parent)
        writer = _Writer(directory, limits, stall)
        engine = Engine(plan)
        stage = "producer"
        iterator = iter(events)
        while True:
            _check_cancelled(cancelled)
            if pull:
                stage = "writer"
                writer.wait_for_credit(cancelled=cancelled)
            stage = "producer"
            try:
                event = next(iterator)
            except StopIteration:
                break
            stage = "evidence"
            _check_cancelled(cancelled)
            admitted = time.monotonic_ns()
            raw = encode_event(event)
            source_frame, next_source_hash = _frame(source_count + 1, source_hash, raw)
            if source_bytes + consumer_bytes + len(source_frame) > _ATTEMPT_MAX:
                raise EvidenceError("writer_bytes")
            writer.offer("source", source_frame)
            source_count += 1
            source_hash = next_source_hash
            source_bytes += len(source_frame)
            _highwater(high, event)
            if isinstance(event, Work):
                service_started = time.monotonic_ns()
                consumer_raw = engine.push(event, raw=raw)
                work_service.add(time.monotonic_ns() - service_started)
            else:
                consumer_raw = engine.push(event, raw=raw)
            _check_cancelled(cancelled)
            consumer_frame, next_consumer_hash = _frame(
                consumer_count + 1, consumer_hash, consumer_raw
            )
            if source_bytes + consumer_bytes + len(consumer_frame) > _ATTEMPT_MAX:
                raise EvidenceError("writer_bytes")
            writer.offer(
                "consumer",
                consumer_frame,
                started=admitted,
                work=isinstance(event, Work),
            )
            consumer_count += 1
            consumer_hash = next_consumer_hash
            consumer_bytes += len(consumer_frame)
        # Only the independent validation engine may retain full-run dedup state.
        engine = None
        stage = "writer"
        writer.close(cancelled=cancelled)
        writer_closed = True
        _check_cancelled(cancelled)
        _write_file(
            directory / "source-terminal.json",
            canonical(
                {
                    "records": source_count,
                    "chain": source_hash,
                    "bytes": source_bytes,
                    "highwater": high,
                }
            ),
        )
        _check_cancelled(cancelled)
        _write_file(
            directory / "consumer-terminal.json",
            canonical(
                {
                    "records": consumer_count,
                    "chain": consumer_hash,
                    "bytes": consumer_bytes,
                }
            ),
        )
        _check_cancelled(cancelled)
        _failure(failure, "complete")
        _directory_sync(directory)
        run, inspection = _inspect(directory, unbound_ok=True, cancelled=cancelled)
        paired = inspection["records"]
        if not inspection["sealed"]:
            raise EvidenceError("reconciliation")
        _check_cancelled(cancelled)
        _publish(
            directory,
            canonical(inspection["binding"]),
            inspection["snapshot"],
            failure,
            cancelled,
            publication,
        )
    except BaseException as exc:
        if publication.irreversible:
            # Readers may already have observed this seal. Even an uncertain
            # unlink or failed teardown must not turn it into failed evidence.
            if not isinstance(exc, Exception):
                raise
            raise EvidenceError("writer_error") from None
        # Exceptions from push retain self through their traceback otherwise.
        engine = None
        clear_frames(exc.__traceback__)
        if isinstance(exc, EvidenceError):
            code = str(exc)
            reason = code if code in _FAILURES else "evidence_invalid"
        elif not isinstance(exc, Exception):
            reason = "interrupted"
        elif stage == "producer":
            reason = "producer_error"
        else:
            reason = (
                "writer_error"
                if stage == "writer" or isinstance(exc, OSError)
                else "evidence_invalid"
            )
        if cancelled is not None and cancelled():
            reason = "host_guard_stop"
        if reason == "host_guard_stop" and writer is not None:
            with writer.cv:
                writer.error = "host_guard_stop"
                writer.cv.notify_all()
        failure_written = True
        try:
            # Persist the reserved failure even when the writer cannot stop.
            _failure(failure, "failed", reason)
        except OSError:
            failure_written = False
        finally:
            if writer is not None and not writer_closed:
                try:
                    writer.close(cancelled=cancelled)
                except EvidenceError as close_error:
                    if (
                        str(close_error) == "host_guard_stop"
                        and reason != "host_guard_stop"
                    ):
                        reason = "host_guard_stop"
                        try:
                            _failure(failure, "failed", reason)
                        except OSError:
                            failure_written = False
        if not isinstance(exc, Exception):
            raise
        if reason == "host_guard_stop":
            raise EvidenceError("host_guard_stop") from None
        if not failure_written:
            raise EvidenceError("writer_error") from None
        try:
            _check_cancelled(cancelled)
            _directory_sync(directory)
            run, recovery = recover(directory, cancelled=cancelled)
        except EvidenceError as recovery_error:
            if str(recovery_error) == "host_guard_stop":
                try:
                    _failure(failure, "failed", "host_guard_stop")
                except OSError:
                    raise EvidenceError("host_guard_stop") from None
                raise
            raise EvidenceError("writer_error") from None
        except OSError:
            raise EvidenceError("writer_error") from None
        paired = recovery["records"]
    finally:
        try:
            failure.close()
        except OSError:
            raise EvidenceError("writer_error") from None
    if writer is not None:
        with writer.cv:
            ack_latency = writer.latency.report()
            work_latency = writer.work_latency.report()
            pending_items = len(writer.pending)
            pending_bytes = writer.used_bytes
    else:
        ack_latency = work_latency = _Latency().report()
        pending_items = pending_bytes = 0
    metrics: dict[str, object] = {
        "sealed": reason is None,
        "records": paired,
        "peak_items": writer.peak_items if writer is not None else 0,
        "peak_bytes": writer.peak_bytes if writer is not None else 0,
        "max_age_ns": writer.max_age_ns if writer is not None else 0,
        "drain_ns": writer.drain_ns if writer is not None else 0,
        "pull": pull,
        "pull_wait_ns": writer.pull_wait_ns if writer is not None else 0,
        "pull_wait_count": writer.pull_wait_count if writer is not None else 0,
        "bytes_written": writer.bytes_written if writer is not None else 0,
        "unacknowledged_items": pending_items,
        "unacknowledged_bytes": pending_bytes,
        "writer_finished": writer.finished if writer is not None else True,
        "physical_bytes": sum(
            (directory / name).stat().st_blocks * 512
            for name in _FILES
            if (directory / name).exists()
        ),
        "durability_boundary": "batch_fsync",
        "ack_latency_ns": ack_latency,
        "work_ack_latency_ns": work_latency,
        "work_service_ns": work_service.report(),
        "work_service_boundary": "consumer_push_before_durability",
    }
    return run, metrics
