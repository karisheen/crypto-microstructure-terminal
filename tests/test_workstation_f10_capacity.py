"""Independent arithmetic and actual-host guard policy for offline qualification."""

from collections.abc import Callable, Iterator
import ctypes
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest

from src.workstation.f10 import ledger
from src.workstation.f10.schema import (
    DELAY,
    END,
    MS,
    SECOND,
    Event,
    EvidenceError,
    Health,
    Mark,
    Plan,
    Work,
    witnessed,
)
from tools import benchmark_flow as bench


def sample(
    ticks: tuple[int, int, int, int] = (100, 100, 800, 0),
    *,
    pressure: int = 1,
    swapouts: int = 100,
    free: int = 151 * bench.GIB,
    rss: int = 128 * (1 << 20),
) -> bench.HostSample:
    return bench.HostSample(0, ticks, pressure, swapouts, 2 * bench.GIB, free, rss)


def test_exact_peak_of_attempt_88_includes_open_auxiliary_and_failed_attempts() -> None:
    sealed_hour = 599_400_000
    existing = 87 * sealed_hour
    budget = bench.capacity_budget(
        20,
        10,
        3600,
        220 * bench.GIB,
        sealed_bytes=existing,
    )
    assert budget.projected_capture_bytes == 133_200_000
    assert budget.projected_auxiliary_bytes == 466_200_000
    assert budget.simultaneous_peak_bytes == 53_687_741_824
    assert budget.simultaneous_peak_bytes - bench.STUDY_CEILING == 650_624
    assert budget.reasons == ("simultaneous_study_ceiling",)
    assert not budget.accepted

    with_failed_attempt = bench.capacity_budget(
        20,
        10,
        3600,
        220 * bench.GIB,
        sealed_bytes=existing - 655_360,
        failed_attempt_bytes=655_360,
    )
    assert with_failed_attempt.simultaneous_peak_bytes == budget.simultaneous_peak_bytes
    assert not with_failed_attempt.accepted


def test_exact_free_floor_open_capture_and_burst_sensitivity() -> None:
    required = bench.FREE_FLOOR + bench.OPEN_RESERVE + 7 * (700 + 450)
    edge = bench.capacity_budget(1, 1, 1, required)
    assert edge.accepted
    assert edge.free_after_reservation_bytes == bench.FREE_FLOOR
    below = bench.capacity_budget(1, 1, 1, required - 1)
    assert below.reasons == ("boot_free_floor_after_reservation",)

    stop = bench.capacity_budget(200, 100, 3600, 500 * bench.GIB)
    assert stop.projected_capture_bytes == 1_332_000_000
    assert "projected_capture_exceeds_open_reserve" in stop.reasons
    burst = bench.capacity_budget(
        1, 1, 4, 500 * bench.GIB, burst_factor=8, burst_seconds=2
    )
    assert burst.projected_capture_bytes == 2 * 18 * (700 + 450)
    assert burst.projected_auxiliary_bytes == 7 * 18 * (700 + 450)


@pytest.mark.parametrize(
    ("kwargs", "reason"),
    [
        ({"pressure": 2}, "memory_pressure"),
        ({"swapouts": 100 + bench.SWAP_OUT_STOP + 1}, "swapouts_pages_per_sample"),
        ({"swapouts": 99}, "swapouts_counter_discontinuity"),
        ({"rss": bench.RSS_STOP}, "rss_stop"),
        ({"free": bench.FREE_FLOOR - 1}, "boot_free_floor"),
    ],
)
def test_host_guards_reject_each_stop_condition(
    kwargs: dict[str, int], reason: str
) -> None:
    previous = sample()
    current = sample((110, 110, 900, 0), **kwargs)
    issues, streak, idle = bench.sample_guard(previous, current, 0)
    assert reason in issues
    assert streak == 0
    assert idle == 100 / 120


def test_three_consecutive_idle_samples_below_twelve_percent() -> None:
    previous = sample()
    for n in range(1, 4):
        current = sample((100 + 50 * n, 100 + 50 * n, 800 + 10 * n, 0))
        reasons, streak, idle = bench.sample_guard(previous, current, n - 1)
        assert idle == 10 / 110
        assert streak == n
        assert ("three_low_cpu_idle_samples" in reasons) == (n == 3)
        previous = current
    recovered = sample((300, 300, 900, 0))
    reasons, streak, idle = bench.sample_guard(previous, recovered, streak)
    assert idle is not None and idle >= bench.IDLE_FLOOR
    assert streak == 0
    assert not reasons


def test_missing_or_nonmonotonic_cpu_counter_fails_closed() -> None:
    previous = sample()
    unchanged, streak, idle = bench.sample_guard(previous, previous, 2)
    assert "cpu_idle_sample_unavailable" in unchanged
    assert idle is None
    assert streak == 0
    backwards, _, idle = bench.sample_guard(previous, sample((99, 100, 900, 0)), 0)
    assert "cpu_idle_sample_unavailable" in backwards
    assert idle is None


def test_cli_refuses_unaffordable_attempt_before_record_or_output_creation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "new-attempt"
    monkeypatch.setattr(
        bench, "host_sample", lambda _root: sample(free=bench.FREE_FLOOR)
    )

    def forbidden(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("record attempted despite failed preflight")

    monkeypatch.setattr(bench, "record", forbidden)
    monkeypatch.setattr(bench, "_target", lambda path: path)
    assert (
        bench.main(
            [
                "--book-rate",
                "20",
                "--tape-rate",
                "10",
                "--seconds",
                "3600",
                "--root",
                str(root),
            ]
        )
        == 2
    )
    assert "boot_free_floor_after_reservation" in capsys.readouterr().out
    assert not root.exists()


def test_cli_refuses_initial_pressure_before_attempt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "pressure-attempt"
    monkeypatch.setattr(
        bench, "host_sample", lambda _root: sample(pressure=2, free=220 * bench.GIB)
    )
    monkeypatch.setattr(bench, "_target", lambda path: path)

    def forbidden(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("record attempted under initial host pressure")

    monkeypatch.setattr(bench, "record", forbidden)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "30",
                "--root",
                str(root),
            ]
        )
        == 2
    )
    assert '"initial_host_reasons": ["memory_pressure"]' in capsys.readouterr().out
    assert not root.exists()


def test_storage_reports_logical_and_allocated_blocks_independently(
    tmp_path: Path,
) -> None:
    file = tmp_path / "sparse.bin"
    with file.open("wb") as stream:
        stream.truncate(1 << 20)
    logical, physical = bench.allocated_bytes(tmp_path)
    assert logical == 1 << 20
    assert physical == file.stat().st_blocks * 512


def test_sampled_host_pressure_is_not_inferred_from_swap_used_alone() -> None:
    previous = sample()
    current = bench.HostSample(
        1,
        (110, 110, 900, 0),
        1,
        101,
        5 * bench.GIB,
        151 * bench.GIB,
        128 * (1 << 20),
    )
    reasons, _, _ = bench.sample_guard(previous, current, 0)
    assert reasons == ()


def test_swapouts_threshold_is_strict_and_nice_is_busy_time() -> None:
    current = sample((110, 110, 900, 20), swapouts=100 + bench.SWAP_OUT_STOP)
    reasons, _, idle = bench.sample_guard(sample(), current, 0)
    assert reasons == ()
    assert idle == 100 / 140


@pytest.mark.parametrize(("result", "count"), [(0, 4), (5, 4), (0, 3)])
def test_mach_cpu_read_releases_host_port_on_success_and_failure(
    monkeypatch: pytest.MonkeyPatch,
    result: int,
    count: int,
) -> None:
    def statistics(_host: int, _flavor: int, info: Any, size: Any) -> int:
        values = ctypes.cast(info, ctypes.POINTER(ctypes.c_uint))
        for index, value in enumerate((100, 200, 700, 50)):
            values[index] = value
        ctypes.cast(size, ctypes.POINTER(ctypes.c_uint))[0] = count
        return result

    library = SimpleNamespace(
        mach_host_self=Mock(return_value=42),
        host_statistics=Mock(side_effect=statistics),
        mach_port_deallocate=Mock(return_value=0),
    )
    monkeypatch.setattr(bench, "_mach_library", lambda: (library, 7))
    if result == 0 and count == 4:
        assert bench._cpu_ticks() == (100, 200, 700, 50)
    else:
        with pytest.raises(RuntimeError, match="CPU counters unavailable"):
            bench._cpu_ticks()
    library.mach_port_deallocate.assert_called_once_with(7, 42)


@pytest.mark.parametrize("swapouts", [f"Swapouts: {bench.SWAP_OUT_STOP + 101}.", ""])
def test_darwin_sample_uses_swapouts_and_never_substitutes_pageouts(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    swapouts: str,
) -> None:
    monkeypatch.setattr(bench.os, "uname", lambda: SimpleNamespace(sysname="Darwin"))
    monkeypatch.setattr(bench, "_cpu_ticks", lambda: (100, 200, 700, 50))
    sysctls = {
        "kern.memorystatus_vm_pressure_level": "1",
        "vm.swapusage": "used = 2048.00M",
    }
    monkeypatch.setattr(bench, "_sysctl", sysctls.__getitem__)
    monkeypatch.setattr(
        bench.subprocess,
        "check_output",
        lambda *_args, **_kwargs: (
            f"Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPageouts: 9.\n{swapouts}\n"
        ),
    )
    if not swapouts:
        with pytest.raises(RuntimeError, match="missing swapouts"):
            bench.host_sample(tmp_path)
        return
    measured = bench.host_sample(tmp_path)
    assert measured.cpu_ticks == (100, 200, 700, 50)
    assert measured.swapouts == bench.SWAP_OUT_STOP + 101
    issues, _, _ = bench.sample_guard(sample((90, 190, 600, 50)), measured, 0)
    assert "swapouts_pages_per_sample" in issues


@pytest.mark.parametrize("flag", ["--stall", "--sample-every"])
@pytest.mark.parametrize("value", ["nan", "inf", "-inf"])
def test_cli_rejects_nonfinite_limits_before_host_sampling(
    monkeypatch: pytest.MonkeyPatch,
    flag: str,
    value: str,
) -> None:
    def forbidden(_root: Path) -> bench.HostSample:
        raise AssertionError("host sampled despite invalid parameters")

    monkeypatch.setattr(bench, "host_sample", forbidden)
    with pytest.raises(SystemExit) as error:
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--plan-only",
                f"{flag}={value}",
            ]
        )
    assert error.value.code == 2


@pytest.mark.parametrize(
    "pressure,free,rss",
    [
        (2, 220 * bench.GIB, 128 << 20),
        (1, bench.FREE_FLOOR, 128 << 20),
        (1, 220 * bench.GIB, bench.RSS_STOP),
    ],
)
def test_plan_only_cannot_pass_refused_host_or_budget(
    monkeypatch: pytest.MonkeyPatch,
    pressure: int,
    free: int,
    rss: int,
) -> None:
    monkeypatch.setattr(
        bench,
        "host_sample",
        lambda _root: sample(pressure=pressure, free=free, rss=rss),
    )
    assert (
        bench.main(
            ["--book-rate", "2", "--tape-rate", "1", "--seconds", "1", "--plan-only"]
        )
        == 2
    )


@pytest.mark.parametrize("failure", ["conversion", "unknown", "filesystem"])
def test_cli_errors_never_echo_private_paths(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    failure: str,
) -> None:
    secret = "/private/customer-recordings/secret"
    args = ["--book-rate", "2", "--tape-rate", "1", "--seconds", "1", "--plan-only"]
    if failure == "conversion":
        args.extend(["--items", secret])
    elif failure == "unknown":
        args.append(secret)
    else:

        def unavailable(_root: Path) -> bench.HostSample:
            raise OSError(f"unavailable: {secret}")

        monkeypatch.setattr(bench, "host_sample", unavailable)
    with pytest.raises(SystemExit) as error:
        bench.main(args)
    assert error.value.code == 2
    captured = capsys.readouterr()
    assert secret not in captured.out + captured.err


def test_sampler_caps_history_and_retains_final_recovery_rss(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(bench, "MAX_HOST_SAMPLES", 3)
    readings = iter(
        [
            sample((110, 110, 900, 0)),
            sample((120, 120, 1000, 0), rss=bench.RSS_STOP),
        ]
    )
    monkeypatch.setattr(bench, "host_sample", lambda _root: next(readings))
    sampler = bench.GuardSampler(tmp_path, tmp_path / "absent", 0, 15, sample())
    sampler.take()
    sampler.take()
    assert sampler.halt.is_set()
    assert "host_sample_limit" in sampler.reasons
    sampler.take(final=True)
    assert len(sampler.samples) == 3
    assert sampler.samples[-1].rss_peak_bytes == bench.RSS_STOP
    assert "rss_stop" in sampler.reasons


@pytest.mark.parametrize("book,tape", [(0, 1), (1, 0)])
def test_preflight_rejects_rates_unsupported_by_workload(book: int, tape: int) -> None:
    with pytest.raises(ValueError, match="invalid bounded capacity"):
        bench.capacity_budget(book, tape, 1, 220 * bench.GIB)


def test_exact_idle_floor_does_not_count_as_low_idle() -> None:
    reasons, streak, idle = bench.sample_guard(sample(), sample((144, 144, 812, 0)), 2)
    assert idle == bench.IDLE_FLOOR
    assert streak == 0
    assert reasons == ()


def test_actual_recovery_costs_remain_inside_host_guard(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "recovery-costs"
    recovering = False
    original_recover = bench.recover

    def measured_host(_root: Path) -> bench.HostSample:
        return sample(
            (110, 110, 900, 0) if recovering else (100, 100, 800, 0),
            rss=bench.RSS_STOP if recovering else 128 << 20,
            free=220 * bench.GIB,
        )

    def recovery_with_rss_pressure(
        directory: Path, *, cancelled: Callable[[], bool] | None = None
    ) -> Any:
        nonlocal recovering
        recovering = True
        return original_recover(directory, cancelled=cancelled)

    monkeypatch.setattr(bench, "_target", lambda path: path)
    monkeypatch.setattr(bench, "host_sample", measured_host)
    monkeypatch.setattr(bench, "recover", recovery_with_rss_pressure)
    monkeypatch.setattr(
        bench.resource,
        "getrusage",
        lambda _who: SimpleNamespace(
            ru_maxrss=bench.RSS_STOP if recovering else 128 << 20
        ),
    )
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--root",
                str(root),
                "--pull",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert recovering
    assert "rss_stop" in report["host_guard_reasons"]
    assert report["host_samples"][-1]["rss_peak_bytes"] == bench.RSS_STOP
    assert report["process_peak_rss_bytes"] == bench.RSS_STOP
    assert report["host_summary"]["process_peak_rss_bytes"] == bench.RSS_STOP
    assert report["host_summary"]["minimum_free_bytes"] == 220 * bench.GIB
    assert report["host_summary"]["maximum_sample_swapouts_pages"] == 0
    assert report["recovery_wall_ns"] > 0
    assert report["recovery_cpu_ns"] > 0
    assert (
        report["total_wall_ns"] >= report["record_wall_ns"] + report["recovery_wall_ns"]
    )
    assert report["total_cpu_ns"] >= report["record_cpu_ns"] + report["recovery_cpu_ns"]


@pytest.mark.parametrize(
    ("flag", "value"),
    [
        ("--items", 0),
        ("--items", 4097),
        ("--bytes", 0),
        ("--bytes", 16 * 1024 * 1024 + 1),
        ("--age-ns", 0),
        ("--age-ns", 2_000_000_001),
    ],
)
@pytest.mark.parametrize("plan_only", [False, True])
def test_invalid_queue_caps_refused_before_host_or_attempt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    flag: str,
    value: int,
    plan_only: bool,
) -> None:
    def forbidden(_root: Path) -> bench.HostSample:
        raise AssertionError("host sampled before queue-cap validation")

    monkeypatch.setattr(bench, "host_sample", forbidden)
    root = tmp_path / "invalid-caps"
    args = [
        "--book-rate",
        "2",
        "--tape-rate",
        "1",
        "--seconds",
        "1",
        "--root",
        str(root),
        flag,
        str(value),
    ]
    if plan_only:
        args.append("--plan-only")
    with pytest.raises(SystemExit) as error:
        bench.main(args)
    assert error.value.code == 2
    assert not root.exists()


def test_pull_and_paced_are_mutually_exclusive(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def forbidden(_root: Path) -> bench.HostSample:
        raise AssertionError("host sampled with conflicting offer modes")

    monkeypatch.setattr(bench, "host_sample", forbidden)
    with pytest.raises(SystemExit) as error:
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--plan-only",
                "--pull",
                "--paced",
            ]
        )
    assert error.value.code == 2


@pytest.mark.parametrize("worktree", [False, True])
@pytest.mark.parametrize("alias", [False, True])
def test_target_refuses_any_checkout_including_worktree_and_symlink_alias(
    tmp_path: Path,
    worktree: bool,
    alias: bool,
) -> None:
    checkout = tmp_path / "other-checkout"
    parent = checkout / "nested"
    parent.mkdir(parents=True)
    if worktree:
        (checkout / ".git").write_text("gitdir: unused-offline-marker\n")
    else:
        (checkout / ".git").mkdir()
    if alias:
        linked = tmp_path / "checkout-link"
        linked.symlink_to(checkout, target_is_directory=True)
        parent = linked / "nested"
    target = parent / "attempt"
    with pytest.raises(ValueError, match="outside every checkout"):
        bench._target(target)
    assert not target.exists()


def test_target_refuses_dangling_attempt_symlink(tmp_path: Path) -> None:
    target = tmp_path / "attempt"
    target.symlink_to(tmp_path / "missing")
    with pytest.raises(ValueError, match="must not be a symlink"):
        bench._target(target)
    assert target.is_symlink()
    assert not (tmp_path / "missing").exists()


@pytest.fixture
def healthy_benchmark_host(monkeypatch: pytest.MonkeyPatch) -> None:
    count = 0

    def measured(_root: Path) -> bench.HostSample:
        nonlocal count
        count += 1
        return sample(
            (100 + count, 100 + count, 800 + 10 * count, 0),
            free=220 * bench.GIB,
        )

    monkeypatch.setattr(bench, "host_sample", measured)
    monkeypatch.setattr(bench, "_target", lambda path: path)
    monkeypatch.setattr(
        bench.resource,
        "getrusage",
        lambda _who: SimpleNamespace(ru_maxrss=128 << 20),
    )


def test_fileexists_race_never_quarantines_or_recovers_another_attempt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
) -> None:
    root = tmp_path / "raced-attempt"

    def rival_creation(directory: Path, *_args: object, **_kwargs: object) -> None:
        directory.mkdir()
        (directory / "binding.json").write_bytes(b"another attempt's evidence")
        raise FileExistsError("another creator won")

    def forbidden(
        _directory: Path, *, cancelled: Callable[[], bool] | None = None
    ) -> None:
        raise AssertionError("recovery touched an unowned attempt")

    monkeypatch.setattr(bench, "record", rival_creation)
    monkeypatch.setattr(bench, "recover", forbidden)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--root",
                str(root),
                "--drop-binding",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert (root / "binding.json").read_bytes() == b"another attempt's evidence"
    assert not (root / "binding-quarantine").exists()
    assert not report["attempt_ownership_confirmed"]
    assert report["recovery"]["skipped"] == "attempt_ownership_unconfirmed"
    assert report["retained_failed_attempt_charge_bytes"] == bench.OPEN_RESERVE
    assert report["retained_partial_allocated_bytes"] is None


def test_default_open_loop_refusal_does_not_report_intended_deliveries(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
) -> None:
    root = tmp_path / "refused"
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--root",
                str(root),
                "--items",
                "1",
                "--bytes",
                "1",
                "--stall",
                "0.01",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert not report["record"]["sealed"]
    assert "writer_bytes" in report["record"]["issues"]
    assert report["scenario"]["offer_mode"] == "open_loop_pressure"
    assert report["scenario"]["writer_stall_seconds_per_batch"] == 0.01
    assert report["delivered_data_events"] == {"book": 0, "tape": 0}
    assert report["delivered_data_events_per_record_wall_second"] == {
        "book": 0,
        "tape": 0,
    }
    assert report["retained_partial_allocated_bytes"] > 0
    assert report["retained_failed_attempt_charge_bytes"] >= bench.OPEN_RESERVE
    assert report["record"]["metrics"]["peak_items"] <= 1


def test_partial_iteration_counts_only_delivered_data(tmp_path: Path) -> None:
    sampler = bench.GuardSampler(tmp_path, tmp_path / "unused", 0, 15, sample())
    counts = {"book": 0, "tape": 0}
    events = iter(
        bench.guarded_workload(
            bench.workload(2, 1, 1),
            paced=False,
            guard=sampler,
            start_ns=0,
            offered=bench.OfferLag(),
            work_offered=bench.OfferLag(),
            delivered=counts,
        )
    )
    for event in events:
        if isinstance(event, bench.Delivery):
            break
    assert counts == {"book": 1, "tape": 0}
    sampler.halt.set()
    with pytest.raises(EvidenceError, match="host_guard_stop"):
        next(events)
    assert counts == {"book": 1, "tape": 0}


def test_pull_counts_actual_burst_deliveries_without_sealing_partial_attempt(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
) -> None:
    root = tmp_path / "partial-burst"
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--root",
                str(root),
                "--pull",
                "--drop-binding",
                "--burst-factor",
                "3",
                "--burst-seconds",
                "1",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert not report["record"]["sealed"]
    assert "reconciliation" in report["record"]["issues"]
    assert "missing_producer_end" in report["record"]["issues"]
    assert json.loads((root / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "reconciliation",
    }
    assert report["scenario"]["offer_mode"] == "pull_backpressure"
    assert report["delivered_data_events"] == {"book": 6, "tape": 3}
    assert report["delivered_data_events_per_record_wall_second"] == {
        "book": 6 * 1e9 / report["record_wall_ns"],
        "tape": 3 * 1e9 / report["record_wall_ns"],
    }
    assert not report["binding_quarantined_for_partial_test"]
    assert not (root / "binding.json").exists()
    assert not (root / "binding-quarantine").exists()
    assert not report["recovery"]["metrics"]["sealed"]
    assert "binding_missing" in report["recovery"]["issues"]
    assert "reconciliation" in report["recovery"]["issues"]
    assert report["retained_partial_allocated_bytes"] > 0
    assert report["storage_after_recovery"] == [
        report["storage_logical_bytes"],
        report["storage_allocated_block_bytes"],
    ]
    assert report["retained_failed_attempt_charge_bytes"] >= bench.OPEN_RESERVE


@pytest.fixture
def complete_benchmark_hour(monkeypatch: pytest.MonkeyPatch) -> None:
    original_workload = bench.workload

    def complete_witnesses() -> Iterator[Event]:
        # One second of market events, then honest quiet with all remaining
        # timer, lease and shutdown witnesses. This is not a pressure workload.
        yield from original_workload(2, 1, 1)
        seq = 1
        for second in range(1, 3600):
            base = second * SECOND
            if second % 3 == 0:
                seq += 1
                for channel in ("book", "tape"):
                    yield Health(base, base, channel, 1, seq, "renew")
            if second % 10 == 0:
                j = second // 10
                yield Work(base + 50 * MS, base + 50 * MS, j, base + 20 * MS)
                yield Mark(base + DELAY + 20 * MS, base + DELAY + 20 * MS, j)
        for channel in ("book", "tape"):
            yield Health(END, END, channel, 1, seq + 1, "close")

    monkeypatch.setattr(
        bench,
        "workload",
        lambda *_args, **_kwargs: witnessed(Plan(), complete_witnesses()),
    )


def test_complete_sparse_witness_retains_quarantined_binding(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    complete_benchmark_hour: None,
) -> None:
    root = tmp_path / "quarantined"
    original_record = bench.record
    original_binding = b""

    def capture_binding(directory: Path, *args: Any, **kwargs: Any) -> Any:
        nonlocal original_binding
        run, metrics = original_record(directory, *args, **kwargs)
        assert metrics["sealed"]
        assert not run.issues
        assert len(run.rows) == 360
        original_binding = (directory / "binding.json").read_bytes()
        before_recovery = bench.allocated_bytes(directory)
        recovered, recovery = bench.recover(directory)
        assert recovery["sealed"]
        assert not recovered.issues
        assert recovered.prefix == run.prefix
        assert recovered.rows == run.rows
        assert bench.allocated_bytes(directory) == before_recovery
        return run, metrics

    monkeypatch.setattr(bench, "record", capture_binding)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "3600",
                "--root",
                str(root),
                "--pull",
                "--drop-binding",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert report["record"]["sealed"]
    assert not report["record"]["issues"]
    assert report["scenario"]["offer_mode"] == "pull_backpressure"
    assert report["delivered_data_events"] == {"book": 2, "tape": 1}
    assert report["binding_quarantined_for_partial_test"]
    assert report["ledger_seal_status"] == "verified"
    assert report["recovery_seal_status"] == "not_verified"
    assert not (root / "binding.json").exists()
    binding = root / "binding-quarantine" / "binding.json"
    assert binding.read_bytes() == original_binding
    assert not report["recovery"]["metrics"]["sealed"]
    assert report["recovery"]["issues"] == ["binding_missing"]
    assert report["recovery"]["same_prefix"]
    assert report["retained_partial_allocated_bytes"] > 0
    assert report["storage_after_recovery"] == [
        report["storage_logical_bytes"],
        report["storage_allocated_block_bytes"],
    ]
    assert report["retained_failed_attempt_charge_bytes"] >= bench.OPEN_RESERVE


@pytest.mark.parametrize("existing", [0, 7 * bench.GIB])
@pytest.mark.parametrize("shortfall", [0, 1])
def test_host_preflight_gives_no_free_space_credit_for_supplied_charges(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    existing: int,
    shortfall: int,
) -> None:
    free = bench.FREE_FLOOR + bench.STUDY_CEILING - shortfall
    monkeypatch.setattr(bench, "host_sample", lambda _root: sample(free=free))
    result = bench.main(
        [
            "--book-rate",
            "2",
            "--tape-rate",
            "1",
            "--seconds",
            "1",
            "--sealed-bytes",
            str(existing),
            "--plan-only",
        ]
    )
    report = json.loads(capsys.readouterr().out)
    assert report["hypothetical_capacity_budget"]["accepted"]
    assert result == (2 if shortfall else 0)
    assert report["remaining_worst_case_study_reservation_bytes"] == bench.STUDY_CEILING
    assert report["boot_free_after_full_study_reservation_bytes"] == (
        bench.FREE_FLOOR - shortfall
    )
    assert report["initial_host_reasons"] == (
        ["boot_free_floor_after_study_reservation"] if shortfall else []
    )
    assert report["storage_policy"]["auto_prune"] is False


def test_guarded_record_cancellation_retains_unknown_owned_bytes_conservatively(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
) -> None:
    root = tmp_path / "cancel-record"
    guards: list[bench.GuardSampler] = []
    original_workload = bench.workload

    def interrupted_workload(*_args: Any, **_kwargs: Any) -> Iterator[Event]:
        for event in original_workload(2, 1, 1):
            yield event
            if isinstance(event, bench.Delivery):
                guards[0].reasons.append("memory_pressure")
                guards[0].halt.set()

    def forbidden(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("unconfirmed attempt was inspected or recovered")

    monkeypatch.setattr(bench.GuardSampler, "start", lambda guard: guards.append(guard))
    monkeypatch.setattr(
        bench.GuardSampler, "finish", lambda guard: guard.take(final=True)
    )
    monkeypatch.setattr(bench, "workload", interrupted_workload)
    monkeypatch.setattr(bench, "recover", forbidden)
    monkeypatch.setattr(bench, "allocated_bytes", forbidden)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "3600",
                "--root",
                str(root),
                "--pull",
                "--drop-binding",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert report["record"]["diagnostic"] == "host_guard_stop"
    assert not report["record"]["completed"]
    assert not report["attempt_ownership_confirmed"]
    assert report["recovery"]["skipped"] == "attempt_ownership_unconfirmed"
    assert report["qualification"] == "refused"
    assert not report["sealed_hour"]
    assert report["storage_comparison"]["additional_allocation_unknown"]
    assert report["retained_failed_attempt_charge_is_lower_bound"]
    assert report["retained_failed_attempt_charge_bytes"] == bench.OPEN_RESERVE
    assert report["retained_attempt_with_auxiliary_charge_bytes"] == (
        bench.OPEN_RESERVE
        + report["hypothetical_capacity_budget"]["projected_auxiliary_bytes"]
    )
    assert json.loads((root / "failure.json").read_bytes()) == {
        "status": "failed",
        "reason": "host_guard_stop",
    }
    assert not (root / "binding.json").exists()
    assert not (root / "binding-quarantine").exists()


def test_guard_during_recovery_preserves_prior_seal_but_refuses_qualification(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    complete_benchmark_hour: None,
) -> None:
    root = tmp_path / "cancel-recovery"
    guards: list[bench.GuardSampler] = []
    original_recover = bench.recover
    original_binding = b""
    calls = 0

    def interrupted_recovery(
        directory: Path, *, cancelled: Callable[[], bool] | None = None
    ) -> Any:
        nonlocal original_binding
        original_binding = (directory / "binding.json").read_bytes()
        assert cancelled is not None

        def guard_after_prefix() -> bool:
            nonlocal calls
            calls += 1
            if calls == 8:
                guards[0].reasons.append("swapouts_pages_per_sample")
                guards[0].halt.set()
            return cancelled()

        return original_recover(directory, cancelled=guard_after_prefix)

    monkeypatch.setattr(bench.GuardSampler, "start", lambda guard: guards.append(guard))
    monkeypatch.setattr(
        bench.GuardSampler, "finish", lambda guard: guard.take(final=True)
    )
    monkeypatch.setattr(bench, "recover", interrupted_recovery)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "3600",
                "--root",
                str(root),
                "--pull",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert report["record"]["sealed"]
    assert report["record"]["completed"]
    assert report["attempt_ownership_confirmed"]
    assert report["recovery"]["diagnostic"] == "host_guard_stop"
    assert not report["recovery"]["completed"]
    assert calls == 8
    assert report["ledger_seal_status"] == "verified"
    assert report["qualification"] == "refused"
    assert not report["sealed_hour"]
    assert "swapouts_pages_per_sample" in report["host_guard_reasons"]
    assert (root / "binding.json").read_bytes() == original_binding
    assert json.loads((root / "failure.json").read_bytes()) == {
        "status": "complete",
        "reason": "",
    }
    assert report["retained_failed_attempt_charge_bytes"] >= bench.OPEN_RESERVE


def test_short_successful_ingestion_is_not_a_qualified_hour(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
) -> None:
    root = tmp_path / "short-ingestion"
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--root",
                str(root),
                "--pull",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert report["record"]["completed"]
    assert report["delivered_data_events"] == {"book": 2, "tape": 1}
    assert report["incomplete_logical_hour"]
    assert not report["sealed_hour"]
    assert report["qualification"] == "refused"
    comparison = report["storage_comparison"]
    assert comparison["b1_predicted_capture_bytes"] == 2 * (2 * 700 + 450)
    logical, allocated = bench.allocated_bytes(root)
    assert comparison["observed_peak_logical_bytes"] == logical
    assert comparison["observed_peak_allocated_bytes"] == allocated
    assert comparison["logical_minus_predicted_bytes"] == logical - 3700
    assert comparison["allocated_minus_predicted_bytes"] == allocated - 3700
    assert not comparison["additional_allocation_unknown"]
    assert comparison["study_ceiling_bytes"] == 50 * bench.GIB
    assert report["latency_scope"]["device_latency_isolated"] is False
    assert report["storage_policy"]["auto_prune"] is False


@pytest.mark.parametrize(
    "charge_flag",
    ["--sealed-bytes", "--auxiliary-bytes", "--failed-attempt-bytes"],
)
def test_199_gib_refuses_even_with_prior_open_reservation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    charge_flag: str,
) -> None:
    root = tmp_path / "floor-refusal"
    monkeypatch.setattr(bench, "_target", lambda path: path)
    monkeypatch.setattr(
        bench, "host_sample", lambda _root: sample(free=199 * bench.GIB)
    )

    def forbidden(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("199 GiB cannot reserve a fresh worst-case study")

    monkeypatch.setattr(bench, "record", forbidden)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--root",
                str(root),
                charge_flag,
                "1075696612",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert report["hypothetical_capacity_budget"]["accepted"]
    assert report["initial_host_reasons"] == ["boot_free_floor_after_study_reservation"]
    assert report["boot_free_after_full_study_reservation_bytes"] == 149 * bench.GIB
    assert report["qualification"] == "refused"
    assert not root.exists()


@pytest.mark.parametrize("plan_only", [False, True])
def test_540k_identities_refused_separately_from_passing_storage(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    plan_only: bool,
) -> None:
    root = tmp_path / "dedup-refusal"

    def forbidden(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("known dedup capacity failure must not start ingestion")

    monkeypatch.setattr(bench, "record", forbidden)
    args = [
        "--book-rate",
        "100",
        "--tape-rate",
        "50",
        "--seconds",
        "3600",
        "--root",
        str(root),
        "--pull",
    ]
    if plan_only:
        args.append("--plan-only")
    assert bench.main(args) == 2
    report = json.loads(capsys.readouterr().out)
    assert report["hypothetical_capacity_budget"]["accepted"]
    assert report["initial_host_reasons"] == []
    dedup = report["known_workload_dedup_preflight"]
    assert dedup["distinct_identities"] == 540_000
    assert dedup["reservation_lower_bound_bytes"] == 138_240_000
    assert dedup["dedup_reserve_bytes"] == 100_663_296
    assert dedup["reasons"] == ["known_workload_dedup_lower_bound_exceeds_reserve"]
    assert not report["preflight_accepted"]
    assert report["qualification"] == "refused"
    assert not root.exists()


@pytest.mark.parametrize(
    ("book_rate", "tape_rate", "burst"),
    [(100, 50, 1), (100, 50, 8), (200, 100, 8)],
)
def test_dedup_bound_counts_exact_identities_including_submillisecond_books(
    book_rate: int, tape_rate: int, burst: int
) -> None:
    books: set[tuple[int, str]] = set()
    trades: set[tuple[int, int]] = set()
    for event in bench.workload(
        book_rate, tape_rate, 2, burst_factor=burst, burst_seconds=1
    ):
        if not isinstance(event, bench.Delivery):
            continue
        data = json.loads(event.raw)["data"]
        if event.channel == "book":
            books.add((data["time"], json.dumps(data["bbo"], sort_keys=True)))
        else:
            trades.update((trade["time"], trade["tid"]) for trade in data)
    bound = bench._dedup_preflight(book_rate, tape_rate, 2, burst, 1)
    assert bound["distinct_book_identities"] == len(books)
    assert bound["distinct_trade_identities"] == len(trades)
    assert bound["reservation_lower_bound_bytes"] == 256 * (len(books) + len(trades))
    if book_rate == 200 and burst == 8:
        assert len(books) == 200 + 898
        assert len(books) < 200 * (1 + burst)


def test_short_paced_burst_not_denied_by_hour_dedup_lower_bound() -> None:
    bound = bench._dedup_preflight(100, 50, 65, 8, 2)
    assert bound["distinct_identities"] == 11_850
    assert bound["reservation_lower_bound_bytes"] == 3_033_600
    assert bound["accepted"]


def test_allocation_walk_raises_after_partial_enumeration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "visible").write_bytes(b"retained")
    (tmp_path / "unreadable").mkdir()

    def interrupted_walk(
        _directory: Path, *, followlinks: bool, onerror: Callable[[OSError], None]
    ) -> Iterator[tuple[str, list[str], list[str]]]:
        yield str(tmp_path), ["unreadable"], ["visible"]
        onerror(PermissionError("enumeration refused"))

    monkeypatch.setattr(bench.os, "walk", interrupted_walk)
    with pytest.raises(PermissionError, match="enumeration refused"):
        bench.allocated_bytes(tmp_path)


@pytest.mark.parametrize("linked_directory", [False, True])
def test_allocation_walk_refuses_symlinks(
    tmp_path: Path, linked_directory: bool
) -> None:
    attempt = tmp_path / "attempt"
    attempt.mkdir()
    target = tmp_path / "external"
    if linked_directory:
        target.mkdir()
    else:
        target.write_bytes(b"external")
    (attempt / "linked").symlink_to(target, target_is_directory=linked_directory)
    with pytest.raises(RuntimeError, match="synthetic attempt"):
        bench.allocated_bytes(attempt)


@pytest.mark.parametrize("fault", ["walk", "later_walk", "logical", "physical"])
def test_incomplete_or_contradictory_scan_refuses_known_storage(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    fault: str,
) -> None:
    root = tmp_path / "invalid-census"
    scans = 0
    known_snapshot = 2 * (1 << 20)

    def scan(_directory: Path) -> tuple[int, int]:
        nonlocal scans
        scans += 1
        if fault == "walk" or (fault == "later_walk" and scans == 2):
            raise PermissionError("enumeration refused")
        if fault == "later_walk":
            return known_snapshot, known_snapshot
        return (0, bench.GIB) if fault == "logical" else (bench.GIB, 0)

    def forbidden(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("recovery after invalid storage census")

    monkeypatch.setattr(bench, "allocated_bytes", scan)
    if fault != "later_walk":
        monkeypatch.setattr(bench, "recover", forbidden)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--root",
                str(root),
                "--pull",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    metrics = report["record"]["metrics"]
    assert metrics["physical_bytes"] > 0
    assert metrics["bytes_written"] > 0
    assert report["storage_error_type"] in {"PermissionError", "RuntimeError"}
    assert report["storage_logical_bytes"] is None
    assert report["storage_allocated_block_bytes"] is None
    assert report["storage_comparison"]["additional_allocation_unknown"]
    lower_bound = report["storage_comparison"]["known_capture_lower_bound_bytes"]
    assert lower_bound >= metrics["physical_bytes"]
    if fault == "later_walk":
        assert lower_bound >= known_snapshot
        assert report["retained_attempt_with_auxiliary_charge_bytes"] >= (
            bench.OPEN_RESERVE + 2 * known_snapshot + 3 * 1850
        )
    assert not report["actual_open_capture_within_reserve"]
    assert report["retained_failed_attempt_charge_is_lower_bound"]
    assert report["qualification"] == "refused"


def test_actual_capture_reprices_no_binding_counterexample_and_carry_forward(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    complete_benchmark_hour: None,
) -> None:
    root = tmp_path / "repriced"
    capture = 18_370_560
    prior = 52_560_000_000
    monkeypatch.setattr(bench, "allocated_bytes", lambda _root: (capture, capture))
    assert (
        bench.main(
            [
                "--book-rate",
                "20",
                "--tape-rate",
                "10",
                "--seconds",
                "360",
                "--sealed-bytes",
                str(prior),
                "--root",
                str(root),
                "--pull",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    budget = report["hypothetical_capacity_budget"]
    assert budget["accepted"]
    assert budget["projected_auxiliary_bytes"] == 46_620_000
    assert report["record"]["sealed"]
    assert report["recovery"]["skipped"] == "host_guard_stop"
    assert report["host_guard_reasons"] == ["actual_simultaneous_study_ceiling"]
    assert report["ledger_seal_status"] == "verified"
    assert report["storage_comparison"]["auxiliary_charge_bytes"] == 56_721_120
    assert report["attempt_peak_with_actual_capture_bytes"] == (
        bench.STUDY_CEILING + 3_371_744
    )
    assert not report["post_attempt_study_ceiling_ok"]
    assert report["retained_failed_attempt_charge_bytes"] == bench.OPEN_RESERVE
    assert report["retained_attempt_with_auxiliary_charge_bytes"] == (
        bench.OPEN_RESERVE + 56_721_120
    )
    assert report["incomplete_logical_hour"]
    carried = report["retained_attempt_with_auxiliary_charge_bytes"]
    assert (
        bench.main(
            [
                "--book-rate",
                "1",
                "--tape-rate",
                "1",
                "--seconds",
                "1",
                "--sealed-bytes",
                str(prior),
                "--failed-attempt-bytes",
                str(carried),
                "--plan-only",
            ]
        )
        == 2
    )
    next_report = json.loads(capsys.readouterr().out)
    assert (
        "simultaneous_study_ceiling"
        in (next_report["hypothetical_capacity_budget"]["reasons"])
    )


@pytest.mark.parametrize(
    ("prior", "drop_binding", "expected"),
    [
        (0, False, 0),
        (bench.STUDY_CEILING - bench.OPEN_RESERVE - 56_721_120, False, 0),
        (bench.STUDY_CEILING - bench.OPEN_RESERVE - 56_721_120 + 1, False, 2),
        (52_560_000_000, False, 2),
        (52_560_000_000, True, 2),
    ],
)
def test_actual_repricing_alone_disqualifies_a_sealed_full_hour(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    complete_benchmark_hour: None,
    prior: int,
    drop_binding: bool,
    expected: int,
) -> None:
    root = tmp_path / "full-hour-repriced"
    # P=6,660,000, exactly as in the short no-binding counterexample.
    # Logical bytes dominate blocks: retention must use the conservative C.
    monkeypatch.setattr(
        bench, "allocated_bytes", lambda _root: (18_370_560, 18_000_000)
    )

    def forbidden(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("optional replay after a known repriced ceiling breach")

    if expected:
        monkeypatch.setattr(bench, "recover", forbidden)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "3600",
                "--sealed-bytes",
                str(prior),
                "--root",
                str(root),
                "--pull",
                *(["--drop-binding"] if drop_binding else []),
            ]
        )
        == expected
    )
    report = json.loads(capsys.readouterr().out)
    assert report["hypothetical_capacity_budget"]["accepted"]
    assert report["record"]["sealed"]
    assert (root / "binding.json").is_file()
    assert not (root / "binding-quarantine").exists()
    if expected:
        assert report["recovery"]["skipped"] == "host_guard_stop"
        assert report["host_guard_reasons"] == ["actual_simultaneous_study_ceiling"]
        assert report["ledger_seal_status"] == "verified"
        assert "storage_after_recovery" not in report
    else:
        assert report["recovery"]["metrics"]["sealed"]
        assert report["recovery"]["same_rows"]
        assert report["host_guard_reasons"] == []
        assert report["ledger_seal_status"] == "verified"
    assert not report["incomplete_logical_hour"]
    assert report["post_attempt_study_ceiling_ok"] == (expected == 0)
    assert report["retained_failed_attempt_charge_bytes"] == (
        bench.OPEN_RESERVE if expected else 0
    )
    assert report["qualification"] == ("refused" if expected else "accepted")
    retained = report["retained_attempt_with_auxiliary_charge_bytes"]
    assert retained == ((bench.OPEN_RESERVE if expected else 18_370_560) + 56_721_120)
    assert report["retained_partial_allocated_bytes"] == (18_000_000 if expected else 0)
    if not expected:
        # A settled hour carries C + auxiliary, not a second OPEN reservation.
        next_budget = bench.capacity_budget(
            1,
            1,
            1,
            220 * bench.GIB,
            sealed_bytes=(bench.STUDY_CEILING - bench.OPEN_RESERVE - 8050 - 75_091_680),
            auxiliary_bytes=retained,
        )
        assert next_budget.accepted
        assert next_budget.simultaneous_peak_bytes == bench.STUDY_CEILING


@pytest.mark.parametrize(
    "failure", ["command", "issues", "prefix", "rows", "later_ceiling"]
)
def test_unqualified_settlement_keeps_open_despite_intrinsic_seal(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    complete_benchmark_hour: None,
    failure: str,
) -> None:
    root = tmp_path / "unqualified-settlement"
    original_recover = bench.recover
    scans = 0
    capture = 18_370_560

    def scan(_root: Path) -> tuple[int, int]:
        nonlocal scans
        scans += 1
        # The second settled census can establish a new ceiling breach.
        physical = capture + int(failure == "later_ceiling" and scans == 2)
        return 18_000_000, physical

    def recovery(directory: Path, **kwargs: Any) -> Any:
        run, metrics = original_recover(directory, **kwargs)
        assert metrics["sealed"]
        if failure == "command":
            raise RuntimeError("recovery command did not complete")
        return SimpleNamespace(
            issues=["settlement_issue"] if failure == "issues" else run.issues,
            prefix="" if failure == "prefix" else run.prefix,
            rows=[] if failure == "rows" else run.rows,
        ), metrics

    monkeypatch.setattr(bench, "allocated_bytes", scan)
    monkeypatch.setattr(bench, "recover", recovery)
    prior = (
        bench.STUDY_CEILING - bench.OPEN_RESERVE - 56_721_120
        if failure == "later_ceiling"
        else 0
    )
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "3600",
                "--root",
                str(root),
                "--pull",
                "--sealed-bytes",
                str(prior),
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert report["record"]["sealed"]
    assert not report["sealed_hour"]
    assert report["qualification"] == "refused"
    assert scans == 2
    actual = capture + int(failure == "later_ceiling")
    assert report["retained_partial_allocated_bytes"] == actual
    assert report["retained_failed_attempt_charge_bytes"] == bench.OPEN_RESERVE
    assert report["retained_attempt_with_auxiliary_charge_bytes"] == (
        bench.OPEN_RESERVE + 2 * actual + 3 * 6_660_000
    )
    if failure == "command":
        assert not report["recovery"]["completed"]
        assert report["recovery"]["diagnostic"] == "recovery_incomplete"
    else:
        assert report["recovery"]["completed"]
        assert report["recovery"]["metrics"]["sealed"]
    assert report["host_guard_reasons"] == (
        ["actual_simultaneous_study_ceiling"] if failure == "later_ceiling" else []
    )
    assert report["post_attempt_study_ceiling_ok"] == (failure != "later_ceiling")


def test_guard_refusal_does_not_start_secondary_host_sampling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sampler = bench.GuardSampler(tmp_path, tmp_path / "attempt", 0, 15, sample())
    sampler.reasons.append("swapouts_pages_per_sample")
    sampler.halt.set()

    def forbidden(_root: Path) -> bench.HostSample:
        raise AssertionError("additional host subprocess sampling after guard refusal")

    monkeypatch.setattr(bench, "host_sample", forbidden)
    monkeypatch.setattr(sampler.thread, "join", lambda: None)
    sampler.finish()
    assert sampler.stop.is_set()
    assert sampler.reasons == ["swapouts_pages_per_sample"]
    assert sampler.samples == [sample()]


@pytest.mark.parametrize("stop_at", ["public_validation", "after_commit"])
def test_guard_stop_at_publication_keeps_seal_and_recovery_claims_separate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    complete_benchmark_hour: None,
    stop_at: str,
) -> None:
    root = tmp_path / "publication-stop"
    guards: list[bench.GuardSampler] = []
    original_record = bench.record
    original_valid = ledger._binding_valid
    stopped = False

    def stop_guard() -> None:
        nonlocal stopped
        stopped = True
        guards[0].reasons.append("memory_pressure")
        guards[0].halt.set()

    def validate(directory: Path, name: str, *args: Any) -> bool:
        valid = original_valid(directory, name, *args)
        if name == "binding.json" and stop_at == "public_validation":
            assert valid
            stop_guard()
        return valid

    def record(directory: Path, *args: Any, **kwargs: Any) -> Any:
        assert isinstance(kwargs["cancelled"], ledger.PublicationStop)
        result = original_record(directory, *args, **kwargs)
        if stop_at == "after_commit":
            assert result[1]["sealed"]
            assert not (directory / ".binding.pending").exists()
            stop_guard()
        return result

    def forbidden(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("optional recovery after publication stop")

    monkeypatch.setattr(bench.GuardSampler, "start", lambda guard: guards.append(guard))
    monkeypatch.setattr(bench.GuardSampler, "finish", lambda _guard: None)
    monkeypatch.setattr(ledger, "_binding_valid", validate)
    monkeypatch.setattr(bench, "record", record)
    monkeypatch.setattr(bench, "recover", forbidden)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "3600",
                "--root",
                str(root),
                "--pull",
                "--drop-binding",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert stopped
    committed = stop_at == "after_commit"
    assert report["record"]["completed"] == committed
    assert report["record"]["sealed"] == committed
    assert report["ledger_seal_status"] == ("verified" if committed else "not_verified")
    assert report["recovery_seal_status"] == "not_verified"
    assert report["recovery"]["skipped"] == (
        "host_guard_stop" if committed else "attempt_ownership_unconfirmed"
    )
    assert not report["binding_quarantined_for_partial_test"]
    assert (root / "binding.json").exists() == committed
    failure = json.loads((root / "failure.json").read_bytes())
    assert failure == (
        {"status": "complete", "reason": ""}
        if committed
        else {"status": "failed", "reason": "host_guard_stop"}
    )
    assert report["qualification"] == "refused"
    assert not report["sealed_hour"]
    assert report["retained_failed_attempt_charge_bytes"] >= bench.OPEN_RESERVE


@pytest.mark.parametrize("failure", [OverflowError, SystemExit])
def test_periodic_worker_failure_cannot_be_erased_by_final_sample(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    complete_benchmark_hour: None,
    failure: type[BaseException],
) -> None:
    root = tmp_path / "worker-failure"
    calls = 0

    def measured(_root: Path) -> bench.HostSample:
        nonlocal calls
        calls += 1
        return sample(
            (100 + calls, 100 + calls, 800 + 10 * calls, 0),
            free=220 * bench.GIB,
        )

    def start(guard: bench.GuardSampler) -> None:
        original_take = guard.take

        def failed_sample(*, final: bool = False) -> None:
            if final:
                original_take(final=True)
            else:
                raise failure("periodic worker unavailable")

        waits = iter((False, True))
        monkeypatch.setattr(guard.stop, "wait", lambda _interval: next(waits))
        monkeypatch.setattr(guard.thread, "join", lambda: None)
        monkeypatch.setattr(guard, "take", failed_sample)
        guard._loop()

    monkeypatch.setattr(bench, "host_sample", measured)
    monkeypatch.setattr(bench.GuardSampler, "start", start)
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "3600",
                "--root",
                str(root),
                "--pull",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert calls == 1
    assert "host_guard_worker_unavailable" in report["host_guard_reasons"]
    assert report["qualification"] == "refused"
    assert not report["sealed_hour"]
    assert report["retained_failed_attempt_charge_bytes"] >= bench.OPEN_RESERVE


@pytest.mark.parametrize("failure", [OSError, OverflowError])
def test_unavailable_final_rss_retains_lower_bound_and_open_charge(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    complete_benchmark_hour: None,
    failure: type[Exception],
) -> None:
    root = tmp_path / "final-rss-unavailable"

    def unavailable(_who: int) -> Any:
        raise failure("final process counter unavailable")

    monkeypatch.setattr(bench.resource, "getrusage", unavailable)
    monkeypatch.setattr(bench.GuardSampler, "start", lambda _guard: None)
    monkeypatch.setattr(
        bench.GuardSampler, "finish", lambda guard: guard.take(final=True)
    )
    assert (
        bench.main(
            [
                "--book-rate",
                "2",
                "--tape-rate",
                "1",
                "--seconds",
                "3600",
                "--root",
                str(root),
                "--pull",
            ]
        )
        == 2
    )
    report = json.loads(capsys.readouterr().out)
    assert report["ledger_seal_status"] == "verified"
    assert report["recovery_seal_status"] == "verified"
    assert report["host_guard_reasons"] == ["process_peak_rss_unavailable"]
    assert report["process_peak_rss_bytes"] == 128 << 20
    assert report["process_peak_rss_is_lower_bound"]
    assert report["host_summary"]["process_peak_rss_is_lower_bound"]
    assert report["qualification"] == "refused"
    assert not report["sealed_hour"]
    assert report["retained_failed_attempt_charge_bytes"] == bench.OPEN_RESERVE
    assert report["retained_attempt_with_auxiliary_charge_bytes"] == (
        bench.OPEN_RESERVE + report["storage_comparison"]["auxiliary_charge_bytes"]
    )


@pytest.mark.parametrize("margin", [50_000_000, 56_721_119, 56_721_120])
@pytest.mark.parametrize("drop_binding", [False, True])
def test_repriced_reserve_rechecks_prior_free_minimum_before_optional_work(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    healthy_benchmark_host: None,
    complete_benchmark_hour: None,
    margin: int,
    drop_binding: bool,
) -> None:
    root = tmp_path / "repriced-free-floor"
    guards: list[bench.GuardSampler] = []
    original_record = bench.record
    original_recover = bench.recover
    samples = 0
    replays = 0

    def measured(_root: Path) -> bench.HostSample:
        nonlocal samples
        samples += 1
        return sample(
            (100 + samples, 100 + samples, 800 + 10 * samples, 0),
            free=bench.FREE_FLOOR + margin if samples == 2 else 220 * bench.GIB,
        )

    def record(directory: Path, *args: Any, **kwargs: Any) -> Any:
        result = original_record(directory, *args, **kwargs)
        guards[0].take()
        assert not guards[0].halt.is_set()
        return result

    def recover(directory: Path, **kwargs: Any) -> Any:
        nonlocal replays
        replays += 1
        assert margin == 56_721_120
        return original_recover(directory, **kwargs)

    def finish(guard: bench.GuardSampler) -> None:
        if not guard.halt.is_set():
            guard.take(final=True)

    monkeypatch.setattr(bench.GuardSampler, "start", lambda guard: guards.append(guard))
    monkeypatch.setattr(bench.GuardSampler, "finish", finish)
    monkeypatch.setattr(bench, "host_sample", measured)
    monkeypatch.setattr(bench, "record", record)
    monkeypatch.setattr(bench, "recover", recover)
    monkeypatch.setattr(
        bench, "allocated_bytes", lambda _root: (18_370_560, 18_370_560)
    )
    refused = margin < 56_721_120
    assert bench.main(
        [
            "--book-rate",
            "2",
            "--tape-rate",
            "1",
            "--seconds",
            "3600",
            "--root",
            str(root),
            "--pull",
            *(["--drop-binding"] if drop_binding else []),
        ]
    ) == (2 if refused or drop_binding else 0)
    report = json.loads(capsys.readouterr().out)
    assert report["storage_comparison"]["auxiliary_charge_bytes"] == 56_721_120
    assert report["host_summary"]["minimum_free_bytes"] == bench.FREE_FLOOR + margin
    assert report["ledger_seal_status"] == "verified"
    assert replays == (0 if refused else 1)
    assert (root / "binding-quarantine").exists() == (drop_binding and not refused)
    assert report["host_guard_reasons"] == (
        ["boot_free_floor_after_auxiliary_reservation"] if refused else []
    )
    if refused:
        assert report["recovery"]["skipped"] == "host_guard_stop"
        assert report["recovery_seal_status"] == "not_verified"
        assert report["retained_failed_attempt_charge_bytes"] == bench.OPEN_RESERVE
        assert report["retained_attempt_with_auxiliary_charge_bytes"] == (
            bench.OPEN_RESERVE + 56_721_120
        )
