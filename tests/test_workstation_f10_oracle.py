"""Slow, set/interval-based oracle for the B.1 definitions and review amendments.

Only synthetic public-schema messages are used. Expected values never call the
production market, health, classifier, decision builder, or fixture generators.
The reference deliberately rescans history at each query rather than reproducing
the production sequencer. Nanosecond ties are in authored delivery order.
"""

from dataclasses import dataclass, replace
from decimal import Decimal
from fractions import Fraction
from functools import cache
from itertools import product, takewhile
import json

from hypothesis import given, settings, strategies as st
import pytest

from src.workstation.f10.replay import Engine, replay
from src.workstation.f10.schema import (
    Callback,
    Delivery,
    EvidenceError,
    Health,
    Mark,
    Plan,
    Review,
    Work,
    witnessed,
)
from src.workstation.f10.support import summarize


# Independent policy literals: a changed production constant cannot change the
# expected result along with the implementation under test.
NS = 1_000_000_000
MS = 1_000_000
STEP = 10 * NS
DELAY = 250 * MS
END = 3600 * NS
LANES = ("F", "M0", "M1", "M2", "K")


def _wire(value):
    return json.dumps(value, separators=(",", ":")).encode()


def _quote(at, bid=64000, *, received=None, hi=None, missing=False):
    received = at if received is None else received
    raw = _wire(
        {
            "channel": "bbo",
            "data": {
                "coin": "BTC",
                "time": received // MS,
                "bbo": [
                    {"px": str(bid), "sz": "1", "n": 1},
                    None if missing else {"px": str(bid + 2), "sz": "1", "n": 1},
                ],
            },
        }
    )
    return Delivery(at, at if hi is None else hi, "book", 1, 0, received, received, raw)


def _trades(at, values, *, tid=1, hi=None, received=None):
    received = at if received is None else received
    raw = _wire(
        {
            "channel": "trades",
            "data": [
                {
                    "coin": "BTC",
                    "side": side,
                    "px": "64000",
                    "sz": format(Decimal(lots) / 100_000, "f"),
                    "time": received // MS,
                    "tid": tid + index,
                }
                for index, (side, lots) in enumerate(values)
            ],
        }
    )
    return Delivery(at, at if hi is None else hi, "tape", 1, 0, received, received, raw)


def _number(events):
    """Assign evidence ordinals, never sort inside the production replay."""
    generations = {"book": 1, "tape": 1}
    health_seq = {"book": 0, "tape": 0}
    data_seq = {"book": 0, "tape": 0}
    faults = {}
    result = []
    for event in sorted(events, key=lambda item: (item.lo, item.hi)):
        if isinstance(event, Health):
            health_seq[event.channel] += 1
            if event.kind == "open":
                generations[event.channel] = event.generation
            event = replace(
                event,
                generation=generations[event.channel],
                seq=health_seq[event.channel],
            )
            if event.kind in ("fault", "clock", "loss"):
                faults[event.channel] = (event.generation, event.seq)
        elif isinstance(event, Delivery):
            data_seq[event.channel] += 1
            event = replace(
                event,
                ordinal=data_seq[event.channel],
                generation=generations[event.channel],
            )
        elif isinstance(event, Callback):
            generation, seq = faults[event.channel]
            event = replace(event, generation=generation, seq=seq)
        result.append(event)
    return tuple(result)


def _history(bins=None, *, last=7, complete=False, no_tape=False):
    """Authored stream; complete spans the hour, for its caller to witness."""
    events = [Health(MS, MS, channel, 1, 0, "open") for channel in ("book", "tape")]
    if not no_tape:
        events.append(_trades(2 * MS, [("B", 1)]))
    through = END if complete else (last + 1) * STEP
    for at in range(4 * NS + 500 * MS, through, 4 * NS):
        for channel in ("book", "tape"):
            events.append(Health(at, at, channel, 1, 0, "renew"))
    bins = (
        bins if bins is not None else {index: [("B", 10)] for index in range(1, last)}
    )
    if not no_tape:
        for index, values in bins.items():
            events.append(_trades(index * STEP + NS, values, tid=100 * index))
    for j in range(360 if complete else last + 1):
        d = j * STEP
        if j:
            events.append(_quote(d - 100 * MS, 64000 + j))
        events.append(_quote(d + 100 * MS, 64000 + 2 * j))
        events.append(
            Work(d + 50 * MS, d + 50 * MS, j, d + 20 * MS, LANES if j <= last else ())
        )
        events.append(Mark(d + DELAY, d + DELAY, j))
    if complete:
        for channel in ("book", "tape"):
            events.append(Health(END, END, channel, 1, 0, "close"))
    return _number(events)


@dataclass(frozen=True)
class _Expected:
    eligible: bool
    input_status: str
    inputs: frozenset[str]
    ready: frozenset[str]
    x: int | None
    shadow: str
    bins: tuple[tuple[int, int, int], ...]
    lag_x: int | None


class _Reference:
    """Definition-oriented oracle over immutable events, not a reducer clone."""

    def __init__(self, events):
        self.events = tuple(events)
        self.health = tuple(item for item in events if isinstance(item, Health))
        self.deliveries = tuple(item for item in events if isinstance(item, Delivery))
        self.works = {item.j: item for item in events if isinstance(item, Work)}
        self.marks = {item.j: item for item in events if isinstance(item, Mark)}
        # Cache only within this reference instance, not across generated cases.
        self.healthy = cache(self.healthy)
        self.quote = cache(self.quote)
        self.touch = cache(self.touch)
        self._tape = cache(self._tape)
        self.decision = cache(self.decision)

    def healthy(self, channel, start, stop, known, audit=False, before=None):
        prefix = (
            self.events
            if before is None
            else tuple(takewhile(lambda item: item is not before, self.events))
        )
        evidence = [
            item
            for item in prefix
            if isinstance(item, Health) and item.channel == channel and item.hi < known
        ]
        opens = [item for item in evidence if item.kind == "open" and item.hi <= start]
        if not opens:
            return False
        generation = opens[-1].generation
        if any(
            (item.kind == "open" and start < item.hi <= stop)
            or (
                item.kind in ("fault", "clock", "loss", "close")
                and item.generation == generation
                and start <= item.hi <= stop
            )
            for item in evidence
        ):
            return False
        if any(
            item.kind in ("fault", "clock", "loss", "close")
            and item.generation == generation
            and item.hi <= start
            for item in evidence
        ):
            return False
        # Ambiguity belongs to the strict snapshot cut, not the beginning of
        # its history. A resolved renewal can cover later historical queries.
        # Completion instead uses the evidenced order before its Work record.
        if (
            before is None
            and not audit
            and any(
                item.channel == channel
                and item.kind != "pong"
                and item.lo < known <= item.hi
                for item in self.health
            )
        ):
            return False
        # Leases are half-open [commit_hi, observation + 5s). Touching leases
        # cover their shared instant once both belong to the known prefix.
        # At the renewal's own cut, strict-before evidence still excludes it.
        for stage in (1, 2, 4):
            intervals = sorted(
                (
                    item.hi,
                    (item.lo if item.observed is None else item.observed) + 5 * NS,
                )
                for item in evidence
                if item.generation == generation
                and item.kind in ("open", "renew")
                and item.stages & stage
            )
            merged = []
            for left, right in intervals:
                if merged and left <= merged[-1][1]:
                    merged[-1] = (merged[-1][0], max(right, merged[-1][1]))
                else:
                    merged.append((left, right))
            if not any(left <= start and stop < right for left, right in merged):
                return False
        restrictions = self.events if audit else prefix
        # A conservative onset is not confined to the detection's generation.
        # Its invalid interval ends at the next evidenced open, even when that
        # open ties detection. The half-open end leaves the reopened path clean.
        for index, item in enumerate(restrictions):
            if not (
                isinstance(item, Health)
                and item.channel == channel
                and item.kind in ("fault", "clock", "loss")
                and (audit or item.hi < known)
            ):
                continue
            reopening = next(
                (
                    later.hi
                    for later in restrictions[index + 1 :]
                    if isinstance(later, Health)
                    and later.channel == channel
                    and later.kind == "open"
                    and (audit or later.hi < known)
                ),
                None,
            )
            onset = 0 if item.onset is None else item.onset
            if onset <= stop and (reopening is None or start < reopening):
                return False
        if any(
            isinstance(item, Review)
            and item.channel == channel
            and item.start <= stop
            and item.stop > start
            and (
                audit
                or item.hi < known
                or (before is None and item.lo < known <= item.hi)
            )
            for item in restrictions
        ):
            return False
        return True

    def quote(self, cut, receive_only=False):
        """Last distinct normalized observation in its still-open generation."""
        seen = set()
        latest = None
        for item in self.deliveries:
            if item.channel != "book":
                continue
            if (item.received if receive_only else item.hi) >= cut:
                continue
            data = json.loads(item.raw)["data"]
            identity = (
                data["coin"],
                data["time"],
                tuple(
                    None
                    if level is None
                    else (Decimal(level["px"]), Decimal(level["sz"]), level["n"])
                    for level in data["bbo"]
                ),
            )
            if identity not in seen:
                seen.add(identity)
                latest = item
        opens = [
            item
            for item in self.health
            if item.channel == "book" and item.kind == "open" and item.hi < cut
        ]
        if latest is None or not opens or latest.generation != opens[-1].generation:
            return None
        return latest

    def touch(self, cut, receive_only=False):
        latest = self.quote(cut, receive_only)
        if latest is None:
            return None
        if not receive_only and any(
            item.channel == "book" and item.lo < cut <= item.hi
            for item in self.deliveries
        ):
            return None
        levels = json.loads(latest.raw)["data"]["bbo"]
        if any(level is None for level in levels) or cut - latest.received >= NS:
            return None
        if not self.healthy("book", latest.received, cut, cut):
            return None
        bid, ask = (int(Decimal(level["px"]) * 10) for level in levels)
        return (bid, ask) if 0 < bid < ask else None

    def bins(self, j, receive_only=False):
        return self._tape(j, receive_only)[0]

    def _tape(self, j, receive_only=False):
        """Retain uncertainty separately from known startup and quiet exclusions."""
        cut = j * STEP
        seen = {}
        first = {}
        watermark = {}
        accepted = []
        bad = {}
        for item in self.deliveries:
            if item.channel != "tape":
                continue
            generation = item.generation
            stamp = item.received if receive_only else item.hi
            if stamp >= cut:
                if not receive_only and item.lo < cut <= item.hi:
                    bad.setdefault((generation, j - 1), set()).add("application")
                continue
            prints = json.loads(item.raw)["data"]
            index = stamp // STEP
            if not receive_only and item.lo // STEP != item.hi // STEP:
                for bucket in range(item.lo // STEP, item.hi // STEP + 1):
                    bad.setdefault((generation, bucket), set()).add("application")
            # Validate the entire array before admitting any of it. Identity
            # persists across seeds and reconnects; normalized content must agree.
            unique = {}
            for value in prints:
                key = value["coin"], value["time"], value["tid"]
                content = value["side"], Decimal(value["px"]), Decimal(value["sz"])
                if (key in unique and unique[key] != content) or (
                    key in seen and seen[key] != content
                ):
                    raise ValueError("conflicting trade key")
                unique[key] = content
            new = unique.keys() - seen.keys()
            seen.update(unique)
            if generation not in first:
                if not prints:
                    continue
                first[generation] = stamp
                watermark[generation] = max(p["time"] for p in prints)
                continue
            for key, (side, _, size) in unique.items():
                # Duplicates never add volume or a receipt dependency. Neither
                # identity nor other good prints resolve side/seed uncertainty.
                cause = (
                    "side"
                    if side not in ("A", "B")
                    else "watermark"
                    if key[1] <= watermark[generation]
                    else None
                )
                if cause is not None:
                    bad.setdefault((generation, index), set()).add(cause)
                    continue
                if key not in new:
                    continue
                accepted.append((generation, index, side, int(size * 100_000), item))
        generations = [
            item.generation
            for item in self.health
            if item.channel == "tape" and item.kind == "open" and item.hi < cut
        ]
        generation = generations[-1] if generations else 0
        result = []
        uncertainty = []
        contributors = []
        for index in range(max(0, j - 5), j):
            seeded = generation in first and index * STEP >= first[generation]
            values = [
                (side, volume, delivery)
                for gen, bucket, side, volume, delivery in accepted
                if seeded and gen == generation and bucket == index
            ]
            buy = sum(volume for side, volume, _ in values if side == "B")
            sell = sum(volume for side, volume, _ in values if side == "A")
            causes = (
                frozenset(bad.get((generation, index), ())) if seeded else frozenset()
            )
            valid = seeded and not causes and buy + sell > 0
            result.append((buy, sell, len(values), valid))
            uncertainty.append(causes)
            contributors.append(tuple(dict.fromkeys(item for _, _, item in values)))
        return tuple(result), tuple(uncertainty), tuple(contributors)

    def tape_healthy(self, j, count, stop, known, audit=False, before=None):
        """Check membership intervals and each raw contributing receipt separately."""
        return self.healthy(
            "tape", (j - count) * STEP, stop, known, audit, before
        ) and all(
            self.healthy("tape", item.received, stop, known, audit, before)
            for deliveries in self._tape(j)[2][-count:]
            for item in deliveries
        )

    def lane_tape_healthy(self, j, lane, stop, known, audit=False, before=None):
        if lane == "M0":
            return True
        return self.tape_healthy(
            j, 1 if lane == "M1" else 5, stop, known, audit, before
        ) and (lane != "K" or self.tape_healthy(j - 6, 5, stop, known, audit, before))

    @staticmethod
    def sign(bins):
        buy, sell, count, _ = bins[-1]
        volume = buy + sell
        previous = sum(left + right for left, right, _, _ in bins[:-1])
        fires = (
            count >= 3
            and Fraction(volume) >= 2 * Fraction(previous, 4)
            and Fraction(max(buy, sell), volume) >= Fraction(7, 10)
        )
        return ((buy > sell) - (sell > buy)) if fires else 0

    def decision(self, j):
        work = self.works[j]
        d = j * STEP
        bins = self.bins(j)
        quote = self.quote(d)
        book = self.touch(d) is not None
        active = len(bins) == 5 and all(item[3] for item in bins)
        tape = self.tape_healthy(j, 5, d, d)
        eligible = book and active and tape
        lag_quote = self.quote(d - STEP) if j else None
        m0 = (
            book
            and lag_quote is not None
            and self.touch(d - STEP) is not None
            and self.healthy("book", lag_quote.received, d, d)
        )
        m1 = m0 and bool(bins) and bins[-1][3] and self.tape_healthy(j, 1, d, d)
        m2 = m0 and eligible
        previous = self.decision(j - 6) if j >= 6 and j - 6 in self.works else None
        lag_x = previous.x if previous is not None else None
        historic_quote = self.quote(d - 6 * STEP) if j >= 6 else None
        connecting = (
            historic_quote is not None
            and self.healthy("book", historic_quote.received, d, d)
            and self.lane_tape_healthy(j, "K", d, d)
        )
        if not connecting:
            lag_x = None
        admitted = {
            "F": eligible,
            "M0": m0,
            "M1": m1,
            "M2": m2,
            "K": m2 and lag_x is not None,
        }
        ready = set()
        for lane, available in admitted.items():
            if not available or lane not in work.lanes or work.hi >= d + DELAY:
                continue
            selected = (
                quote if lane == "F" else historic_quote if lane == "K" else lag_quote
            )
            if self.healthy(
                "book", selected.received, work.hi, work.hi + 1, before=work
            ) and self.lane_tape_healthy(j, lane, work.hi, work.hi + 1, before=work):
                ready.add(lane)
        if "F" not in ready:
            ready.difference_update(("M2", "K"))
        x = self.sign(bins) if "F" in ready else None
        shadow = "not_applicable"
        if eligible and x is None:
            shadow = (
                {-1: "sell", 0: "nontrigger", 1: "buy"}[self.sign(bins)]
                if work.shadow
                else "unresolved"
            )
        # Warmup, reset quarantine, healthy silence and stale/crossed prices are
        # known exclusions. Uncertain applications or broken evidence are not.
        tape_opens = [
            item
            for item in self.health
            if item.channel == "tape" and item.kind == "open" and item.hi < d
        ]
        tape_start = max(d - 5 * STEP, tape_opens[-1].hi) if tape_opens else d
        unknown = (
            quote is None
            or any(level is None for level in json.loads(quote.raw)["data"]["bbo"])
            or not self.healthy("book", quote.received, d, d)
            or not self.healthy("tape", tape_start, d, d)
            or any(self._tape(j)[1])
            or any(
                not self.healthy("tape", item.received, d, d)
                for deliveries in self._tape(j)[2]
                for item in deliveries
            )
            or any(
                item.channel == "book"
                and quote is not None
                and item.generation == quote.generation
                and item.lo < d <= item.hi
                for item in self.deliveries
            )
        )
        return _Expected(
            eligible,
            "eligible" if eligible else "unknown" if unknown else "ineligible",
            frozenset(lane for lane, available in admitted.items() if available),
            frozenset(ready),
            x,
            shadow,
            tuple(item[:3] for item in bins),
            lag_x,
        )

    def outcome(self, j):
        d, a = j * STEP, j * STEP + DELAY
        q = (
            j < 359
            and j in self.works
            and j in self.marks
            and j + 1 in self.marks
            and all(self.touch(cut) is not None for cut in (d, a, a + STEP))
            and self.healthy(
                "book", self.quote(d).received, a + STEP, END + 2 * NS + 1, True
            )
        )
        if not q:
            return False, None, frozenset()
        entry, exit_ = self.touch(a), self.touch(a + STEP)
        y = Fraction(10_000 * (sum(exit_) - sum(entry)), sum(entry))
        scored = set()
        for lane in self.decision(j).ready:
            book_cut = d if lane == "F" else d - STEP
            if lane == "K":
                book_cut = d - 6 * STEP
            book_start = self.quote(book_cut).received
            if self.healthy(
                "book", book_start, a + STEP, END + 2 * NS + 1, True
            ) and self.lane_tape_healthy(j, lane, a + STEP, END + 2 * NS + 1, True):
                scored.add(lane)
        return True, y, frozenset(scored)


def _assert_decision(events, j):
    expected = _Reference(events).decision(j)
    actual = replay(Plan(), events).rows[j].decision
    assert actual is not None
    assert actual.point.seq == sum(event.hi < j * STEP for event in events)
    assert actual.input_status == expected.input_status
    assert actual.inputs == tuple(lane for lane in LANES if lane in expected.inputs)
    assert actual.ready == tuple(lane for lane in LANES if lane in expected.ready)
    assert actual.x == expected.x
    assert actual.lag_x == expected.lag_x
    assert actual.shadow_status == expected.shadow
    if expected.eligible:
        assert (
            tuple((item.buy, item.sell, item.count) for item in actual.bins)
            == expected.bins
        )
    return actual, expected


@pytest.mark.parametrize(
    "previous,buy,count", tuple(product((9, 10, 11), (13, 14, 15), (2, 3)))
)
def test_small_state_thresholds_use_exact_count_volume_and_side_boundaries(
    previous, buy, count
):
    current = [("B", buy), ("A", 20 - buy)]
    if count == 3:
        current = [("B", buy - 1), ("B", 1), ("A", 20 - buy)]
    bins = {index: [("B", previous)] for index in range(1, 5)}
    bins[5] = current
    _assert_decision(_history(bins), 6)


@settings(max_examples=24, derandomize=True, database=None, deadline=None)
@given(
    st.lists(
        st.lists(
            st.tuples(st.sampled_from(("A", "B")), st.integers(1, 30)),
            min_size=1,
            max_size=4,
        ),
        min_size=5,
        max_size=5,
    ),
    st.integers(1, 7),
)
def test_generated_histories_match_oracle_and_direction_volume_symmetries(
    values, scale
):
    bins = {index + 1: prints for index, prints in enumerate(values)}
    actual, _ = _assert_decision(_history(bins), 6)
    scaled = {
        index: [(side, lots * scale) for side, lots in prints]
        for index, prints in bins.items()
    }
    mirrored = {
        index: [("A" if side == "B" else "B", lots) for side, lots in prints]
        for index, prints in bins.items()
    }
    scaled_actual, _ = _assert_decision(_history(scaled), 6)
    mirrored_actual, _ = _assert_decision(_history(mirrored), 6)
    assert scaled_actual.x == actual.x
    assert mirrored_actual.x == -actual.x


@pytest.mark.parametrize("lo,hi", [(-1, -1), (0, 0), (1, 1), (-1, 1)])
def test_application_cut_not_receipt_or_publication_selects_quote(lo, hi):
    d = 6 * STEP
    events = list(_history())
    events.append(_quote(d + lo, 65000, received=d - 10 * MS, hi=d + hi))
    events = _number(events)
    actual, _ = _assert_decision(events, 6)
    expected_touch = _Reference(events).touch(d)
    if expected_touch is None:
        assert actual.point.touch.reason is not None
    else:
        assert (actual.point.touch.bid, actual.point.touch.ask) == expected_touch
    if lo >= 0:
        assert _Reference(events).touch(d, True) != expected_touch


@pytest.mark.parametrize("age", (NS - 1, NS, NS + 1))
def test_quote_original_receipt_age_is_strict_even_when_applied_recently(age):
    d = 6 * STEP
    events = [
        event
        for event in _history()
        if not (
            isinstance(event, Delivery)
            and event.channel == "book"
            and event.hi == d - 100 * MS
        )
    ]
    events.append(_quote(d - MS, received=d - age))
    actual, expected = _assert_decision(_number(events), 6)
    assert expected.eligible == (age < NS)
    assert (actual.point.touch.reason is None) == (age < NS)


@pytest.mark.parametrize(
    "lo,hi,status",
    [(-1, -1, "on_time"), (0, 0, "late"), (1, 1, "late"), (-1, 1, "unknown")],
)
@pytest.mark.parametrize("shadow", (False, True))
def test_actual_completion_bracket_controls_trigger_and_same_prefix_shadow(
    lo, hi, status, shadow
):
    bins = {index: [("B", 10)] for index in range(1, 5)}
    bins[5] = [("A", 10)] * 3
    a = 6 * STEP + DELAY
    events = [
        replace(event, lo=a + lo, hi=a + hi, shadow=shadow)
        if isinstance(event, Work) and event.j == 6
        else event
        for event in _history(bins)
    ]
    # A straddling computation holds the sequencer; its Mark follows completion.
    events = [
        replace(event, lo=a + max(0, hi), hi=a + max(0, hi))
        if isinstance(event, Mark) and event.j == 6
        else event
        for event in events
    ]
    actual, _ = _assert_decision(_number(events), 6)
    assert actual.compute_status == status
    assert actual.trigger_status == ("sell" if status == "on_time" else "unclassified")


@pytest.mark.parametrize(
    "detection,reset,callback",
    [
        (-5, False, True),
        (5, False, True),
        (5, True, True),
        (80, False, True),
        (5, False, False),
    ],
)
def test_fault_detection_race_never_backfills_actual_output(detection, reset, callback):
    d = 6 * STEP
    bins = {index: [("B", 10)] for index in range(1, 5)}
    bins[5] = [("A", 10)] * 3
    events = list(_history(bins))
    at = d + detection * MS
    events.append(Health(at, at, "tape", 1, 0, "fault", onset=d - 5 * MS))
    if reset:
        events.append(Health(d + 10 * MS, d + 10 * MS, "tape", 2, 0, "open"))
    if callback:
        events.append(Callback(d + 100 * MS, d + 100 * MS, "tape", 1, 0))
    actual, expected = _assert_decision(_number(events), 6)
    assert expected.eligible == (detection > 0)
    assert actual.x == (-1 if detection > 50 else None)
    if 0 < detection < 50:
        assert actual.shadow_status == "sell"
    if not callback:
        numbered = _number(events)
        fault = next(
            event
            for event in numbered
            if isinstance(event, Health) and event.kind == "fault"
        )
        run = replay(Plan(), numbered)
        assert "health_callback_lag" in run.issues
        assert f"missing_callback:tape:{fault.generation}:{fault.seq}" in run.issues
        assert run.rows[6].decision == actual
        assert all(row.decision is None for row in run.rows[7:])


@pytest.mark.parametrize("expiry", (0, 50 * MS, 50 * MS + 1))
@pytest.mark.parametrize("stages", (1, 3, 7))
def test_each_stage_lease_must_survive_actual_completion(expiry, stages):
    d = 6 * STEP
    events = [
        event
        for event in _history()
        if not (
            isinstance(event, Health)
            and event.channel == "tape"
            and d - 8 * NS <= event.lo <= d + NS
        )
    ]
    # Bridge to the last observation with all stages, then renew only the mask.
    events.extend(
        [
            Health(d - 8 * NS, d - 8 * NS, "tape", 1, 0, "renew"),
            Health(
                d - 5 * NS + expiry,
                d - 5 * NS + expiry,
                "tape",
                1,
                0,
                "renew",
                stages=stages,
            ),
            Health(d - MS, d - MS, "tape", 1, 0, "pong"),
        ]
    )
    actual, expected = _assert_decision(_number(events), 6)
    assert ("F" in expected.ready) == (stages == 7 and expiry > 50 * MS)
    assert "M0" in actual.ready


@pytest.mark.parametrize("gap", (-1, 0, 1))
def test_touching_half_open_leases_cover_later_history_not_their_own_cut(gap):
    d = 6 * STEP
    events = [
        event
        for event in _history()
        if not (
            isinstance(event, Health)
            and event.channel == "tape"
            and d - 8 * NS <= event.lo <= d + NS
        )
    ]
    events.extend(
        [
            Health(d - 8 * NS, d - 8 * NS, "tape", 1, 0, "renew"),
            Health(d - 5 * NS, d - 5 * NS, "tape", 1, 0, "renew"),
            Health(d + gap, d + gap, "tape", 1, 0, "renew"),
        ]
    )
    events = _number(events)
    at_cut, current = _assert_decision(events, 6)
    later, historical = _assert_decision(events, 7)
    assert current.eligible == (gap < 0)
    assert ("F" in at_cut.ready) == (gap < 0)
    assert historical.eligible == (gap <= 0)
    assert ("F" in later.ready) == (gap <= 0)


@pytest.mark.parametrize("lo,hi", [(-1, -1), (0, 0), (1, 1), (-1, 0), (-1, 1)])
def test_fault_tied_or_straddling_d_separates_input_cut_from_completion(lo, hi):
    d = 6 * STEP
    bins = {index: [("B", 10)] for index in range(1, 5)}
    bins[5] = [("A", 10)] * 3
    events = _number(
        [
            *_history(bins),
            Health(d + lo, d + hi, "tape", 1, 0, "fault", onset=d - 5 * MS),
            Callback(d + 100 * MS, d + 100 * MS, "tape", 1, 0),
        ]
    )
    actual, expected = _assert_decision(events, 6)
    assert expected.eligible == (lo >= 0)
    assert actual.x is None
    assert actual.trigger_status == "unclassified"
    assert actual.shadow_status == ("sell" if lo >= 0 else "not_applicable")


@pytest.mark.parametrize("channel", ("book", "tape"))
@pytest.mark.parametrize("lo,hi", [(-1, -1), (0, 0), (1, 1), (-1, 0), (-1, 1)])
def test_renewal_cut_ambiguity_does_not_poison_resolved_historical_health(
    channel, lo, hi
):
    d = 6 * STEP
    events = _number(
        [
            *_history(last=11),
            Health(d + lo, d + hi, channel, 1, 0, "renew"),
        ]
    )
    ambiguous = lo < 0 <= hi
    current, expected = _assert_decision(events, 6)
    assert expected.eligible == (not ambiguous)
    assert ("F" in current.ready) == (not ambiguous)
    following, following_expected = _assert_decision(events, 7)
    assert following_expected.eligible
    assert "F" in following.ready
    assert ("M0" in following.ready) == (channel == "tape" or not ambiguous)
    # D=60s is now the start of the five-bin history, not the snapshot cut.
    historical, historical_expected = _assert_decision(events, 11)
    assert historical_expected.eligible
    assert "F" in historical.ready


@pytest.mark.parametrize("lo,hi", [(-1, -1), (0, 0), (1, 1), (-1, 0), (-1, 1)])
def test_ambiguous_book_renewal_at_shared_a_invalidates_only_affected_targets(lo, hi):
    a = 7 * STEP + DELAY
    events = _number(
        [
            *(
                replace(event, lo=a + max(0, hi), hi=a + max(0, hi))
                if isinstance(event, Mark) and event.j == 7
                else event
                for event in _history(last=8, complete=True)
            ),
            Health(a + lo, a + hi, "book", 1, 0, "renew"),
        ]
    )
    reference = _Reference(events)
    run = replay(Plan(), witnessed(Plan(), events))
    assert not run.issues
    assert run.rows[5].q
    ambiguous = lo < 0 <= hi
    for j in (6, 7):
        row = run.rows[j]
        q, y, scored = reference.outcome(j)
        assert row.decision.x == 0
        assert row.q == q == (not ambiguous)
        assert row.y == y
        assert frozenset(row.scored) == scored
    # The lease itself remains continuous once its commit is known.
    assert reference.healthy("book", 7 * STEP, 8 * STEP + DELAY, END + 1, True)
    assert run.rows[8].q


@pytest.mark.parametrize("fault_first", (False, True))
def test_fault_tied_with_completion_uses_evidenced_order_not_strict_cut_rules(
    fault_first,
):
    d = 6 * STEP
    bins = {index: [("B", 10)] for index in range(1, 5)}
    bins[5] = [("A", 10)] * 3
    base = _history(bins)
    fault = Health(d + 50 * MS, d + 50 * MS, "tape", 1, 0, "fault", onset=d - 5 * MS)
    events = _number(
        [
            *((fault, *base) if fault_first else (*base, fault)),
            Callback(d + 100 * MS, d + 100 * MS, "tape", 1, 0),
        ]
    )
    actual, expected = _assert_decision(events, 6)
    assert expected.eligible
    assert actual.x == (None if fault_first else -1)
    assert actual.shadow_status == ("sell" if fault_first else "not_applicable")


def test_cross_bin_tied_duplicate_delivery_cannot_create_a_burst():
    events = list(_history())
    original = next(
        event
        for event in events
        if isinstance(event, Delivery)
        and event.channel == "tape"
        and event.hi == 51 * NS
    )
    # Same source identity, original receipt retained, retransmitted in next bin.
    events.append(
        replace(original, lo=60 * NS + MS, hi=60 * NS + MS, published=60 * NS)
    )
    duplicated = _number(events)
    actual, expected = _assert_decision(duplicated, 7)
    baseline, _ = _assert_decision(_history(), 7)
    assert actual.x == baseline.x == 0
    assert expected.bins[-1] == (10, 0, 1)
    assert (
        tuple((item.buy, item.sell, item.count) for item in actual.bins)
        == expected.bins
    )


@pytest.mark.parametrize("after", (-1, 0, 1))
def test_whole_tied_trade_batch_is_not_split_or_backdated_across_cut(after):
    d = 6 * STEP
    events = list(_history())
    events.append(_trades(d + after, [("A", 100)] * 3, tid=9000, received=d - 5 * MS))
    events = _number(events)
    actual, _ = _assert_decision(events, 6)
    oracle = _Reference(events)
    assert actual.x == (-1 if after < 0 else 0)
    if after >= 0:
        assert oracle.sign(oracle.bins(6, True)) == -1
        assert oracle.sign(oracle.bins(6)) == 0


def test_uncertain_trade_batch_at_d_is_unknown_not_a_receipt_time_trigger():
    d = 6 * STEP
    events = _number(
        [
            *_history(),
            _trades(
                d - MS, [("A", 100)] * 3, tid=9000, received=d - 10 * MS, hi=d + MS
            ),
        ]
    )
    actual, expected = _assert_decision(events, 6)
    assert not expected.eligible
    assert actual.x is None
    assert actual.shadow_status == "not_applicable"
    reference = _Reference(events)
    assert reference.sign(reference.bins(6, True)) == -1
    assert not reference.bins(6)[-1][3]


@pytest.mark.parametrize("mixed", (False, True))
@pytest.mark.parametrize("at", (51 * NS, 6 * STEP - 1, 6 * STEP, 6 * STEP + 1))
def test_unknown_side_is_not_quiet_even_with_good_prints_in_the_bin(mixed, at):
    bins = {index: [("B", 10)] for index in range(1, 5 + mixed)}
    events = _number([*_history(bins), _trades(at, [("?", 10)], tid=9000)])
    actual, expected = _assert_decision(events, 6)
    status = "unknown" if at < 6 * STEP else "eligible" if mixed else "ineligible"
    assert expected.input_status == status
    assert actual.input_status == status
    assert actual.bins[-1].reason == (
        "unknown_side" if at < 6 * STEP else None if mixed else "quiet_tape"
    )
    assert expected.bins[-1] == ((10, 0, 1) if mixed else (0, 0, 0))
    assert (
        actual.bins[-1].buy,
        actual.bins[-1].sell,
        actual.bins[-1].count,
    ) == expected.bins[-1]


@pytest.mark.parametrize("mixed", (False, True))
@pytest.mark.parametrize("source_ms,tid", ((1, 9000), (2, 9000), (2, 1), (3, 9000)))
def test_seed_watermark_ambiguity_survives_good_prints_and_known_seed_duplicates(
    mixed, source_ms, tid
):
    bins = {index: [("B", 10)] for index in range(1, 5)}
    delivery = _trades(51 * NS, [("B", 1)], tid=tid)
    payload = json.loads(delivery.raw)
    payload["data"][0]["time"] = source_ms
    if mixed:
        payload["data"].extend(
            json.loads(_trades(51 * NS, [("A", 10)], tid=9001).raw)["data"]
        )
    events = _number([*_history(bins), replace(delivery, raw=_wire(payload))])
    actual, expected = _assert_decision(events, 6)
    ambiguous = source_ms <= 2  # The first nonempty array fixes the 2 ms watermark.
    assert actual.input_status == ("unknown" if ambiguous else "eligible")
    assert actual.bins[-1].reason == (
        ("mixed_tape" if mixed else "ambiguous_tape") if ambiguous else None
    )
    totals = (0 if ambiguous else 1, 10 if mixed else 0, int(not ambiguous) + mixed)
    assert expected.bins[-1] == totals
    assert (actual.bins[-1].buy, actual.bins[-1].sell, actual.bins[-1].count) == totals


@pytest.mark.parametrize("mixed", (False, True))
def test_known_post_watermark_duplicate_alone_is_quiet_not_unknown(mixed):
    bins = {index: [("B", 10)] for index in range(1, 5 + mixed)}
    base = _history(bins)
    original = next(
        event
        for event in base
        if isinstance(event, Delivery)
        and event.channel == "tape"
        and event.hi == 41 * NS
    )
    duplicate = replace(
        original, lo=52 * NS, hi=52 * NS, received=52 * NS, published=52 * NS
    )
    actual, expected = _assert_decision(_number([*base, duplicate]), 6)
    assert actual.input_status == ("eligible" if mixed else "ineligible")
    assert actual.bins[-1].reason == (None if mixed else "quiet_tape")
    assert expected.bins[-1] == ((10, 0, 1) if mixed else (0, 0, 0))


def test_reconnect_requires_five_new_full_bins_and_breaks_historical_x():
    events = _number(
        [
            *_history(last=13),
            Health(
                65 * NS - 2 * MS,
                65 * NS - 2 * MS,
                "tape",
                1,
                0,
                "fault",
                onset=65 * NS - 2 * MS,
            ),
            Callback(65 * NS - MS, 65 * NS - MS, "tape", 1, 0),
            Health(65 * NS, 65 * NS, "tape", 2, 0, "open"),
            _trades(65 * NS + MS, [("A", 100)], tid=9000),
        ]
    )
    for j in (7, 10, 11, 12):
        actual, expected = _assert_decision(events, j)
        assert expected.eligible == (j == 12)
        if j == 12:
            assert "F" in actual.ready
            assert "M2" in actual.ready
            assert "K" not in actual.ready
            assert actual.lag_x is None


@pytest.mark.parametrize("offset", (-1, 0, 1))
def test_quarantine_at_bin_start_allows_a_full_bin_but_one_nanosecond_later_does_not(
    offset,
):
    events = [
        event
        for event in _history(last=8)
        if not (
            isinstance(event, Delivery)
            and event.channel == "tape"
            and event.hi == 2 * MS
        )
    ]
    events.append(_trades(STEP + offset, [("B", 1)]))
    events = _number(events)
    earlier, expected = _assert_decision(events, 6)
    later, _ = _assert_decision(events, 7)
    assert expected.eligible == (offset <= 0)
    assert ("F" in earlier.ready) == (offset <= 0)
    assert "F" in later.ready
    assert _Reference(events).bins(6)[0][3] == (offset <= 0)


def test_quarantine_then_distinct_array_at_same_boundary_keeps_the_full_bin():
    events = [
        event
        for event in _history()
        if not (
            isinstance(event, Delivery)
            and event.channel == "tape"
            and event.hi in (2 * MS, STEP + NS)
        )
    ]
    events.extend(
        [
            _trades(STEP, [("B", 1)], received=STEP - MS),
            _trades(STEP, [("B", 10)], tid=100),
        ]
    )
    actual, expected = _assert_decision(_number(events), 6)
    assert expected.eligible
    assert expected.bins[0] == (10, 0, 1)
    assert "F" in actual.ready


def test_equal_commit_quotes_use_evidenced_order_not_price_or_source_time():
    d = 6 * STEP
    base = list(_history())
    first = _quote(d - MS, 65000)
    second = _quote(d - MS, 63000)
    forward, _ = _assert_decision(_number([*base, first, second]), 6)
    reverse, _ = _assert_decision(_number([*base, second, first]), 6)
    assert forward.point.touch.bid == 630000
    assert reverse.point.touch.bid == 650000


def test_future_quotes_and_correction_preserve_serialized_past_decision():
    events = _history(last=7)
    engine = Engine(Plan())
    first_record = None
    for event in events:
        record = engine.push(event)
        if isinstance(event, Work) and event.j == 6:
            first_record = record
    before = engine.finish().rows[6].decision
    assert before is not None and first_record is not None
    ordinal = 1 + sum(
        isinstance(event, Delivery) and event.channel == "book" for event in events
    )
    engine.push(replace(_quote(79 * NS, 65000), ordinal=ordinal))
    engine.push(
        Review(
            79 * NS + MS, 79 * NS + MS, "tape", 50 * NS, 60 * NS, "synthetic-correction"
        )
    )
    after = engine.finish().rows[6].decision
    assert after == before
    replay_engine = Engine(Plan())
    replay_record = None
    for event in events:
        record = replay_engine.push(event)
        if isinstance(event, Work) and event.j == 6:
            replay_record = record
    assert replay_record == first_record


def test_complete_support_uses_common_delayed_y_and_historical_recency():
    bins = {index: [("B", 10)] for index in range(1, 14)}
    bins[5] = [("A", 10)] * 3
    bins[11] = [("B", 10)] * 3
    events = _history(bins, last=13, complete=True)
    reference = _Reference(events)
    run = replay(Plan(), witnessed(Plan(), events))
    assert not run.issues
    assert len(run.rows) == 360
    for j in range(1, 14):
        row = run.rows[j]
        expected = reference.decision(j)
        q, y, scored = reference.outcome(j)
        assert row.decision.inputs == tuple(
            lane for lane in LANES if lane in expected.inputs
        )
        assert frozenset(row.decision.ready) == expected.ready
        assert row.decision.x == expected.x
        assert row.decision.lag_x == expected.lag_x
        assert row.q == q
        assert row.y == y
        assert frozenset(row.scored) == scored
        assert row.joint == ("F" in scored)
    assert "K" not in run.rows[11].decision.ready
    assert run.rows[12].decision.lag_x == -1
    assert "K" in run.rows[12].scored
    assert run.rows[12].entry == run.rows[11].exit
    assert run.rows[359].y is None
    assert run.rows[359].outcome_status == "right_censored"
    summary = summarize(run)
    intersections = {
        "M0": ("M0",),
        "M1": ("M1",),
        "M2": ("M2",),
        "M01": ("M0", "M1"),
        "H": ("M1", "M2"),
        "K": ("M1", "M2", "K"),
    }
    for name, required in intersections.items():
        for phase in ("ready", "scored"):
            count = sum(
                set(required)
                <= (
                    reference.decision(j).ready
                    if phase == "ready"
                    else reference.outcome(j)[2]
                )
                for j in range(14)
            )
            assert summary["support"][name][phase]["rows"] == count


def test_quote_only_model_needs_neither_tape_nor_five_active_bins():
    events = _history(last=7, complete=True, no_tape=True)
    run = replay(Plan(), witnessed(Plan(), events))
    reference = _Reference(events)
    for j in (2, 6, 7):
        row = run.rows[j]
        assert reference.decision(j).ready == frozenset({"M0"})
        assert row.decision.ready == ("M0",)
        assert row.q
        assert not row.joint
        assert row.scored == ("M0",)
        assert row.y == reference.outcome(j)[1]


def test_stale_lag_excludes_comparators_without_erasing_f10_or_delayed_target():
    bins = {index: [("B", 10)] for index in range(1, 14)}
    bins[12] = [("A", 10)] * 3
    events = [
        event
        for event in _history(bins, last=13, complete=True)
        if not (
            isinstance(event, Delivery)
            and event.channel == "book"
            and event.hi == 12 * STEP - 100 * MS
        )
    ]
    events = _number(events)
    row = replay(Plan(), witnessed(Plan(), events)).rows[13]
    q, y, scored = _Reference(events).outcome(13)
    assert row.decision.x == -1
    assert row.decision.ready == ("F",)
    assert row.q == q
    assert row.joint
    assert row.y == y
    assert frozenset(row.scored) == scored == frozenset({"F"})


@pytest.mark.parametrize("channel,start,stop", [("tape", 15, 16), ("book", 65, 66)])
def test_retrospective_review_checks_entire_recency_history_not_only_current_window(
    channel, start, stop
):
    events = _history(last=13, complete=True)
    baseline = replay(Plan(), witnessed(Plan(), events))
    reviewed = (
        *events,
        Review(END + MS, END + MS, channel, start * NS, stop * NS, "synthetic-review"),
    )
    changed = replay(Plan(), witnessed(Plan(), reviewed))
    expected = _Reference(reviewed)
    assert changed.rows[12].decision == baseline.rows[12].decision
    assert changed.rows[12].joint
    assert "K" in baseline.rows[12].scored
    assert "K" not in changed.rows[12].scored
    assert frozenset(changed.rows[12].scored) == expected.outcome(12)[2]


@pytest.mark.parametrize("channel,history", [("book", 60), ("tape", 110)])
@pytest.mark.parametrize("overlaps", (False, True))
def test_recency_audit_starts_at_exact_book_and_tape_history_boundaries(
    channel, history, overlaps
):
    events = _history(last=13, complete=True)
    baseline = replay(Plan(), witnessed(Plan(), events))
    cut = 12 * STEP - history * NS
    start = _Reference(events).quote(cut).received if channel == "book" else cut
    left = start if overlaps else start - NS
    reviewed = (
        *events,
        Review(
            END + MS, END + MS, channel, left, left + NS, "synthetic-boundary-review"
        ),
    )
    changed = replay(Plan(), witnessed(Plan(), reviewed))
    reference = _Reference(reviewed)
    assert changed.rows[12].decision == baseline.rows[12].decision
    assert changed.rows[12].joint
    assert "K" in baseline.rows[12].scored
    assert ("K" in changed.rows[12].scored) == (not overlaps)
    assert frozenset(changed.rows[12].scored) == reference.outcome(12)[2]


@pytest.mark.parametrize(
    "lanes", [("M0", "M1", "M2", "K"), ("M2", "K"), ("F", "M2", "K")]
)
def test_current_x_comparators_require_actual_f_completion(lanes):
    events = _number(
        [
            replace(event, lanes=lanes)
            if isinstance(event, Work) and event.j == 12
            else event
            for event in _history(last=13)
        ]
    )
    actual, expected = _assert_decision(events, 12)
    assert expected.eligible
    assert actual.lag_x == 0
    assert ("M2" in actual.ready) == ("F" in lanes)
    assert ("K" in actual.ready) == ("F" in lanes)
    assert ("M0" in actual.ready) == ("M0" in lanes)
    assert ("M1" in actual.ready) == ("M1" in lanes)


@pytest.mark.parametrize("missing", (False, True))
def test_one_unavailable_shared_a_invalidates_two_targets_but_neither_trigger(missing):
    bins = {index: [("B", 10)] for index in range(1, 8)}
    bins[5] = [("B", 10)] * 3
    bins[6] = [("A", 20)] * 3
    d = 7 * STEP
    # D is fresh, and the later applied quote may retain an older receipt than
    # its application, but never an older receipt than this preceding quote.
    events = list(
        _number(
            [
                _quote(event.lo, 64007, received=d - 900 * MS)
                if (
                    isinstance(event, Delivery)
                    and event.channel == "book"
                    and event.hi == d - 100 * MS
                )
                else event
                for event in _history(bins, last=8, complete=True)
            ]
        )
    )
    baseline = replay(Plan(), witnessed(Plan(), events))
    for index, event in enumerate(events):
        if (
            isinstance(event, Delivery)
            and event.channel == "book"
            and event.hi == d + 100 * MS
        ):
            events[index] = _quote(
                event.lo,
                missing=missing,
                received=event.received if missing else d + DELAY - NS,
            )
    events = _number(events)
    changed = replay(Plan(), witnessed(Plan(), events))
    reference = _Reference(events)
    assert baseline.rows[6].decision.x == 1
    assert baseline.rows[7].decision.x == -1
    assert changed.rows[5].q
    for j in (6, 7):
        assert changed.rows[j].decision == baseline.rows[j].decision
        assert not changed.rows[j].q
        assert not changed.rows[j].joint
        assert changed.rows[j].y is None
        assert not changed.rows[j].scored
        assert not reference.outcome(j)[0]


def test_h_survives_when_only_the_historical_actual_x_for_k_is_missing():
    events = _history(last=13, complete=True)
    changed_events = tuple(
        replace(event, lanes=()) if isinstance(event, Work) and event.j == 6 else event
        for event in events
    )
    baseline = replay(Plan(), witnessed(Plan(), events))
    changed = replay(Plan(), witnessed(Plan(), changed_events))
    reference = _Reference(changed_events)
    assert baseline.rows[12].decision.lag_x == 0
    assert "K" in baseline.rows[12].scored
    assert changed.rows[6].decision.x is None
    assert changed.rows[6].decision.shadow_status == "nontrigger"
    assert changed.rows[12].decision.lag_x is None
    assert {"M1", "M2"} <= set(changed.rows[12].scored)
    assert "K" not in changed.rows[12].scored
    assert changed.rows[12].y == baseline.rows[12].y
    assert frozenset(changed.rows[12].scored) == reference.outcome(12)[2]


@pytest.mark.parametrize("quote_first", (False, True))
def test_generation_open_and_quote_ties_use_evidenced_order(quote_first):
    d = 6 * STEP
    at = d - 100 * MS
    base = [
        event
        for event in _history(complete=True)
        if not (
            isinstance(event, Delivery) and event.channel == "book" and event.hi == at
        )
    ]
    opening = Health(at, at, "book", 2, 0, "open")
    quote = _quote(at, 65000)
    events = _number(
        [
            *base,
            Health(
                d - 200 * MS,
                d - 200 * MS,
                "book",
                1,
                0,
                "fault",
                onset=d - 200 * MS,
            ),
            Callback(d - 150 * MS, d - 150 * MS, "book", 1, 0),
            *((quote, opening) if quote_first else (opening, quote)),
        ]
    )
    actual, expected = _assert_decision(events, 6)
    assert expected.eligible == (not quote_first)
    assert actual.x == (None if quote_first else 0)
    run = replay(Plan(), witnessed(Plan(), events))
    assert not run.issues
    assert run.rows[6].q == _Reference(events).outcome(6)[0] == (not quote_first)


@pytest.mark.parametrize("quote_offset", (-1, 0, 1))
@pytest.mark.parametrize("quote_first", (False, True))
def test_fault_open_quote_ties_isolate_the_evidenced_generation(
    quote_offset, quote_first
):
    d = 6 * STEP
    at = d - 100 * MS
    base = [
        event
        for event in _history(complete=True)
        if not (
            isinstance(event, Delivery) and event.channel == "book" and event.hi == at
        )
    ]
    fault = Health(at, at, "book", 1, 0, "fault", onset=at - 10 * MS)
    opening = Health(at, at, "book", 2, 0, "open")
    quote = _quote(at + quote_offset, 65000)
    events = _number(
        [
            *base,
            fault,
            *((quote, opening) if quote_first else (opening, quote)),
            Callback(at + 50 * MS, at + 50 * MS, "book", 1, 0),
        ]
    )
    reference = _Reference(events)
    actual, expected = _assert_decision(events, 6)
    admitted = quote_offset > 0 or (quote_offset == 0 and not quote_first)
    assert expected.eligible == admitted
    assert actual.x == (0 if admitted else None)
    # Even the recovered path cannot carry the comparator's older receipt
    # across the reset. One nanosecond before reopening is still the old path.
    assert "M0" not in actual.ready
    for start_offset in (-1, 0, 1):
        assert reference.healthy("book", at + start_offset, d, d) == (start_offset >= 0)
    run = replay(Plan(), witnessed(Plan(), events))
    assert not run.issues
    q, y, scored = reference.outcome(6)
    assert run.rows[6].q == q == admitted
    assert run.rows[6].y == y
    assert (
        frozenset(run.rows[6].scored)
        == scored
        == (frozenset({"F"}) if admitted else frozenset())
    )


@pytest.mark.parametrize("normalized", (False, True))
def test_bbo_retransmission_never_renews_original_receipt(normalized):
    d = 6 * STEP
    original = _quote(d - 1100 * MS, 65000)
    payload = json.loads(original.raw)
    if normalized:
        for level in payload["data"]["bbo"]:
            level["px"] += ".0"
            level["sz"] = "1.000"
    duplicate = replace(
        original,
        lo=d - 100 * MS,
        hi=d - 100 * MS,
        received=d - 100 * MS,
        published=d - 100 * MS,
        raw=json.dumps(payload, indent=2).encode() if normalized else original.raw,
    )
    base = [
        event
        for event in _history()
        if not (
            isinstance(event, Delivery)
            and event.channel == "book"
            and event.hi == d - 100 * MS
        )
    ]
    events = _number([*base, original, duplicate])
    actual, expected = _assert_decision(events, 6)
    assert expected.input_status == "ineligible"
    assert actual.point.touch.received == original.received
    assert actual.point.touch.reason == "stale_book"
    # A new source observation at the same prices is not a retransmission.
    payload["data"]["time"] = duplicate.received // MS
    distinct = _number([*base, original, replace(duplicate, raw=_wire(payload))])
    fresh, _ = _assert_decision(distinct, 6)
    assert fresh.input_status == "eligible"
    assert fresh.point.touch.received == duplicate.received


@pytest.mark.parametrize("reconnect", (False, True))
def test_empty_arrays_wait_for_first_nonempty_seed_in_each_generation(reconnect):
    extra = []
    seed_at = 2 * MS
    j = 6
    if reconnect:
        seed_at = 65 * NS + MS
        j = 12
        extra = [
            Health(
                65 * NS - 2 * MS,
                65 * NS - 2 * MS,
                "tape",
                1,
                0,
                "fault",
                onset=65 * NS - 2 * MS,
            ),
            Callback(65 * NS - MS, 65 * NS - MS, "tape", 1, 0),
            Health(65 * NS, 65 * NS, "tape", 2, 0, "open"),
            _trades(seed_at, [("A", 100)], tid=9000),
        ]
    base = [*_history(last=13), *extra]
    baseline, _ = _assert_decision(_number(base), j)
    events = _number([*base, _trades(seed_at - 1, [])])
    actual, expected = _assert_decision(events, j)
    assert expected.eligible
    assert actual.x == baseline.x == 0
    assert actual.ready == baseline.ready
    assert actual.bins == baseline.bins
    if reconnect:
        recovering, _ = _assert_decision(events, 11)
        assert recovering.input_status == "ineligible"


@pytest.mark.parametrize("missing", (False, True))
def test_straddling_book_update_is_unknown_even_with_previous_two_sided_prices(missing):
    d = 6 * STEP
    events = _number([*_history(), _quote(d - 1, 65000, hi=d + 1, missing=missing)])
    actual, expected = _assert_decision(events, 6)
    assert expected.input_status == "unknown"
    assert actual.point.touch.bid is not None
    assert actual.point.touch.ask is not None
    assert actual.x is None


@pytest.mark.parametrize(
    "lo,hi,review_first",
    [
        (-1, -1, True),
        (-1, 1, True),
        (0, 0, True),
        (1, 1, True),
        (50 * MS, 50 * MS, True),
        (50 * MS, 50 * MS, False),
        (50 * MS + 1, 50 * MS + 1, False),
    ],
)
def test_review_cut_and_completion_order_separate_inputs_output_and_audit(
    lo, hi, review_first
):
    d = 6 * STEP
    bins = {index: [("B", 10)] for index in range(1, 5)}
    bins[5] = [("A", 10)] * 3
    base = _history(bins, complete=True)
    review = Review(d + lo, d + hi, "tape", 51 * NS, 52 * NS, "synthetic-review")
    events = _number([review, *base] if review_first else [*base, review])
    actual, expected = _assert_decision(events, 6)
    pre_cut = lo < 0
    before_work = hi < 50 * MS or (hi == 50 * MS and review_first)
    assert expected.input_status == ("unknown" if pre_cut else "eligible")
    assert actual.x == (None if before_work else -1)
    assert actual.ready == (("M0",) if before_work else ("F", "M0", "M1", "M2"))
    assert actual.shadow_status == (
        "sell" if before_work and not pre_cut else "not_applicable"
    )
    later, _ = _assert_decision(events, 7)
    assert later.input_status == "unknown"
    run = replay(Plan(), witnessed(Plan(), events))
    assert not run.issues
    row = run.rows[6]
    q, y, scored = _Reference(events).outcome(6)
    assert row.q == q is True
    assert row.y == y
    assert frozenset(row.scored) == scored == frozenset({"M0"})
    assert row.f_input_audit == ("not_applicable" if before_work else "impaired")


@pytest.mark.parametrize("channel,start", (("book", 65 * NS), ("tape", 15 * NS)))
@pytest.mark.parametrize("before_d", (False, True))
def test_review_of_recency_history_suppresses_k_not_current_f_or_h(
    channel, start, before_d
):
    d = 12 * STEP
    at = d - MS if before_d else d + MS
    events = _number(
        [
            *_history(last=13),
            Review(at, at, channel, start, start + NS, "synthetic-recency-review"),
        ]
    )
    actual, expected = _assert_decision(events, 12)
    assert expected.eligible
    assert actual.ready == ("F", "M0", "M1", "M2")
    assert actual.x == 0
    assert actual.lag_x == (None if before_d else 0)


@pytest.mark.parametrize("work_first", (False, True))
def test_q_cannot_switch_generations_when_work_fault_and_reopen_tie_at_d(work_first):
    d = 6 * STEP
    base = [
        event
        for event in _history(complete=True)
        if not (isinstance(event, Work) and event.j == 6)
    ]
    work = Work(d, d, 6, d, LANES)
    reset = [
        Health(d, d, "book", 1, 0, "fault", onset=d),
        Callback(d, d, "book", 1, 0),
        Health(d, d, "book", 2, 0, "open"),
        _quote(d, 65000),
    ]
    events = _number([*base, *((work, *reset) if work_first else (*reset, work))])
    actual, expected = _assert_decision(events, 6)
    assert expected.eligible
    assert actual.x == (0 if work_first else None)
    run = replay(Plan(), witnessed(Plan(), events))
    assert not run.issues
    assert run.rows[6].q == _Reference(events).outcome(6)[0] is False
    assert not run.rows[6].scored


@pytest.mark.parametrize("restriction", ("review", "lease"))
def test_fresh_quote_requires_unbroken_path_from_receipt_before_d(restriction):
    d = 6 * STEP
    events = [
        _quote(event.lo, 64006, received=d - 900 * MS)
        if (
            isinstance(event, Delivery)
            and event.channel == "book"
            and event.hi == d - 100 * MS
        )
        else event
        for event in _history(complete=True)
    ]
    if restriction == "review":
        events.append(
            Review(
                d - 50 * MS,
                d - 50 * MS,
                "book",
                d - 800 * MS,
                d - 700 * MS,
                "synthetic-receipt-gap",
            )
        )
    else:
        events = [
            event
            for event in events
            if not (
                isinstance(event, Health)
                and event.channel == "book"
                and d - 8 * NS <= event.hi < d
            )
        ]
        events.extend(
            Health(at, at, "book", 1, 0, "renew")
            for at in (d - 8 * NS, d - 5800 * MS, d - 700 * MS)
        )
    events = _number(events)
    actual, expected = _assert_decision(events, 6)
    assert expected.input_status == "unknown"
    assert actual.point.touch.received == d - 900 * MS
    assert actual.x is None
    run = replay(Plan(), witnessed(Plan(), events))
    assert not run.issues
    assert run.rows[6].q == _Reference(events).outcome(6)[0] is False


@pytest.mark.parametrize("overlaps", (False, True))
def test_q_audits_original_pre_d_receipt_including_half_open_boundary(overlaps):
    events = _history(complete=True)
    receipt = _Reference(events).quote(6 * STEP).received
    left = receipt if overlaps else receipt - 1
    reviewed = (
        *events,
        Review(END + MS, END + MS, "book", left, left + 1, "synthetic-receipt-review"),
    )
    run = replay(Plan(), witnessed(Plan(), reviewed))
    assert not run.issues
    row = run.rows[6]
    q, y, scored = _Reference(reviewed).outcome(6)
    assert row.decision.x == 0
    assert row.q == q == (not overlaps)
    assert row.y == y
    assert frozenset(row.scored) == scored
    assert row.f_input_audit == ("impaired" if overlaps else "supported")


def test_quiet_bin_with_pre_d_review_is_unknown_not_witnessed_silence():
    bins = {index: [("B", 10)] for index in range(1, 5)}
    base = _history(bins)
    quiet, _ = _assert_decision(base, 6)
    assert quiet.input_status == "ineligible"
    events = _number(
        [*base, Review(59 * NS, 59 * NS, "tape", 51 * NS, 52 * NS, "synthetic-quiet")]
    )
    unknown, _ = _assert_decision(events, 6)
    assert unknown.input_status == "unknown"
    assert unknown.bins[-1].reason != "quiet_tape"


@pytest.mark.parametrize(
    "bucket,impaired",
    [
        (11, frozenset({"F", "M1", "M2", "K"})),
        (7, frozenset({"F", "M2", "K"})),
        (1, frozenset({"K"})),
    ],
)
@pytest.mark.parametrize(
    "offset,review_first",
    [(-1, True), (50 * MS, True), (50 * MS, False), (50 * MS + 1, False)],
)
def test_contributing_receipts_follow_current_five_and_historical_paths(
    bucket, impaired, offset, review_first
):
    d = 12 * STEP
    receipt = bucket * STEP - 50 * MS
    delivery = _trades(bucket * STEP + MS, [("A", 1)], tid=9000, received=receipt)
    review = Review(
        d + offset, d + offset, "tape", receipt, receipt + 1, "synthetic-contributor"
    )
    base = [*_history(last=13, complete=True), delivery]
    events = _number([review, *base] if review_first else [*base, review])
    _, expected = _assert_decision(events, 12)
    all_lanes = frozenset(LANES)
    before_work = offset < 50 * MS or (offset == 50 * MS and review_first)
    assert expected.inputs == (all_lanes - impaired if offset < 0 else all_lanes)
    assert expected.ready == (all_lanes - impaired if before_work else all_lanes)
    # The extra print belongs to the application bin, not the receipt bin.
    reference = _Reference(events)
    member = reference.bins(bucket + 1)[-1]
    assert member[:3] == (10, 1, 2)
    row = replay(Plan(), witnessed(Plan(), events)).rows[12]
    q, y, scored = reference.outcome(12)
    assert row.q == q is True
    assert row.y == y
    assert frozenset(row.scored) == scored == all_lanes - impaired


@pytest.mark.parametrize("bucket", (7, 11))
@pytest.mark.parametrize("mixed", (False, True))
@pytest.mark.parametrize("early", (False, True))
def test_only_new_admitted_prints_add_a_delivery_receipt_dependency(
    bucket, mixed, early
):
    d = 12 * STEP
    base = _history(last=13, complete=True)
    original = next(
        event
        for event in base
        if isinstance(event, Delivery)
        and event.channel == "tape"
        and event.hi == (bucket - 1) * STEP + NS
    )
    receipt = bucket * STEP - 50 * MS
    payload = json.loads(original.raw)
    if mixed:
        payload["data"].extend(
            json.loads(_trades(receipt, [("A", 1)], tid=9000).raw)["data"]
        )
    duplicate = replace(
        original,
        lo=bucket * STEP + MS,
        hi=bucket * STEP + MS,
        received=receipt,
        published=receipt,
        raw=_wire(payload),
    )
    at = d - 1 if early else d + 100 * MS
    events = _number(
        [
            *base,
            duplicate,
            Review(at, at, "tape", receipt, receipt + 1, "synthetic-duplicate"),
        ]
    )
    _, expected = _assert_decision(events, 12)
    impaired = (
        frozenset({"F", "M2", "K"}) if bucket == 11 or mixed else frozenset({"K"})
    )
    if bucket == 11 and mixed:
        impaired |= {"M1"}
    all_lanes = frozenset(LANES)
    assert (
        expected.inputs
        == expected.ready
        == (all_lanes - impaired if early else all_lanes)
    )
    assert expected.bins[bucket - 7] == (10, int(mixed), 1 + mixed)
    row = replay(Plan(), witnessed(Plan(), events)).rows[12]
    q, y, scored = _Reference(events).outcome(12)
    assert row.q == q is True
    assert row.y == y
    assert frozenset(row.scored) == scored == all_lanes - impaired


@pytest.mark.parametrize("overlaps", (False, True))
def test_contributing_receipt_review_uses_exact_half_open_boundary(overlaps):
    receipt = 7 * STEP - 50 * MS
    start = receipt if overlaps else receipt - 1
    events = _number(
        [
            *_history(last=13, complete=True),
            _trades(7 * STEP + MS, [("A", 1)], tid=9000, received=receipt),
            Review(
                12 * STEP - 1,
                12 * STEP - 1,
                "tape",
                start,
                start + 1,
                "synthetic-receipt-boundary",
            ),
        ]
    )
    _, expected = _assert_decision(events, 12)
    # K spans this interval even when the receipt itself is outside the review.
    lanes = frozenset({"M0", "M1"} if overlaps else {"F", "M0", "M1", "M2"})
    assert expected.inputs == expected.ready == lanes
    row = replay(Plan(), witnessed(Plan(), events)).rows[12]
    q, y, scored = _Reference(events).outcome(12)
    assert row.q == q is True
    assert row.y == y
    assert frozenset(row.scored) == scored == lanes


@pytest.mark.parametrize("after_gap", (False, True))
def test_contributing_receipt_must_not_cross_a_pre_application_lease_gap(after_gap):
    left = 7 * STEP
    receipt = left - (10 if after_gap else 50) * MS
    events = [
        event
        for event in _history(last=13, complete=True)
        if not (
            isinstance(event, Health)
            and event.channel == "tape"
            and 64 * NS <= event.hi < left
        )
    ]
    events.extend(
        [
            Health(left - 5100 * MS, left - 5100 * MS, "tape", 1, 0, "renew"),
            Health(left - 10 * MS, left - 10 * MS, "tape", 1, 0, "renew"),
            _trades(left + MS, [("A", 1)], tid=9000, received=receipt),
        ]
    )
    events = _number(events)
    actual, expected = _assert_decision(events, 12)
    lanes = frozenset({"F", "M0", "M1", "M2"} if after_gap else {"M0", "M1"})
    assert expected.inputs == expected.ready == lanes
    assert actual.input_status == ("eligible" if after_gap else "unknown")
    assert actual.lag_x is None  # K must still bridge the lease gap.
    row = replay(Plan(), witnessed(Plan(), events)).rows[12]
    q, y, scored = _Reference(events).outcome(12)
    assert row.q == q is True
    assert row.y == y
    assert frozenset(row.scored) == scored == lanes


def test_reset_discards_old_application_ambiguity_not_into_unknown_warmup():
    events = _number(
        [
            *_history(last=8),
            _trades(6 * STEP - 1, [("A", 1)], tid=9000, hi=6 * STEP + 1),
            Health(65 * NS, 65 * NS, "tape", 1, 0, "fault", onset=65 * NS),
            Callback(65 * NS, 65 * NS, "tape", 1, 0),
            Health(65 * NS, 65 * NS, "tape", 2, 0, "open"),
            _trades(65 * NS + MS, [("B", 1)], tid=9001),
        ]
    )
    ambiguous, _ = _assert_decision(events, 6)
    assert ambiguous.input_status == "unknown"
    recovered, expected = _assert_decision(events, 7)
    assert expected.input_status == "ineligible"
    assert recovered.inputs == recovered.ready == ("M0",)


@pytest.mark.parametrize("reopen_offset", (0, 1))
def test_later_generation_fault_onset_reaches_back_until_next_open(reopen_offset):
    reopened = 75 * NS + reopen_offset
    events = _number(
        [
            *_history(last=9, complete=True),
            Health(65 * NS, 65 * NS, "book", 1, 0, "fault", onset=65 * NS),
            Callback(65 * NS, 65 * NS, "book", 1, 0),
            Health(65 * NS, 65 * NS, "book", 2, 0, "open"),
            Health(75 * NS, 75 * NS, "book", 2, 0, "fault", onset=59 * NS),
            Callback(75 * NS, 75 * NS, "book", 2, 0),
            Health(reopened, reopened, "book", 3, 0, "open"),
        ]
    )
    reference = _Reference(events)
    assert reference.healthy("book", 59 * NS, 60 * NS, 74 * NS)
    assert not reference.healthy("book", 59 * NS, 60 * NS, 76 * NS)
    assert not reference.healthy("book", 59 * NS, 60 * NS, END + 1, True)
    assert not reference.healthy("book", reopened - 1, 80 * NS, 80 * NS)
    assert reference.healthy("book", reopened, 80 * NS, 80 * NS)
    actual, expected = _assert_decision(events, 8)
    assert expected.eligible
    assert actual.inputs == actual.ready == ("F",)
    run = replay(Plan(), witnessed(Plan(), events))
    assert not run.issues
    for j in (5, 8):
        q, y, scored = reference.outcome(j)
        assert run.rows[j].q == q == (j == 8)
        assert run.rows[j].y == y
        assert frozenset(run.rows[j].scored) == scored


def _trade_identity_history(context, change):
    base = list(_history(last=8))
    at = 2 * MS if context == "seed" else 11 * NS
    original = next(
        event
        for event in base
        if isinstance(event, Delivery) and event.channel == "tape" and event.hi == at
    )
    value = json.loads(original.raw)["data"][0]
    altered = value | {"px": "64000.0", "sz": value["sz"] + "0"} | change
    delivery = replace(
        original, lo=12 * NS, hi=12 * NS, received=12 * NS, published=12 * NS
    )
    if context == "seed":
        base.remove(original)
        delivery = original
    elif context == "batch":
        base.remove(original)
    elif context == "reopen":
        base.extend(
            [
                Health(65 * NS, 65 * NS, "tape", 1, 0, "fault", onset=65 * NS),
                Callback(65 * NS, 65 * NS, "tape", 1, 0),
                Health(65 * NS, 65 * NS, "tape", 2, 0, "open"),
            ]
        )
        delivery = replace(
            delivery,
            lo=65 * NS + MS,
            hi=65 * NS + MS,
            received=65 * NS + MS,
            published=65 * NS + MS,
        )
    values = [value, altered] if context in ("seed", "batch") else [altered]
    base.append(replace(delivery, raw=_wire({"channel": "trades", "data": values})))
    return _number(base)


@pytest.mark.parametrize("context", ("seed", "batch", "session", "reopen"))
@pytest.mark.parametrize("change", ({"side": "A"}, {"px": "64001"}, {"sz": "0.001"}))
def test_reference_rejects_conflicting_trade_keys_instead_of_scoring_them(
    context, change
):
    events = _trade_identity_history(context, change)
    with pytest.raises(ValueError, match="conflicting trade key"):
        _Reference(events).bins(7)
    engine = Engine(Plan())
    with pytest.raises(EvidenceError, match="^conflicting_trade_key$"):
        for event in events:
            engine.push(event)
    run = engine.finish()
    assert "conflicting_trade_key" in run.issues
    assert run.rows[7].decision is None
    assert not run.rows[7].scored


@pytest.mark.parametrize("context", ("seed", "batch", "session"))
def test_reference_accepts_normalized_trade_retransmission_without_extra_volume(
    context,
):
    events = _trade_identity_history(context, {})
    actual, expected = _assert_decision(events, 6)
    assert expected.bins == ((10, 0, 1),) * 5
    first = actual.bins[0]
    assert (first.buy, first.sell, first.count) == (10, 0, 1)
    assert actual.inputs == ("F", "M0", "M1", "M2")


def test_reference_quarantines_normalized_trade_retransmission_after_reopen():
    events = _trade_identity_history("reopen", {})
    actual, expected = _assert_decision(events, 7)
    assert expected.bins == ((0, 0, 0),) * 5
    assert actual.inputs == ("M0",)


def test_flat_delayed_midpoint_is_observed_zero_not_missing():
    events = [
        replace(event, raw=_quote(event.lo, 64000).raw)
        if isinstance(event, Delivery) and event.channel == "book"
        else event
        for event in _history(last=7, complete=True)
    ]
    row = replay(Plan(), witnessed(Plan(), events)).rows[6]
    assert row.q and row.joint
    assert row.y == Fraction(0)
    assert row.outcome_status == "observed_zero"
