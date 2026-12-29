"""Offline synthetic F10 qualification; never a feed, fitting or activation tool."""

from __future__ import annotations

import argparse
from collections import Counter
from dataclasses import replace
from fractions import Fraction
from itertools import islice
import os
from pathlib import Path
import sys
from textwrap import fill
from typing import Any, Sequence

from src.workstation.f10.ledger import record, recover
from src.workstation.f10.replay import replay
from src.workstation.f10.schema import (
    PROTOCOL,
    SLOTS,
    STEP,
    EvidenceError,
    Plan,
    Row,
    Run,
    canonical,
    scope,
)
from src.workstation.f10.support import campaign, summarize
from tools.flow_fixtures import SCENARIOS, fixture


_CAMPAIGN_SLOTS = tuple(range(5))
_CHECKOUT = Path(__file__).resolve().parents[1]
_BOUNDARY = {
    "synthetic_only": True,
    "collection_authorized": False,
    "trading_authorized": False,
    "hardware_qualified": False,
    "source_rights": "unresolved",
    "model_fitted": False,
    "forecasts_produced": False,
}


class _UsageError(ValueError):
    pass


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        # argparse's normal messages echo untrusted arguments, including paths.
        raise _UsageError("invalid_arguments")


def _parser() -> argparse.ArgumentParser:
    parser = _Parser(
        prog="python -m tools.qualify_flow",
        description="Synthetic offline support accounting; no acquisition or activation.",
        allow_abbrev=False,
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--scenario", choices=SCENARIOS)
    source.add_argument("--inspect", metavar="DIRECTORY")
    schedule = parser.add_mutually_exclusive_group()
    schedule.add_argument("--slot", type=int, choices=_CAMPAIGN_SLOTS)
    schedule.add_argument(
        "--campaign", action="store_true", help="All five fixed slots"
    )
    detail = parser.add_mutually_exclusive_group()
    detail.add_argument("--row", type=int, choices=range(SLOTS), metavar="J")
    detail.add_argument(
        "--rows", action="store_true", help="Every decision and audit row"
    )
    parser.add_argument("--json", action="store_true", help="Canonical machine output")
    parser.add_argument("--record", metavar="NEW_DIRECTORY")
    return parser


def _expanded_path(value: str) -> Path:
    try:
        return Path(value).expanduser()
    except RuntimeError:
        raise _UsageError("home_unavailable") from None


def _destination(value: str) -> Path:
    path = _expanded_path(value)
    if path.exists() or path.is_symlink():
        raise _UsageError("destination_exists")
    # Require an existing parent; do not silently create a directory hierarchy.
    parent = path.parent.resolve(strict=True)
    if not parent.is_dir():
        raise _UsageError("invalid_destination")
    destination = parent / path.name
    if destination == _CHECKOUT or _CHECKOUT in destination.parents:
        raise _UsageError("destination_inside_checkout")
    # Also protects the canonical checkout when invoked from an isolated worktree,
    # and resolves aliases into a checkout before admitting any output.
    if any((ancestor / ".git").exists() for ancestor in (parent, *parent.parents)):
        raise _UsageError("destination_inside_checkout")
    return destination


def _unavailable(slot: int, reason: str) -> tuple[Run, dict]:
    # Only the campaign's fixed schedule is known, not an attempted session.
    run = replay(Plan(slot=slot, status="unknown"), ())
    run = replace(run, issues=(reason, "identity_unavailable"))
    return run, {"sealed": False, "records": None, "identity": "unknown"}


def _inspect(directory: Path) -> tuple[list[tuple[Run, dict]], bool]:
    children = tuple(directory / f"slot-{slot}" for slot in _CAMPAIGN_SLOTS)
    if directory.is_symlink() or not any(
        child.is_dir() and not child.is_symlink() for child in children
    ):
        run, metrics = recover(directory)
        return [(run, metrics)], False
    # Six entries suffice to detect extras; never enumerate an unbounded directory.
    with os.scandir(directory) as entries:
        names = {entry.name for entry in islice(entries, len(children) + 1)}
    expected = {child.name for child in children}
    layout_invalid = bool(names - expected)
    recovered = []
    scenarios = set()
    known = 0
    for slot, child in enumerate(children):
        try:
            if not child.exists() and not child.is_symlink():
                recovered.append(_unavailable(slot, "campaign_slot_missing"))
                continue
            run, metrics = recover(child)
        except (OSError, ValueError):
            recovered.append(_unavailable(slot, "campaign_slot_unreadable"))
            continue
        if run.plan.slot != slot:
            recovered.append(_unavailable(slot, "campaign_slot_mismatch"))
            continue
        scenario = next(
            (
                name
                for name in SCENARIOS
                if run.plan.session == f"f10-{name}-{slot}"
                and run.plan == fixture(name, slot)[0]
            ),
            None,
        )
        if scenario is not None:
            scenarios.add(scenario)
            known += 1
        recovered.append((run, metrics))
    consistency = (
        "mixed"
        if len(scenarios) > 1
        else "consistent"
        if known == len(children)
        else "unresolved"
    )
    issues = (
        (("campaign_layout_invalid",) if layout_invalid else ())
        + (("campaign_scenario_mismatch",) if consistency == "mixed" else ())
        + (("campaign_scenario_unknown",) if known != len(children) else ())
    )
    return [
        (
            replace(run, issues=tuple(dict.fromkeys((*run.issues, *issues)))),
            {**metrics, "scenario_consistency": consistency},
        )
        for run, metrics in recovered
    ], True


def _issues(run: Run, metrics: dict | None) -> tuple[str, ...]:
    if metrics is not None and metrics["sealed"] is not True:
        return tuple(dict.fromkeys((*run.issues, "ledger_unsealed")))
    return run.issues


def _feature(value: int | Fraction | None, unit: str, reason: str | None) -> dict:
    return {
        "value": value,
        "unit": unit,
        "status": "observed" if value is not None else "unavailable",
        "reason": reason,
    }


def _row_features(row: Row) -> dict:
    """Interpret frozen inputs, not fitted forecasts or retrospective admissions."""
    decision = row.decision
    flow_reason: str | None = "decision_unavailable"
    quote_reason: str | None = "decision_unavailable"
    lag_reason: str | None = "decision_unavailable"
    g: Fraction | None = None
    volume: Fraction | None = None
    buy: Fraction | None = None
    sell: Fraction | None = None
    delta: Fraction | None = None
    spread: Fraction | None = None
    lag_return: Fraction | None = None
    count: int | None = None
    if decision is not None:
        point = decision.point
        current = decision.bins[-1] if decision.bins else None
        # Replay freezes each bin's coverage, including pre-cut restrictions.
        # Retained raw counts do not by themselves witness an observed predictor.
        flow_reason = point.tape.reason or (
            current.reason if current is not None else "bin_unavailable"
        )
        if current is not None and flow_reason is None:
            count = current.count
            buy = Fraction(current.buy, 100_000)
            sell = Fraction(current.sell, 100_000)
            volume = buy + sell
            delta = buy - sell
            g = delta / volume if volume else None
            if g is None:
                flow_reason = "zero_volume"

        touch = point.touch
        # The frozen book reason includes the selected receipt-to-cut path.
        quote_reason = touch.reason or point.book.reason
        if quote_reason is None and touch.bid is not None and touch.ask is not None:
            spread = Fraction(20_000 * (touch.ask - touch.bid), touch.bid + touch.ask)
        elif quote_reason is None:
            quote_reason = "touch_unavailable"
        previous = decision.lag_touch
        # The lag Touch alone loses the prior Point's path/generation ambiguity.
        # Replay's frozen M0 input mask is authoritative, independent of Work.
        lag_reason = quote_reason
        if lag_reason is None and "M0" not in decision.inputs:
            lag_reason = "lag_quote_input_unavailable"
        if lag_reason is None:
            lag_reason = (
                previous.reason if previous is not None else "lag_touch_unavailable"
            )
        if (
            lag_reason is None
            and previous is not None
            and previous.bid is not None
            and previous.ask is not None
            and touch.bid is not None
            and touch.ask is not None
        ):
            lag_mid_twice = previous.bid + previous.ask
            lag_return = Fraction(
                10_000 * (touch.bid + touch.ask - lag_mid_twice), lag_mid_twice
            )
        elif lag_reason is None:
            lag_reason = "lag_touch_unavailable"

    return {
        "j": row.j,
        "interpretation": "frozen_input_diagnostics_not_forecasts",
        "g": _feature(g, "signed_volume_ratio", flow_reason),
        "N0": _feature(count, "prints", flow_reason),
        "V0": _feature(volume, "BTC", flow_reason),
        "buy_volume": _feature(buy, "BTC", flow_reason),
        "sell_volume": _feature(sell, "BTC", flow_reason),
        "delta_volume": _feature(delta, "BTC", flow_reason),
        "volume_lot_BTC": Fraction(1, 100_000),
        "price_unit_USDT": Fraction(1, 10),
        "native_price_rule": "up_to_5_significant_figures_or_integer; max_1_decimal_for_BTC_szDecimals_5",
        "spread": _feature(spread, "bp_of_midpoint", quote_reason),
        "lagged_return": _feature(lag_return, "bp_over_previous_10s", lag_reason),
        "x": None if decision is None else decision.x,
        "lag_x": None if decision is None else decision.lag_x,
        "masks": {
            "inputs": () if decision is None else decision.inputs,
            "ready": () if decision is None else decision.ready,
            "scored": row.scored,
        },
        "Y": _feature(
            row.y,
            "delivered_midpoint_bp",
            None if row.y is not None else row.outcome_status,
        ),
        "outcome_status": row.outcome_status,
        "audit_status": row.audit_status,
        "f_input_audit": row.f_input_audit,
        "quiet_audit": row.quiet_audit,
        "reasons": row.reasons,
        "decision_reasons": () if decision is None else decision.reasons,
    }


def _session(
    run: Run,
    metrics: dict | None,
    args: argparse.Namespace,
    summary: dict,
) -> dict:
    issues = _issues(run, metrics)
    unknown = run.plan.status == "unknown"
    result: dict[str, Any] = {
        "slot": run.plan.slot,
        "plan": {"slot": run.plan.slot, "status": "unknown"} if unknown else run.plan,
        "scope": None if unknown else scope(run.plan),
        "status": "hard_fail" if issues else "complete",
        "issues": issues,
        "summary": summary,
        "provenance": {
            "kind": "planned_slot_only" if unknown else "synthetic",
            "prefix": None if unknown else run.prefix,
            "events": None if unknown else run.events,
            "persistence": (
                "not_recorded"
                if metrics is None
                else "unavailable"
                if unknown
                else "verified_replay"
                if metrics["sealed"]
                else "quarantined_prefix"
            ),
            "sealed": None if metrics is None else metrics["sealed"],
            "identity": "unknown" if unknown else "evidenced",
            "scenario_consistency": None
            if metrics is None
            else metrics.get("scenario_consistency"),
        },
        "reasons": {
            "decision": dict(
                Counter(
                    reason
                    for row in run.rows
                    if row.decision is not None
                    for reason in row.decision.reasons
                )
            ),
            "audit": dict(
                Counter(reason for row in run.rows for reason in row.reasons)
            ),
        },
    }
    if metrics is not None:
        result["ledger"] = metrics
    if args.rows:
        result["rows"] = run.rows
        result["features"] = tuple(_row_features(row) for row in run.rows)
    elif args.row is not None:
        result["row"] = run.rows[args.row]
        result["features"] = _row_features(run.rows[args.row])
    return result


def _report(args: argparse.Namespace) -> dict:
    if args.inspect is not None:
        if args.record is not None or args.slot is not None or args.campaign:
            raise _UsageError("incompatible_arguments")
        recovered, is_campaign = _inspect(_expanded_path(args.inspect))
        results: list[tuple[Run, dict | None]] = list(recovered)
        mode = "inspect"
    else:
        is_campaign = args.campaign
        slots = _CAMPAIGN_SLOTS if is_campaign else (args.slot or 0,)
        destination = _destination(args.record) if args.record is not None else None
        if destination is not None and is_campaign:
            destination.mkdir(mode=0o700)
        results = []
        for slot in slots:
            plan, events = fixture(args.scenario, slot)
            if destination is None:
                results.append((replay(plan, events), None))
            else:
                target = destination / f"slot-{slot}" if is_campaign else destination
                results.append(record(target, plan, events, pull=True))
        mode = "record" if destination is not None else "simulation"
    if is_campaign:
        summary = campaign([run for run, _ in results])
        # Move, rather than duplicate/recompute, the campaign's per-slot summaries.
        summaries = summary.pop("sessions")
    else:
        summary = summarize(results[0][0])
        summaries = [summary]
    sessions = [
        _session(run, metrics, args, cell)
        for (run, metrics), cell in zip(results, summaries, strict=True)
    ]
    issues = tuple(
        dict.fromkeys(issue for session in sessions for issue in session["issues"])
    )
    report = {
        "protocol": PROTOCOL,
        "mode": mode,
        "campaign": is_campaign,
        "status": "hard_fail" if issues else "complete",
        "issues": issues,
        "boundary": _BOUNDARY,
        "support_interpretation": "synthetic_input_and_completion_masks_not_forecast_availability",
        "sessions": sessions,
        "summary": summary,
    }
    return report


def _ratio(numerator: int, denominator: int) -> str:
    if denominator == 0:
        return f"{numerator}/{denominator} (unavailable)"
    value = Fraction(numerator, denominator)
    return f"{numerator}/{denominator} ({float(value):.1%})"


def _number(value: Any) -> str:
    if value is None:
        return "NA"
    if isinstance(value, dict):
        value = Fraction(value["numerator"], value["denominator"])
    return f"{float(value):.6g}" if isinstance(value, Fraction) else str(value)


def _reasons(reasons: dict, limit: int = 5) -> str:
    ordered = sorted(reasons.items(), key=lambda pair: (-pair[1], pair[0]))
    shown = ", ".join(f"{name}={count}" for name, count in ordered[:limit])
    return shown + (
        f" (+{len(ordered) - limit} more; --json)" if len(ordered) > limit else ""
    )


def _comparison_cell(name: str, cell: dict) -> str:
    scored = cell["scored"]
    if not scored["rows"]:
        return "unavailable:no_matched_rows"
    conditional = scored["conditional"]
    failures = []
    if not scored["buy"] or not scored["sell"]:
        failures.append("direction_missing")
    if scored["unknown"] or conditional["unknown"]:
        failures.append("unknown_x_or_predictors")
    if scored["variance_x"] is None:
        failures.append("x_unavailable")
    elif not scored["varies"]:
        failures.append("constant_x")
    if conditional["varies_beyond_M1"] is None:
        failures.append("current_x_increment_beyond_M1_unavailable")
    elif conditional["varies_beyond_M1"] is False:
        failures.append("no_current_x_increment_beyond_M1")
    if name == "K":
        lag = scored["lag_x"]
        if lag["unknown"] or lag["variance_x"] is None:
            failures.append("lag_x_unavailable")
        elif _number(lag["variance_x"]) == "0":
            failures.append("constant_lag_x")
        recency = (
            conditional.get("current_beyond_M1_and_lag"),
            conditional.get("lag_beyond_M1_and_current"),
        )
        if any(value is None for value in recency):
            failures.append("recency_contrast_unavailable")
        if any(value is False for value in recency):
            failures.append("no_recency_contrast")
    return "fail:" + ",".join(failures) if failures else "scored_variation_supported"


def _human_line(text: str) -> None:
    indent = text[: len(text) - len(text.lstrip())]
    print(fill(text, width=110, subsequent_indent=indent + "  "))


def _human_rows(session: dict) -> None:
    rows = session.get("rows", (session["row"],) if "row" in session else ())
    features = session.get("features", ())
    if "row" in session:
        features = (features,)
    if not rows:
        return
    _human_line(
        f"Rows slot={session['slot']}; NA=unavailable; prices represented in 0.1 USDT, not a native tick."
    )
    _human_line(
        "Native prices: up to 5 significant figures OR integer; BTC szDecimals=5 permits at most 1 decimal."
    )
    _human_line(
        "Inputs are frozen diagnostics, not forecasts. Quote Y is independent of F completion and F scoring."
    )
    _human_line(
        "F audit covers on-time F inputs through D only, independently of K, quote Y and right censoring."
    )
    _human_line(
        "Times/ages are ns; Work brackets witness attempts, not necessarily successful lane completion."
    )
    for row, values in zip(rows, features, strict=True):
        decision = row.decision
        masks = values["masks"]
        if decision is None:
            status = "decision_unavailable"
        elif "F" in decision.ready:
            status = "F=ready"
        elif decision.input_status == "eligible":
            state = {
                "not_completed": "suppressed",
                "late": "late",
                "unknown": "timing_unknown",
            }[decision.compute_status]
            status = f"F=eligible_but_{state}"
        else:
            status = f"F={decision.input_status}"
        _human_line(f"  j={row.j} {status}")
        if decision is not None:
            _human_line(
                f"    F compute={decision.compute_status} trigger={decision.trigger_status} "
                f"shadow={decision.shadow_status}"
            )
        _human_line(
            f"    quote Q={int(row.q)} Y={_number(values['Y']['value'])} bp "
            f"outcome={row.outcome_status}"
        )
        _human_line(f"    F audit={row.f_input_audit} J={int(row.joint)}")
        _human_line(f"    row audit={row.audit_status} quiet audit={row.quiet_audit}")
        _human_line(
            "    masks inputs/ready/scored="
            + "/".join(
                ",".join(masks[phase]) or "-" for phase in ("inputs", "ready", "scored")
            )
        )
        _human_line(
            f"    x={_number(values['x'])} lag_x={_number(values['lag_x'])} "
            + " ".join(
                f"{name}={_number(values[name]['value'])}" for name in ("g", "N0", "V0")
            )
            + " [N0 prints; V0 BTC]"
        )
        _human_line(
            f"    spread={_number(values['spread']['value'])} "
            f"lagged_return={_number(values['lagged_return']['value'])} [bp]"
        )
        if decision is not None:
            point = decision.point
            age = (
                None
                if point.touch.received is None
                else point.cut - point.touch.received
            )
            previous = decision.lag_touch
            lag_age = (
                None
                if previous is None or previous.received is None
                else point.cut - STEP - previous.received
            )
            _human_line(
                f"    quote ages: current={'NA' if age is None else f'{age}ns'} "
                f"lag={'NA' if lag_age is None else f'{lag_age}ns'}"
            )
            _human_line(
                f"    D={point.cut} wake={decision.wake} "
                f"Work attempt=[{decision.lo},{decision.hi}]"
            )
            _human_line(
                f"    on-time completion evidence={','.join(decision.ready) or 'none'}; "
                f"prefix12={point.prefix[:12]} seq={point.seq}"
            )
            if decision.compute_status in ("late", "unknown"):
                _human_line(
                    "    F completion witnessed; deadline="
                    + (
                        "missed"
                        if decision.compute_status == "late"
                        else "uncertain (bracket straddles deadline)"
                    )
                )
        else:
            _human_line(
                "    quote ages: current=NA lag=NA; D/Work witnesses unavailable"
            )
        endpoints = "/".join(
            "-" if point is None else f"{point.cut}@{point.seq}"
            for point in (row.entry, row.exit)
        )
        _human_line(f"    A/exit=cut@seq:{endpoints}")
        reasons = dict.fromkeys(
            (
                *values["decision_reasons"],
                *row.reasons,
                *(
                    value["reason"]
                    for value in values.values()
                    if isinstance(value, dict) and value.get("reason")
                ),
            )
        )
        _human_line(f"    exclusions={', '.join(reasons) or 'none'}")


def _outcome_label(cell: dict) -> str:
    if cell["flat"] is None:
        return "unavailable"
    return (
        "flat; not useful for fitting"
        if cell["flat"]
        else "varied; not evidence of efficacy"
    )


def _human_interpretation(summary: dict) -> None:
    if "numerical_screens_pass" in summary:
        _human_line(
            f"Pilot numerical screens: {'PASS' if summary['numerical_screens_pass'] else 'FAIL'}; "
            f"H/K comparison_supported={summary['comparison_supported']} "
            "(support only; not permission or efficacy)."
        )
        _human_line(
            "Campaign comparison_supported requires numerical PASS plus H and K design support "
            "at ready/scored in every slot and the pool."
        )
    for name in ("H", "K"):
        cell = summary["support"][name]
        retained = cell["scored"]["triggers_retained"]
        _human_line(
            f"{name}: {_ratio(retained, summary['T'])} on-time triggers survive scoring; "
            f"comparison_support={summary['comparison_support'][name]}."
        )
        _human_line(f"  {_comparison_cell(name, cell)}")
    _human_line(
        "H = burst beyond ordinary flow; K = current versus lagged burst. "
        "Neither is M01 or a verdict on every research question."
    )
    m01 = summary["support"]["M01"]
    increment = summary["comparisons"]["M0_vs_M1"]["scored"]["predictor_increment"]
    g = m01["scored"]["trade_predictors"]["g"]
    _human_line(
        "M01: ordinary trades beyond quotes (no burst requirement); matched inputs/ready/scored="
        + "/".join(str(m01[phase]["rows"]) for phase in ("inputs", "ready", "scored"))
    )
    _human_line(
        "  M1 adds g, count and volume as a bundle, not directional attribution; "
        "g conditional on activity is separate."
    )
    _human_line(
        f"  Predictor-only scored ranks M0/M1={increment['baseline_rank']}/{increment['augmented_rank']}; "
        f"increment={increment['rank_increment']}; unknown={increment['unknown']}."
    )
    _human_line(
        f"  Signed flow g: varies={g['varies']} positive/negative/zero="
        f"{g['positive']}/{g['negative']}/{g['zero']}; unknown={g['unknown']}; "
        f"conditional increment={increment['g_conditional']['rank_increment']}."
    )
    outcome = m01["scored"]["outcome_variation"]
    _human_line(
        f"  Observed M01 Y: {_outcome_label(outcome)}; "
        f"known={outcome['known']} unknown={outcome['unknown']} zero={outcome['zero']}."
    )
    for name in ("Q", "F10", "J"):
        outcome = summary["outcome_variation"][name]
        _human_line(
            f"Observed {name} Y: {_outcome_label(outcome)}; "
            f"known={outcome['known']} unknown={outcome['unknown']} zero={outcome['zero']}."
        )
    _human_line("Target populations: Q all scheduled (known=Q; unknown=scheduled-Q).")
    _human_line("  F10 all on-time F; J audited, scored subset of F.")
    _human_line(
        "Y is descriptive after freeze: no outcome-based feature selection or gate; eligible support is not efficacy."
    )


def _survival_lines(summary: dict) -> tuple[str, ...]:
    return tuple(
        f"{side}: {_ratio(counts['O'], counts['T'])}; "
        f"{_ratio(counts['T'], counts['T'] + counts['L'])}; "
        f"{_ratio(counts['O'], counts['T'] + counts['L'])}"
        for side, counts in (("all", summary), *summary["by_side"].items())
    )


def _count_line(summary: dict) -> str:
    return " ".join(
        f"{key}={summary[key]}"
        for key in ("scheduled", "Q", "F", "J", "T", "O", "L", "U")
    )


def _human_session_groups(sessions: list[dict]) -> None:
    groups: dict[tuple[str, ...], list[int]] = {}
    for session in sessions:
        summary, provenance = session["summary"], session["provenance"]
        lines = [
            f"{session['status']} disposition={summary['status']} {_count_line(summary)}",
            f"{provenance['persistence']}; identity={provenance['identity']}; "
            f"events={provenance['events']}; inputs(e/i/u)="
            + "/".join(
                str(summary["inputs"][key])
                for key in ("eligible", "ineligible", "unknown")
            ),
            *_survival_lines(summary),
        ]
        for name in ("H", "K"):
            mask = summary["support"][name]
            scored = mask["scored"]
            phases = "/".join(
                str(mask[phase]["rows"]) for phase in ("inputs", "ready", "scored")
            )
            lines.append(
                f"{name} {phases}; buy={_ratio(scored['buy'], summary['by_side']['buy']['T'])} "
                f"sell={_ratio(scored['sell'], summary['by_side']['sell']['T'])}; "
                f"var_x={_number(scored['variance_x'])}"
            )
            lines.append(f"{name} {_comparison_cell(name, mask)}")
        groups.setdefault(tuple(lines), []).append(session["slot"])
    for lines, slots in groups.items():
        _human_line("slots=" + ",".join(map(str, slots)) + " (each):")
        for line in lines:
            _human_line("  " + line)


def _human(report: dict) -> None:
    _human_line(f"{PROTOCOL} | {report['mode']} | {report['status']}")
    summary = report["summary"]
    if summary["U"]:
        _human_line(
            f"Unresolved eligible misses: FAIL (U={summary['U']}; must be zero)."
        )
    _human_interpretation(summary)
    _human_line(
        "Synthetic only; no rights, hardware qualification or activation authority."
    )
    failures: dict[str, list[str]] = {}
    for session in report["sessions"]:
        for issue in session["issues"]:
            failures.setdefault(issue, []).append(str(session["slot"]))
    if failures:
        _human_line("hard failures:")
        for reason, slots in sorted(failures.items()):
            _human_line(f"  {reason} [slots {','.join(slots)}]")
    _human_line(
        "Survival all/buy/sell: O/T scored/on-time; T/(T+L) on-time/resolved; O/(T+L) combined."
    )
    _human_line(
        "Slot H/K: inputs/ready/scored; buy/sell retained directional T; variance x."
    )
    _human_session_groups(report["sessions"])
    if report["campaign"]:
        _human_line("pool: " + _count_line(summary))
        for line in _survival_lines(summary):
            _human_line("  " + line)
        consistency = report["sessions"][0]["provenance"]["scenario_consistency"]
        if consistency is not None:
            _human_line(
                f"Scenario consistency (authored session labels, not independent proof): {consistency}"
            )
    _human_line(
        "Key exclusions (overlap): " + (_reasons(summary["reasons_overlap"]) or "none")
    )
    _human_line(
        "Input states: "
        + ", ".join(f"{name}={count}" for name, count in summary["inputs"].items())
    )
    _human_line(
        f"Unresolved eligible misses U={summary['U']}; unknown inputs are separate, not zero flow."
    )
    _human_line(
        "always_fresh_sensitivity: age-only inter-cut receipt staleness; "
        "not continuous two-sided liquidity."
    )
    _human_line("Comparison-input masks only; no forecasts were fitted or produced.")
    _human_line(
        "input support  inputs ready scored  scored buy/sell/nontrigger/unknown  retained T  variance x"
    )
    for name, cell in summary["support"].items():
        inputs, ready, scored = (cell[phase] for phase in ("inputs", "ready", "scored"))
        distribution = "/".join(
            str(scored[key]) for key in ("buy", "sell", "nontrigger", "unknown")
        )
        _human_line(
            f"{name:<14} {inputs['rows']:>6} {ready['rows']:>5} {scored['rows']:>6} "
            f"{distribution:>35} {_ratio(scored['triggers_retained'], summary['T']):>21} "
            f"{_number(scored['variance_x'])}"
        )
    forgone = summary["quote_only_forgone"]
    _human_line(
        "Quote-only forgone inputs/ready/scored="
        + "/".join(
            str(forgone[phase]["rows"]) for phase in ("inputs", "ready", "scored")
        )
    )
    for session in report["sessions"]:
        _human_rows(session)
    _human_line(
        "--json exposes exact full diagnostics/provenance; --row J / --rows inspects frozen rows (not forecasts)."
    )


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    machine = "--json" in arguments
    try:
        args = _parser().parse_args(arguments)
        report = _report(args)
    except _UsageError as exc:
        error = str(exc)  # Only constant, locally authored reason codes.
        code = 2
    except EvidenceError:
        error, code = "evidence_invalid", 1
    except (OSError, ValueError):
        # Never expose exception messages, paths, source bytes or identifiers.
        error, code = "storage_unavailable", 1
    else:
        if args.json:
            print(canonical(report).decode("ascii"))
        else:
            _human(report)
        return 1 if report["status"] == "hard_fail" else 0
    if machine:
        print(
            canonical(
                {
                    "protocol": PROTOCOL,
                    "status": "error",
                    "error": error,
                    "boundary": _BOUNDARY,
                }
            ).decode("ascii")
        )
    else:
        print(f"{PROTOCOL}: {error}", file=sys.stderr)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
