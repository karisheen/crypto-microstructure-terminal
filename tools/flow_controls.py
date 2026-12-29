"""Offline arithmetic falsifiers for the proposed (not authorized) F10 follow-on.

All populations, dispersions, losses and dependence assumptions here are constructed;
there are no observations, historical fits, operational forecasts or source connections.
"""

from __future__ import annotations

import json
import math
from itertools import product
from statistics import NormalDist


NORMAL = NormalDist()
TAIL_GRID = 8.0  # For df >= 28, chi-square mass beyond 8 * df is < 1e-27.


def _beta_fraction(a: float, b: float, x: float) -> float:
    """Lentz continued fraction for the regularized incomplete beta."""
    tiny = 1e-300
    qab = a + b
    qap = a + 1.0
    qam = a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < tiny:
        d = tiny
    d = 1.0 / d
    result = d
    for m in range(1, 301):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        if abs(d) < tiny:
            d = tiny
        c = 1.0 + aa / c
        if abs(c) < tiny:
            c = tiny
        d = 1.0 / d
        result *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        if abs(d) < tiny:
            d = tiny
        c = 1.0 + aa / c
        if abs(c) < tiny:
            c = tiny
        d = 1.0 / d
        increment = d * c
        result *= increment
        if abs(increment - 1.0) < 2e-14:
            return result
    raise ArithmeticError("incomplete-beta fraction did not converge")


def _regularized_beta(a: float, b: float, x: float) -> float:
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    front = math.exp(
        math.lgamma(a + b)
        - math.lgamma(a)
        - math.lgamma(b)
        + a * math.log(x)
        + b * math.log1p(-x)
    )
    if x < (a + 1.0) / (a + b + 2.0):
        return front * _beta_fraction(a, b, x) / a
    return 1.0 - front * _beta_fraction(b, a, 1.0 - x) / b


def _central_t_upper(critical: float, df: int) -> float:
    x = df / (df + critical * critical)
    return _regularized_beta(df / 2.0, 0.5, x) / 2.0


def _t_critical(df: int) -> float:
    """Positive central 97.5th t quantile; independent beta/chi-square methods."""
    lower, upper = 0.0, 16.0
    for _ in range(60):
        middle = (lower + upper) / 2.0
        if _central_t_upper(middle, df) > 0.025:
            lower = middle
        else:
            upper = middle
    return (lower + upper) / 2.0


def _normal_upper(z: float) -> float:
    return math.erfc(z / math.sqrt(2.0)) / 2.0


def _nct_upper(critical: float, df: int, noncentrality: float) -> float:
    """P[(Z+delta)/sqrt(V/df)>critical], V~chi-square(df), independent.

    Composite Simpson integrates the chi-square density on x=V/df in [0,8].
    For df>=28, Chernoff's bound on omitted mass is
    exp[-df * (8-1-log(8))/2] < 1e-27.  No SciPy dependency.
    """
    if df < 28:
        raise ValueError("quadrature is qualified only for at least 29 blocks")
    steps = 8192
    width = TAIL_GRID / steps
    half_df = df / 2.0
    log_constant = half_df * math.log(half_df) - math.lgamma(half_df)
    total = 0.0
    for i in range(1, steps):
        x = i * width
        log_density = log_constant + (half_df - 1.0) * math.log(x) - half_df * x
        total += (
            (4 if i % 2 else 2)
            * math.exp(log_density)
            * _normal_upper(critical * math.sqrt(x) - noncentrality)
        )
    return total * width / 3.0


def _power(days: int, daily_sd_bp2: float, effect_bp2: float, pair: bool) -> float:
    if type(days) is not int or not 58 <= days <= 64 or days % 2:
        raise ValueError("this fixed scenario needs an even 58..64-day budget")
    if not math.isfinite(daily_sd_bp2) or daily_sd_bp2 <= 0.0:
        raise ValueError("SD must be finite and positive")
    if not math.isfinite(effect_bp2):
        raise ValueError("effect must be finite")
    blocks = days // 2 if pair else days
    # Adjacent-pair SD = daily SD / sqrt(2), only for iid normal days.
    noncentrality = math.sqrt(days) * effect_bp2 / daily_sd_bp2
    return _nct_upper(_t_critical(blocks - 1), blocks - 1, noncentrality)


def _joint_copula(marginals: tuple[float, ...], correlation: float) -> float:
    """Synthetic Gaussian-copula overlap stress, not joint t inference."""
    if correlation == 0.0:
        return math.prod(marginals)
    if correlation == 1.0:
        return min(marginals)
    thresholds = tuple(NORMAL.inv_cdf(1.0 - p) for p in marginals)
    root = math.sqrt(correlation)
    residual = math.sqrt(1.0 - correlation)
    steps = 2048
    width = 20.0 / steps
    total = 0.0
    for i in range(steps + 1):
        z = -10.0 + i * width
        conditional = math.prod(
            NORMAL.cdf((root * z - threshold) / residual) for threshold in thresholds
        )
        total += (
            (1 if i == 0 or i == steps else 4 if i % 2 else 2)
            * math.exp(-z * z / 2.0)
            * conditional
        )
    return total * width / (3.0 * math.sqrt(2.0 * math.pi))


def _residual_variance(flow: tuple[float, ...], burst: tuple[float, ...]) -> float:
    """Remaining burst variation after intercept and signed-flow projection."""
    n = len(flow)
    mean_flow = sum(flow) / n
    mean_burst = sum(burst) / n
    vf = sum((f - mean_flow) ** 2 for f in flow) / n
    vb = sum((x - mean_burst) ** 2 for x in burst) / n
    cov = sum((f - mean_flow) * (x - mean_burst) for f, x in zip(flow, burst)) / n
    return max(0.0, vb - cov * cov / vf) if vf else vb


def _ridge_duplicate_control(flow: tuple[float, ...], penalty: float = 0.01) -> dict:
    """One centered unit-variance synthetic design, target equal to its column."""
    mean = sum(flow) / len(flow)
    sd = math.sqrt(sum((value - mean) ** 2 for value in flow) / len(flow))
    design = tuple((value - mean) / sd for value in flow)
    moment = sum(value * value for value in design) / len(design)
    baseline = moment / (moment + penalty)
    duplicated = moment / (moment + penalty / 2.0)
    neutral = moment / (moment + (2.0 * penalty) / 2.0)

    def loss(coefficient: float) -> float:
        return sum((value - coefficient * value) ** 2 for value in design) / len(design)

    baseline_loss = loss(baseline)
    duplicate_loss = loss(duplicated)
    neutral_loss = loss(neutral)
    return {
        "penalty": penalty,
        "standardized_baseline_coefficient": baseline,
        "duplicated_combined_coefficient": duplicated,
        "baseline_squared_loss": baseline_loss,
        "duplicate_squared_loss": duplicate_loss,
        "apparent_loss_reduction": 1.0 - duplicate_loss / baseline_loss,
        "penalty_neutral_control_loss": neutral_loss,
        "penalty_neutral_reduction": 1.0 - neutral_loss / baseline_loss,
        "H_bp2_for_unit_bp2_target": 0.99 * baseline_loss - duplicate_loss,
        "interpretation": (
            "duplicate x=g adds no information; equal slope penalties halve the "
            "effective penalty; doubling each duplicate slope penalty restores baseline"
        ),
    }


def _overlap_controls(rows: int = 60) -> dict:
    """Exact moments of bounded iid bin innovations and shared noisy endpoints."""
    if type(rows) is not int or rows < 1:
        raise ValueError("rows must be a positive integer")
    # Positive volume V_j=2+u_j with independent equiprobable u_j in {-1,1}.
    # The centered five-bin mean is an MA(4), not five independent exposures.
    history_bins = 5
    history_cov = [
        max(history_bins - lag, 0) / history_bins**2 for lag in range(history_bins + 1)
    ]

    def mean_variance(covariances: list[float]) -> float:
        return (
            rows * covariances[0]
            + 2.0
            * sum(
                (rows - lag) * covariances[lag]
                for lag in range(1, min(rows, len(covariances)))
            )
        ) / rows**2

    history_mean_variance = mean_variance(history_cov)
    midpoint = 100.0
    noise = 0.01
    states = (midpoint - noise, midpoint + noise)

    def outcome(start: float, stop: float) -> float:
        # Algebraically the exact F10 return, without subtracting nearly equal ratios.
        return 10000.0 * (stop - start) / start

    outcomes = tuple(outcome(start, stop) for start, stop in product(states, repeat=2))
    outcome_mean = sum(outcomes) / len(outcomes)
    outcome_variance = sum((value - outcome_mean) ** 2 for value in outcomes) / len(
        outcomes
    )
    adjacent_covariance = (
        sum(
            (outcome(first, shared) - outcome_mean)
            * (outcome(shared, last) - outcome_mean)
            for first, shared, last in product(states, repeat=3)
        )
        / len(states) ** 3
    )
    outcome_cov = [outcome_variance, adjacent_covariance, 0.0]
    return {
        "rows": rows,
        "five_bin_history": {
            "model": "V_j=2+u_j>0, iid equiprobable u_j=-1,+1; centered five-bin mean",
            "autocovariance_lags_0_to_5": history_cov,
            "autocorrelation_lags_0_to_5": [
                value / history_cov[0] for value in history_cov
            ],
            "mean_variance": history_mean_variance,
            "independent_row_mean_variance": history_cov[0] / rows,
            "mean_variance_inflation": history_mean_variance / (history_cov[0] / rows),
            "iid_equivalent_rows_for_mean": history_cov[0] / history_mean_variance,
        },
        "shared_midpoint_endpoint": {
            "model": "m_j=midpoint+noise*e_j>0, iid equiprobable e_j=-1,+1; exact F10 Y",
            "midpoint": midpoint,
            "noise_amplitude": noise,
            "mean_Y_bp": outcome_mean,
            "autocovariance_bp2_lags_0_to_2": outcome_cov,
            "adjacent_correlation": adjacent_covariance / outcome_variance,
            "mean_variance_bp2": mean_variance(outcome_cov),
            "independent_row_mean_variance_bp2": outcome_variance / rows,
        },
        "meaning": (
            "Exact bounded synthetic overlap, distinct from copula stress: five-bin "
            "histories share innovations and adjacent Y share one midpoint. Positive "
            "history dependence and negative Y dependence need not imply either sign "
            "for fitted loss dependence. These are not independent trials, H/K power "
            "estimates or a justification for independent day blocks."
        ),
    }


def analyze() -> dict:
    """Return JSON-ready independent numerical challenges, entirely synthetic."""
    effect = 0.01  # bp squared, a *true* H or K mean above zero, not a price move.
    cases = []
    for days in (64, 58):
        for sd in (0.02, 0.04):
            daily = _power(days, sd, effect, False)
            paired = _power(days, sd, effect, True)
            marginals = (daily, paired, daily, paired)  # H and K, two blockings
            union_lower = max(0.0, sum(marginals) - 3.0)
            completion = 0.99**days
            cases.append(
                {
                    "days": days,
                    "daily_sd_bp2": sd,
                    "day_block_power": daily,
                    "adjacent_pair_power": paired,
                    "four_component_union_lower": union_lower,
                    "four_component_upper": min(marginals),
                    "all_days_four_component_union_lower": union_lower * completion,
                    "all_days_four_component_independent_stress": (
                        math.prod(marginals) * completion
                    ),
                    "synthetic_joint_copula": {
                        str(rho): _joint_copula(marginals, rho)
                        for rho in (0.0, 0.5, 0.9, 1.0)
                    },
                    "per_component_95_met": min(daily, paired) >= 0.95,
                }
            )
    left, right = 0.0, 1.0
    for _ in range(45):
        middle = (left + right) / 2.0
        # Here epsilon/sigma = middle, so set sigma=1, epsilon=middle.
        if _power(64, 1.0, middle, True) < 0.95:
            left = middle
        else:
            right = middle
    pair_target_ratio = (left + right) / 2.0

    # Within-pair correlation changes pair variance; ordinary day t inference is
    # not valid for correlated days. These are pair-only model stresses.
    dependence = []
    for rho in (0.0, 0.25, 0.5, 0.75):
        daily_sd = 0.02
        blocks = 32
        pair_ncp = math.sqrt(64) * effect / (daily_sd * math.sqrt(1.0 + rho))
        dependence.append(
            {
                "within_pair_correlation": rho,
                "pair_sd_bp2": daily_sd * math.sqrt((1.0 + rho) / 2.0),
                "pair_only_power": _nct_upper(
                    _t_critical(blocks - 1), blocks - 1, pair_ncp
                ),
                "day_blocking_valid_under_this_dependence": rho == 0.0,
            }
        )

    discarded_sd_ceiling = 0.001226192
    discarded_pass = math.erf(discarded_sd_ceiling / (0.02 * math.sqrt(2.0)))

    # 100 entirely invented matched rows: 10 buy and 10 sell bursts, then
    # remove all burst rows at the common lag-quote intersection.
    all_x = (1.0,) * 10 + (-1.0,) * 10 + (0.0,) * 80
    retained_x = all_x[20:]
    matched_flow = tuple(float(x) for x in all_x)
    centered_flow = tuple((i % 5 - 2) / 2.0 for i in range(100))
    # These are support rows from separated histories, not adjacent volume peaks.
    # Bursts can use V0=3, prior volumes=1 and N0=3; nonbursts V0=1.
    # |g|<=1, and burst-side shares (1+|g|)/2 remain >=70%.
    varying_flow = tuple(0.75 * x + f / 4.0 for x, f in zip(all_x, centered_flow))

    missing_stress = [
        {
            "coverage": coverage,
            "missing_H_bp2": missing,
            "all_days_H_bp2": coverage * effect + (1.0 - coverage) * missing,
        }
        for coverage in (1.0, 0.8, 0.5)
        for missing in (0.0, -0.01, -0.02)
    ]
    # Decimal MB per hour; ceiling is binary GiB, matching the B.1 policy.
    p = 3600 * (20 * 700 + 10 * 450)
    sealed = 9 * p
    ceiling = 50 * 2**30
    retained = 5 + 24 + 58
    proposed_next = 2**30 + 7 * p
    return {
        "scope": "offline synthetic arithmetic, no historical dispersion or acquisition authority",
        "hypothetical_effect_bp2": effect,
        "noncentral_t": {
            "definition": "P[(Z+sqrt(G)*epsilon/sigma)/sqrt(V/df)>t_0.975,df], V~chi2(df)",
            "day_df": "G-1",
            "pair_df": "G/2-1, adjacent iid pairs; pair SD=sigma/sqrt(2)",
            "cases": cases,
            "target_power_per_component": 0.95,
            "joint_floor_if_each_passes": max(0.0, 1.0 - 4 * (1.0 - 0.95)),
            "dispersion_planning": {
                "hypothetical_independent_normal_days": 12,
                "sample_variance_relative_sd": math.sqrt(2.0 / (12 - 1)),
                "meaning": (
                    "Under iid normal planning days only, Var(S^2)=2*sigma^4/(n-1). "
                    "This sampling variability is not an upper SD bound or a "
                    "certification of stable future dispersion."
                ),
            },
            "dispersion_planning_limits": (
                "SD values are assumptions in bp squared, not estimates or bounds. "
                "Twelve held-out planning days do not certify stable dispersion, "
                "finite variance or independent comparable days. Overlapping rows "
                "cannot be counted as independent replications. If conservative "
                "dispersion, dependence and complete support cannot fit the affordable "
                "budget, stop before test expense; do not extend after seeing outcomes."
            ),
            "discarded_two_validation_day_gate": {
                "necessary_sample_sd_ceiling": discarded_sd_ceiling,
                "pass_chance_if_true_sd_0_02": discarded_pass,
                "meaning": "two-day planning gate only; never test power or a measured SD",
            },
            "64_day_pair_required_effect_to_sd": pair_target_ratio,
            "64_day_pair_max_sd_bp2_at_effect_0_01": effect / pair_target_ratio,
            "dependence_stress": dependence,
            "completion": {
                "probability_each_day_usable": 0.99,
                "all_64_days_usable": 0.99**64,
                "all_58_days_usable": 0.99**58,
                "64_day_pair_conditional_and_all_days_at_sd_0_02": {
                    "conditional": cases[0]["adjacent_pair_power"],
                    "all_days_independent_completion": cases[0]["adjacent_pair_power"]
                    * 0.99**64,
                },
                "meaning": "one empty required day invalidates planned equal-day inference; independent missingness is an invented assumption",
            },
        },
        "ridge_duplicate_control": _ridge_duplicate_control(matched_flow),
        "overlapping_exposures": _overlap_controls(),
        "matched_support": {
            "invented_rows": len(all_x),
            "all_burst_buy": all_x.count(1.0),
            "all_burst_sell": all_x.count(-1.0),
            "paired_rows_after_lag_quote_loss": len(retained_x),
            "paired_burst_buy": retained_x.count(1.0),
            "paired_burst_sell": retained_x.count(-1.0),
            "paired_burst_variance": _residual_variance((0.0,) * 80, retained_x),
            "full_burst_variance": _residual_variance((0.0,) * 100, all_x),
            "full_residual_variance_when_x_equals_g": _residual_variance(
                matched_flow, all_x
            ),
            "full_residual_variance_when_flow_differs": _residual_variance(
                varying_flow, all_x
            ),
            "varying_flow_range": [min(varying_flow), max(varying_flow)],
            "minimum_burst_direction_share": min(
                (1.0 + x * flow) / 2.0 for x, flow in zip(all_x, varying_flow) if x
            ),
            "fraction_days_with_triggers_if_all_20_from_one_of_58_days": 1 / 58,
            "fraction_scored_triggers_on_that_single_day": 1.0,
            "synthetic_day_H_concentration": {
                "outlier_H_bp2": 1.15,
                "other_57_day_H_bp2": -0.01,
                "all_58_day_mean_H_bp2": (1.15 - 57 * 0.01) / 58,
                "leave_outlier_out_mean_H_bp2": -0.01,
            },
            "interpretation": (
                "counts, both directions and a positive equal-day mean do not "
                "certify paired variation or distributed daily benefit"
            ),
        },
        "selection": {
            "T": 90,
            "L": 10,
            "O": 81,
            "on_time_score_fraction": 81 / 90,
            "on_time_selection_fraction": 90 / 100,
            "combined_resolved_trigger_retention": 81 / 100,
            "unknown_inputs_are_outside_these_denominators": True,
        },
        "missing_row_stress": {
            "observed_H_bp2": effect,
            "scenarios": missing_stress,
            "coverage_needed_if_missing_minus_0_01": 0.5,
            "coverage_needed_if_missing_minus_0_02": 2 / 3,
            "interpretation": "thresholds are strict for positive H; losses unbounded, these assumptions are not distribution-free bounds",
        },
        "capacity": {
            "bytes_per_hour_raw_and_normalized_P": p,
            "bytes_per_sealed_hour_9P": sealed,
            "ceiling_bytes_50_GiB": ceiling,
            "retained_pilot_development_test_hours": [5, 24, 58],
            "retained_total_hours": retained,
            "retained_bytes": retained * sealed,
            "next_OPEN_reserve_plus_7P_bytes": proposed_next,
            "next_attempt_exceeds_ceiling_bytes": retained * sealed
            + proposed_next
            - ceiling,
            "claimed_64_test_hours_total_9P_bytes": (5 + 24 + 64) * sealed,
            "meaning": "illustrative 20+10 messages/s only; current concurrent OPEN reservation is not another sealed hour",
        },
        "economic_units": {
            "hypothetical_midpoint_move_bp": 1.0,
            "assumed_all_in_round_trip_cost_bp": 4.0,
            "illustrative_move_minus_cost_bp": 1.0 - 4.0,
            "H_and_K_unit": "bp squared; cannot subtract a fee in bp or infer fills from MSE",
            "meaning": (
                "Arithmetic under invented move and cost assumptions, not a cost floor "
                "or net-return bound. No calibrated fills, fees, funding or profitability."
            ),
        },
    }


if __name__ == "__main__":
    print(json.dumps(analyze(), sort_keys=True, separators=(",", ":"), allow_nan=False))
