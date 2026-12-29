"""Public offline CLI boundaries, using authored fixtures and temporary ledgers."""

from __future__ import annotations

from dataclasses import replace
from fractions import Fraction
from itertools import takewhile
import json

import pytest

from src.workstation.f10.replay import replay
from src.workstation.f10.schema import (
    MS,
    SECOND,
    Delivery,
    Health,
    Plan,
    ProducerEnd,
    Review,
    Work,
    canonical,
    witnessed,
)
from tools import qualify_flow
from tools.flow_fixtures import book, fixture


def test_unstarted_json_is_stable_and_does_not_invent_selected_decision(capsys):
    arguments = ["--scenario", "unstarted", "--slot", "4", "--row", "359", "--json"]
    assert qualify_flow.main(arguments) == 1
    first = capsys.readouterr()
    assert qualify_flow.main(arguments) == 1
    second = capsys.readouterr()
    assert first == second
    assert not first.err
    result = json.loads(first.out)
    assert first.out == canonical(result).decode("ascii") + "\n"
    assert result["status"] == "hard_fail"
    assert result["issues"]
    session = result["sessions"][0]
    assert session["plan"]["slot"] == 4
    assert session["row"]["j"] == 359
    assert session["row"]["decision"] is None
    assert session["row"]["y"] is None
    assert session["row"]["reasons"]
    assert session["features"]["g"]["value"] is None
    assert session["features"]["N0"]["value"] is None
    assert session["features"]["V0"]["value"] is None
    assert session["features"]["Y"]["value"] is None
    assert session["features"]["g"]["reason"] == "decision_unavailable"
    assert session["summary"]["scheduled"] == 360
    assert session["summary"]["Q"] == 0
    outcomes = session["summary"]["outcome_variation"]
    assert outcomes["Q"]["known"] == session["summary"]["Q"]
    assert outcomes["Q"]["unknown"] == (
        session["summary"]["scheduled"] - session["summary"]["Q"]
    )
    for name in ("F10", "J"):
        assert outcomes[name]["known"] == outcomes[name]["unknown"] == 0
    assert session["summary"]["T"] == session["summary"]["O"] == 0
    assert session["provenance"]["persistence"] == "not_recorded"
    assert session["provenance"]["sealed"] is None
    assert result["boundary"]["collection_authorized"] is False
    assert result["boundary"]["hardware_qualified"] is False


def test_campaign_keeps_all_five_failed_slots_and_all_unavailable_rows(capsys):
    assert (
        qualify_flow.main(
            [
                "--scenario",
                "failed-start",
                "--campaign",
                "--rows",
                "--json",
            ]
        )
        == 1
    )
    result = json.loads(capsys.readouterr().out)
    assert result["campaign"] is True
    assert result["summary"]["scheduled"] == 1800
    assert result["summary"]["numerical_screens_pass"] is False
    assert result["summary"]["comparison_supported"] is False
    assert [session["plan"]["slot"] for session in result["sessions"]] == list(range(5))
    assert len({session["plan"]["session"] for session in result["sessions"]}) == 5
    assert "sessions" not in result["summary"]
    for session in result["sessions"]:
        assert session["status"] == "hard_fail"
        assert [row["j"] for row in session["rows"]] == list(range(360))
        assert all(
            row["decision"] is None and row["y"] is None for row in session["rows"]
        )


def test_late_trigger_remains_shadow_and_right_censored_in_cli(capsys):
    assert (
        qualify_flow.main(
            [
                "--scenario",
                "late",
                "--row",
                "359",
                "--json",
            ]
        )
        == 0
    )
    result = json.loads(capsys.readouterr().out)
    summary = result["summary"]
    assert (summary["T"], summary["O"], summary["L"]) == (20, 20, 30)
    row = result["sessions"][0]["row"]
    assert row["outcome_status"] == "right_censored"
    assert row["y"] is None
    assert row["decision"]["compute_status"] == "late"
    assert row["decision"]["trigger_status"] == "unclassified"
    assert row["decision"]["shadow_status"] in {"buy", "sell"}
    assert row["decision"]["reasons"]
    assert row["decision"]["point"]["prefix"]
    features = result["sessions"][0]["features"]
    current = row["decision"]["bins"][-1]
    expected_g = Fraction(
        current["buy"] - current["sell"], current["buy"] + current["sell"]
    )
    assert features["g"]["value"] == {
        "numerator": expected_g.numerator,
        "denominator": expected_g.denominator,
    }
    assert features["N0"]["value"] == current["count"]
    assert features["N0"]["unit"] == "prints"
    expected_volume = Fraction(current["buy"] + current["sell"], 100_000)
    assert features["V0"]["value"] == {
        "numerator": expected_volume.numerator,
        "denominator": expected_volume.denominator,
    }
    assert features["V0"]["unit"] == "BTC"
    assert features["x"] is None
    assert features["lag_x"] == row["decision"]["lag_x"]
    assert features["Y"]["value"] is None
    assert features["Y"]["reason"] == "right_censored"
    assert features["f_input_audit"] == "not_applicable"
    assert features["quiet_audit"] == "not_applicable"
    touch = row["decision"]["point"]["touch"]
    previous = row["decision"]["lag_touch"]
    expected_spread = Fraction(
        20_000 * (touch["ask"] - touch["bid"]), touch["ask"] + touch["bid"]
    )
    expected_return = Fraction(
        10_000 * (touch["ask"] + touch["bid"] - previous["ask"] - previous["bid"]),
        previous["ask"] + previous["bid"],
    )
    for name, value in (
        ("spread", expected_spread),
        ("lagged_return", expected_return),
    ):
        assert features[name]["value"] == {
            "numerator": value.numerator,
            "denominator": value.denominator,
        }
    assert features["interpretation"] == "frozen_input_diagnostics_not_forecasts"
    for name in ("M0", "M1", "M2", "M01", "H", "K"):
        cell = summary["support"][name]
        assert "variance_x" in cell["ready"]
        assert "trigger_share" in cell["scored"]


@pytest.mark.parametrize(
    "arguments",
    [
        [],
        ["--scenario", "private-recording-secret"],
        ["--scenario", "unstarted", "--slot", "5"],
        ["--scenario", "unstarted", "--slot", "-1"],
        ["--scenario", "unstarted", "--row", "360"],
        ["--scenario", "unstarted", "--row", "-1"],
        ["--scenario", "unstarted", "--row", "private-recording-secret"],
        ["--scenario", "unstarted", "--rows", "--row", "0"],
        ["--scenario", "unstarted", "--campaign", "--slot", "0"],
        ["--inspect", "private-recording-secret", "--scenario", "unstarted"],
        ["--inspect", "private-recording-secret", "--campaign"],
        ["--inspect", "private-recording-secret", "--slot", "0"],
        ["--inspect", "private-recording-secret", "--record", "other-secret"],
        ["--scenario", "unstarted", "--unexpected-private-recording-secret"],
    ],
)
def test_invalid_arguments_are_private_and_machine_readable(arguments, capsys):
    assert qualify_flow.main([*arguments, "--json"]) == 2
    output = capsys.readouterr()
    assert not output.err
    assert "private-recording-secret" not in output.out
    assert "other-secret" not in output.out
    result = json.loads(output.out)
    assert result["status"] == "error"
    assert result["error"] in {"invalid_arguments", "incompatible_arguments"}


def test_existing_record_directory_is_never_overwritten(tmp_path, capsys):
    destination = tmp_path / "private-output"
    destination.mkdir()
    witness = destination / "retained"
    witness.write_bytes(b"unrelated-private-content")
    assert (
        qualify_flow.main(
            [
                "--scenario",
                "unstarted",
                "--record",
                str(destination),
                "--json",
            ]
        )
        == 2
    )
    output = capsys.readouterr()
    assert json.loads(output.out)["error"] == "destination_exists"
    assert str(destination) not in output.out
    assert "unrelated-private-content" not in output.out
    assert witness.read_bytes() == b"unrelated-private-content"
    assert tuple(destination.iterdir()) == (witness,)


def test_record_rejects_checkout_destination_even_through_alias(tmp_path, capsys):
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    (checkout / ".git").write_text("gitdir: private-control-data\n")
    alias = tmp_path / "alias"
    alias.symlink_to(checkout, target_is_directory=True)
    destination = alias / "new-ledger"
    assert (
        qualify_flow.main(
            [
                "--scenario",
                "unstarted",
                "--record",
                str(destination),
                "--json",
            ]
        )
        == 2
    )
    output = capsys.readouterr()
    assert json.loads(output.out)["error"] == "destination_inside_checkout"
    assert str(tmp_path) not in output.out
    assert "private-control-data" not in output.out
    assert not destination.exists()


def test_inspection_failure_does_not_expose_path_or_write_files(tmp_path, capsys):
    directory = tmp_path / "sensitive-ledger"
    directory.mkdir()
    assert qualify_flow.main(["--inspect", str(directory), "--json"]) == 1
    output = capsys.readouterr()
    assert not output.err
    assert str(directory) not in output.out
    assert "sensitive-ledger" not in output.out
    assert json.loads(output.out)["status"] == "error"
    assert not tuple(directory.iterdir())


def test_missing_campaign_slot_retains_unknown_schedule_without_repair(
    tmp_path, capsys
):
    directory = tmp_path / "campaign"
    directory.mkdir()
    (directory / "slot-0").mkdir()
    assert qualify_flow.main(["--inspect", str(directory), "--rows", "--json"]) == 1
    output = capsys.readouterr()
    result = json.loads(output.out)
    assert result["status"] == "hard_fail"
    assert result["summary"]["scheduled"] == 1800
    assert result["summary"]["comparison_supported"] is False
    assert result["summary"]["numerical_screens_pass"] is False
    assert "campaign_slot_missing" in result["issues"]
    assert "campaign_slot_unreadable" in result["issues"]
    for session in result["sessions"]:
        assert session["provenance"]["identity"] == "unknown"
        assert session["plan"] == {"slot": session["slot"], "status": "unknown"}
        assert session["scope"] is None
        assert session["provenance"]["prefix"] is None
        assert session["provenance"]["events"] is None
        assert session["summary"]["status"] == "unknown"
        assert "unstarted" not in session["summary"]["issues"]
        assert [row["j"] for row in session["rows"]] == list(range(360))
        assert all(
            row["decision"] is None and row["y"] is None for row in session["rows"]
        )
    assert str(directory) not in output.out
    assert {child.name for child in directory.iterdir()} == {"slot-0"}

    assert qualify_flow.main(["--inspect", str(directory), "--row", "0"]) == 1
    human = capsys.readouterr().out
    assert "disposition=unknown" in human
    assert "identity=unknown" in human
    assert "disposition=unstarted" not in human
    assert "unavailable-slot-" not in human
    assert "prefix12=" not in human
    assert max(map(len, human.splitlines())) <= 110


def test_inspection_preserves_planned_failed_slot_evidence(tmp_path, capsys):
    directory = tmp_path / "recorded"
    assert (
        qualify_flow.main(
            [
                "--scenario",
                "unstarted",
                "--record",
                str(directory),
                "--rows",
                "--json",
            ]
        )
        == 1
    )
    recorded = json.loads(capsys.readouterr().out)
    before = {
        path.name: (path.read_bytes(), path.stat().st_mtime_ns)
        for path in directory.iterdir()
        if path.is_file()
    }
    assert qualify_flow.main(["--inspect", str(directory), "--rows", "--json"]) == 1
    output = capsys.readouterr()
    inspected = json.loads(output.out)
    first, second = recorded["sessions"][0], inspected["sessions"][0]
    assert first["plan"] == second["plan"]
    assert first["provenance"]["prefix"] == second["provenance"]["prefix"]
    assert [row["j"] for row in second["rows"]] == list(range(360))
    assert all(row["decision"] is None and row["y"] is None for row in second["rows"])
    assert first["summary"]["scheduled"] == second["summary"]["scheduled"] == 360
    assert first["summary"]["T"] == second["summary"]["T"] == 0
    assert inspected["mode"] == "inspect"
    assert '"raw":' not in output.out
    assert str(directory) not in output.out
    assert {
        path.name: (path.read_bytes(), path.stat().st_mtime_ns)
        for path in directory.iterdir()
        if path.is_file()
    } == before


def test_human_output_distinguishes_hard_failure_and_undefined_survival(capsys):
    assert qualify_flow.main(["--scenario", "unstarted"]) == 1
    output = capsys.readouterr()
    assert not output.err
    assert "hard_fail" in output.out
    assert "hard failures:" in output.out
    assert "Observed Q Y: unavailable; known=0 unknown=360 zero=0." in output.out
    for name in ("F10", "J"):
        assert (
            f"Observed {name} Y: unavailable; known=0 unknown=0 zero=0." in output.out
        )
    assert (
        "Target populations: Q all scheduled (known=Q; unknown=scheduled-Q)."
        in output.out
    )
    assert "0/0 (unavailable)" in output.out
    assert "input support" in output.out
    assert "no forecasts were fitted or produced" in output.out
    assert "Unresolved eligible misses" in output.out
    assert "no rights" in output.out
    assert "activation authority" in output.out


def test_human_argument_error_does_not_echo_private_values(capsys):
    assert qualify_flow.main(["--scenario", "private-secret"]) == 2
    output = capsys.readouterr()
    assert not output.out
    assert "private-secret" not in output.err
    assert "invalid_arguments" in output.err


def test_human_selected_row_is_compact_and_preserves_unavailable_evidence(capsys):
    assert qualify_flow.main(["--scenario", "unstarted", "--row", "359"]) == 1
    output = capsys.readouterr().out
    assert "j=359 decision_unavailable" in output
    assert "masks inputs/ready/scored=-/-/-" in output
    assert "lagged_return=NA" in output
    assert "Y=NA" in output
    assert "quote ages: current=NA lag=NA; D/Work witnesses unavailable" in output
    assert "NAns" not in output
    assert "not a native tick" in output
    assert "5 significant figures OR integer" in output
    assert '"decision":' not in output
    assert max(map(len, output.splitlines())) <= 110


def test_human_all_rows_are_compact_not_nested_json(capsys):
    assert qualify_flow.main(["--scenario", "unstarted", "--rows"]) == 1
    output = capsys.readouterr().out
    row_lines = [line for line in output.splitlines() if line.startswith("  j=")]
    assert [int(line.split()[0][2:]) for line in row_lines] == list(range(360))
    assert all("decision_unavailable" in line for line in row_lines)
    assert output.count("Y=NA") == 360
    assert '"numerator":' not in output
    assert max(map(len, output.splitlines())) <= 110


def test_human_campaign_discloses_per_slot_retention_and_comparison_failure(capsys):
    assert qualify_flow.main(["--scenario", "unstarted", "--campaign"]) == 1
    output = capsys.readouterr().out
    assert "pool" in output
    assert "inputs ready scored" in output
    assert "slots=0,1,2,3,4 (each):" in output
    for side in ("buy", "sell"):
        assert (
            f"{side}: 0/0 (unavailable); 0/0 (unavailable); 0/0 (unavailable)" in output
        )
    for mask in ("H", "K"):
        assert f"{mask} 0/0/0; buy=0/0 (unavailable) sell=0/0 (unavailable)" in output
    assert "Observed M01 Y: unavailable; known=0 unknown=0 zero=0" in output
    assert "unavailable:no_matched_rows" in output
    assert "constant_x" not in output
    assert "no_recency_contrast" not in output
    assert "comparison_supported=False" in output
    assert max(map(len, output.splitlines())) <= 110


def test_human_campaign_keeps_combined_directional_attrition(capsys):
    assert qualify_flow.main(["--scenario", "combined", "--campaign"]) == 0
    output = capsys.readouterr().out
    lines = output.splitlines()
    repeated = output.split("slots=0,1,2,3 (each):", 1)[1]
    first_group, last = repeated.split("slots=4 (each):", 1)
    last_group, pooled = last.split("pool:", 1)
    for side in ("buy", "sell"):
        assert f"{side}: 81/90 (90.0%); 90/100 (90.0%); 81/100 (81.0%)" in pooled
        assert f"{side}: 16/18 (88.9%); 18/20 (90.0%); 16/20 (80.0%)" in first_group
        assert f"{side}: 17/18 (94.4%); 18/20 (90.0%); 17/20 (85.0%)" in last_group
    for group in (first_group, last_group):
        for mask in ("H", "K"):
            assert f"{mask} " in group
            assert "buy=" in group and "sell=" in group
    assert "Pilot numerical screens: PASS" in output
    assert "support only; not permission or efficacy" in output
    assert max(map(len, lines)) <= 110


@pytest.mark.parametrize(
    ("scenario", "h_retained"),
    [("lag-trap", "0/100 (0.0%)"), ("recency-trap", "100/100 (100.0%)")],
)
def test_human_leads_with_passing_pilots_and_failed_comparison(
    scenario, h_retained, capsys
):
    assert qualify_flow.main(["--scenario", scenario, "--campaign"]) == 0
    output = capsys.readouterr().out
    interpretation, details = output.split("Survival all/buy/sell:", 1)
    interpretation = " ".join(interpretation.split())
    assert (
        "Pilot numerical screens: PASS; H/K comparison_supported=False"
        in interpretation
    )
    assert (
        "requires numerical PASS plus H and K design support at ready/scored "
        "in every slot and the pool" in interpretation
    )
    assert f"H: {h_retained} on-time triggers survive scoring" in interpretation
    assert "K: 0/100 (0.0%) on-time triggers survive scoring" in interpretation
    assert (
        "M01: ordinary trades beyond quotes (no burst requirement); matched inputs/ready/scored="
        in interpretation
    )
    assert "Predictor-only scored ranks M0/M1=" in interpretation
    assert "Observed M01 Y: flat; not useful for fitting" in interpretation
    assert "no outcome-based feature selection or gate" in interpretation
    assert "eligible support is not efficacy" in interpretation
    assert "slots=0,1,2,3,4 (each):" in details
    assert "no forecasts were fitted or produced" in details
    assert max(map(len, output.splitlines())) <= 110


def test_human_reports_ordinary_flow_variation_without_claiming_useful_fit(capsys):
    assert qualify_flow.main(["--scenario", "cold"]) == 0
    output = capsys.readouterr().out
    assert (
        "M01: ordinary trades beyond quotes (no burst requirement); "
        "matched inputs/ready/scored=358/358/357" in " ".join(output.split())
    )
    assert max(map(len, output.splitlines())) <= 110
    assert "Predictor-only scored ranks M0/M1=1/4; increment=3; unknown=0" in output
    assert "Signed flow g: varies=True" in output
    assert "conditional increment=1" in output
    assert "as a bundle, not directional attribution" in output
    assert "Observed Q Y: flat" in output
    assert "Observed F10 Y: flat" in output
    assert "Observed J Y: flat" in output
    assert (
        "Target populations: Q all scheduled (known=Q; unknown=scheduled-Q)." in output
    )
    assert "F10 all on-time F; J audited, scored subset of F" in output
    assert "age-only inter-cut receipt staleness" in output
    assert "not continuous two-sided liquidity" in " ".join(output.split())
    assert (
        "Observed M01 Y: flat; not useful for fitting; known=357 unknown=0 zero=357"
        in output
    )
    assert "no outcome-based feature selection or gate" in output
    assert "no forecasts were fitted or produced" in output


@pytest.mark.parametrize(
    ("increment", "current", "lag", "expected"),
    [
        (True, True, True, "scored_variation_supported"),
        (False, True, True, "fail:no_current_x_increment_beyond_M1"),
        (None, True, True, "fail:current_x_increment_beyond_M1_unavailable"),
        (True, False, True, "fail:no_recency_contrast"),
        (True, None, True, "fail:recency_contrast_unavailable"),
        (
            False,
            None,
            False,
            "fail:no_current_x_increment_beyond_M1,"
            "recency_contrast_unavailable,no_recency_contrast",
        ),
    ],
)
def test_comparison_diagnosis_separates_current_increment_and_recency(
    increment, current, lag, expected
):
    cell = {
        "scored": {
            "rows": 2,
            "buy": 1,
            "sell": 1,
            "unknown": 0,
            "variance_x": Fraction(1),
            "varies": True,
            "lag_x": {"unknown": 0, "variance_x": Fraction(1)},
            "conditional": {
                "unknown": 0,
                "varies_beyond_M1": increment,
                "current_beyond_M1_and_lag": current,
                "lag_beyond_M1_and_current": lag,
            },
        }
    }
    assert qualify_flow._comparison_cell("K", cell) == expected


def test_human_race_separates_quote_score_from_suppressed_f(capsys):
    arguments = ["--scenario", "race", "--row", "13"]
    assert qualify_flow.main([*arguments, "--json"]) == 0
    result = json.loads(capsys.readouterr().out)
    row = result["sessions"][0]["row"]
    assert row["q"] is True
    assert row["y"] is not None
    assert row["joint"] is False
    assert row["audit_status"] == "supported"
    assert row["decision"]["input_status"] == "eligible"
    assert row["decision"]["compute_status"] == "not_completed"
    assert row["decision"]["ready"] == ["M0"]
    assert row["scored"] == ["M0"]

    assert qualify_flow.main(arguments) == 0
    output = capsys.readouterr().out
    assert "j=13 F=eligible_but_suppressed" in output
    assert "F compute=not_completed trigger=unclassified shadow=sell" in output
    assert "quote Q=1 Y=" in output
    assert "F audit=not_applicable J=0" in output
    assert "F audit=supported" not in output
    assert "quote ages: current=400000000ns lag=400000000ns" in output
    assert "Work attempt=[130050000000,130050000000]" in output
    assert "on-time completion evidence=M0;" in output
    assert "done=[" not in output
    assert "F completion witnessed" not in output
    assert max(map(len, output.splitlines())) <= 110


@pytest.mark.parametrize(
    ("scenario", "j", "status", "audit", "completion"),
    [
        ("cold", 13, "ready", "supported", "F,M0,M1,M2,K"),
        ("cold", 359, "ready", "supported", "F,M0,M1,M2,K"),
        ("combined", 15, "ready", "supported", "F,M0,M1,M2,K"),
        ("late", 359, "eligible_but_late", "not_applicable", "none"),
    ],
)
def test_human_row_distinguishes_on_time_and_late_completion(
    scenario, j, status, audit, completion, capsys
):
    assert qualify_flow.main(["--scenario", scenario, "--row", str(j)]) == 0
    output = capsys.readouterr().out
    assert f"j={j} F={status}" in output
    assert f"F audit={audit}" in output
    assert f"on-time completion evidence={completion};" in output
    assert "Work attempt=[" in output
    assert "done=[" not in output
    if scenario == "late":
        assert "F completion witnessed; deadline=missed" in output
    if j == 359:
        assert "quote Q=0 Y=NA bp outcome=right_censored" in output
        assert f"F audit={audit} J=0" in output
    if scenario == "combined":
        assert "F audit=supported J=1" in output
        assert "row audit=impaired" in output
    assert "quiet audit=" in output
    assert max(map(len, output.splitlines())) <= 110


def test_recorded_fixture_preserves_complete_corpus_and_frozen_row(tmp_path, capsys):
    directory = tmp_path / "private-cold-ledger"
    arguments = ["--scenario", "cold", "--row", "13", "--json"]
    assert qualify_flow.main(arguments) == 0
    simulated = json.loads(capsys.readouterr().out)
    assert qualify_flow.main([*arguments, "--record", str(directory)]) == 0
    output = capsys.readouterr().out
    recorded = json.loads(output)
    session = recorded["sessions"][0]
    assert session["ledger"]["sealed"] is True
    assert session["issues"] == []
    assert session["features"]["f_input_audit"] == "supported"
    assert session["features"]["quiet_audit"] == "not_applicable"
    assert session["summary"] == simulated["sessions"][0]["summary"]
    assert session["row"] == simulated["sessions"][0]["row"]
    assert (session["summary"]["F"], session["summary"]["J"]) == (354, 353)
    assert session["summary"]["T"] == session["summary"]["O"] == 20
    assert str(directory) not in output
    assert (
        qualify_flow.main(["--inspect", str(directory), "--row", "13", "--json"]) == 0
    )
    inspected = json.loads(capsys.readouterr().out)["sessions"][0]
    assert inspected["ledger"]["sealed"] is True
    assert inspected["row"] == session["row"]
    assert inspected["summary"] == session["summary"]


@pytest.mark.parametrize("ambiguous", [False, True])
def test_lag_diagnostic_uses_frozen_inputs_not_touch_or_completion(ambiguous):
    events = [
        Health(0, 0, "book", 1, 1, "open"),
        *(
            Health(t * SECOND, t * SECOND, "book", 1, seq, "renew")
            for seq, t in enumerate((3, 6, 9), start=2)
        ),
        book(9 * SECOND + 600 * MS, 1),
        Health(
            10 * SECOND - int(ambiguous),
            10 * SECOND + int(ambiguous),
            "book",
            1,
            5,
            "renew",
        ),
        *(
            Health(t * SECOND, t * SECOND, "book", 1, seq, "renew")
            for seq, t in enumerate((13, 16, 19), start=6)
        ),
        book(19 * SECOND + 600 * MS, 2, bid="64010", ask="64012"),
        Work(
            20 * SECOND + 250 * MS,
            20 * SECOND + 250 * MS,
            2,
            20 * SECOND + 20 * MS,
            lanes=("M0",),
        ),
    ]
    row = replay(Plan(), events).rows[2]
    assert row.decision is not None
    assert row.decision.lag_touch is not None
    assert row.decision.lag_touch.reason is None
    assert row.decision.point.book.reason is None
    assert "M0" not in row.decision.ready
    features = qualify_flow._row_features(row)
    assert "price_tick_USDT" not in features
    assert features["price_unit_USDT"] == Fraction(1, 10)
    assert features["masks"]["inputs"] == row.decision.inputs
    if ambiguous:
        assert "M0" not in row.decision.inputs
        assert features["lagged_return"]["value"] is None
        assert features["lagged_return"]["reason"] == "lag_quote_input_unavailable"
    else:
        assert "M0" in row.decision.inputs
        assert features["lagged_return"]["value"] == Fraction(100_000, 64_001)
        assert features["lagged_return"]["reason"] is None


def test_partial_campaign_preserves_verified_trigger_and_sibling_rows(tmp_path, capsys):
    directory = tmp_path / "private-campaign"
    directory.mkdir()
    plan, events = fixture("cold", 0)
    qualify_flow.record(
        directory / "slot-0",
        plan,
        takewhile(lambda event: event.hi < 132 * SECOND, events),
        pull=True,
    )
    consumer = directory / "slot-0" / "consumer.bin"
    data = consumer.read_bytes()
    consumer.write_bytes(data[:-1])
    other_plan, other_events = fixture("unstarted", 2)
    qualify_flow.record(directory / "slot-2", other_plan, other_events, pull=True)
    assert qualify_flow.main(["--inspect", str(directory), "--rows", "--json"]) == 1
    output = capsys.readouterr().out
    result = json.loads(output)
    assert result["status"] == "hard_fail"
    assert result["summary"]["scheduled"] == 1800
    assert result["summary"]["numerical_screens_pass"] is False
    sessions = result["sessions"]
    assert [len(session["rows"]) for session in sessions] == [360] * 5
    assert sessions[0]["provenance"]["persistence"] == "quarantined_prefix"
    assert sessions[0]["summary"]["T"] == 1
    assert sessions[0]["summary"]["J"] == sessions[0]["summary"]["O"] == 0
    assert sessions[0]["rows"][13]["decision"]["trigger_status"] == "sell"
    assert sessions[2]["plan"]["session"] == other_plan.session
    assert sessions[2]["provenance"]["identity"] == "evidenced"
    assert sessions[1]["provenance"]["identity"] == "unknown"
    assert sessions[1]["summary"]["status"] == "unknown"
    assert sessions[2]["summary"]["status"] == "unstarted"
    assert "campaign_scenario_mismatch" in result["issues"]
    assert "campaign_scenario_unknown" in result["issues"]
    assert str(directory) not in output
    assert consumer.read_bytes() == data[:-1]


def test_invalid_slot_file_does_not_reclassify_single_ledger(tmp_path, capsys):
    directory = tmp_path / "single-ledger"
    plan, events = fixture("unstarted", 3)
    qualify_flow.record(directory, plan, events, pull=True)
    (directory / "slot-0").write_text("private-noncampaign-data")
    assert qualify_flow.main(["--inspect", str(directory), "--row", "1", "--json"]) == 1
    output = capsys.readouterr().out
    result = json.loads(output)
    assert result["campaign"] is False
    assert len(result["sessions"]) == 1
    assert result["sessions"][0]["plan"]["slot"] == 3
    assert result["sessions"][0]["row"]["j"] == 1
    assert "private-noncampaign-data" not in output


@pytest.mark.parametrize("root_ledger", [False, True])
def test_root_plan_cannot_hide_campaign_siblings(root_ledger, tmp_path, capsys):
    directory = tmp_path / "campaign"
    if root_ledger:
        plan, events = fixture("unstarted", 0)
        qualify_flow.record(directory, plan, events, pull=True)
    else:
        directory.mkdir()
        (directory / "plan.json").write_bytes(b"")
    for slot in range(5):
        plan, events = fixture("unstarted", slot)
        qualify_flow.record(directory / f"slot-{slot}", plan, events, pull=True)

    assert qualify_flow.main(["--inspect", str(directory), "--rows", "--json"]) == 1
    report = json.loads(capsys.readouterr().out)
    assert report["campaign"] is True
    assert report["summary"]["scheduled"] == 1800
    assert "campaign_layout_invalid" in report["issues"]
    assert [session["slot"] for session in report["sessions"]] == list(range(5))
    for slot, session in enumerate(report["sessions"]):
        assert session["plan"]["session"] == f"f10-unstarted-{slot}"
        assert session["summary"]["status"] == "unstarted"
        assert [row["j"] for row in session["rows"]] == list(range(360))


@pytest.mark.parametrize("unreadable", [False, True])
def test_lost_slot_plan_has_unknown_disposition_not_unstarted(
    unreadable, tmp_path, capsys
):
    directory = tmp_path / "campaign"
    directory.mkdir()
    for slot in range(5):
        plan, events = fixture("unstarted", slot)
        qualify_flow.record(directory / f"slot-{slot}", plan, events, pull=True)
    lost = directory / "slot-2" / "plan.json"
    if unreadable:
        lost.write_bytes(b"private-malformed-plan")
    else:
        lost.unlink()

    assert qualify_flow.main(["--inspect", str(directory), "--rows", "--json"]) == 1
    output = capsys.readouterr().out
    report = json.loads(output)
    unknown = report["sessions"][2]
    assert unknown["plan"] == {"slot": 2, "status": "unknown"}
    assert unknown["summary"]["status"] == "unknown"
    assert "unstarted" not in unknown["summary"]["issues"]
    assert unknown["scope"] is None
    assert unknown["provenance"]["identity"] == "unknown"
    assert unknown["provenance"]["prefix"] is None
    assert unknown["provenance"]["events"] is None
    assert [row["j"] for row in unknown["rows"]] == list(range(360))
    assert all(row["decision"] is None for row in unknown["rows"])
    assert report["sessions"][1]["summary"]["status"] == "unstarted"
    assert report["summary"]["scheduled"] == 1800
    assert report["summary"]["numerical_screens_pass"] is False
    assert report["summary"]["comparison_supported"] is False
    assert "campaign_scenario_unknown" in report["issues"]
    assert "private-malformed-plan" not in output
    assert str(directory) not in output


@pytest.mark.parametrize("substitution", ["session", "epoch", "scenario"])
def test_campaign_rejects_unknown_membership_and_scenario_substitution(
    substitution, tmp_path, capsys
):
    directory = tmp_path / "campaign"
    directory.mkdir()
    for slot in range(5):
        name = (
            "failed-start" if substitution == "scenario" and slot == 2 else "unstarted"
        )
        plan, events = fixture(name, slot)
        if slot == 2 and substitution == "session":
            plan = replace(plan, session="unrelated-session")
        elif slot == 2 and substitution == "epoch":
            plan = replace(plan, epoch=2)
        qualify_flow.record(directory / f"slot-{slot}", plan, events, pull=True)

    assert qualify_flow.main(["--inspect", str(directory), "--json"]) == 1
    report = json.loads(capsys.readouterr().out)
    issue = (
        "campaign_scenario_mismatch"
        if substitution == "scenario"
        else "campaign_scenario_unknown"
    )
    assert issue in report["issues"]
    assert issue in report["summary"]["issues"]
    assert report["summary"]["scheduled"] == 1800
    assert report["summary"]["numerical_screens_pass"] is False
    assert report["summary"]["comparison_supported"] is False
    assert report["sessions"][2]["provenance"]["identity"] == "evidenced"
    assert report["sessions"][2]["provenance"]["scenario_consistency"] == (
        "mixed" if substitution == "scenario" else "unresolved"
    )


@pytest.mark.parametrize("mode", ["inspect", "record"])
@pytest.mark.parametrize("machine", [False, True])
def test_failed_home_expansion_is_private(mode, machine, capsys):
    private = "~tapephase-missing-home-qualification-user/private-ledger"
    arguments = (
        ["--inspect", private]
        if mode == "inspect"
        else ["--scenario", "unstarted", "--record", private]
    )
    assert qualify_flow.main([*arguments, *(["--json"] if machine else [])]) == 2
    output = capsys.readouterr()
    assert private not in output.out + output.err
    assert "Traceback" not in output.out + output.err
    if machine:
        assert not output.err
        assert json.loads(output.out)["error"] == "home_unavailable"
    else:
        assert not output.out
        assert "home_unavailable" in output.err


@pytest.mark.parametrize("active", [False, True])
def test_flow_explanation_withholds_unwitnessed_bin_quantities(active):
    plan, events = fixture("cold")
    changed = []
    sequence = ordinal = 0
    for event in takewhile(lambda event: event.hi < 111 * SECOND, events):
        if isinstance(event, Health) and event.channel == "tape":
            if event.kind == "renew" and 93 * SECOND <= event.lo < 105 * SECOND:
                continue
            sequence += 1
            event = replace(event, seq=sequence)
        elif isinstance(event, Delivery) and event.channel == "tape":
            if not active and 100 * SECOND <= event.lo < 110 * SECOND:
                continue
            ordinal += 1
            event = replace(event, ordinal=ordinal)
        changed.append(event)
    row = replay(plan, changed).rows[11]
    assert row.decision is not None
    assert row.decision.point.tape.reason is None
    assert row.decision.point.tape.since == 105 * SECOND
    assert row.decision.bins[-1].count == (2 if active else 0)
    reason = "unwitnessed_tape" if active else "unwitnessed_quiet"
    assert row.decision.bins[-1].reason == reason
    features = qualify_flow._row_features(row)
    for name in ("g", "N0", "V0", "buy_volume", "sell_volume", "delta_volume"):
        assert features[name]["value"] is None
        assert features[name]["status"] == "unavailable"
        assert features[name]["reason"] == reason


@pytest.mark.parametrize("before_cut", [False, True])
def test_cli_active_flow_diagnostics_honor_frozen_tape_review(
    before_cut, tmp_path, capsys
):
    plan, events = fixture("cold")
    changed = [event for event in events if not isinstance(event, ProducerEnd)]
    at = 130 * SECOND + (-100 if before_cut else 80) * MS
    changed.append(Review(at, at, "tape", 121 * SECOND, 122 * SECOND, "known_gap"))
    changed.sort(key=lambda event: (event.lo, event.hi))
    directory = tmp_path / "reviewed-flow"
    qualify_flow.record(directory, plan, witnessed(plan, changed), pull=True)

    assert (
        qualify_flow.main(["--inspect", str(directory), "--row", "13", "--json"]) == 0
    )
    session = json.loads(capsys.readouterr().out)["sessions"][0]
    row, features = session["row"], session["features"]
    current = row["decision"]["bins"][-1]
    assert (current["count"], current["buy"], current["sell"]) == (3, 0, 600)
    assert row["decision"]["point"]["tape"]["reason"] is None
    assert current["reason"] == ("unwitnessed_tape" if before_cut else None)
    for name in ("g", "N0", "V0", "buy_volume", "sell_volume", "delta_volume"):
        assert features[name]["status"] == ("unavailable" if before_cut else "observed")
        assert features[name]["reason"] == ("unwitnessed_tape" if before_cut else None)
        assert (features[name]["value"] is None) == before_cut
    if before_cut:
        assert row["decision"]["inputs"] == ["M0"]
        assert row["scored"] == ["M0"]
    else:
        assert features["N0"]["value"] == 3
        assert features["g"]["value"] == {"numerator": -1, "denominator": 1}
        assert features["V0"]["value"] == {"numerator": 3, "denominator": 500}
        assert "F" in row["decision"]["ready"]
        assert row["f_input_audit"] == "impaired"
    assert features["spread"]["status"] == "observed"
    assert row["q"] is True
    assert row["y"] == {"numerator": 0, "denominator": 1}


@pytest.mark.parametrize("case", ["receipt_lapse", "fresh_after_lapse", "stale_entry"])
def test_cli_quote_diagnostics_separate_receipt_path_lag_and_stale_entry(
    case, tmp_path, capsys
):
    plan, events = fixture("cold")
    d = 130 * SECOND
    changed = []
    for event in events:
        if isinstance(event, ProducerEnd):
            continue
        if (
            case != "stale_entry"
            and isinstance(event, Health)
            and event.channel == "book"
            and event.kind == "renew"
            and 126 * SECOND <= event.lo <= 129 * SECOND
        ):
            continue
        if isinstance(event, Delivery) and event.channel == "book":
            if case == "stale_entry" and event.received in (
                d - 400 * MS,
                d + 100 * MS,
            ):
                continue
            if case == "fresh_after_lapse" and event.received == d - 400 * MS:
                event = replace(
                    event,
                    received=d - 100 * MS,
                    published=d - 99 * MS,
                    lo=d - 98 * MS,
                    hi=d - 98 * MS,
                )
        changed.append(event)
    if case != "stale_entry":
        resumed = d - 200 * MS
        changed.append(Health(resumed, resumed, "book", 1, 1, "renew"))
    changed.sort(key=lambda event: (event.lo, event.hi))
    sequence = ordinal = 0
    for index, event in enumerate(changed):
        if isinstance(event, Health) and event.channel == "book":
            sequence += 1
            changed[index] = replace(event, seq=sequence)
        elif isinstance(event, Delivery) and event.channel == "book":
            ordinal += 1
            changed[index] = replace(event, ordinal=ordinal)
    directory = tmp_path / "quote-path"
    qualify_flow.record(directory, plan, witnessed(plan, changed), pull=True)

    assert (
        qualify_flow.main(["--inspect", str(directory), "--row", "13", "--json"]) == 0
    )
    session = json.loads(capsys.readouterr().out)["sessions"][0]
    row, features = session["row"], session["features"]
    decision = row["decision"]
    point = decision["point"]
    assert point["touch"]["reason"] is None
    assert point["touch"]["bid"] is not None and point["touch"]["ask"] is not None
    assert features["g"]["status"] == "observed"
    if case == "receipt_lapse":
        assert point["book"]["reason"] == "quote_path"
        assert features["spread"]["status"] == "unavailable"
        assert features["spread"]["value"] is None
        assert features["spread"]["reason"] == "quote_path"
        assert features["lagged_return"]["reason"] == "quote_path"
        assert "F" not in decision["inputs"]
        assert row["q"] is False and row["y"] is None
    else:
        assert point["book"]["reason"] is None
        assert features["spread"]["status"] == "observed"
        assert features["spread"]["value"] is not None
        assert features["spread"]["reason"] is None
        assert "F" in decision["ready"]
        if case == "fresh_after_lapse":
            assert "M0" not in decision["inputs"]
            assert features["lagged_return"]["value"] is None
            assert features["lagged_return"]["reason"] == "lag_quote_input_unavailable"
            assert row["q"] is True and row["y"] is not None
            assert "F" in row["scored"]
        else:
            assert "M0" in decision["inputs"]
            assert features["lagged_return"]["status"] == "observed"
            assert point["cut"] - point["touch"]["received"] == 900 * MS
            assert row["entry"]["cut"] - row["entry"]["touch"]["received"] == 1150 * MS
            assert row["entry"]["touch"]["reason"] == "stale_book"
            assert row["entry"]["book"]["reason"] is None
            assert row["q"] is False and row["y"] is None
            assert row["f_input_audit"] == "supported"
            assert session["summary"]["losses_overlap"]["book_path"] == 0
            assert session["summary"]["losses_overlap"]["book_audit_loss"] == 0


def test_human_unresolved_eligible_miss_is_explicit_near_headline(capsys):
    assert qualify_flow.main(["--scenario", "unresolved"]) == 0
    output = capsys.readouterr().out
    assert output.splitlines()[1] == (
        "Unresolved eligible misses: FAIL (U=1; must be zero)."
    )
    assert "Unresolved eligible misses U=1; unknown inputs are separate" in output
    assert max(map(len, output.splitlines())) <= 110


def test_campaign_extra_entries_are_bounded_and_do_not_erase_slots(tmp_path, capsys):
    directory = tmp_path / "campaign"
    directory.mkdir()
    plan, events = fixture("unstarted", 0)
    qualify_flow.record(directory / "slot-0", plan, events, pull=True)
    for index in range(20):
        (directory / f"private-extra-{index}").write_text("private")
    assert qualify_flow.main(["--inspect", str(directory), "--row", "0", "--json"]) == 1
    output = capsys.readouterr().out
    result = json.loads(output)
    assert "campaign_layout_invalid" in result["issues"]
    assert result["summary"]["scheduled"] == 1800
    assert len(result["sessions"]) == 5
    assert result["sessions"][0]["plan"]["session"] == plan.session
    assert "private-extra" not in output
    assert str(directory) not in output
