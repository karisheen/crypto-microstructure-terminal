# Strategy research backlog

Saved hypotheses for future experiments with the current workstation. These are research plans, not validated trading strategies or recommendations. No experiments were launched as part of saving this document; no profitability or readiness claim is implied.

## Scope and priorities

Start with one liquid spot instrument on one venue, using recorded public market data. Evaluate the three built-in families independently before combining signals. This is a proposed experiment scope, not the boundary of the paper engine: the current offline research engine measures independent, unfunded directional outcomes, while paper execution supports spot and supported isolated one-way perpetual market IOC and marketable limit IOC. Neither implements a live strategy runner or validates profitability.

| ID | Experiment | Status | Current support |
| --- | --- | --- | --- |
| S1 | Depth imbalance → short-term direction | Planned; no results recorded here | Built-in `depth_band_imbalance` family |
| S2 | Order-flow imbalance → continuation | Planned; no results recorded here | Built-in `event_ofi` family; requires eligible continuous data |
| S3 | Executed trade flow → continuation | Planned; no results recorded here | Built-in `executed_trade_flow` family; requires usable aggressor evidence |
| S4 | Absorption → reversal | Planned; no results recorded here | Manual replay first; combined rule/evaluator needed |
| S5 | Completed hourly trend + short-term flow | Planned; no results recorded here | Context inspection available; causal combined evaluator needed |
| S6 | Cost-aware execution filter | Planned; no results recorded here | Cost estimates and paper accounting available; policy/evaluator needed |

Recommended order: S1–S3 on comparable recordings, then S6 against a promising baseline, then S4/S5 if the evidence justifies the extra implementation. Unavailable metrics or insufficient evidence are valid outcomes, not reasons to substitute zeros or weaken eligibility rules.

### Implemented accounting versus strategy research

Paper supports explicit leverage, isolated collateral, settlement-denominated fees, funding and native realized/unrealized P&L for verified, pinned perpetual metadata with supported economics: quote-settled linear contracts, base-settled inverse quote-face contracts, and recognized official default-namespace Hyperliquid linear `quanto_no_fx` contracts. This is not arbitrary derivatives support: futures, unknown settlement conversion and unsupported/builder contracts are rejected. Native order quantities are base units or contracts according to the pinned descriptor; reference-asset multipliers never resize native orders. Spot has no borrowing or short-opening facility.

Perpetual risk and funding are dated user models, not inferred exchange risk tiers or imported context rates. Funding must explicitly be `none`, `periodic`, or a finite `events` schedule; missing funding is unavailable, not zero. Marks use eligible executable-side book proxies (long bid/short ask), not exchange mark prices. Protective liquidation is modeled reduce-only IOC against remaining observed depth, with trading fees and a separate modeled penalty. It may remain partial/unresolved or leave isolated debt; it is not a guarantee of complete closure, insurance-fund recovery or real exchange liquidation behavior. Cross-margin, passive fills, market impact and exchange order submission remain unsupported. See [the native paper contract](CONTRACTS.md#supported-perpetual-economics-and-isolated-accounting) for exact formulas and bounded failure behavior.

The offline research runner does not drive that funded ledger: its observations are independent taker markouts without sequential shared inventory, collateral, funding or portfolio simulation. A bearish research outcome does not establish borrow or margin access; the paper engine's ability to model a perpetual short does not retrofit those economics into a research trial. A strategy requires its own causal entry/exit/sizing/exposure rules and evaluator. Neither funding-arbitrage nor automated market-making strategies are implemented by these accounting primitives.

## S1 — Depth imbalance → short-term direction

**Hypothesis:** A larger share of displayed bid liquidity near the midpoint precedes upward price movement, with the reverse relationship for ask liquidity.

**Test plan:**
- Use `depth_band_imbalance`, keeping the price band fixed rather than comparing arbitrary row counts.
- Start with the existing threshold grid and 1, 5, 30, and 60 second horizons. Treat these as exploratory settings, not proven optimal values.
- Record band coverage, eligible observations, exclusions, and outcomes by threshold and horizon.
- Compare signed outcomes with unconditional price drift over the same periods; disclose any additional analysis needed beyond the built-in report.

**Failure modes:** Displayed liquidity disappears, depth coverage is incomplete, or a directional relationship is smaller than execution costs.

**Advance only if:** Held-out results remain useful with sufficient support and credible fee, depth-cost, and latency assumptions across multiple recordings.

## S2 — Order-flow imbalance → continuation

**Hypothesis:** Changes in best bid/ask prices and displayed quantities provide directional information beyond a static imbalance snapshot.

**Test plan:**
- Use `event_ofi` only where source continuity and metric eligibility support it. Snapshot best-quote flow is a different metric, not a replacement.
- Evaluate the existing thresholds and horizons; inspect gap/reset exclusions.
- Compare with S1 on comparable eligible observations. If the built-in reports do not expose a matched sample, perform an explicit supplementary analysis rather than comparing unmatched averages as though equivalent.

**Failure modes:** Feed gaps, source-specific aggregation, or a reaction that occurs before a practical entry could arrive.

**Advance only if:** The relationship survives held-out evaluation and delayed execution assumptions; claims of improvement over S1 require a matched comparison.

## S3 — Executed trade flow → continuation

**Hypothesis:** Sustained aggressive buying or selling precedes further movement in the same direction.

**Test plan:**
- Use `executed_trade_flow` and retain the distinction between known and unknown aggressor sides.
- Compare short and longer horizons to identify continuation, decay, or reversal.
- Inspect representative successes and failures in Time & sales and footprint views without selecting only compelling examples.
- Keep the observation window and source clock explicit. Rolling CVD is not lifetime flow, a position, or net cash entering the asset.

**Failure modes:** Price already incorporates the trade burst, aggressor evidence is incomplete, or apparent gains disappear after entry delay and fees.

**Advance only if:** Useful outcomes remain after realistic execution assumptions and are not confined to contemporaneous price changes.

## S4 — Absorption → reversal

**Hypothesis:** Heavy aggressive selling with little downward price response and repeated displayed bid replenishment may precede an upward reversal; investigate the mirrored case separately.

**Test plan:**
- Begin with manual replay and journal observations at explicit decision cutoffs.
- Before systematic testing, define aggressive-flow strength, the observation window, maximum adverse price response, replenishment evidence, confirmation, entry timing, and invalidation.
- Implement a causal combined feature/evaluator before claiming an automated strategy result. Existing liquidity heuristics alone do not implement this strategy.
- Separate descriptive absorption evidence from the future reversal outcome.

**Failure modes:** Receive-time coincidence is mistaken for exchange causality; hidden liquidity or trader intent is inferred without evidence; examples are chosen after the reversal.

**Advance only if:** A frozen rule generalizes out of sample and supports actionable entries after costs. Do not label the result spoof detection or proof of a particular participant's intent.

## S5 — Completed hourly trend + short-term flow

**Hypothesis:** Short-term flow conditions are more useful when aligned with a slower price regime than when traded indiscriminately.

**Test plan:**
- Define the hourly regime using only completed candles available at the decision cutoff. Freeze the trend formula before evaluating held-out periods.
- Combine it with one separately evaluated family from S1–S3, not an unrestricted search over many signal combinations.
- Collect enough overlapping candle/order-flow history to cover warmup, multiple regimes, and chronological evaluation partitions.
- Compare the filtered policy with the same unfiltered baseline, reporting both outcomes and the reduction in opportunities.

**Implementation boundary:** The built-in runner does not automatically combine hourly context and order-flow signals. A causal joined evaluator is needed. Historical live candles do not reconstruct past books or trades; replay candles use retained observed trades and may be partial.

**Failure modes:** Using the eventual close of an unfinished candle, insufficient overlapping history, or a filter that merely selects a favorable market period.

**Advance only if:** The incremental benefit survives held-out testing and costs without relying on future candle information.

## S6 — Cost-aware execution filter

**Hypothesis:** Rejecting otherwise valid entries when spread, depth costs, or estimated slippage are unfavorable improves a defined policy's economic outcomes. This is an execution-policy experiment, not a standalone directional signal.

**Test plan:**
- Start from a frozen baseline signal and keep its candidate opportunities fixed.
- At each decision cutoff, estimate execution at a fixed size with explicit, dated fee assumptions and valid observed depth.
- Define rejection thresholds using training/validation evidence, then compare filtered and unfiltered held-out outcomes, opportunity counts, and exclusions.
- Stress latency, fees, slippage, partial fills, and inventory constraints. Use paper runs to inspect accounting and arrival behavior.
- For paired paper comparisons, use explicit runs/forks with equivalent stated funds and source positions. Do not reuse consumed liquidity as though it were replenished.

**Failure modes:** Assuming best-price execution for large orders, treating unknown fees as zero, ignoring missed opportunities, or confusing a depth estimate with guaranteed execution.

**Advance only if:** The benefit persists under disclosed stress assumptions. Any portfolio-return claim requires a sequential funded policy with explicit entry, exit, sizing, overlapping-signal, and exposure rules.

## Native BTC depth qualification — offline `native-depth-v1`

This is a separate data-qualification study, not an additional S1–S6 strategy
runner. Use [the offline qualification CLI](REPLAY.md#offline-native-depth-qualification)
on one completed local capture at a time. Its JSON receipt and `study` describe
source identity, coverage, exclusions and supported feature/label examples; they
do not fit a forecast, simulate trades or establish a signal. No capture results
or split dates are recorded here. The shared experiment protocol below still
applies.

**Scope and assumptions.** Keep one native BTC instrument, venue, quantity unit
and metadata version per comparison; do not pool spot and perpetual economics.
The selected book/trades pair must share the same pinned descriptor, including
lexical Decimal precision: numerically equal lot sizes with different stored
scales can imply different price rules and are not interchangeable.
Pinned metadata describes the instrument, not permission to trade it, entitlement
to a feed, or authorization to change recording/providers. Displayed aggregate
depth is not hidden liquidity, participant identity or a record of individual
placements/cancellations. Delivered nonhistory trade counts measure this feed's
accepted activity, not necessarily exchange order counts. Normalized verified
replay retains source quality and aggregation limits; it is not raw-decoder parity.
Synthetic/demo evidence is checked across all deliveries contributing to the
study clock, including unrelated streams that can close a label. Such evidence
prevents native eligibility even when the selected BTC streams appear native;
absence of these markers is not source authentication.

**Time and sample support (implemented).** Process complete atomic deliveries in
replay order, including empty deliveries, using the receive-monotonic high-water
frontier of one recorded clock. Do not sort by exchange time, receive ordinal or
wall time. Ties share a frontier; bins are closed-left/open-right. After each
boundary, the first **admitted book or nonhistory trade** anchors the run at
`t0`; empty, unrelated or excluded deliveries do not anchor it. Candidate origins
are `t0 + k * 60s` for integers `k >= 1`, counted only when the frontier reaches
them. Empty and unrelated deliveries can advance closure in an existing run,
but do not refresh either channel.

This frozen receive-clock policy is not a publication-time or consumer-availability
policy. A receipt before a cutoff can be published after it. Optional recorded
publication stamps retain their own local stage and clock scope; they do not
prove that a downstream consumer had the evidence. Missing or incomparable stamps
remain unavailable, not substituted receive times. A decision-time availability
study would require separate evidence and a separately specified policy; neither
that study nor a publication-highwater clock is implemented here. Preserve the
original `native-depth-v1` audit rather than reinterpreting its cutoffs.

At grid cutoff `c`, use the last admitted book with observation time strictly
less than `c`; require `c - observation_time < 5s`. Close the cutoff before
admitting any delivery at `c`, including all tied deliveries. Each minute uses
61 endpoints and 60 returns. Clock changes, source loss/reset and invalid books
break continuity before new evidence is admitted; no book or tape observation
survives a boundary. Within the same clock, cutoffs already reached by the
boundary frontier close first; a clock change supplies no comparable elapsed
interval.

Admission also requires the book's original receive time to equal the replay
high-water mark. A lagged book is excluded and causes a boundary, not retimed
into a fresh observation. Otherwise admitted late-delivered nonhistory prints
still count at their delivery frontier, not their older source timestamp.
Trade admission requires successful reduction of the complete transaction;
retained normalized input is not proof of acceptance. Duplicate,
sequence-rejected, reducer-rejected and subscription-history prints are excluded.
Each print must also satisfy the pinned instrument's native price and size
rules, including significant-digit precision and lot alignment. Invalid prices
or sizes never supply tape evidence or native eligibility.
The tape requirement is at least one admitted trade within the current segment
before the window's closing cutoff, not one trade per second or per minute.
Once tape has been observed, a later zero-trade minute can be supported; this
does not prove that every exchange trade was captured. In particular, a delivered
zero count cannot distinguish a quiet market from a silently failed trade channel.
The segment rule supplies no independent per-window health or certain-silence
evidence. Hyperliquid supplies no reliable subscription-history marker:
“nonhistory” means admitted without that flag, not proof that every print was a
new post-subscription execution.

The first origin always lacks the strict-before endpoint at `t0`: its baseline
is excluded even if data arrive exactly at the anchor. Its label needs another
full minute. With otherwise continuous support, the earliest supported origin
is `t0 + 120s`, recognized only at `t0 + 180s`. The last reached origin remains
pending until its next minute closes; a boundary instead interrupts its label.
A trailing partial minute creates no extra origin, and a run shorter than 60s
has no candidates. Never extrapolate, smooth, invent timestamps or stitch runs
or sessions together.

**Read the support counts before promoting anything.** For each session let
`C = candidate_origins` and `S = fully_supported_origins`. The report accounts for
`C = completed_origins + interrupted_origins + pending_origins`, with at most
one pending origin. Completed means its label minute closed, not that the pair
was supported. `excluded_origins = C - S` includes interrupted and pending
origins. `paired_coverage = S / C` when `C > 0`, otherwise `null` (unavailable),
not zero or a passing ratio. All reached warm-up and tail origins stay in `C`.
This is an **anchored-run denominator, not entire-session coverage**: unanchored
time, runs shorter than 60 seconds and unreached partial tails add no candidates.
Repeated interruptions can therefore leave the ratio unchanged while excluding
substantial session time. The receipt supplies neither a fixed whole-session
window denominator nor elapsed-time loss accounting. Those separate diagnostics
would be needed before interpreting support as session-wide availability; they
are not implemented or silently added to this frozen policy.
Independent exclusion counts use this same denominator and can overlap; their
sum is not the excluded-origin count. Baseline quality is assessed for every
reached origin, but `label_missing_book`, `label_stale_book` and
`label_missing_tape` are **full-label-only** counters: they are assessed only
when the entire label minute closes. They do not count observed partial-label
failures in interrupted or pending labels. Those origins remain in `C` and in
the interruption/incomplete-label counts, not in the label-quality counts.
A zero label-quality count therefore does not establish that unfinished labels
had valid observed endpoints.

| Report evidence | Interpretation and audit action |
| --- | --- |
| `baseline_missing_book`, `label_missing_book` | At least one required grid endpoint is absent, including the first anchor endpoint. Label counts cover completed labels only. Obtain uninterrupted supported history; do not substitute a zero return. |
| `baseline_stale_book`, `label_stale_book` | An observed book fails the strict age limit at an endpoint. Label counts cover completed labels only. Inspect admitted cadence and lagged-book boundaries; a retained projection is not a fresh sample. |
| `baseline_missing_tape`, `label_missing_tape` | No admitted trade has been seen in the segment before that cutoff. Label counts cover completed labels only. Check channel coverage and trade exclusions, not just raw print counts. |
| `baseline_missing_band` | The final baseline book lacks two-sided 1 bp reach or has zero total depth in that band. More time does not create missing depth; inspect available native coverage. |
| `interrupted`, `incomplete_label` | A boundary interrupted a reached origin, or the last origin is still pending. `incomplete_label = interrupted_origins + pending_origins`; no future label is inferred. |

Book observations count admitted deliveries, including identical books;
`changed_states` counts changes between consecutive admitted books within a run,
not the first state of each run. Each band's `covered` count uses
`book_observations` as its denominator; it is not paired-origin coverage.
Maximum observed reach is not a claim of continuous coverage. A `null` feature,
label or example is unavailable, not zero. Sparse CLI `counts` omit zero-valued
counters; do not confuse that omission with a missing numerical study value.
Retain failed/fenced sessions as audit outcomes rather than silently dropping
them. Receipt hashes and pinned source declarations establish recorded identity
and integrity checks, not source authentication; see the CLI result flags in
[REPLAY.md](REPLAY.md#offline-native-depth-qualification).

**Features and target (implemented).** For origin `o`, write `p(c)` for the
eligible strict-before midpoint at cutoff `c`, and use natural logarithms.
Baseline variance is
`sum(log(p(o-60s+j*1s) / p(o-60s+(j-1)*1s))**2, j=1..60)`;
label variance is
`sum(log(p(o+j*1s) / p(o+(j-1)*1s))**2, j=1..60)`.
They share the endpoint seed `p(o)`, never a return. Neither is a directional
return or annualized volatility. Baseline trades count eligible nonhistory
trade events whose delivery frontier falls in `[o-60s,o)`, not delivery batches.
A batch containing three admitted prints contributes three; excluded prints
contribute none. A delivery exactly at `o` belongs to the following minute.

The other baseline features are final spread in bps and final fully covered
1 bp snapshot imbalance
`(bid_depth - ask_depth) / (bid_depth + ask_depth)`, using the book strictly
before `o`. All price endpoints require freshness, but the baseline band
requirement applies to that final snapshot, not every grid point; the label
does not require band coverage. Feature and label ranges are separate in the
report. Its single supported example and possibly unsupported `pending_baseline`
are diagnostics, not a full sample export.

Audit two-sided reach and coverage at 1, 2, 5 and 100 bp; only the fully covered
1 bp band defines this experiment. For consecutive eligible books, compare old
resting absolute-price quantities with new displayed quantities inside the
**same band around the new midpoint**, requiring both old and new book extents
to cover its outer limits. This residual removes mechanical band movement:
unchanged absolute-price depth under a shifted reference must give zero.
It is not event OFI and does not identify replenishment or order intent.

The implemented residual is the **signed net quantity**
`r = (new_bid_depth - old_bid_depth) - (new_ask_depth - old_ask_depth)`
in that common 1 bp band. Candidate pairs are consecutive admitted book
observations within a run, including unchanged states. Supported pairs require
common-band coverage and an old-book age strictly below five seconds;
`missing_band_pairs` and `stale_pairs` are independent, possibly overlapping
counts. `zero_pairs` counts supported pairs with `r == 0`, which can also result
from equal bid and ask changes; it is not evidence that a mechanical-shift
control was run or that both sides were unchanged. The report exposes aggregate
signed and absolute sums over supported pairs only. It does **not** expose
per-origin residual features, separate side-change squares or a residual
variance estimator.

**Prespecified next-minute comparison (not implemented by the qualifier).**
After the support gate below, fit a simple linear regression of
`log(next_minute_variance + 1e-16)` on the four baseline features and an intercept
using training data only; standardize predictors with training statistics.
For fitted log prediction `eta`, use `h = max(exp(eta), 1e-16)`. This remains a
geometric-scale benchmark for the shifted label, not an estimate of conditional
arithmetic mean variance. Expected QLIKE is minimized by the conditional
arithmetic mean of its scored label, so exponentiating a fitted mean log alone
does not target that optimum. No bias correction or training-only calibration
is implemented or implied; any alternative would require a separately frozen
comparison, not a silent change to this formula. Freeze the fitting
and any rank-deficiency handling before validation. Compare with the identical
model plus just one feature: the prior-minute sum of squared bid and ask residual
depth changes divided by the 60-second duration. Require all residual pairs to
be eligible in that window. Use exactly the same paired origins, preprocessing,
target and estimator for both models; report additional sample loss from this
requirement. This proposed side-wise squared-change feature is not the square
of the implemented signed net residual, nor recoverable from its aggregate
signed/absolute sums; it needs separate per-window computation and eligibility
accounting before fitting. The qualifier does not implement that computation,
matched-model sampling, fitting or controls. No feature/band/horizon search on
the test set.

Controls are the unchanged-depth mechanical-shift zero check, the baseline-only
ablation, and a training-only within-session time-shifted residual negative
control with nonoverlapping feature/label windows. Inspect support and outcomes
by session and recorded source mode; do not interpret feed cadence or aggregation
differences as economic improvement. A control failure stops promotion.

**Stopping and promotion gate (proposed, not enforced by the CLI).**
The qualifier enforces the timing and admission rules above, but does not assign
splits, purge/embargo samples, evaluate these support thresholds, fit models,
score predictions or construct uncertainty intervals. `study_eligible=true`
means only native eligibility plus at least one supported pair.
- Freeze manifest/receipt identities into chronological, disjoint sets with at
  least **3 training / 2 validation / 3 test independent UTC days**. Keep sessions
  separate, all sessions of one day in one set, and do not count overlapping
  captures as independent evidence. Use recorded wall provenance only to assign
  UTC days, never to reconstruct elapsed time. Uncertain day attribution stops
  splitting. Purge feature/label windows crossing a split and embargo at least
  120 seconds around each boundary; adjacent windows must not contaminate splits.
- Require **at least 90% candidate paired coverage and 30 nonoverlapping
  next-minute label origins per session**. Let `M` be the supported matched
  origins after adding residual-feature eligibility; require `C > 0`,
  `M / C >= 0.90` and `M >= 30`, retaining the original anchored denominator
  including cold-start/tail exclusions. The current report supplies `S`, not
  `M`; `M <= S`, so baseline support alone cannot pass this gate. Shared feature
  history still induces dependence. If any required support or controls fail,
  stop at data audit: no testing, alpha or forecast claim.
- Freeze both models after train/validation and evaluate the untouched test once.
  Score paired QLIKE `y_score / h - log(y_score / h) - 1`, where
  `y_score = max(y, 1e-16)` and `h` is the floored prediction above. The observed
  label floor is for scoring only; report label/prediction floor counts and never
  replace missing labels. Near-zero labels are scored as the floor, so this
  objective is not the unfloored variance target; disclose floor sensitivity
  without retuning the frozen score on held-out outcomes.
  Require **at least 2% lower held-out mean paired
  QLIKE loss**, relative to the baseline, and a **session-block 95% interval
  lower bound above zero** for the paired loss reduction. Resample whole sessions
  (group same-day sessions together), not individual origins; freeze the interval
  procedure before opening test outcomes. Zero baseline loss cannot demonstrate
  the required relative improvement. A failed gate is rejected or inconclusive,
  not an invitation to retune on the same test.
- Passing is evidence for this narrow variance-forecast comparison only, not
  causality, execution profitability, live readiness or permission to trade.

The minimum three independent test days is thin uncertainty support, not a
guarantee of a reliable interval. An ordinary three-draw day-block bootstrap
has only ten distinct day-count combinations; repeating draws does not add
independent days. Treat minimum-size evidence as a pilot for uncertainty
assessment, retain the frozen gate and seek stronger independent support before
claiming significance. No bootstrap, fitting or new study infrastructure is
implemented by this guidance.

**Literature limits.** [Cont, Kukanov and Stoikov, arXiv:1011.6402, §2](https://arxiv.org/html/1011.6402v3#S2)
defines best-quote event OFI and relates it to **contemporaneous** price changes;
that does not validate a next-minute forecast or turn snapshot residuals into
event OFI. [Ramachandran, arXiv:2611.24028v1, §7](https://arxiv.org/html/2611.24028v1#S7)
uses Binance aggregated-trade activity and, for the book analysis, roughly
30-second perpetual snapshots at **1–5% depth**, with distinct aggregation,
sampling-noise and seasonality treatment. Its empirical mechanism evidence is
not a demonstrated trading strategy or participant-level causal identification.
This 1 bp receive-time audit neither replicates those deep bands nor estimates
roughness, Hawkes kernels or market-maker learning; 100 bp coverage alone would
not supply the paper's full depth or time support.

## Shared experiment protocol

1. **Freeze the question:** Record the experiment ID, instrument/venue, hypothesis, feature definitions, decision clock, candidate thresholds/horizons, and success/rejection criteria before inspecting held-out outcomes.
2. **Collect evidence:** Record multiple real sessions spanning quiet, directional, and volatile conditions. Synthetic data validates machinery, not trading edge. Live viewing alone does not record a session. Stop an existing network-enabled server before running a standalone collector.
3. **Preserve provenance:** Keep capture path/identity, configuration, source revision, fee source/date or explicit assumption, latency/slippage assumptions, and eligibility/exclusion reasons.
4. **Split chronologically:** Use train/validation/test separation with purging and embargo safeguards. Select settings using train/validation only. A test partition repeatedly consulted for tuning is no longer an untouched holdout.
5. **Report support and uncertainty:** Retain all attempted candidates, failed attempts, sample counts, exclusions, and per-session variation. Overlapping outcomes are dependent; do not treat their count as independent evidence. Any confidence analysis must respect that dependence.
6. **Review economics:** A favorable midpoint markout is not an executable return. Include both sides of any proposed round trip, known-depth costs, fees, and delay assumptions where the evaluation supports them; otherwise label the missing economics.
7. **Inspect replay:** Review successes and failures using only evidence available at the decision cutoff. Later journal notes do not become historical knowledge.
8. **Define a complete policy before portfolio claims:** Specify exits, sizing, cooldowns, overlap handling, maximum exposure, and behavior on unavailable evidence. For unlevered spot, bearish evidence means avoiding buys or reducing existing inventory, not opening an unsupported short.
9. **Keep the outcome:** Mark the experiment supported, rejected, or inconclusive with evidence links. A negative result is useful; do not discard it and report only successful variants.

## How to resume

- [Demo, recording, replay, and research CLI/configuration](DEMO.md)
- [Terminal controls, Paper, Journal, and Research](TERMINAL.md)
- [Analytics formulas, coverage, and quality boundaries](ANALYTICS.md)
- [Execution-cost and comparison assumptions](COSTS.md)
- [Replay clocks, determinism, and seek behavior](REPLAY.md)

Research runs start through the CLI; the browser Research tab displays persisted attempts. Use the same `--state-dir` for the server and research commands. Capture paths and attempt IDs should come from actual command output, not invented examples.

For each future experiment, append or link a result record containing: experiment ID, research attempt IDs where applicable, capture/config/source identities, sample coverage, assumptions, held-out outcomes and variability, exclusions, replay/journal evidence, and the supported/rejected/inconclusive decision. No results are recorded in this backlog yet.

## Deferred directions

- Passive market making: no queue-position or passive-fill model.
- Cross-exchange arbitrage: observed differences do not establish executable access, inventory availability, atomicity, or transfer feasibility.
- Funding arbitrage: isolated perpetual funding accounting exists under explicit models, but there is no hedged multi-leg strategy, automatic context-to-funding-model conversion, borrow/transfer model or validated executable arbitrage.
- Spoof-detection strategies: aggregate public books cannot establish trader intent.
- Complex machine learning: establish simple, interpretable baselines and cost-aware held-out evidence first.

This backlog authorizes no private exchange integration, live orders, credentials, wallets, or real funds.
