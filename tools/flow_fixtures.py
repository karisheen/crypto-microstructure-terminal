"""Offline, explicitly witnessed synthetic BBO/trade sessions (never a feed adapter)."""

from __future__ import annotations

import json
from collections.abc import Iterable, Iterator

from src.workstation.f10.schema import (
    DELAY,
    END,
    MS,
    SECOND,
    STEP,
    Callback,
    Delivery,
    Event,
    Health,
    Mark,
    Plan,
    Review,
    Work,
    witnessed,
)

SCENARIOS = (
    "cold",
    "lag-trap",
    "clustered",
    "late",
    "combined",
    "quiet",
    "race",
    "latched",
    "lost-callback",
    "after",
    "unknown-onset",
    "recency-trap",
    "unstarted",
    "failed-start",
    "interrupted",
    "unresolved",
)


def _raw(value: dict[str, object]) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode("ascii")


def book(
    received: int,
    ordinal: int,
    *,
    bid: str = "64000",
    ask: str = "64002",
    generation: int = 1,
) -> Delivery:
    """Create one native-shaped whole BBO array; application is 1 ms after receipt."""
    raw = _raw(
        {
            "channel": "bbo",
            "data": {
                "coin": "BTC",
                "time": received // MS,
                "bbo": [
                    {"px": bid, "sz": "0.001", "n": 1},
                    {"px": ask, "sz": "0.001", "n": 1},
                ],
            },
        }
    )
    return Delivery(
        lo=received + MS,
        hi=received + MS,
        channel="book",
        generation=generation,
        ordinal=ordinal,
        received=received,
        published=received + MS // 2,
        raw=raw,
    )


def trade(
    received: int,
    ordinal: int,
    *,
    side: str = "B",
    size: str = "0.001",
    count: int = 1,
    generation: int = 1,
) -> Delivery:
    """Create one atomic native trade array, with stable distinct trade identities."""
    raw = _raw(
        {
            "channel": "trades",
            "data": [
                {
                    "time": received // MS,
                    "coin": "BTC",
                    "tid": ordinal * 10000 + i,
                    "side": side,
                    "px": str(64000 + received // (100 * MS) % 20),
                    "sz": size,
                }
                for i in range(count)
            ],
        }
    )
    return Delivery(
        lo=received + MS,
        hi=received + MS,
        channel="tape",
        generation=generation,
        ordinal=ordinal,
        received=received,
        published=received + MS // 2,
        raw=raw,
    )


def _peaks(name: str) -> dict[int, str]:
    if name == "late":
        cuts = [13 + 7 * k for k in range(49)] + [359]
    elif name == "combined":
        # Forty resolved would-trigger cuts/slot: 36 on time, four late.
        cuts = [13 + 8 * k for k in range(40)]
    else:
        cuts = [13 + 12 * k for k in range(20)]
    return {cut: "A" if i % 2 == 0 else "B" for i, cut in enumerate(cuts)}


def _times(rate: int, start_ms: int) -> Iterator[int]:
    """Rate events in one logical second, keeping a one-millisecond safety margin."""
    for i in range(rate):
        yield start_ms * MS + i * ((SECOND - (start_ms + 2) * MS) // rate)


def _session(
    name: str,
    slot: int,
    *,
    book_rate: int | None = None,
    tape_rate: int | None = None,
    seconds: int = 3600,
    burst_factor: int = 1,
    burst_seconds: int = 0,
) -> Iterator[Event]:
    peaks = {} if book_rate is not None else _peaks(name)
    quote_ordinal = 0
    trade_ordinal = 0
    seq = {"book": 0, "tape": 0}
    generation = {"book": 1, "tape": 1}
    fault_seq = 0
    stop = min(seconds, 3600)

    def health(channel: str, kind: str, at: int, *, onset: int | None = None) -> Health:
        seq[channel] += 1
        return Health(
            lo=at,
            hi=at,
            channel=channel,
            generation=generation[channel],
            seq=seq[channel],
            kind=kind,
            onset=onset,
        )

    for second in range(stop):
        base = second * SECOND
        events: list[Event] = []
        if second == 0:
            events.extend((health("book", "open", 0), health("tape", "open", 0)))
        elif second % 3 == 0:
            events.extend(
                (health("book", "renew", base), health("tape", "renew", base))
            )

        if book_rate is None:
            if name == "clustered":
                quote_offsets = (300, 450, 600, 750) if second % 2 == 0 else ()
            elif name == "lag-trap" and second < 3599 and (second + 1) % 120 == 0:
                quote_offsets = ()
            else:
                quote_offsets = (100, 600)
            quote_stamps = (base + offset * MS for offset in quote_offsets)
        else:
            n = book_rate * (burst_factor if second < burst_seconds else 1)
            quote_stamps = (base + offset for offset in _times(n, 100))
        for stamp in quote_stamps:
            quote_ordinal += 1
            price = 64000 + (stamp // (100 * MS)) % 20
            events.append(
                book(
                    stamp,
                    quote_ordinal,
                    bid=str(price),
                    ask=str(price + 2),
                    generation=generation["book"],
                )
            )

        if tape_rate is not None:
            n = tape_rate * (burst_factor if second < burst_seconds else 1)
            trade_stamps = (base + offset for offset in _times(n, 300))
            for stamp in trade_stamps:
                trade_ordinal += 1
                events.append(
                    trade(
                        stamp,
                        trade_ordinal,
                        side="B" if trade_ordinal % 2 else "A",
                        generation=generation["tape"],
                    )
                )
        elif second % 10 == 0 and not (
            (name == "quiet" and second == 200)
            or (
                name in {"race", "latched", "lost-callback", "after", "unknown-onset"}
                and second == 130
            )
        ):
            cut = second // 10 + 1
            side = peaks.get(cut)
            if side is not None:
                count, size = (
                    3,
                    (
                        "0.001"
                        if name == "lag-trap"
                        else "0.002"
                        if cut % 4 == 1
                        else "0.001"
                    ),
                )
            elif name == "lag-trap":
                side, count, size = "B", 1, "0.001"
            else:
                side = "B" if (second // 10) % 2 == 0 else "A"
                count = 1 + second // 10 % 3
                size = ("0.001", "0.0005", "0.0003")[count - 1]
            trade_ordinal += 1
            events.append(
                trade(
                    base + 300 * MS,
                    trade_ordinal,
                    side=side,
                    size=size,
                    count=count,
                    generation=generation["tape"],
                )
            )

        # The read-only admission latch is sequenced independently of the
        # callback; reconnect cannot make a failed D..completion path healthy.
        if name in {"race", "latched", "lost-callback", "after", "unknown-onset"}:
            if name in {"latched", "lost-callback"} and second == 129:
                events.append(
                    health(
                        "tape",
                        "fault",
                        130 * SECOND - 5 * MS,
                        onset=130 * SECOND - 5 * MS,
                    )
                )
                fault_seq = seq["tape"]
            if second == 130:
                if name not in {"latched", "lost-callback"}:
                    detection = 80 if name in {"after", "unknown-onset"} else 5
                    onset = None if name == "unknown-onset" else base - 5 * MS
                    events.append(
                        health("tape", "fault", base + detection * MS, onset=onset)
                    )
                    fault_seq = seq["tape"]
                if name != "lost-callback":
                    events.append(
                        Callback(
                            lo=base + 100 * MS,
                            hi=base + 100 * MS,
                            channel="tape",
                            generation=1,
                            seq=fault_seq,
                        )
                    )
                generation["tape"] += 1
                reconnect = 10 if name == "race" else 120
                events.append(health("tape", "open", base + reconnect * MS))
                trade_ordinal += 1
                events.append(
                    trade(base + 200 * MS, trade_ordinal, generation=generation["tape"])
                )

        if second % 10 == 0:
            j = second // 10
            unresolved = name == "unresolved" and j == 13
            late = unresolved or (
                j in peaks
                and ((name == "late" and j >= 153) or (name == "combined" and j >= 301))
            )
            recency_miss = name == "recency-trap" and j in range(7, 236, 12)
            completion = (
                base + DELAY
                if recency_miss
                else base + DELAY + MS
                if late
                else base + 50 * MS
            )
            events.append(
                Work(
                    lo=completion,
                    hi=completion,
                    j=j,
                    wake=base + 20 * MS,
                    shadow=not unresolved,
                )
            )
            events.append(
                Mark(lo=base + DELAY + 20 * MS, hi=base + DELAY + 20 * MS, j=j)
            )
        # Event brackets are atomic and the generator only buffers one second.
        yield from sorted(events, key=lambda event: (event.lo, event.hi))

    if stop == 3600 and name != "interrupted":
        yield health("book", "close", END)
        yield health("tape", "close", END)
        if name == "combined":
            # Four (or two in the final slot) successful triggers per slot lose
            # outcome-path support after the on-time decisions are frozen.
            peak_cuts = list(peaks)
            to_impair = peak_cuts[:4] if slot < 4 else peak_cuts[:2]
            for index, j in enumerate(to_impair):
                start = j * STEP + SECOND
                at = END + (index + 1) * MS
                yield Review(
                    lo=at,
                    hi=at,
                    channel="book",
                    start=start,
                    stop=start + SECOND,
                    reason="synthetic_outcome_gap",
                )


def fixture(name: str, slot: int = 0) -> tuple[Plan, Iterable[Event]]:
    if name not in SCENARIOS:
        raise ValueError(f"unknown synthetic fixture: {name}")
    if not 0 <= slot < 5:
        raise ValueError("slot must be between 0 and 4")
    status = (
        "failed_start"
        if name == "failed-start"
        else name
        if name in {"unstarted", "interrupted"}
        else "started"
    )
    plan = Plan(slot=slot, session=f"f10-{name}-{slot}", status=status)
    if status in {"unstarted", "failed_start"}:
        return plan, iter(())
    events = _session(name, slot, seconds=360 if name == "interrupted" else 3600)
    return plan, events if status == "interrupted" else witnessed(plan, events)


def workload(
    book_rate: int,
    tape_rate: int,
    seconds: int,
    *,
    burst_factor: int = 1,
    burst_seconds: int = 0,
) -> Iterable[Event]:
    """Lazy pressure input bounded to 200 book + 100 tape events/s with 8x bursts."""
    if any(
        type(value) is not int
        for value in (book_rate, tape_rate, seconds, burst_factor, burst_seconds)
    ):
        raise ValueError(
            "synthetic workload rates, duration and burst must be integers"
        )
    if not (0 < book_rate <= 200 and 0 < tape_rate <= 100):
        raise ValueError("rates must be positive and at most 200 book + 100 tape/s")
    if (
        not 1 <= seconds <= 3600
        or not 1 <= burst_factor <= 8
        or not 0 <= burst_seconds <= seconds
    ):
        raise ValueError(
            "duration must be 1..3600s, burst factor 1..8 and span 0..duration"
        )
    events = _session(
        "workload",
        0,
        book_rate=book_rate,
        tape_rate=tape_rate,
        seconds=seconds,
        burst_factor=burst_factor,
        burst_seconds=burst_seconds,
    )
    return witnessed(Plan(), events) if seconds == 3600 else events
