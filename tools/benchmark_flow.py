"""Offline, single-attempt F10 host qualification using generated synthetic events only.

Run one scenario per process. Logical application times in the workload are synthetic;
wall, host, filesystem and acknowledgement measurements come from this machine.
No production collector, network transport or private input is used.
"""

from __future__ import annotations

import argparse
import ctypes
from dataclasses import asdict, dataclass
from functools import lru_cache
from itertools import pairwise
import json
import math
import os
from pathlib import Path
import re
import resource
import stat
import subprocess
import threading
import time
from typing import Any, Iterable

from src.workstation.f10.ledger import Limits, PublicationStop, record, recover
from src.workstation.f10.schema import Delivery, Event, EvidenceError, Plan, Work
from tools.flow_fixtures import workload

GIB = 1 << 30
STUDY_CEILING = 50 * GIB
FREE_FLOOR = 150 * GIB
OPEN_RESERVE = GIB
ENGINE_TARGET = 256 * (1 << 20)
RSS_STOP = GIB
SWAP_OUT_STOP = 32_768
IDLE_FLOOR = 0.12
MAX_HOST_SAMPLES = 4096
DEDUP_RESERVE = 96 * (1 << 20)
DEDUP_ENTRY_LOWER_BOUND = 256


@dataclass(frozen=True, slots=True)
class Budget:
    accepted: bool
    reasons: tuple[str, ...]
    projected_capture_bytes: int
    projected_auxiliary_bytes: int
    existing_sealed_bytes: int
    existing_auxiliary_bytes: int
    failed_attempt_bytes: int
    simultaneous_peak_bytes: int
    free_after_reservation_bytes: int


def capacity_budget(
    book_rate: int,
    tape_rate: int,
    seconds: int,
    free_bytes: int,
    *,
    sealed_bytes: int = 0,
    auxiliary_bytes: int = 0,
    failed_attempt_bytes: int = 0,
    burst_factor: int = 1,
    burst_seconds: int = 0,
) -> Budget:
    """Conservative B.1 hypothetical sizes, never observed feed sizes.

    P uses 700/450 combined bytes per quote/trade; capture reserves 2P and
    auxiliaries 7P. OPEN simultaneously reserves a full GiB, not 2P on top.
    Existing failed attempts remain charged. These supplied charges are not
    measured occupied blocks and receive no credit against host free space.
    The separate host preflight reserves the entire worst-case study ceiling.
    """
    if (
        any(
            type(value) is not int
            for value in (
                book_rate,
                tape_rate,
                seconds,
                free_bytes,
                sealed_bytes,
                auxiliary_bytes,
                failed_attempt_bytes,
                burst_factor,
                burst_seconds,
            )
        )
        or not 1 <= book_rate <= 200
        or not 1 <= tape_rate <= 100
        or not 1 <= seconds <= 3600
        or not 1 <= burst_factor <= 8
        or not 0 <= burst_seconds <= seconds
        or min(free_bytes, sealed_bytes, auxiliary_bytes, failed_attempt_bytes) < 0
    ):
        raise ValueError("invalid bounded capacity parameters")
    offered_seconds = seconds + (burst_factor - 1) * burst_seconds
    p = offered_seconds * (700 * book_rate + 450 * tape_rate)
    capture = 2 * p
    auxiliary = 7 * p
    peak = (
        sealed_bytes + auxiliary_bytes + failed_attempt_bytes + OPEN_RESERVE + auxiliary
    )
    remaining = free_bytes - OPEN_RESERVE - auxiliary
    reasons = []
    if capture > OPEN_RESERVE:
        reasons.append("projected_capture_exceeds_open_reserve")
    if peak > STUDY_CEILING:
        reasons.append("simultaneous_study_ceiling")
    if remaining < FREE_FLOOR:
        reasons.append("boot_free_floor_after_reservation")
    return Budget(
        not reasons,
        tuple(reasons),
        capture,
        auxiliary,
        sealed_bytes,
        auxiliary_bytes,
        failed_attempt_bytes,
        peak,
        remaining,
    )


def _dedup_preflight(
    book_rate: int,
    tape_rate: int,
    seconds: int,
    burst_factor: int,
    burst_seconds: int,
) -> dict[str, Any]:
    # _times(n, 100) spaces BBOs within 898 ms. Identical millisecond
    # timestamps have identical levels, hence one book identity, even in bursts.
    def books_per_second(rate: int) -> int:
        step = 898_000_000 // rate
        return min(rate, (rate - 1) * step // 1_000_000 + 1)

    book = (seconds - burst_seconds) * books_per_second(
        book_rate
    ) + burst_seconds * books_per_second(book_rate * burst_factor)
    # Trade ordinal-derived tids are distinct even when timestamps coincide.
    tape = tape_rate * (seconds + (burst_factor - 1) * burst_seconds)
    lower_bound = (book + tape) * DEDUP_ENTRY_LOWER_BOUND
    return {
        "accepted": lower_bound <= DEDUP_RESERVE,
        "reasons": (
            ["known_workload_dedup_lower_bound_exceeds_reserve"]
            if lower_bound > DEDUP_RESERVE
            else []
        ),
        "distinct_book_identities": book,
        "distinct_trade_identities": tape,
        "distinct_identities": book + tape,
        "entry_reservation_lower_bound_bytes": DEDUP_ENTRY_LOWER_BOUND,
        "reservation_lower_bound_bytes": lower_bound,
        "dedup_reserve_bytes": DEDUP_RESERVE,
        "scope": (
            "exact identities for the generated workload; 256-byte per-entry "
            "hash reservation only, excluding retained keys and values; "
            "passing this necessary bound does not establish memory fit or host capacity"
        ),
    }


@dataclass(frozen=True, slots=True)
class HostSample:
    at_ns: int
    cpu_ticks: tuple[int, int, int, int]
    pressure: int
    swapouts: int
    swap_used_bytes: int
    free_bytes: int
    rss_peak_bytes: int


def sample_guard(
    previous: HostSample, current: HostSample, low_idle_streak: int
) -> tuple[tuple[str, ...], int, float | None]:
    """Fail closed on missing/nonmonotonic host counters; guard is not a load generator."""
    idle = None
    if len(previous.cpu_ticks) == len(current.cpu_ticks) == 4:
        delta = tuple(
            b - a for a, b in zip(previous.cpu_ticks, current.cpu_ticks, strict=True)
        )
        total = sum(delta)
        if total > 0 and min(delta) >= 0:
            idle = delta[2] / total
    streak = low_idle_streak + 1 if idle is not None and idle < IDLE_FLOOR else 0
    reasons = []
    if idle is None:
        reasons.append("cpu_idle_sample_unavailable")
    if streak >= 3:
        reasons.append("three_low_cpu_idle_samples")
    if current.pressure != 1:
        reasons.append("memory_pressure")
    if current.swapouts < previous.swapouts:
        reasons.append("swapouts_counter_discontinuity")
    elif current.swapouts - previous.swapouts > SWAP_OUT_STOP:
        reasons.append("swapouts_pages_per_sample")
    if current.rss_peak_bytes >= RSS_STOP:
        reasons.append("rss_stop")
    if current.free_bytes < FREE_FLOOR:
        reasons.append("boot_free_floor")
    return tuple(reasons), streak, idle


def _sysctl(name: str) -> str:
    return subprocess.check_output(
        ("sysctl", "-n", name),
        text=True,
        stderr=subprocess.DEVNULL,
        timeout=5,
    ).strip()


@lru_cache(maxsize=1)
def _mach_library() -> tuple[Any, int]:
    library = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
    library.mach_host_self.argtypes = []
    library.mach_host_self.restype = ctypes.c_uint
    library.host_statistics.argtypes = [
        ctypes.c_uint,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_int),
        ctypes.POINTER(ctypes.c_uint),
    ]
    library.host_statistics.restype = ctypes.c_int
    library.mach_port_deallocate.argtypes = [ctypes.c_uint, ctypes.c_uint]
    library.mach_port_deallocate.restype = ctypes.c_int
    task = ctypes.c_uint.in_dll(library, "mach_task_self_").value
    return library, task


def _cpu_ticks() -> tuple[int, int, int, int]:
    """Mach HOST_CPU_LOAD_INFO: four natural_t counters, USER/SYSTEM/IDLE/NICE."""
    library, task = _mach_library()
    host = library.mach_host_self()
    if not host:
        raise RuntimeError("host CPU port unavailable")
    try:
        ticks = (ctypes.c_uint * 4)()
        count = ctypes.c_uint(4)
        result = library.host_statistics(
            host,
            3,
            ctypes.cast(ticks, ctypes.POINTER(ctypes.c_int)),
            ctypes.byref(count),
        )
        if result != 0 or count.value != 4:
            raise RuntimeError("host CPU counters unavailable")
        return ticks[0], ticks[1], ticks[2], ticks[3]
    finally:
        if library.mach_port_deallocate(task, host) != 0:
            raise RuntimeError("host CPU port release failed")


def host_sample(root: Path) -> HostSample:
    """Actual Darwin host counters; unavailable counters refuse qualification."""
    if os.uname().sysname != "Darwin":
        raise RuntimeError("Darwin host counters required")
    cpu = _cpu_ticks()
    pressure = int(_sysctl("kern.memorystatus_vm_pressure_level"))
    swap = re.search(r"used\s*=\s*(\d+(?:\.\d+)?)([KMG])", _sysctl("vm.swapusage"))
    if swap is None:
        raise RuntimeError("missing swap usage")
    swap_bytes = int(
        float(swap.group(1)) * {"K": 1 << 10, "M": 1 << 20, "G": GIB}[swap.group(2)]
    )
    vm = subprocess.check_output(
        ("vm_stat",), text=True, stderr=subprocess.DEVNULL, timeout=5
    )
    page = re.search(r"page size of (\d+) bytes", vm)
    outs = re.search(r"^Swapouts:\s*(\d+)\.", vm, re.MULTILINE)
    if page is None or int(page.group(1)) <= 0 or outs is None:
        raise RuntimeError("missing swapouts counter or page size")
    stats = os.statvfs(root)
    return HostSample(
        time.monotonic_ns(),
        cpu,
        pressure,
        int(outs.group(1)),
        swap_bytes,
        stats.f_bavail * stats.f_frsize,
        resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
    )


def allocated_bytes(directory: Path) -> tuple[int, int]:
    """Complete logical/block census; missing, unreadable or linked paths refuse."""

    def walk_error(error: OSError) -> None:
        raise error

    if not stat.S_ISDIR(directory.lstat().st_mode):
        raise RuntimeError("synthetic attempt must be a directory")
    logical = physical = 0
    for base, directories, files in os.walk(
        directory, followlinks=False, onerror=walk_error
    ):
        for name in directories:
            if not stat.S_ISDIR((Path(base) / name).lstat().st_mode):
                raise RuntimeError("non-directory in synthetic attempt")
        for name in files:
            st = (Path(base) / name).lstat()
            if not stat.S_ISREG(st.st_mode):
                raise RuntimeError("non-regular file in synthetic attempt")
            logical += st.st_size
            physical += st.st_blocks * 512
    return logical, physical


class GuardSampler:
    def __init__(
        self,
        root: Path,
        attempt: Path,
        auxiliary_reserve: int,
        interval: float,
        first: HostSample,
    ) -> None:
        self.root = root
        self.attempt = attempt
        self.auxiliary_reserve = auxiliary_reserve
        self.interval = interval
        self.samples = [first]
        self.idle_fraction: list[float] = []
        self.reasons: list[str] = []
        self.streak = 0
        self.stop = threading.Event()
        self.halt = PublicationStop()
        self.thread = threading.Thread(
            target=self._loop, name="offline-host-guard", daemon=True
        )

    def take(self, *, final: bool = False) -> None:
        if self.reasons and not final:
            return
        if len(self.samples) >= (MAX_HOST_SAMPLES if final else MAX_HOST_SAMPLES - 1):
            self.reasons.append("host_sample_limit")
            self.halt.set()
            return
        try:
            sample = host_sample(self.root)
            problems, self.streak, idle = sample_guard(
                self.samples[-1], sample, self.streak
            )
            self.samples.append(sample)
            if idle is not None:
                self.idle_fraction.append(idle)
            self.reasons.extend(problems)
            if sample.free_bytes - self.auxiliary_reserve < FREE_FLOOR:
                self.reasons.append("boot_free_floor_after_auxiliary_reservation")
        except (
            OSError,
            RuntimeError,
            ValueError,
            OverflowError,
            AttributeError,
            subprocess.SubprocessError,
        ):
            self.reasons.append("host_sample_unavailable")
        if self.reasons:
            self.halt.set()

    def _loop(self) -> None:
        try:
            while not self.stop.wait(self.interval):
                self.take()
                if self.halt.is_set():
                    return
        except BaseException:
            # A failed worker cannot be replaced by a healthy final sample.
            # This thread boundary also fences abnormal exits such as SystemExit.
            self.reasons.append("host_guard_worker_unavailable")
            self.halt.set()

    def start(self) -> None:
        self.thread.start()

    def finish(self) -> None:
        self.stop.set()
        self.thread.join()
        # Once refused, do not start more host subprocesses.
        # Process-lifetime peak RSS is still collected by the caller.
        if not self.halt.is_set():
            self.take(final=True)


class OfferLag:
    """Fixed-size histogram, nanosecond bucket p-values rounded up to powers of two."""

    def __init__(self) -> None:
        self.buckets = [0] * 64
        self.samples = 0
        self.maximum = 0

    def add(self, value: int) -> None:
        self.buckets[min(value.bit_length(), 63)] += 1
        self.samples += 1
        self.maximum = max(self.maximum, value)

    def summary(self) -> dict[str, int | None]:
        def percentile(numerator: int) -> int | None:
            if not self.samples:
                return None
            target = (self.samples * numerator + 99) // 100
            count = 0
            for index, number in enumerate(self.buckets):
                count += number
                if count >= target:
                    return (1 << index) - 1 if index else 0
            return None

        return {
            "samples": self.samples,
            "p50_upper_ns": percentile(50),
            "p99_upper_ns": percentile(99),
            "max_ns": self.maximum if self.samples else None,
        }


def guarded_workload(
    events: Iterable[Event],
    *,
    paced: bool,
    guard: GuardSampler,
    start_ns: int,
    offered: OfferLag,
    work_offered: OfferLag,
    delivered: dict[str, int],
) -> Iterable[Event]:
    for event in events:
        if guard.halt.is_set():
            raise EvidenceError("host_guard_stop")
        if paced:
            target = start_ns + event.lo
            delay = (target - time.monotonic_ns()) / 1e9
            if delay > 0 and guard.halt.wait(delay):
                raise EvidenceError("host_guard_stop")
            lag = max(0, time.monotonic_ns() - target)
            offered.add(lag)
            if isinstance(event, Work):
                work_offered.add(lag)
        if isinstance(event, Delivery):
            delivered[event.channel] += 1
        yield event


def _target(path: Path) -> Path:
    checkout = Path(__file__).resolve().parent.parent
    path = path.expanduser()
    if path.is_symlink():
        raise ValueError("benchmark attempt must not be a symlink")
    target = path.resolve()
    if (
        target == checkout
        or checkout in target.parents
        or any(
            (ancestor / ".git").exists() or (ancestor / ".git").is_symlink()
            for ancestor in (target, *target.parents)
        )
    ):
        raise ValueError("benchmark output must be outside every checkout")
    if target.exists():
        raise ValueError("benchmark attempt directory already exists")
    if (
        not target.parent.is_dir()
        or target.parent.stat().st_dev != Path("/").stat().st_dev
    ):
        raise ValueError("attempt parent must be on boot filesystem")
    return target


def _positive(value: str) -> int:
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("nonnegative integer required")
    return number


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        # argparse conversion errors otherwise echo untrusted values and paths.
        super().error("invalid benchmark arguments or unavailable host preflight")


def main(argv: list[str] | None = None) -> int:
    parser = _Parser(description=__doc__)
    parser.add_argument("--book-rate", type=_positive, required=True)
    parser.add_argument("--tape-rate", type=_positive, required=True)
    parser.add_argument("--seconds", type=_positive, required=True)
    parser.add_argument(
        "--root", type=Path, help="new attempt path outside every checkout"
    )
    parser.add_argument("--plan-only", action="store_true")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--paced",
        action="store_true",
        help="pace synthetic logical seconds in wall time, retaining pressure refusals",
    )
    mode.add_argument(
        "--pull",
        action="store_true",
        help="bounded backpressure before requesting events, not open-loop pressure",
    )
    parser.add_argument(
        "--stall",
        type=float,
        default=0.0,
        help="synthetic writer stall per batch, seconds",
    )
    parser.add_argument("--burst-factor", type=_positive, default=1)
    parser.add_argument("--burst-seconds", type=_positive, default=0)
    parser.add_argument("--items", type=_positive, default=4096)
    parser.add_argument("--bytes", type=_positive, default=16 * 1024 * 1024)
    parser.add_argument("--age-ns", type=_positive, default=2_000_000_000)
    parser.add_argument("--sealed-bytes", type=_positive, default=0)
    parser.add_argument("--auxiliary-bytes", type=_positive, default=0)
    parser.add_argument("--failed-attempt-bytes", type=_positive, default=0)
    parser.add_argument("--sample-every", type=float, default=15.0)
    parser.add_argument(
        "--drop-binding",
        action="store_true",
        help="quarantine this attempt's binding to exercise missing-binding recovery",
    )
    args = parser.parse_args(argv)
    if (
        not math.isfinite(args.stall)
        or not 0 <= args.stall <= 60
        or not math.isfinite(args.sample_every)
        or not 0 < args.sample_every <= 15
    ):
        parser.error("stall must be 0..60 s; sample interval must be (0,15] s")
    if min(args.items, args.bytes, args.age_ns) == 0:
        parser.error("queue caps must be positive")
    if not args.plan_only and args.root is None:
        parser.error("--root is required outside --plan-only")
    if args.drop_binding and args.plan_only:
        parser.error("--drop-binding requires a record attempt")
    try:
        limits = Limits(items=args.items, bytes=args.bytes, age_ns=args.age_ns)
        target = _target(args.root) if args.root is not None else None
        parent = target.parent if target is not None else Path("/")
        first = host_sample(parent)
        budget = capacity_budget(
            args.book_rate,
            args.tape_rate,
            args.seconds,
            first.free_bytes,
            sealed_bytes=args.sealed_bytes,
            auxiliary_bytes=args.auxiliary_bytes,
            failed_attempt_bytes=args.failed_attempt_bytes,
            burst_factor=args.burst_factor,
            burst_seconds=args.burst_seconds,
        )
    except (
        OSError,
        RuntimeError,
        ValueError,
        AttributeError,
        subprocess.SubprocessError,
    ):
        parser.error("preflight unavailable")
    report: dict[str, Any] = {
        "classification": "offline_synthetic_workload_actual_host_measurement",
        "claim": "neither live capacity nor feed availability nor source permission",
        "scenario": {
            "book_rate": args.book_rate,
            "tape_rate": args.tape_rate,
            "logical_seconds": args.seconds,
            "paced": args.paced,
            "pull": args.pull,
            "offer_mode": (
                "paced_open_loop"
                if args.paced
                else "pull_backpressure"
                if args.pull
                else "open_loop_pressure"
            ),
            "burst_factor": args.burst_factor,
            "burst_seconds": args.burst_seconds,
            "writer_stall_seconds_per_batch": args.stall,
            "limits": {"items": args.items, "bytes": args.bytes, "age_ns": args.age_ns},
        },
        "hypothetical_capacity_budget": asdict(budget),
        "capacity_input_provenance": (
            "host free measured; existing charges supplied by operator, not audited; "
            "zero occupied-block credit for existing charges"
        ),
        "storage_policy": {
            "study_ceiling_bytes": STUDY_CEILING,
            "boot_free_floor_bytes": FREE_FLOOR,
            "open_capture_reserve_bytes": OPEN_RESERVE,
            "auto_prune": False,
            "retention": "retain failed and incomplete attempts; no automatic deletion",
        },
        "host_start": asdict(first),
        "engine_memory_target_bytes": ENGINE_TARGET,
        "engine_memory_target_measured": False,
    }
    existing_charge = (
        args.sealed_bytes + args.auxiliary_bytes + args.failed_attempt_bytes
    )
    dedup = _dedup_preflight(
        args.book_rate,
        args.tape_rate,
        args.seconds,
        args.burst_factor,
        args.burst_seconds,
    )
    report["known_workload_dedup_preflight"] = dedup
    study_remaining_reserve = STUDY_CEILING
    report["remaining_worst_case_study_reservation_bytes"] = study_remaining_reserve
    report["boot_free_after_full_study_reservation_bytes"] = (
        first.free_bytes - study_remaining_reserve
    )
    initial_host_reasons = []
    if first.free_bytes - study_remaining_reserve < FREE_FLOOR:
        initial_host_reasons.append("boot_free_floor_after_study_reservation")
    if first.pressure != 1:
        initial_host_reasons.append("memory_pressure")
    if first.rss_peak_bytes >= RSS_STOP:
        initial_host_reasons.append("rss_stop")
    report["initial_host_reasons"] = initial_host_reasons
    preflight_ok = budget.accepted and not initial_host_reasons and dedup["accepted"]
    report["preflight_accepted"] = bool(preflight_ok)
    report["qualification"] = "not_attempted" if preflight_ok else "refused"
    report["sealed_hour"] = False
    if args.plan_only or not preflight_ok:
        print(json.dumps(report, sort_keys=True))
        return 0 if args.plan_only and preflight_ok else 2
    assert target is not None
    sampler = GuardSampler(
        parent, target, budget.projected_auxiliary_bytes, args.sample_every, first
    )
    offered, work_offered = OfferLag(), OfferLag()
    delivered = {"book": 0, "tape": 0}
    owned = False
    wall_start = time.monotonic_ns()
    cpu_start = time.process_time_ns()
    sampler.start()
    run = None
    try:
        try:
            run, metrics = record(
                target,
                Plan(),
                guarded_workload(
                    workload(
                        args.book_rate,
                        args.tape_rate,
                        args.seconds,
                        burst_factor=args.burst_factor,
                        burst_seconds=args.burst_seconds,
                    ),
                    paced=args.paced,
                    guard=sampler,
                    start_ns=wall_start,
                    offered=offered,
                    work_offered=work_offered,
                    delivered=delivered,
                ),
                limits=limits,
                stall=args.stall,
                pull=args.pull,
                cancelled=sampler.halt,
            )
            # record creates the attempt exclusively. An exception does not prove
            # ownership, especially when another creator wins a FileExists race.
            owned = True
            report["record"] = {
                "completed": True,
                "sealed": metrics["sealed"],
                "issues": run.issues,
                "metrics": metrics,
            }
        except (OSError, RuntimeError, ValueError) as exc:
            cancelled = isinstance(exc, EvidenceError) and str(exc) == "host_guard_stop"
            report["record"] = {
                "completed": False,
                "sealed": False,
                "seal_status": "unknown_command_incomplete",
                "error_type": type(exc).__name__,
                "diagnostic": "host_guard_stop" if cancelled else "record_incomplete",
            }
            if cancelled:
                sampler.reasons.append("host_guard_stop")
                sampler.halt.set()
        report["record_wall_ns"] = time.monotonic_ns() - wall_start
        report["record_cpu_ns"] = time.process_time_ns() - cpu_start
        report["attempt_ownership_confirmed"] = owned
        report["recovery"] = {
            "completed": False,
            "sealed": False,
            "skipped": "storage_unconfirmed"
            if owned
            else "attempt_ownership_unconfirmed",
        }
        if args.drop_binding:
            report["binding_quarantined_for_partial_test"] = False
        if owned:
            if not metrics["writer_finished"]:
                raise RuntimeError("writer has not settled")
            # Scan only settled owned output, never concurrently with quarantine
            # or recovery. Recorder counters are independent lower bounds.
            logical, physical = allocated_bytes(target)
            if (
                logical < metrics["bytes_written"]
                or physical < metrics["physical_bytes"]
            ):
                raise RuntimeError("storage scan contradicts recorder counters")
            report["storage_logical_bytes"] = logical
            report["storage_allocated_block_bytes"] = physical
            sampler.auxiliary_reserve = max(
                budget.projected_auxiliary_bytes,
                2 * max(logical, physical) + 3 * (budget.projected_capture_bytes // 2),
            )
            if (
                min(item.free_bytes for item in sampler.samples)
                - sampler.auxiliary_reserve
                < FREE_FLOOR
            ):
                sampler.reasons.append("boot_free_floor_after_auxiliary_reservation")
                sampler.halt.set()
            if max(logical, physical) > OPEN_RESERVE:
                sampler.reasons.append("actual_open_capture_exceeds_reserve")
                sampler.halt.set()
            if (
                existing_charge
                + max(OPEN_RESERVE, logical, physical)
                + sampler.auxiliary_reserve
                > STUDY_CEILING
            ):
                sampler.reasons.append("actual_simultaneous_study_ceiling")
                sampler.halt.set()
            if args.drop_binding and not sampler.halt.is_set():
                binding = target / "binding.json"
                if binding.exists() or binding.is_symlink():
                    if not stat.S_ISREG(binding.lstat().st_mode):
                        raise RuntimeError("synthetic binding must be a regular file")
                    quarantine = target / "binding-quarantine"
                    quarantine.mkdir(mode=0o700, exist_ok=False)
                    # Exclusive link creation cannot replace an existing destination.
                    os.link(binding, quarantine / "binding.json", follow_symlinks=False)
                    binding.unlink()
                    report["binding_quarantined_for_partial_test"] = True
            if sampler.halt.is_set():
                report["recovery"] = {
                    "completed": False,
                    "sealed": False,
                    "skipped": "host_guard_stop",
                }
            else:
                recovery_start = time.monotonic_ns()
                recovery_cpu_start = time.process_time_ns()
                try:
                    recovered, recovery = recover(target, cancelled=sampler.halt.is_set)
                    report["recovery"] = {
                        "completed": True,
                        "metrics": recovery,
                        "issues": recovered.issues,
                        "same_prefix": recovered.prefix == run.prefix
                        if run is not None
                        else None,
                        "same_rows": recovered.rows == run.rows
                        if run is not None
                        else None,
                    }
                    del recovered
                except (OSError, RuntimeError, ValueError) as exc:
                    cancelled = (
                        isinstance(exc, EvidenceError) and str(exc) == "host_guard_stop"
                    )
                    report["recovery"] = {
                        "completed": False,
                        "error_type": type(exc).__name__,
                        "sealed": False,
                        "diagnostic": (
                            "host_guard_stop" if cancelled else "recovery_incomplete"
                        ),
                    }
                    if cancelled:
                        sampler.reasons.append("host_guard_stop")
                        sampler.halt.set()
                finally:
                    report["recovery_wall_ns"] = time.monotonic_ns() - recovery_start
                    report["recovery_cpu_ns"] = (
                        time.process_time_ns() - recovery_cpu_start
                    )
                logical, physical = allocated_bytes(target)
                if (
                    logical < metrics["bytes_written"]
                    or physical < metrics["physical_bytes"]
                ):
                    raise RuntimeError("storage scan contradicts recorder counters")
                report["storage_after_recovery"] = (logical, physical)
                sampler.auxiliary_reserve = max(
                    sampler.auxiliary_reserve,
                    2 * max(logical, physical)
                    + 3 * (budget.projected_capture_bytes // 2),
                )
                if (
                    existing_charge
                    + max(OPEN_RESERVE, logical, physical)
                    + sampler.auxiliary_reserve
                    > STUDY_CEILING
                ):
                    sampler.reasons.append("actual_simultaneous_study_ceiling")
                    sampler.halt.set()
    except (OSError, RuntimeError, ValueError) as exc:
        report["storage_error_type"] = type(exc).__name__
    finally:
        # Recovery replays the actual journals and is part of the guarded cost.
        sampler.finish()
    run = None
    report["total_wall_ns"] = time.monotonic_ns() - wall_start
    report["total_cpu_ns"] = time.process_time_ns() - cpu_start
    report["delivered_data_events"] = delivered
    report["delivered_data_events_per_record_wall_second"] = {
        lane: count * 1e9 / report["record_wall_ns"]
        if report["record_wall_ns"] > 0
        else None
        for lane, count in delivered.items()
    }
    report["delivery_count_scope"] = (
        "data events yielded to record by lane, including any refused event; "
        "not acknowledged records or sustained capacity"
    )
    report["paced_offer_lag_ns"] = offered.summary() if args.paced else None
    report["paced_work_offer_lag_ns"] = work_offered.summary() if args.paced else None
    report["timing_scope"] = (
        "record and recovery CPU/wall costs and process-lifetime peak RSS are measured; "
        "host guards span both phases; Work lo/hi and feature deadlines are synthetic "
        "evidence, not observed CPU-time qualification"
    )
    report["latency_scope"] = {
        "writer_stall": "configured synthetic delay per writer batch, not device latency",
        "ack_latency_ns": "measured admission through writer acknowledgement, including queue and injected stall",
        "work_ack_latency_ns": "same measured acknowledgement interval for Work records, not feature compute time",
        "work_service_ns": "measured consumer processing service for Work, not end-to-end deadline qualification",
        "paced_offer_lag_ns": "measured offer lateness against synthetic pacing target, not feed latency",
        "device_latency_isolated": False,
    }
    sampled_rss = max(item.rss_peak_bytes for item in sampler.samples)
    try:
        report["process_peak_rss_bytes"] = max(
            resource.getrusage(resource.RUSAGE_SELF).ru_maxrss, sampled_rss
        )
        report["process_peak_rss_is_lower_bound"] = False
    except (OSError, RuntimeError, ValueError, OverflowError, AttributeError):
        report["process_peak_rss_bytes"] = sampled_rss
        report["process_peak_rss_is_lower_bound"] = True
        sampler.reasons.append("process_peak_rss_unavailable")
    if report["process_peak_rss_bytes"] >= RSS_STOP:
        sampler.reasons.append("rss_stop")
    report["host_samples"] = [asdict(x) for x in sampler.samples]
    report["host_sample_limit"] = MAX_HOST_SAMPLES
    report["cpu_idle_fractions"] = sampler.idle_fraction
    report["host_summary"] = {
        "minimum_free_bytes": min(item.free_bytes for item in sampler.samples),
        "maximum_pressure": max(item.pressure for item in sampler.samples),
        "peak_swap_used_bytes": max(item.swap_used_bytes for item in sampler.samples),
        "maximum_sample_swapouts_pages": max(
            (
                current.swapouts - previous.swapouts
                for previous, current in pairwise(sampler.samples)
            ),
            default=None,
        ),
        "minimum_sample_idle_fraction": min(sampler.idle_fraction, default=None),
        "process_peak_rss_bytes": report["process_peak_rss_bytes"],
        "process_peak_rss_is_lower_bound": report["process_peak_rss_is_lower_bound"],
        "scope": "sampled host extrema across record and recovery, not continuous peaks",
    }
    sealed = bool(report.get("record", {}).get("sealed"))
    recovery_info = report.get("recovery", {})
    recovered_ok = bool(recovery_info.get("metrics", {}).get("sealed"))
    actual_allocated = report.get("storage_allocated_block_bytes")
    actual_logical = report.get("storage_logical_bytes")
    if "storage_after_recovery" in report:
        actual_logical = max(
            report["storage_logical_bytes"], report["storage_after_recovery"][0]
        )
        actual_allocated = max(
            report["storage_allocated_block_bytes"], report["storage_after_recovery"][1]
        )
    recorder_metrics = report["record"].get("metrics", {})
    known_capture = max(
        actual_logical or 0,
        actual_allocated or 0,
        recorder_metrics.get("bytes_written", 0),
        recorder_metrics.get("physical_bytes", 0),
    )
    if "storage_error_type" in report:
        actual_logical = actual_allocated = None
        report["storage_logical_bytes"] = None
        report["storage_allocated_block_bytes"] = None
    actual_auxiliary = max(
        budget.projected_auxiliary_bytes,
        2 * known_capture + 3 * (budget.projected_capture_bytes // 2),
    )
    if known_capture > OPEN_RESERVE:
        sampler.reasons.append("actual_open_capture_exceeds_reserve")
    if report["host_summary"]["minimum_free_bytes"] - actual_auxiliary < FREE_FLOOR:
        sampler.reasons.append("boot_free_floor_after_auxiliary_reservation")
    if (
        existing_charge + max(OPEN_RESERVE, known_capture) + actual_auxiliary
        > STUDY_CEILING
    ):
        sampler.reasons.append("actual_simultaneous_study_ceiling")
    report["host_guard_reasons"] = list(dict.fromkeys(sampler.reasons))
    report["storage_comparison"] = {
        "b1_predicted_capture_bytes": budget.projected_capture_bytes,
        "observed_peak_logical_bytes": actual_logical,
        "observed_peak_allocated_bytes": actual_allocated,
        "logical_minus_predicted_bytes": (
            actual_logical - budget.projected_capture_bytes
            if actual_logical is not None
            else None
        ),
        "allocated_minus_predicted_bytes": (
            actual_allocated - budget.projected_capture_bytes
            if actual_allocated is not None
            else None
        ),
        "study_ceiling_bytes": STUDY_CEILING,
        "auxiliary_charge_bytes": actual_auxiliary,
        "known_capture_lower_bound_bytes": known_capture,
        "observation_scope": "settled owned snapshots and recorder counters; not in-flight maxima",
        "additional_allocation_unknown": actual_allocated is None,
    }
    physical_ok = actual_allocated is not None and known_capture <= OPEN_RESERVE
    report["actual_open_capture_within_reserve"] = physical_ok
    report["attempt_peak_with_actual_capture_bytes"] = (
        existing_charge + max(OPEN_RESERVE, known_capture) + actual_auxiliary
        if actual_allocated is not None
        else None
    )
    report["post_attempt_study_ceiling_ok"] = (
        report["attempt_peak_with_actual_capture_bytes"] is not None
        and report["attempt_peak_with_actual_capture_bytes"] <= STUDY_CEILING
    )
    qualified = bool(
        report["record"].get("completed")
        and recovery_info.get("completed")
        and sealed
        and recovered_ok
        and args.seconds == 3600
        and physical_ok
        and report["post_attempt_study_ceiling_ok"]
        and not sampler.reasons
        and "storage_error_type" not in report
        and not report["record"].get("issues")
        and not recovery_info.get("issues")
        and recovery_info.get("same_prefix")
        and recovery_info.get("same_rows")
        and not args.drop_binding
    )
    report["retained_partial_allocated_bytes"] = (
        actual_allocated if not qualified else 0
    )
    report["retained_failed_attempt_charge_bytes"] = (
        max(OPEN_RESERVE, known_capture) if not qualified else 0
    )
    report["retained_failed_attempt_charge_is_lower_bound"] = actual_allocated is None
    # Only a fully qualified settled hour releases OPEN. The admission peak
    # above still includes OPEN; these snapshots do not measure in-flight peaks.
    report["retained_attempt_with_auxiliary_charge_bytes"] = (
        known_capture if qualified else max(OPEN_RESERVE, known_capture)
    ) + actual_auxiliary
    report["qualification"] = "accepted" if qualified else "refused"
    report["sealed_hour"] = qualified
    report["ledger_seal_status"] = "verified" if sealed else "not_verified"
    report["ledger_seal_scope"] = (
        "record-time validation only; not guard chronology or recovery confirmation"
    )
    report["recovery_seal_status"] = "verified" if recovered_ok else "not_verified"
    report["incomplete_logical_hour"] = args.seconds != 3600
    print(json.dumps(report, sort_keys=True))
    return 0 if qualified else 2


if __name__ == "__main__":
    raise SystemExit(main())
