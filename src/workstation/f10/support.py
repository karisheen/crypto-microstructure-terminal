"""Offline support accounting; no fitting, inference, or acquisition authority."""

from __future__ import annotations

from collections import Counter
from collections.abc import Sequence
from fractions import Fraction
import json
from math import fsum, log1p, sqrt

from .schema import SECOND, SLOTS, STEP, Bin, Decision, Path, Row, Run, canonical


_MASKS = {
    "M0": ("M0",),
    "M1": ("M1",),
    "M2": ("M2",),
    "M01": ("M0", "M1"),
    "H": ("M1", "M2"),
    "K": ("M1", "M2", "K"),
}
_TOLERANCE = 1e-10
_SUMMARY_BITS = 1024
_SUMMARY_SCALE = 10**12


def _ratio(numerator: int | Fraction, denominator: int) -> Fraction | None:
    return Fraction(numerator, denominator) if denominator else None


def _variance(values: Sequence[int]) -> Fraction | None:
    """Exact population variance for the known -1/0/+1 classifier."""
    n = len(values)
    if not n:
        return None
    total = sum(values)
    return Fraction(n * sum(value != 0 for value in values) - total * total, n * n)


def _summary_number(value: Fraction | None) -> Fraction | None:
    """Bound only oversized summary rationals, never the underlying row Y."""
    if (
        value is None
        or max(abs(value.numerator).bit_length(), value.denominator.bit_length())
        <= _SUMMARY_BITS
    ):
        return value
    return Fraction(round(value * _SUMMARY_SCALE), _SUMMARY_SCALE)


def _encode_summary(summary: dict) -> dict:
    """Round at the output boundary, after all exact pooling and sensitivities."""
    for cell, names in (
        (summary["contrast"], ("signed_sum_bp", "pooled_mean_signed_bp")),
        (summary["always_fresh_sensitivity"], ("pooled_mean_signed_bp",)),
        *(
            (cell, ("signed_sum_bp", "mean_signed_bp", "pooled_contribution_bp"))
            for cell in summary["by_side"].values()
        ),
        (summary, ("equal_session_mean_signed_bp",)),
    ):
        for name in names:
            if name in cell:
                cell[name] = _summary_number(cell[name])
    summary["contrast_precision"] = {
        "exact_through_integer_bits": _SUMMARY_BITS,
        "otherwise": "nearest 1e-12 bp, ties to even, each final summary independently",
        "maximum_absolute_rounding_error_bp": Fraction(1, 2 * _SUMMARY_SCALE),
        "raw_y": "exact and unchanged",
    }
    for session in summary.get("sessions", ()):
        _encode_summary(session)
    return summary


def _tape_covers(decision: Decision, start: int) -> bool:
    path = decision.point.tape
    return (
        path.reason is None
        and path.since is not None
        and path.until is not None
        and path.since <= start
        and decision.point.cut < path.until
    )


def _history_known(decision: Decision) -> bool:
    return (
        len(decision.bins) == 5
        and _tape_covers(decision, decision.point.cut - 5 * STEP)
        and all(value.reason in (None, "quiet_tape") for value in decision.bins)
    )


def _witnessed_quiet(decision: Decision) -> bool:
    # Replay freezes coverage over each exact bin, independently of later gaps.
    return any(value.reason == "quiet_tape" for value in decision.bins)


def _x(row: Row) -> int | None:
    decision = row.decision
    if (
        decision is None
        or decision.input_status != "eligible"
        or decision.compute_status != "on_time"
        or "F" not in decision.ready
    ):
        return None
    return decision.x if decision.x in (-1, 0, 1) else None


def _inputs(row: Row) -> tuple[str, ...]:
    """Use replay's frozen input masks, never infer them from completed work."""
    return row.decision.inputs if row.decision is not None else ()


def _current_flow(decision: Decision) -> Bin | None:
    if not decision.bins or not _tape_covers(decision, decision.point.cut - STEP):
        return None
    flow = decision.bins[-1]
    return flow if flow.reason is None and flow.buy + flow.sell > 0 else None


def _variation(values: Sequence[int | Fraction], total: int) -> dict:
    """Exact range/direction; centered floating population variance, no outcomes."""
    first = values[0] if values else 0
    differences = [float(value - first) for value in values]
    mean = fsum(differences) / len(values) if values else 0.0
    return {
        "known": len(values),
        "unknown": total - len(values),
        "min": min(values, default=None),
        "max": max(values, default=None),
        "variance": (
            fsum((value - mean) ** 2 for value in differences) / len(values)
            if values
            else None
        ),
        "varies": any(value != first for value in values) if values else None,
        "positive": sum(value > 0 for value in values),
        "negative": sum(value < 0 for value in values),
        "zero": sum(value == 0 for value in values),
    }


def _trade_predictors(rows: Sequence[Row]) -> dict:
    flows = [
        flow
        for row in rows
        if row.decision is not None
        and (flow := _current_flow(row.decision)) is not None
    ]
    return {
        "g": _variation(
            [Fraction(flow.buy - flow.sell, flow.buy + flow.sell) for flow in flows],
            len(rows),
        ),
        "count": _variation([flow.count for flow in flows], len(rows)),
        "volume_lots": _variation([flow.buy + flow.sell for flow in flows], len(rows)),
    }


def _outcomes(rows: Sequence[Row], total: int | None = None) -> dict:
    """Post-freeze observed Y range only; never used to select rows or pass gates."""
    values = [row.y for row in rows if row.q and row.y is not None]
    low, high = min(values, default=None), max(values, default=None)
    return {
        "known": len(values),
        "unknown": (len(rows) if total is None else total) - len(values),
        "zero": sum(value == 0 for value in values),
        "positive": sum(value > 0 for value in values),
        "negative": sum(value < 0 for value in values),
        "min_bp": low,
        "max_bp": high,
        "varies": low != high if values else None,
        "flat": low == high if values else None,
    }


def _features(decision: Decision) -> tuple[float, ...] | None:
    """M1 predictors only, never Y; units match the frozen research proposal."""
    current, lag = decision.point.touch, decision.lag_touch
    if (
        lag is None
        or current.reason is not None
        or lag.reason is not None
        or current.bid is None
        or current.ask is None
        or lag.bid is None
        or lag.ask is None
        or not decision.bins
    ):
        return None
    flow = decision.bins[-1]
    volume = flow.buy + flow.sell
    midpoint_sum = current.bid + current.ask
    lag_sum = lag.bid + lag.ask
    if flow.reason is not None or volume <= 0 or lag_sum <= 0 or midpoint_sum <= 0:
        return None
    return (
        10000 * (midpoint_sum - lag_sum) / lag_sum,
        20000 * (current.ask - current.bid) / midpoint_sum,
        (flow.buy - flow.sell) / volume,
        log1p(flow.count),
        log1p(volume / 100000),
    )


def _extend_basis(basis: list[list[float]], column: Sequence[float]) -> None:
    norm = sqrt(fsum(value * value for value in column))
    if not norm:
        return
    residual = [value / norm for value in column]
    for _ in range(2):
        for vector in basis:
            projection = fsum(a * b for a, b in zip(residual, vector))
            residual = [a - projection * b for a, b in zip(residual, vector)]
    length = sqrt(fsum(value * value for value in residual))
    if length > _TOLERANCE:
        basis.append([value / length for value in residual])


def _basis(columns: Sequence[Sequence[float]]) -> list[list[float]]:
    """Small, scaled predictor-span diagnostic with reorthogonalization."""
    basis: list[list[float]] = []
    for column in columns:
        _extend_basis(basis, column)
    return basis


def _residual(values: Sequence[float], basis: Sequence[Sequence[float]]) -> float:
    residual = [float(value) for value in values]
    for _ in range(2):
        for vector in basis:
            projection = fsum(a * b for a, b in zip(residual, vector))
            residual = [a - projection * b for a, b in zip(residual, vector)]
    return fsum(value * value for value in residual) / len(residual)


def _ordinary_increment(rows: Sequence[Row]) -> dict:
    """Predictor-only M0→M1 span on complete paired rows; F/x is not required."""
    predictors = [
        features
        for row in rows
        if row.decision is not None
        and _current_flow(row.decision) is not None
        and (features := _features(row.decision)) is not None
    ]
    result: dict = {
        "rows": len(predictors),
        "unknown": len(rows) - len(predictors),
        "baseline_rank": None,
        "augmented_rank": None,
        "rank_increment": None,
        "tolerance": _TOLERANCE,
        "baseline_predictors": ["intercept", "lag_return_bp", "spread_bp"],
        "added_predictors": ["g", "log_count", "log_volume"],
        "rank_method": "unit-norm columns; twice reorthogonalized residual norm > tolerance",
        "g_conditional": {
            "baseline_rank": None,
            "augmented_rank": None,
            "rank_increment": None,
            "residual_variance_g": None,
        },
    }
    if not predictors:
        return result
    returns, spreads, flows, counts, volumes = zip(*predictors)
    quote_basis = _basis(([1.0] * len(predictors), returns, spreads))
    ordinary_basis = quote_basis.copy()
    for column in (flows, counts, volumes):
        _extend_basis(ordinary_basis, column)
    activity_basis = quote_basis.copy()
    for column in (counts, volumes):
        _extend_basis(activity_basis, column)
    with_flow = activity_basis.copy()
    _extend_basis(with_flow, flows)
    result.update(
        baseline_rank=len(quote_basis),
        augmented_rank=len(ordinary_basis),
        rank_increment=len(ordinary_basis) - len(quote_basis),
        g_conditional={
            "baseline_rank": len(activity_basis),
            "augmented_rank": len(with_flow),
            "rank_increment": len(with_flow) - len(activity_basis),
            "residual_variance_g": _residual(flows, activity_basis),
        },
    )
    return result


def _conditional(rows: Sequence[Row], *, recency: bool, cache: dict) -> dict:
    predictors = []
    values = []
    lags: list[int] = []
    for row in rows:
        decision = row.decision
        value = _x(row)
        if decision is None or value is None:
            continue
        features = _features(decision)
        if features is None or (recency and decision.lag_x not in (-1, 0, 1)):
            continue
        predictors.append(features)
        values.append(value)
        if recency and decision.lag_x is not None:
            lags.append(decision.lag_x)
    key = (tuple(predictors), tuple(values), tuple(lags), len(rows), recency)
    if key in cache:
        return cache[key]
    result: dict = {
        "rows": len(values),
        "unknown": len(rows) - len(values),
        "predictors": [
            "intercept",
            "lag_return_bp",
            "spread_bp",
            "g",
            "log_count",
            "log_volume",
        ],
        "tolerance": _TOLERANCE,
        "baseline_rank": None,
        "augmented_rank": None,
        "rank_increment": None,
        "residual_variance_x": None,
        "varies_beyond_M1": None,
        "redundant_with_M1": None,
        "duplicate_g": None,
    }
    cache[key] = result
    if not values:
        return result
    columns = [[1.0] * len(values), *map(list, zip(*predictors))]
    basis = _basis(columns)
    variance = _residual(values, basis)
    with_current = basis.copy()
    _extend_basis(with_current, values)
    total = _variance(values)
    varies = bool(total and variance > float(total) * _TOLERANCE)
    result.update(
        baseline_rank=len(basis),
        augmented_rank=len(with_current),
        rank_increment=len(with_current) - len(basis),
        residual_variance_x=variance,
        varies_beyond_M1=varies,
        redundant_with_M1=not varies,
        duplicate_g=all(
            value == features[2] for value, features in zip(values, predictors)
        ),
    )
    if recency:
        lag_variance = _variance(lags)
        with_lag = basis.copy()
        _extend_basis(with_lag, lags)
        current_given_lag = _residual(values, with_lag)
        lag_given_current = _residual(lags, with_current)
        result.update(
            residual_variance_lag_x=_residual(lags, basis),
            current_beyond_M1_and_lag=bool(
                total and current_given_lag > float(total) * _TOLERANCE
            ),
            lag_beyond_M1_and_current=bool(
                lag_variance and lag_given_current > float(lag_variance) * _TOLERANCE
            ),
        )
    return result


def _cell(rows: Sequence[Row], triggers: int, *, recency: bool, cache: dict) -> dict:
    values = [value for row in rows if (value := _x(row)) is not None]
    counts = Counter(values)
    variance = _variance(values)
    lags = [
        row.decision.lag_x
        for row in rows
        if row.decision is not None
        and row.decision.lag_x is not None
        and row.decision.lag_x in (-1, 0, 1)
    ]
    ages = {
        "current": [
            row.decision.point.cut - row.decision.point.touch.received
            for row in rows
            if row.decision is not None
            and row.decision.point.touch.received is not None
        ],
        "lag": [
            row.decision.point.cut - 10 * SECOND - row.decision.lag_touch.received
            for row in rows
            if row.decision is not None
            and row.decision.lag_touch is not None
            and row.decision.lag_touch.received is not None
        ],
    }
    result = {
        "rows": len(rows),
        "buy": counts[1],
        "sell": counts[-1],
        "nontrigger": counts[0],
        "unknown": len(rows) - len(values),
        "variance_x": variance,
        "varies": variance is not None and variance > 0,
        "triggers_retained": counts[1] + counts[-1],
        "trigger_share": _ratio(counts[1] + counts[-1], triggers),
        "conditional": _conditional(rows, recency=recency, cache=cache),
        "trade_predictors": _trade_predictors(rows),
        "predictor_increment": _ordinary_increment(rows),
        "outcome_variation": _outcomes(rows),
        "quote_age_ns": {
            name: {
                "known": len(samples),
                "unknown": len(rows) - len(samples),
                "min": min(samples, default=None),
                "max": max(samples, default=None),
            }
            for name, samples in ages.items()
        },
    }
    if recency:
        lag_counts = Counter(lags)
        result["lag_x"] = {
            "buy": lag_counts[1],
            "sell": lag_counts[-1],
            "nontrigger": lag_counts[0],
            "unknown": len(rows) - len(lags),
            "missing_directions": [
                side
                for side, sign in (("buy", 1), ("sell", -1))
                if not lag_counts[sign]
            ],
            "direction_scope": (
                "historical lag_x on matched rows; diagnostic, not a gate"
            ),
            "variance_x": _variance(lags),
            "current_equal_lag": sum(
                _x(row) is not None and _x(row) == row.decision.lag_x
                for row in rows
                if row.decision is not None and row.decision.lag_x is not None
            ),
        }
    return result


def _reasons(rows: Sequence[Row]) -> dict[str, int]:
    counts: Counter[str] = Counter()
    for row in rows:
        reasons = set(row.reasons)
        if row.decision is None:
            reasons.add("decision_missing")
        else:
            reasons.update(row.decision.reasons)
        counts.update(reasons)
    return dict(sorted(counts.items()))


def _path_interrupted(path: Path, cut: int) -> bool:
    return path.reason in ("fault", "lease_expired", "closed") or (
        path.reason is None and path.until is not None and path.until <= cut
    )


def _path_unknown(path: Path) -> bool:
    return path.reason not in (None, "fault", "lease_expired", "closed")


def _losses(rows: Sequence[Row], scheduled: int) -> dict[str, int]:
    """Overlapping diagnostics, not an additive decomposition of losses.

    Witnessed interruptions, unknown evidence and warmup are distinct. Audit
    losses count in-hour coverage failures, not the unobservable tail horizon;
    endpoint absence or quote age alone never establishes a path interruption.
    Quiet counts are rows: as-known silence is retained separately from sealed
    confirmation, impairment and unresolved integrity; none establishes readiness.
    """
    counts: Counter[str] = Counter(
        {
            name: 0
            for name in (
                "decision_missing",
                "quote_witness_missing",
                "right_censored",
                "book_touch",
                "book_path",
                "book_path_unknown",
                "book_audit_loss",
                "tape_missingness",
                "tape_unknown",
                "tape_audit_loss",
                "witnessed_quiet",
                "witnessed_quiet_as_known",
                "witnessed_quiet_impaired",
                "witnessed_quiet_unresolved",
                "startup_history",
                "reset_history",
                "compute",
                "input_unknown",
                "integrity_unknown",
            )
        }
    )
    counts["decision_missing"] = scheduled - len(rows)
    for row in rows:
        decision = row.decision
        censored = row.outcome_status == "right_censored"
        counts["right_censored"] += censored
        counts["integrity_unknown"] += row.audit_status == "integrity_unresolved"
        counts["quote_witness_missing"] += row.entry is None or (
            row.exit is None and not censored
        )
        points = (
            (row.entry, row.exit)
            if decision is None
            else (decision.point, row.entry, row.exit)
        )
        counts["book_touch"] += any(
            point is not None and point.touch.reason is not None for point in points
        )
        counts["book_path"] += any(
            point is not None and _path_interrupted(point.book, point.cut)
            for point in points
        ) or (
            decision is not None
            and (
                any(
                    reason.startswith("work:") and reason.endswith(":book_interlock")
                    for reason in decision.reasons
                )
                or (
                    decision.point.book.reason is None
                    and any(
                        point is not None
                        and point.book.reason is None
                        and (
                            point.book.generation != decision.point.book.generation
                            or (
                                point.book.since is not None
                                and point.book.since > decision.point.cut
                            )
                        )
                        for point in (row.entry, row.exit)
                    )
                )
            )
        )
        counts["book_path_unknown"] += any(
            point is not None and _path_unknown(point.book) for point in points
        )
        audit_causes = {
            reason.rsplit(":", 1)[-1]
            for reason in row.reasons
            if reason.startswith("score:")
        }
        counts["book_audit_loss"] += not censored and (
            "book:audit_impaired" in row.reasons
            or bool(audit_causes & {"book_path", "book_lag_quote", "book_lag_window"})
        )
        counts["tape_audit_loss"] += not censored and bool(
            audit_causes & {"tape_history", "tape_lag_window"}
        )
        if decision is None:
            counts["decision_missing"] += 1
            continue
        counts["tape_missingness"] += (
            _path_interrupted(decision.point.tape, decision.point.cut)
            or "tape:history_gap" in decision.reasons
            or any(
                reason.startswith("work:") and reason.endswith(":tape_interlock")
                for reason in decision.reasons
            )
            or any(value.reason == "tape_reset" for value in decision.bins)
        )
        counts["tape_unknown"] += _path_unknown(decision.point.tape) or any(
            value.reason not in (None, "quiet_tape", "tape_startup", "tape_reset")
            for value in decision.bins
        )
        if _witnessed_quiet(decision):
            counts["witnessed_quiet_as_known"] += 1
            if row.quiet_audit == "confirmed":
                counts["witnessed_quiet"] += 1
            elif row.quiet_audit == "impaired":
                counts["witnessed_quiet_impaired"] += 1
            else:
                counts["witnessed_quiet_unresolved"] += 1
        counts["startup_history"] += len(decision.bins) != 5 or any(
            value.reason == "tape_startup" for value in decision.bins
        )
        counts["reset_history"] += any(
            value.reason == "tape_reset" for value in decision.bins
        )
        counts["compute"] += decision.input_status == "eligible" and _x(row) is None
        counts["input_unknown"] += decision.input_status == "unknown"
    return dict(sorted(counts.items()))


def _retention(t: int, o: int, late: int, unresolved: int = 0) -> dict:
    return {
        "T": t,
        "O": o,
        "L": late,
        "target_coverage": _ratio(o, t),
        "on_time_selection": _ratio(t, t + late),
        "combined_retention": _ratio(o, t + late),
        "resolved_trigger_denominator": t + late,
        "on_time_unscored": t - o,
        "unknown_shadow_upper_count": unresolved,
        "bounds_scope": "unresolved shadows may all belong to this population; not imputations",
        "combined_retention_bounds": {
            "lower": _ratio(o, t + late + unresolved),
            "upper": _ratio(o, t + late),
        },
        "on_time_selection_bounds": {
            "lower": _ratio(t, t + late + unresolved),
            "upper": _ratio(t, t + late),
        },
    }


def _summary(runs: Sequence[Run], scheduled: int, *, cache: dict | None = None) -> dict:
    if cache is None:
        cache = {}
    rows: list[Row] = []
    issues: set[str] = set()
    for run in runs:
        issues.update(run.issues)
        if run.plan.status != "started":
            issues.add(run.plan.status)
        seen = set()
        for row in run.rows:
            if row.j in seen or not 0 <= row.j < SLOTS:
                issues.add("invalid_schedule")
                continue
            seen.add(row.j)
            rows.append(row)
        if len(seen) != SLOTS:
            issues.add("partial_schedule")
    decisions = [row.decision for row in rows if row.decision is not None]
    inputs = Counter(decision.input_status for decision in decisions)
    inputs["unknown"] += scheduled - len(decisions)
    actual = [row for row in rows if _x(row) is not None]
    joint = [row for row in actual if row.joint and row.q and row.y is not None]
    triggered = [row for row in actual if _x(row) != 0]
    observed = [row for row in joint if _x(row) != 0]
    missed = [
        decision
        for decision in decisions
        if decision.input_status == "eligible"
        and not (decision.compute_status == "on_time" and "F" in decision.ready)
    ]
    shadows = Counter(decision.shadow_status for decision in missed)
    late = shadows["buy"] + shadows["sell"]
    unresolved = len(missed) - late - shadows["nontrigger"]
    t, o = len(triggered), len(observed)
    by_side = {}
    signed_sum = Fraction()
    for side, sign in (("buy", 1), ("sell", -1)):
        side_observed = [row for row in observed if _x(row) == sign]
        contribution = sum(
            (sign * row.y for row in side_observed if row.y is not None), Fraction()
        )
        signed_sum += contribution
        by_side[side] = {
            **_retention(
                sum(_x(row) == sign for row in triggered),
                len(side_observed),
                shadows[side],
                unresolved,
            ),
            "signed_sum_bp": contribution,
            "mean_signed_bp": _ratio(contribution, len(side_observed)),
            "pooled_contribution_bp": _ratio(contribution, o),
        }
    support = {}
    cells: dict[tuple[tuple[int, ...], bool], dict] = {}
    for name, mask in _MASKS.items():
        phases = {}
        for phase in ("inputs", "ready", "scored"):
            selected = [
                row
                for row in rows
                if row.decision is not None
                and all(
                    lane
                    in (
                        _inputs(row)
                        if phase == "inputs"
                        else row.decision.ready
                        if phase == "ready"
                        else row.scored
                    )
                    for lane in mask
                )
                and (phase != "scored" or (row.q and row.y is not None))
            ]
            key = (tuple(id(row) for row in selected), name == "K")
            if key in cells:
                phases[phase] = cells[key]
                continue
            cell = _cell(selected, t, recency=name == "K", cache=cache)
            cell["by_side"] = {
                side: {
                    "triggers_retained": cell[side],
                    "trigger_share": _ratio(cell[side], by_side[side]["T"]),
                }
                for side in ("buy", "sell")
            }
            selected_ids = {id(row) for row in selected}
            excluded = [row for row in rows if id(row) not in selected_ids]
            cell["excluded"] = scheduled - len(selected)
            cell["exclusion_reasons_overlap"] = _reasons(excluded)
            phases[phase] = cell
            cells[key] = cell
        support[name] = phases
    quote_only = {}
    for phase in ("inputs", "ready", "scored"):
        forgone = []
        for row in rows:
            if row.decision is None:
                continue
            if phase == "scored" and (not row.q or row.y is None):
                continue
            lanes = (
                _inputs(row)
                if phase == "inputs"
                else row.decision.ready
                if phase == "ready"
                else row.scored
            )
            if "M0" in lanes and "M1" not in lanes:
                forgone.append(row)
        quote_only[phase] = {"rows": len(forgone), "reasons_overlap": _reasons(forgone)}
    dispositions: Counter[str] = Counter()
    for row in rows:
        value = _x(row)
        if row.decision is None:
            disposition = "decision_missing"
        elif row.decision.input_status != "eligible":
            disposition = "input_" + row.decision.input_status
        elif value is None:
            disposition = "eligible_deadline_miss"
        elif not row.joint:
            disposition = "on_time_unscored"
        elif value:
            disposition = "scored_trigger"
        else:
            disposition = "scored_nontrigger"
        dispositions[disposition] += 1
    dispositions["decision_missing"] += scheduled - len(rows)
    q = sum(row.q for row in rows)
    always_fresh = [row for row in joint if row.stale_ns == 0]
    fresh_triggers = [row for row in always_fresh if _x(row) != 0]
    fresh_signed_sum = sum(
        (
            row.decision.x * row.y
            for row in fresh_triggers
            if row.decision is not None
            and row.decision.x is not None
            and row.y is not None
        ),
        Fraction(),
    )
    stale_durations = [row.stale_ns for row in joint if row.stale_ns is not None]
    return {
        "scheduled": scheduled,
        "Q": q,
        "F": len(actual),
        "J": len(joint),
        **_retention(t, o, late, unresolved),
        "U": unresolved,
        "by_side": by_side,
        "inputs": {
            name: inputs[name] for name in ("eligible", "ineligible", "unknown")
        },
        "deadline": {
            "misses": len(missed),
            "scheduled_denominator": scheduled,
            "eligible_denominator": inputs["eligible"],
            "miss_rate_scheduled": _ratio(len(missed), scheduled),
            "miss_rate_eligible": _ratio(len(missed), inputs["eligible"]),
            "L_over_misses": _ratio(late, len(missed)),
            "U_over_misses": _ratio(unresolved, len(missed)),
            "resolved_nontrigger": shadows["nontrigger"],
        },
        "contrast": {
            "rows": o,
            "signed_sum_bp": signed_sum,
            "pooled_mean_signed_bp": _ratio(signed_sum, o),
        },
        "funnel": {
            "scheduled": scheduled,
            "horizon_capable": scheduled // SLOTS * (SLOTS - 1),
            "decisions_witnessed": len(decisions),
            "history_known": sum(_history_known(decision) for decision in decisions),
            "history_active": sum(
                _history_known(decision)
                and all(
                    bin.reason is None and bin.buy + bin.sell > 0
                    for bin in decision.bins
                )
                for decision in decisions
            ),
            "input_eligible": inputs["eligible"],
            "on_time": len(actual),
            "triggered": t,
            "scored_triggers": o,
        },
        "disposition": dict(sorted(dispositions.items())),
        "reasons_overlap": _reasons(rows),
        "losses_overlap": _losses(rows, scheduled),
        "support": support,
        "outcome_variation": {
            "Q": _outcomes(rows, scheduled),
            "F10": _outcomes(actual),
            "J": _outcomes(joint),
        },
        "outcome_variation_scope": (
            "post-freeze observed Y only; F10 includes all F with valid observed Y "
            "even after later tape impairment; J is the audited scored subset; "
            "no fit, row selection, or pilot-sign gate"
        ),
        "quote_only_forgone": quote_only,
        "comparisons": {
            "M0_vs_M1": {
                phase: {
                    "quote_only_rows": support["M0"][phase]["rows"],
                    "trade_rows": support["M1"][phase]["rows"],
                    "paired_rows": support["M01"][phase]["rows"],
                    "quote_only_forgone": quote_only[phase]["rows"],
                    "predictor_increment": support["M01"][phase]["predictor_increment"],
                    "scope": (
                        "M01 compares the whole trade-information bundle "
                        "(g, print count, volume) beyond quote predictors; "
                        "g_conditional isolates signed flow beyond activity and quotes; "
                        "coverage and predictor span only, neither fitted value nor power"
                    ),
                }
                for phase in ("inputs", "ready", "scored")
            },
            "H_vs_K": {
                phase: {
                    "H_rows": support["H"][phase]["rows"],
                    "K_rows": support["K"][phase]["rows"],
                    "H_triggers": support["H"][phase]["triggers_retained"],
                    "K_triggers": support["K"][phase]["triggers_retained"],
                    "H_by_side": support["H"][phase]["by_side"],
                    "K_by_side": support["K"][phase]["by_side"],
                }
                for phase in ("inputs", "ready", "scored")
            },
        },
        "control_overlap": {
            "Q_and_F": sum(row.q for row in actual),
            "Q_without_F": q - sum(row.q for row in actual),
            "F_without_Q": sum(not row.q for row in actual),
            "Q_without_J": q - len(joint),
            "F_without_J": len(actual) - len(joint),
            "F_later_impaired": sum(row.f_input_audit == "impaired" for row in actual),
            "F_outcome_missing": sum(row.y is None for row in actual),
        },
        "always_fresh_sensitivity": {
            "scope": (
                "zero duration of receipt-age staleness only over D through A+10 s; "
                "not continuous two-sided or uncrossed validity; "
                "the three valid endpoint cuts D, A and A+10 s remain authoritative"
            ),
            "J": len(always_fresh),
            "O": len(fresh_triggers),
            "pooled_mean_signed_bp": _ratio(fresh_signed_sum, len(fresh_triggers)),
            "unknown_stale_duration": sum(row.stale_ns is None for row in joint),
            "rows_with_intervening_staleness": sum(
                value > 0 for value in stale_durations
            ),
            "max_row_stale_ns": max(stale_durations, default=None),
        },
        "issues": sorted(issues),
        "authorized": False,
    }


def summarize(run: Run) -> dict:
    """Count every planned origin without changing any historical decision."""
    result = _summary((run,), SLOTS)
    result.update(
        slot=run.plan.slot,
        status=run.plan.status,
        comparison_support={
            name: not result["issues"] and _comparison(result, name)
            for name in ("H", "K")
        },
    )
    return json.loads(canonical(_encode_summary(result)))


def _passes_ratios(summary: dict) -> bool:
    for cell in (summary, *summary["by_side"].values()):
        if cell["T"] == 0 or 10 * cell["O"] < 9 * cell["T"]:
            return False
        if 10 * cell["T"] < 9 * (cell["T"] + cell["L"]):
            return False
    return summary["U"] == 0 and all(
        cell["T"] >= 10 for cell in summary["by_side"].values()
    )


def _comparison(summary: dict, name: str) -> bool:
    for phase in ("ready", "scored"):
        cell = summary["support"][name][phase]
        conditional = cell["conditional"]
        if (
            not cell["buy"]
            or not cell["sell"]
            or cell["unknown"]
            or conditional["unknown"]
            or not conditional["varies_beyond_M1"]
        ):
            return False
        if name == "K" and (
            cell["lag_x"]["unknown"]
            or not cell["lag_x"]["variance_x"]
            or not conditional.get("current_beyond_M1_and_lag")
            or not conditional.get("lag_beyond_M1_and_current")
        ):
            return False
    return True


def campaign(runs: Sequence[Run]) -> dict:
    """Five fixed development slots; passing is never a spending decision."""
    by_slot: dict[int, Run] = {}
    issues: set[str] = set()
    for run in runs:
        slot = run.plan.slot
        if slot not in range(5):
            issues.add("unexpected_slot")
        elif slot in by_slot:
            issues.add("duplicate_slot")
        else:
            by_slot[slot] = run
    sessions = []
    cache: dict = {}
    for slot in range(5):
        slot_run = by_slot.get(slot)
        session = _summary(
            (slot_run,) if slot_run is not None else (), SLOTS, cache=cache
        )
        session["comparison_support"] = {
            name: not session["issues"] and _comparison(session, name)
            for name in ("H", "K")
        }
        session.update(
            slot=slot, status=slot_run.plan.status if slot_run is not None else "absent"
        )
        if slot_run is None:
            session["issues"].append("missing_slot")
        sessions.append(session)
        issues.update(session["issues"])
    pooled = _summary(tuple(by_slot.values()), 5 * SLOTS, cache=cache)
    pooled["issues"] = sorted(issues)
    numerical = (
        not issues
        and all(session["F"] >= 324 and session["J"] >= 324 for session in sessions)
        and _passes_ratios(pooled)
    )
    means = [session["contrast"]["pooled_mean_signed_bp"] for session in sessions]
    pooled_comparison_support = {name: _comparison(pooled, name) for name in ("H", "K")}
    comparison_support = {
        name: (
            numerical
            and pooled_comparison_support[name]
            and all(session["comparison_support"][name] for session in sessions)
        )
        for name in ("H", "K")
    }
    pooled.update(
        sessions=sessions,
        numerical_screens_pass=numerical,
        comparison_supported=all(comparison_support.values()),
        comparison_support=comparison_support,
        comparison_support_scope=(
            "H and K are separate per-design predictor-support screens; "
            "comparison_supported is their conjunction after numerical, per-session "
            "and pooled screens, not a verdict on every possible comparison; "
            "neither efficacy nor power is established"
        ),
        pooled_comparison_support=pooled_comparison_support,
        equal_session_mean_signed_bp=(
            sum((mean for mean in means if mean is not None), Fraction()) / 5
            if all(mean is not None for mean in means)
            else None
        ),
        pilot_policy={
            "development_only": True,
            "stop_for_review": True,
            "efficacy_established": False,
            "power_established": False,
            "rights_established": False,
            "funding_authorized": False,
            "live_acquisition_authorized": False,
        },
    )
    return json.loads(canonical(_encode_summary(pooled)))
