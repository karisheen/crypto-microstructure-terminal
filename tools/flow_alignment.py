"""Offline BTC grid sensitivity and grouped-event-clock control on a pinned projection.

Times are projected UTC milliseconds, not consumer application stamps. Volumes are
integer 1e-5 BTC lots. Neither phase trials nor group deletions are observations of
feed loss, independent market episodes, delayed outcomes, or executable returns.
"""

from __future__ import annotations

import hashlib
import json
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path

PROJECTION = Path(__file__).resolve().parents[1] / "frontend/src/history/reservoir.json"
PROJECTION_SHA256 = "7fbf18bba7118675f9b84ac99bd91f06a32ee2af9fb07ff5762ebc203d863b7d"
REVISION = "6b40203b4363771c26d4b1ecfda7dca92263e3d4"
WIDTH_MS = 10_000
LOTS = 100_000
PHASES = range(WIDTH_MS)
SELECTIONS = (
    ("2026-11-17T04:08:10Z", 1794888490000, 1794888493457),
    ("2026-11-17T04:08:40Z", 1794888520000, 1794888520612),
)
CREDIT = {
    "source": "Hydromancer Reservoir, Hydromancer B.V.",
    "source_url": "https://reservoir.hydromancer.xyz",
    "mirror_revision": REVISION,
    "license": "CC BY 4.0 https://creativecommons.org/licenses/by/4.0/",
    "changes": "Pinned filtered BTC projection; integer regrouping, realignment, group deletion and grouped-event-clock comparison",
    "limits": "Source timestamps, not consumer completion; no source completeness, trader identity, or outcome inference",
}


@dataclass(frozen=True, slots=True)
class Group:
    ms: int
    buy: int
    sell: int
    prints: int

    @property
    def volume(self) -> int:
        return self.buy + self.sell


@dataclass(frozen=True, slots=True)
class Bucket:
    buy: int = 0
    sell: int = 0
    prints: int = 0
    groups: int = 0

    @property
    def volume(self) -> int:
        return self.buy + self.sell


class Index:
    """Timestamp-group prefix sums for exact half-open volume/count queries."""

    def __init__(self, groups: tuple[Group, ...]) -> None:
        self.groups = groups
        self.times = [group.ms for group in groups]
        self.buy = [0]
        self.sell = [0]
        self.prints = [0]
        for group in groups:
            self.buy.append(self.buy[-1] + group.buy)
            self.sell.append(self.sell[-1] + group.sell)
            self.prints.append(self.prints[-1] + group.prints)

    def between(self, first: int, last: int) -> Bucket:
        if first > last:
            raise ValueError("inverted interval")
        lo = bisect_left(self.times, first)
        hi = bisect_left(self.times, last)
        return self.slice(lo, hi)

    def slice(self, lo: int, hi: int) -> Bucket:
        return Bucket(
            self.buy[hi] - self.buy[lo],
            self.sell[hi] - self.sell[lo],
            self.prints[hi] - self.prints[lo],
            hi - lo,
        )


def _lots(value: object) -> int:
    if not isinstance(value, str):
        raise ValueError("non-string projected decimal")
    try:
        number = Decimal(value)
    except InvalidOperation as exc:
        raise ValueError("invalid projected decimal") from exc
    if not number.is_finite():
        raise ValueError("unrepresentable projected decimal")
    if number <= 0:
        raise ValueError("negative or zero projected decimal")
    numerator, denominator = number.as_integer_ratio()
    lots, remainder = divmod(numerator * LOTS, denominator)
    if remainder:
        raise ValueError("unrepresentable projected decimal")
    return lots


def _groups(trades: list[object], start: int, end: int) -> tuple[Group, ...]:
    by_time: dict[int, list[int]] = {}
    for trade in trades:
        if not isinstance(trade, list) or len(trade) != 4:
            raise ValueError("unsupported projected trade")
        ms, side, price, size = trade
        if type(ms) is not int or not start <= ms <= end:
            raise ValueError("trade outside projected interval")
        if side not in ("buy", "sell") or not isinstance(side, str):
            raise ValueError("unsupported trade side")
        if not isinstance(price, str):
            raise ValueError("non-string projected price")
        try:
            parsed_price = Decimal(price)
        except InvalidOperation as exc:
            raise ValueError("invalid projected price") from exc
        if not parsed_price.is_finite() or parsed_price <= 0:
            raise ValueError("invalid projected price")
        quantity = _lots(size)
        entry = by_time.setdefault(ms, [0, 0, 0])
        entry[0 if side == "buy" else 1] += quantity
        entry[2] += 1
    if not by_time:
        raise ValueError("empty BTC trade projection")
    return tuple(Group(ms, *by_time[ms]) for ms in sorted(by_time))


def _load(path: Path = PROJECTION) -> tuple[tuple[Group, ...], int, int]:
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != PROJECTION_SHA256:
        raise ValueError("pinned BTC projection byte mismatch")
    projection = json.loads(raw)
    if projection.get("revision") != REVISION:
        raise ValueError("unsupported projection revision")
    start, end = projection.get("startMs"), projection.get("endMs")
    markets = projection.get("markets")
    if (
        type(start) is not int
        or type(end) is not int
        or start >= end
        or not isinstance(markets, list)
    ):
        raise ValueError("unsupported projection extent")
    btc = [market for market in markets if market.get("symbol") == "BTC"]
    if len(btc) != 1 or btc[0].get("quote") != "USDT":
        raise ValueError("unsupported BTC market")
    trades = btc[0].get("trades")
    if not isinstance(trades, list):
        raise ValueError("missing BTC projected trades")
    return _groups(trades, start, end), start, end


def _amount(lots: int) -> str:
    sign = "-" if lots < 0 else ""
    major, minor = divmod(abs(lots), LOTS)
    return f"{sign}{major}.{minor:05d}"


def _fingerprint(groups: tuple[Group, ...]) -> str:
    # Equal-millisecond row permutations have identical preimages and totals.
    encoded = json.dumps(
        [[g.ms, g.buy, g.sell, g.prints] for g in groups],
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("ascii")
    return hashlib.sha256(encoded).hexdigest()


def _classify(bins: tuple[Bucket, ...]) -> str:
    if len(bins) != 5 or any(bucket.volume == 0 for bucket in bins):
        return "unsupported"
    current = bins[-1]
    prior = sum(bucket.volume for bucket in bins[:-1])
    if (
        current.prints < 3
        or 2 * current.volume < prior
        or 10 * max(current.buy, current.sell) < 7 * current.volume
    ):
        return "nonburst"
    return "buy" if current.buy > current.sell else "sell"


def _grid(
    index: Index, anchor_ms: int, phase_ms: int
) -> tuple[int, tuple[Bucket, ...]]:
    if not 0 <= phase_ms < WIDTH_MS:
        raise ValueError("phase outside one ten-second period")
    start = (anchor_ms - phase_ms) // WIDTH_MS * WIDTH_MS + phase_ms
    return start, tuple(
        index.between(start - (4 - step) * WIDTH_MS, start - (3 - step) * WIDTH_MS)
        for step in range(5)
    )


def _event_clock(index: Index, anchor_ms: int, width_groups: int = 5) -> dict:
    """As-of trailing five timestamp groups against four preceding five-group blocks.

    These blocks have equal numbers of *distinct timestamps*, not equal duration or
    equal trade-row count. The anchor group is included; no later group is inspected.
    With five groups per block, at least five prints make the three-print hurdle
    automatic. The volume comparison excludes the anchor itself and all later groups.
    """
    if width_groups <= 0:
        raise ValueError("nonpositive grouped-event block")
    stop = bisect_right(index.times, anchor_ms)
    if stop == 0 or index.times[stop - 1] != anchor_ms or stop < 5 * width_groups:
        raise ValueError("unsupported grouped-event-clock anchor")
    first = stop - 5 * width_groups
    bins = tuple(
        index.slice(first + step * width_groups, first + (step + 1) * width_groups)
        for step in range(5)
    )
    current_volume = bins[-1].volume
    return {
        "label": _classify(bins),
        "current_buy_btc": _amount(bins[-1].buy),
        "current_sell_btc": _amount(bins[-1].sell),
        "current_prints": bins[-1].prints,
        "prior_four_volume_btc": _amount(sum(b.volume for b in bins[:-1])),
        "support_groups": 5 * width_groups,
        "lookback_span_ms": anchor_ms - index.times[first],
        "current_span_ms": anchor_ms - index.times[stop - width_groups],
        "three_print_hurdle_automatic": width_groups >= 3,
        "strictly_preceding_eligible_group_anchors": {
            "current_volume_at_least_this_large": sum(
                index.buy[end]
                - index.buy[end - width_groups]
                + index.sell[end]
                - index.sell[end - width_groups]
                >= current_volume
                for end in range(5 * width_groups, stop)
            ),
            "comparison_denominator": stop - 5 * width_groups,
        },
    }


def _runs(failures: list[int]) -> list[list[int]]:
    runs: list[list[int]] = []
    for phase in failures:
        if runs and phase == runs[-1][1] + 1:
            runs[-1][1] = phase
        else:
            runs.append([phase, phase])
    return runs


def _bucket_detail(bucket: Bucket) -> dict:
    return {
        "buy_btc": _amount(bucket.buy),
        "sell_btc": _amount(bucket.sell),
        "volume_btc": _amount(bucket.volume),
        "delta_btc": _amount(bucket.buy - bucket.sell),
        "prints": bucket.prints,
        "timestamp_groups": bucket.groups,
    }


def analyze() -> dict:
    """Recompute a descriptive sensitivity using only verified, pinned BTC bytes."""
    groups, extent_start, extent_end = _load()
    index = Index(groups)
    selected: list[dict] = []
    survives = [True] * WIDTH_MS
    event_clock_labels = {"buy": 0, "sell": 0, "nonburst": 0, "unsupported": 0}
    event_clock_volumes: list[int] = []
    for stop in range(25, len(groups) + 1):
        bins = tuple(
            index.slice(stop - 25 + 5 * step, stop - 20 + 5 * step) for step in range(5)
        )
        event_clock_labels[_classify(bins)] += 1
        event_clock_volumes.append(bins[-1].volume)
    for label, original_start, anchor in SELECTIONS:
        i = bisect_left(index.times, anchor)
        if i == len(groups) or index.times[i] != anchor:
            raise ValueError("selected dominant group missing")
        group = groups[i]
        original_grid_start, original_bins = _grid(index, anchor, 0)
        current_groups = (
            candidate
            for candidate in groups
            if original_start <= candidate.ms < original_start + WIDTH_MS
        )
        if group.volume != max(candidate.volume for candidate in current_groups):
            raise ValueError("selected group is not dominant by volume")
        if original_grid_start != original_start or _classify(original_bins) != "sell":
            raise ValueError("unsupported selected BTC example")
        baseline = original_bins[-1]
        if baseline.volume < group.volume or baseline.sell < group.sell:
            raise ValueError("selected group not contained in original bin")
        without_group = Bucket(
            baseline.buy - group.buy,
            baseline.sell - group.sell,
            baseline.prints - group.prints,
            baseline.groups - 1,
        )
        failures: list[int] = []
        failure_reasons = {"unsupported": 0, "count": 0, "volume": 0, "side": 0}
        selected_phase_details: dict[str, dict] = {}
        for phase in PHASES:
            start, bins = _grid(index, anchor, phase)
            if start - 4 * WIDTH_MS < extent_start or start + WIDTH_MS > extent_end + 1:
                raise ValueError("insufficient projected support for selected phase")
            current_label = _classify(bins)
            current = bins[-1]
            prior_volume = sum(b.volume for b in bins[:-1])
            if current_label != "sell":
                failures.append(phase)
                survives[phase] = False
                if current_label == "unsupported":
                    failure_reasons["unsupported"] += 1
                else:
                    failure_reasons["count"] += current.prints < 3
                    failure_reasons["volume"] += 2 * current.volume < prior_volume
                    failure_reasons["side"] += (
                        10 * current.sell < 7 * current.volume
                        or current.sell <= current.buy
                    )
            if phase in (0, 1000, 5000):
                selected_phase_details[str(phase)] = {
                    "start_utc": _utc(start),
                    "label": current_label,
                    "current": _bucket_detail(bins[-1]),
                    "prior_four_volume_btc": _amount(prior_volume),
                    "volume_hurdle_numerator_lots": prior_volume,
                    "volume_hurdle_denominator": 2,
                    "count_at_least_three": current.prints >= 3,
                    "volume_at_least_twice_prior_mean": 2 * current.volume
                    >= prior_volume,
                    "sell_share_at_least_seventy_percent": (
                        10 * current.sell >= 7 * current.volume
                    ),
                }
        event_clock_volume = index.slice(i - 4, i + 1).volume
        selected.append(
            {
                "original_window_utc": label,
                "dominant_group_utc": _utc(anchor),
                "dominant_group": _bucket_detail(
                    Bucket(group.buy, group.sell, group.prints, 1)
                ),
                "dominant_group_share": {
                    "numerator_lots": group.volume,
                    "denominator_lots": baseline.volume,
                },
                "original_bin": _bucket_detail(baseline),
                "original_prior_four_volume_btc": _amount(
                    sum(b.volume for b in original_bins[:-1])
                ),
                "without_group": {
                    "label": _classify((*original_bins[:-1], without_group)),
                    "delta_btc": _amount(without_group.buy - without_group.sell),
                    "current": _bucket_detail(without_group),
                },
                "selected_timestamp_group_fingerprint_sha256": _fingerprint((group,)),
                "surviving_phases": WIDTH_MS - len(failures),
                "failure_phase_ranges_inclusive_ms": _runs(failures),
                "failure_reasons_overlapping": failure_reasons,
                "phase_examples": selected_phase_details,
                "grouped_event_clock_as_of_group": {
                    **_event_clock(index, anchor),
                    "comparison_scope": "retrospective_full_projection_including_current_and_later_anchors",
                    "current_volume_at_least_this_large": sum(
                        volume >= event_clock_volume for volume in event_clock_volumes
                    ),
                    "comparison_denominator": len(event_clock_volumes),
                },
            }
        )
    return {
        "method": "offline-source-time-sensitivity-v1",
        "projection_sha256": PROJECTION_SHA256,
        "credit": CREDIT,
        "denominators": {
            "integer_ms_phases": WIDTH_MS,
            "selected_windows": len(SELECTIONS),
            "btc_trade_rows": sum(g.prints for g in groups),
            "btc_timestamp_groups": len(groups),
            "multi_print_timestamp_groups": sum(g.prints > 1 for g in groups),
            "eligible_grouped_event_clock_anchors": max(len(groups) - 24, 0),
            "grouped_event_clock_labels": event_clock_labels,
        },
        "timestamp_group_fingerprint_sha256": _fingerprint(groups),
        "tie_invariance": "Integer aggregation by (timestamp, side) makes within-timestamp print order irrelevant; no inference of common order/trader",
        "grid": "For each phase, follow the identical selected group to its half-open bin and require all four preceding ten-second bins; thresholds use exact integer lots",
        "grouped_event_clock": "All eligible distinct timestamp groups, trailing 5 groups through each as-of anchor against the preceding 4 blocks of 5; equal event counts, unequal elapsed time; 2x/70% volume rules and every block active. Five distinct groups make the original three-raw-print hurdle automatic, so this is not the F10 classifier. Counts condition on group arrivals; splitting a timestamp into distinct times changes the clock, whereas splitting prints within one timestamp does not",
        "selection_warning": "Two preselected large sell groups are conditioned examples, not independent events, phase-failure probabilities, loss rates or evidence of predictive outcomes; event-clock comparison is exploratory, not an optimized threshold. The full-projection volume rank is retrospective, not as-of information; strictly preceding eligible group-anchor comparisons exclude the selected anchor and all later groups",
        "common_surviving_phases": sum(survives),
        "selections": selected,
    }


def _utc(ms: int) -> str:
    stamp = datetime(1970, 1, 1, tzinfo=UTC) + timedelta(milliseconds=ms)
    return stamp.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def main() -> None:
    print(
        json.dumps(analyze(), sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    )


if __name__ == "__main__":
    main()
