"""Closed-form references and falsifiers for synthetic-only precision arithmetic."""

import json
import math
import subprocess
import sys
from itertools import product
from pathlib import Path

import pytest

from tools.flow_controls import (
    _nct_upper,
    _overlap_controls,
    _power,
    _residual_variance,
    _ridge_duplicate_control,
    _t_critical,
    analyze,
)


@pytest.fixture(scope="module")
def report():
    return analyze()


def test_central_student_quantile_from_independent_closed_forms():
    # df=1 is Cauchy; df=2 has upper tail (1-t/sqrt(t*t+2))/2.
    assert _t_critical(1) == pytest.approx(math.tan(0.475 * math.pi), abs=1e-10)
    assert _t_critical(2) == pytest.approx(
        math.sqrt(2) * 0.95 / math.sqrt(1 - 0.95**2), abs=1e-10
    )


@pytest.mark.parametrize("delta", [-2.0, 0.0, 1.5])
def test_zero_cut_noncentral_t_is_exactly_normal(delta):
    # V is positive, so sign(T) = sign(Z+delta) at a zero cutoff for any df.
    expected = math.erfc(-delta / math.sqrt(2.0)) / 2.0
    assert _nct_upper(0.0, 28, delta) == pytest.approx(expected, abs=2e-10)


def test_independent_central_t_tail_and_noncentral_monotonicity():
    critical = _t_critical(31)
    assert _nct_upper(critical, 31, 0.0) == pytest.approx(0.025, abs=2e-9)
    assert _nct_upper(critical, 31, 2.0) > _nct_upper(critical, 31, 1.0)
    with pytest.raises(ValueError):
        _nct_upper(critical, 2, 1.0)  # outside the qualified integration range


def test_review_power_table_is_conditional_on_usable_independent_days(report):
    expected = {
        (64, 0.02): (0.9761, 0.9721),
        (64, 0.04): (0.5038, 0.4912),
        (58, 0.02): (0.9627, 0.9568),
        (58, 0.04): (0.4649, 0.4517),
    }
    cases = report["noncentral_t"]["cases"]
    assert len(cases) == 4
    for case in cases:
        key = case["days"], case["daily_sd_bp2"]
        day, pair = expected[key]
        assert case["day_block_power"] == pytest.approx(day, abs=0.00015)
        assert case["adjacent_pair_power"] == pytest.approx(pair, abs=0.00015)
        assert case["per_component_95_met"] == (key[1] == 0.02)
    assert _power(64, 0.02, 0.01, True) < _power(64, 0.02, 0.01, False)


def test_all_days_completion_and_four_test_overlap_are_not_one_statistic(report):
    cases = report["noncentral_t"]["cases"]
    chosen = cases[0]
    assert report["noncentral_t"]["completion"]["all_64_days_usable"] == pytest.approx(
        0.99**64
    )
    assert chosen["four_component_union_lower"] == pytest.approx(
        max(0.0, 2 * chosen["day_block_power"] + 2 * chosen["adjacent_pair_power"] - 3)
    )
    assert chosen["all_days_four_component_union_lower"] == pytest.approx(
        chosen["four_component_union_lower"] * 0.99**64
    )
    joint = chosen["synthetic_joint_copula"]
    assert joint["0.0"] == pytest.approx(
        chosen["day_block_power"] ** 2 * chosen["adjacent_pair_power"] ** 2
    )
    assert joint["1.0"] == pytest.approx(chosen["adjacent_pair_power"])
    assert joint["0.0"] < joint["0.5"] < joint["0.9"] < joint["1.0"]
    stress = report["noncentral_t"]["dependence_stress"]
    assert stress[0]["pair_only_power"] > stress[-1]["pair_only_power"]
    assert all(
        not row["day_blocking_valid_under_this_dependence"] for row in stress[1:]
    )


def test_duplicate_predictor_helps_ridge_only_by_changing_penalty(report):
    control = report["ridge_duplicate_control"]
    penalty = control["penalty"]
    baseline = control["standardized_baseline_coefficient"]
    duplicate = control["duplicated_combined_coefficient"]
    # Independent ridge normal equations for a centered, unit-variance column.
    assert 1 - baseline == pytest.approx(penalty * baseline)
    assert 1 - duplicate == pytest.approx(penalty * duplicate / 2)
    assert control["baseline_squared_loss"] == pytest.approx((1 - baseline) ** 2)
    assert control["duplicate_squared_loss"] == pytest.approx((1 - duplicate) ** 2)
    assert control["apparent_loss_reduction"] == pytest.approx(
        1 - control["duplicate_squared_loss"] / control["baseline_squared_loss"]
    )
    assert control["penalty_neutral_control_loss"] == control["baseline_squared_loss"]
    assert control["penalty_neutral_reduction"] == 0
    assert control["H_bp2_for_unit_bp2_target"] == pytest.approx(
        0.99 * control["baseline_squared_loss"] - control["duplicate_squared_loss"]
    )
    assert control["H_bp2_for_unit_bp2_target"] > 0  # no incremental information


@pytest.mark.parametrize("penalty", [0.005, 0.2, 2.0])
def test_duplicate_control_uses_design_and_penalty_not_fixed_gain(penalty):
    flow = (-0.8, -0.1, 0.2, 0.7)
    control = _ridge_duplicate_control(flow, penalty)
    mean = sum(flow) / len(flow)
    variance = sum((value - mean) ** 2 for value in flow) / len(flow)
    standardized = [(value - mean) / math.sqrt(variance) for value in flow]
    baseline = control["standardized_baseline_coefficient"]
    duplicate = control["duplicated_combined_coefficient"]
    # Direct predictions on the same target/design; two duplicate slopes are equal.
    baseline_loss = sum((z - baseline * z) ** 2 for z in standardized) / len(flow)
    duplicate_loss = sum(
        (z - (duplicate / 2) * z - (duplicate / 2) * z) ** 2 for z in standardized
    ) / len(flow)
    assert control["baseline_squared_loss"] == pytest.approx(baseline_loss)
    assert control["duplicate_squared_loss"] == pytest.approx(duplicate_loss)
    assert duplicate_loss < baseline_loss
    assert control["penalty_neutral_control_loss"] == pytest.approx(baseline_loss)
    assert 1 - duplicate == pytest.approx(penalty * duplicate / 2)
    shifted_scaled = _ridge_duplicate_control(
        tuple(0.1 + 0.5 * f for f in flow), penalty
    )
    assert shifted_scaled["apparent_loss_reduction"] == pytest.approx(
        control["apparent_loss_reduction"]
    )


def test_common_support_can_erase_all_bursts_and_collinearity(report):
    matched = report["matched_support"]
    assert (matched["all_burst_buy"], matched["all_burst_sell"]) == (10, 10)
    assert matched["paired_rows_after_lag_quote_loss"] == 80
    assert (matched["paired_burst_buy"], matched["paired_burst_sell"]) == (0, 0)
    assert matched["paired_burst_variance"] == 0
    assert matched["full_burst_variance"] == pytest.approx(0.2)
    assert matched["full_residual_variance_when_x_equals_g"] == 0
    assert matched["full_residual_variance_when_flow_differs"] > 0
    lower, upper = matched["varying_flow_range"]
    assert -1 <= lower <= upper <= 1
    assert 0.7 <= matched["minimum_burst_direction_share"] <= 1
    assert _residual_variance((0.0, 0.0), (1.0, -1.0)) == 1.0
    assert matched["fraction_scored_triggers_on_that_single_day"] == 1
    concentration = matched["synthetic_day_H_concentration"]
    assert concentration["all_58_day_mean_H_bp2"] == pytest.approx(0.01)
    assert concentration["leave_outlier_out_mean_H_bp2"] == -0.01


def test_missing_row_stresses_and_separate_units(report):
    stresses = report["missing_row_stress"]["scenarios"]
    lookup = {(row["coverage"], row["missing_H_bp2"]): row for row in stresses}
    assert lookup[(0.5, -0.02)]["all_days_H_bp2"] == pytest.approx(-0.005)
    assert lookup[(0.8, 0.0)]["all_days_H_bp2"] == pytest.approx(0.008)
    assert report["missing_row_stress"]["coverage_needed_if_missing_minus_0_02"] == (
        pytest.approx(2 / 3)
    )
    assert report["selection"]["combined_resolved_trigger_retention"] == pytest.approx(
        0.9 * 0.9
    )
    economics = report["economic_units"]
    assert economics["illustrative_move_minus_cost_bp"] == (
        economics["hypothetical_midpoint_move_bp"]
        - economics["assumed_all_in_round_trip_cost_bp"]
    )
    assert economics["illustrative_move_minus_cost_bp"] < 0
    assert "bp squared" in economics["H_and_K_unit"]
    assert report["noncentral_t"]["discarded_two_validation_day_gate"][
        "pass_chance_if_true_sd_0_02"
    ] == pytest.approx(0.048887, abs=0.00001)


def test_concurrent_open_reservation_reduces_budget_below_64_days(report):
    budget = report["capacity"]
    assert budget["bytes_per_hour_raw_and_normalized_P"] == 66_600_000
    assert budget["retained_total_hours"] == 87
    assert budget["retained_bytes"] == 87 * 599_400_000
    assert budget["next_attempt_exceeds_ceiling_bytes"] == 650_624
    assert (
        budget["claimed_64_test_hours_total_9P_bytes"] > budget["ceiling_bytes_50_GiB"]
    )
    assert report["noncentral_t"]["64_day_pair_max_sd_bp2_at_effect_0_01"] == (
        pytest.approx(0.02149, abs=0.00002)
    )


@pytest.mark.parametrize("days", [0, 56, 59, 65, 66, 58.0, True])
def test_power_rejects_days_outside_stated_fixed_budget(days):
    with pytest.raises(ValueError, match="even 58..64"):
        _power(days, 0.02, 0.01, True)


@pytest.mark.parametrize("days", [58, 60, 62, 64])
def test_power_null_matches_reference_tail_across_supported_days(days):
    assert _power(days, 0.02, 0.0, True) == pytest.approx(0.025, abs=2e-9)


@pytest.mark.parametrize("sd", [0.0, -0.02, math.inf, math.nan])
def test_power_rejects_nonpositive_or_nonfinite_dispersion(sd):
    with pytest.raises(ValueError, match="SD"):
        _power(64, sd, 0.01, True)


@pytest.mark.parametrize("effect", [math.inf, -math.inf, math.nan])
def test_power_rejects_nonfinite_effect(effect):
    with pytest.raises(ValueError, match="effect"):
        _power(64, 0.02, effect, True)


@pytest.mark.parametrize("rows", [1, 2, 5, 6])
def test_overlapping_history_mean_matches_exhaustive_iid_innovations(rows):
    history = _overlap_controls(rows)["five_bin_history"]
    # Enumerate a whole timeline, not independent histories: four bins recur.
    timeline_means = []
    for innovations in product((-1, 1), repeat=rows + 4):
        timeline_means.append(
            sum(sum(innovations[j : j + 5]) / 5 for j in range(rows)) / rows
        )
    mean = sum(timeline_means) / len(timeline_means)
    variance = sum((value - mean) ** 2 for value in timeline_means) / len(
        timeline_means
    )
    assert history["mean_variance"] == pytest.approx(variance)
    assert history["iid_equivalent_rows_for_mean"] == pytest.approx(0.2 / variance)
    if rows > 1:
        assert variance > history["independent_row_mean_variance"]


@pytest.mark.parametrize("rows", [1, 2, 60])
def test_shared_endpoint_exact_returns_match_closed_form_moments(rows):
    endpoint = _overlap_controls(rows)["shared_midpoint_endpoint"]
    ratio = endpoint["noise_amplitude"] / endpoint["midpoint"]
    # Independent closed forms for exact ratios of positive two-state midpoints.
    scale = 10000.0
    expected_mean = scale * ratio**2 / (1 - ratio**2)
    factor = scale**2 * ratio**2 / (1 - ratio**2) ** 2
    variance = factor * (2 + ratio**2)
    covariance = -factor
    assert endpoint["mean_Y_bp"] == pytest.approx(expected_mean, rel=1e-8)
    assert endpoint["autocovariance_bp2_lags_0_to_2"] == pytest.approx(
        [variance, covariance, 0.0]
    )
    assert endpoint["adjacent_correlation"] == pytest.approx(-1 / (2 + ratio**2))
    expected_mean_variance = (rows * variance + 2 * (rows - 1) * covariance) / rows**2
    assert endpoint["mean_variance_bp2"] == pytest.approx(expected_mean_variance)
    if rows > 1:
        assert (
            endpoint["mean_variance_bp2"]
            < endpoint["independent_row_mean_variance_bp2"]
        )


def test_overlap_report_and_dispersion_do_not_treat_rows_as_independent(report):
    overlap = report["overlapping_exposures"]
    rows = overlap["rows"]
    history = overlap["five_bin_history"]
    # Finite-sample MA(4) correction, not the asymptotic factor five.
    assert history["mean_variance_inflation"] == pytest.approx(5 - 8 / rows)
    assert history["autocorrelation_lags_0_to_5"] == pytest.approx(
        [1 - lag / 5 for lag in range(6)]
    )
    planning = report["noncentral_t"]["dispersion_planning"]
    df = planning["hypothetical_independent_normal_days"] - 1
    # Chi-square(df) has mean df and variance 2*df.
    assert planning["sample_variance_relative_sd"] == pytest.approx(
        math.sqrt(2 * df) / df
    )


def test_report_roundtrips_without_tuple_or_nonfinite_values(report):
    assert json.loads(json.dumps(report, allow_nan=False)) == report


def test_module_entry_prints_json_not_side_effects(report):
    process = subprocess.run(
        [sys.executable, "-m", "tools.flow_controls"],
        cwd=Path(__file__).resolve().parents[1],
        check=True,
        capture_output=True,
        text=True,
    )
    assert json.loads(process.stdout) == report
    assert process.stderr == ""
