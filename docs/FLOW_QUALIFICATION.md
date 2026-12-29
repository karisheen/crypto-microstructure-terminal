# Offline flow qualification

Synthetic F10 decision/ledger exercise, not live display, ordinary recording or Reservoir replay. From checkout root use project **Python 3.13** (`.venv/bin/python`); if provisioned elsewhere, substitute its absolute executable path below. No provider access. Scope: synthetic Hyperliquid default BTC perpetual, USDT price, USDC collateral/P&L (no FX), internal 0.1-USDT price units (not native tick), 0.00001-BTC sizes, nanosecond monotonic clocks. Quarantine the first **nonempty** trade array after startup/reconnect; exclude at/below-watermark prints. Healthy empty bins cannot qualify; unknown silence is not witnessed quiet.

## Inspect one cut or all five slots

Run from the checkout root; these commands **describe** workflows and do not open a feed:

```sh
.venv/bin/python -B -m tools.qualify_flow --scenario race --slot 0 --row 13
.venv/bin/python -B -m tools.qualify_flow --scenario late --slot 0 --row 153 --json
.venv/bin/python -B -m tools.qualify_flow --scenario combined --campaign
.venv/bin/python -B -m tools.qualify_flow --scenario recency-trap --campaign --json
```

Scenarios: `cold`, `lag-trap`, `clustered`, `late`, `combined`, `quiet`, `race`, `latched`, `lost-callback`, `after`, `unknown-onset`, `recency-trap`, `unstarted`, `failed-start`, `interrupted`, `unresolved`. Default slot 0; `--slot` accepts 0–4, `--row J` accepts 0–359, `--rows` emits all rows, `--json` exact diagnostics. `--campaign` simulates five fixed hypothetical UTC slots, **not** five observed days. `combined` has 81% combined retention despite separate 90% screens; `lag-trap` passes F10 but fails H/K, `recency-trap` retains F10 but loses K. `clustered` tests quote timing; `race`/`latched`/`lost-callback`/`after`/`unknown-onset` test fault timing; `quiet` tests witnessed inactivity.

Each 60-minute slot has 360 scheduled decisions at `D=S+10j s`, `j=0…359`; the delayed quote time is `A=D+250 ms` and the horizon is `A+10 s`. Apply **whole batches with commit `hi < cut`**, not merely received/published batches or a delayed timer wake; feature completion must have `hi < A`. A bracket straddling a cut is ambiguous; equality is not on time. Select the latest committed BBO, then validate both sides, path and original receipt age `<1 s`; never fall back behind a newer invalid BBO. Duplicate identities do not refresh receipt age. An exactly 1-second-old quote fails. The three required touches are D, A and A+10 s. `always_fresh_sensitivity` checks **receipt age only** between touches: fresh one-sided or invalid updates can escape that age screen. It does not certify continuous two-sided liquidity. A pre-D interlock suppresses admission. A fault detected between D and Work completion suppresses affected lanes, possibly yielding a same-prefix shadow; detection after completed work preserves F/T but can impair audited scoring. Unknown necessary onset or broken reconciliation cannot be labeled healthy.

Five adjacent 10-second bins ending at D require healthy, positive known-side BTC volume. With current count `N0`, current volume `V0`, four earlier volumes `V1…V4`, and current buy/sell volume, set `delta=buy−sell`, `g=delta/V0`. A burst has `N0≥3`, `V0≥2×(V1+V2+V3+V4)/4` and `max(buy,sell)/V0≥0.70`; `x=sign(delta)` for a burst, otherwise 0 **only on eligible rows**. `Y=10000×[m(A+10 s)/m(A)−1]` basis points, `m=(bid+ask)/2`; an observed zero Y is not missing. It is a delivered midpoint change, not a trade return or fill.

Read the row's frozen `inputs/ready/scored` masks, `input_status`, `compute_status`, `trigger_status`, `shadow_status`, `outcome_status` and later `audit_status` independently. `Q` counts book-only identity/path and valid three-touch support, ignoring tape and computation. `F` counts input-eligible features completed on time, even if later impaired; the separate F-input audit checks that frozen input/path retrospectively through D, whereas scoring also requires valid later outcome support. `J` counts F with valid audited input/path and observed Y, so `J≤Q`. `T` is all on-time classified triggers before consulting Y; `O` is T with audited observed scores. `L` is a disjoint same-prefix late-only shadow trigger on an input-eligible deadline miss; `U` is unresolved shadows on those misses, **not** unknown-input origins. Disclose `O/T`, `T/(T+L)` and combined `O/(T+L)` overall and by side; zero denominators are unavailable, not passing. Each planned slot retains all 360 rows, including unstarted, failed-start or interrupted slots. The five-slot proposed screens require `F,J≥324` per slot, `O/T≥90%` and `T/(T+L)≥90%` pooled and by side, `U=0`, and at least ten T per direction pooled. Numerical passage alone grants nothing.

`M0` is quote-only lagged 10-second midpoint return and spread; `M1` adds ordinary trade predictors `g`, `log(1+N0)` and `log(1+V0/1 BTC)`; `M2` adds current burst x. `M01` is M0/M1 common support, **not** a fitted model: it asks about the ordinary-flow **bundle**, not sign alone. `H` is M1/M2 common support for burst beyond ordinary flow. `K` compares current versus recorded `x(D−60 s)` on narrower connecting-history support; missing or late historical work cannot be reconstructed as on-time or replaced with zero. Inspect all three mask stages, buy/sell/nontrigger retention, unknowns, conditional predictor variation and quote-only opportunities forgone.

The headline `comparison_supported` is a conservative **H AND K** policy requiring directional and conditional variation support at ready and scored stages, per slot and pooled. It is not a universal verdict on M01 or every conditional question: H can retain support while K fails. Keep their separate results and the numerical screen visible. `outcome_variation.Q` covers **all scheduled rows**, not only quote-eligible rows: known = Q and unknown = scheduled − Q. `outcome_variation.F10` describes all F rows, including missing or unaudited outcomes; `outcome_variation.J` describes only the audited scored subset. For one `unstarted` slot, Q has 0 known and 360 unknown outcomes, while F10 and J each have 0 known and 0 unknown outcomes because their populations are empty. Observed zero Y is valid; absent or unaudited Y is not zero. Predictor rank, target variation, conditional support and useful prediction are different claims. Descriptive Y or signed means on selected rows do not establish population-wide effects, fills, costs or profit.

A possible **future, separately authorized** direction-specific comparison would hold count and volume fixed and add only `g` on identical rows. The existing `g_conditional` predictor diagnostic is not that fitted comparison. This proposal does not replace the frozen M01 bundle, change its masks or change the B.1 numerical gates. Proposed H/K forecast-loss contrasts, precision and attrition requirements are not computed model results or implemented permission gates here.

## Receipt health and reproducible boundary cases

The serialized offline consumer preserves `received ≤ published ≤ application.lo ≤ application.hi`, atomic whole-array application and evidenced stream order at shared endpoints. Application time determines tape-bin membership; it does **not** erase an earlier receipt. For each active bin, health coverage starts at the earlier of its nominal left edge and its earliest contributing receipt, and extends through the required cut/completion or later audit. Apply this provenance to M1, F/M2 and dependent lagged K, including activity explanations. Quarantined and duplicate prints do not become new activity. Empty bins retain their full nominal-interval health test: witnessed quiet is different from unknown silence. Book and tape independently require reader/reducer/consumer health; deliveries alone renew no lease and a reconnect does not repair old gaps.

Use the CLI fixtures above for the unchanged controls. For receipt-boundary regressions, construct the following deterministic event changes to a fixture, keep its other events and all scheduled rows, and regenerate its producer terminal after editing. Times below are relative to the slot start; restriction intervals are half-open.

| Synthetic construction | Required distinction |
|---|---|
| Slot 0 of `lag-trap`: first nonquarantined print received at 9.950 s, published at 9.960 s, applied at 10.301 s (source time 9.940 s); report a tape restriction at 59 s over [9.940, 9.980) s | The print stays in [10, 20) s, but row 6 loses F and J. Against the healthy queued control, slot Q stays 329, F goes 325→324 and **J goes 324→323**. T/O stay 20/20; L/U stay zero. Leave the other four slots unchanged: the per-slot J gate must refuse the campaign. |
| Extend that restriction to 10.001 s; separately move it wholly before the contributing receipt | Crossing the bin edge must not change the restricted result. A nonoverlapping earlier restriction must not exclude the healthy queued row. Exercise exact receipt and restriction endpoints too. |
| In `cold`, make the oldest contributing array for D=130 s received at 79.950 s, published at 79.960 s and applied at 80.301 s; expire all tape stages from 79.900 s until restart at 79.990 s | Lease-only loss must withhold the affected F sign and dependent K at D=190 s, even without a retrospective restriction. Healthy queued delivery remains admissible. |
| Make an array received at 119.950 s, published at 119.960 s and applied at 120.301 s; restrict [119.940, 119.980) s before D=130 s | M1 at D=130 s must use its contributing receipt, not just the latest nominal bin. Unaffected M0 remains available. |
| Reveal the receipt restriction before D, between D and completion, or after completion | Respectively remove affected inputs; retain frozen inputs but suppress affected readiness with shadow/U; or preserve work/sign and restrict audit/scoring, including dependent K. Do not rewrite decisions. |
| Remove one quote side only between valid endpoint touches while keeping receipt age fresh | Endpoint Q/J and the age-only sensitivity can remain unchanged; this is not continuous two-sided support. |

The ordinary `lag-trap` retains F10 triggers but loses them from H/K because the lagged quote is stale. `recency-trap` retains them in H but not K because historical work finishes exactly at its deadline. `combined` passes the separate pooled and directional 90% screens while retaining only 81% jointly; a flat target can coexist with predictor variation. These are synthetic counterexamples, not observed frequencies. Likewise, moving three adverse completions to the deadline in a constructed twelve-trigger example can change the selected signed mean from −0.25 bp to +1 bp while retaining only 9/12 on time. Selection changes the descriptive answer, not the market path.

## Two separate offline analyses

```sh
.venv/bin/python -B -m tools.flow_alignment
.venv/bin/python -B -m tools.flow_controls
```

`flow_alignment` verifies pinned BTC Reservoir projection bytes and compares fixed-grid phase shifts, same-timestamp group deletion and a grouped-event clock. Its source UTC timestamps are **not** consumer application times; selected examples and phase counts are temporal sensitivity, not feed-loss frequencies or F10 outcomes. Data: [Hydromancer Reservoir, Hydromancer B.V., CC BY 4.0; source scope and changes](live-display/reservoir.md). `flow_controls` prints entirely constructed numerical stresses for matched support, ridge duplication, overlap/dependence, hypothetical power, missingness, capacity and cost. Its assumed bp² dispersions and costs are not observations, fitted forecasts or spending rules.

## Persist and recover a synthetic attempt

Create a private parent **outside every checkout**; `--record` requires a new child directory, and `--inspect` reads either one attempt or a five-slot parent:

```sh
umask 077
OUT="$(mktemp -d "${TMPDIR:-/tmp}/flow-offline.XXXXXX")"
.venv/bin/python -B -m tools.qualify_flow --scenario cold --slot 0 --record "$OUT/cold-slot"
.venv/bin/python -B -m tools.qualify_flow --inspect "$OUT/cold-slot" --row 13
.venv/bin/python -B -m tools.qualify_flow --scenario combined --campaign --record "$OUT/five-slots"
.venv/bin/python -B -m tools.qualify_flow --inspect "$OUT/five-slots" --json
```

Records contain source/consumer journals, plan, terminals, failure record and joint binding. There are three distinct checks: the independent producer terminal commits to the source prefix; the consumer chain binds exact source bytes, normalized state and frozen decisions; the two durable journals and joint binding reconcile counts, roots and retained rows. None authenticates a dishonest producer or proves absence of upstream omissions. Inspect verifies the common prefix; missing binding, seal, identity or campaign consistency hard-fails/quarantines. Recovery is read-only: it cannot manufacture missing work, finish an interrupted publication or turn unresolved scores into observations.

Raw source-event schema, frozen decision schema, protocol and policy remain unchanged. `f10-binary-v1` remains a 48-byte big-endian `>IQI32s` header (payload length, sequence, CRC32, digest) plus payload; its digest is SHA-256 of previous digest bytes, big-endian uint64 sequence and payload. Sequence begins at 1 with a zero initial digest; payload bounds remain 1…1,048,576 bytes. Receipt provenance is derived from retained source events, not a new wire field. Unchanged framing does **not** mean old semantics are silently accepted: legacy decisions/bindings that disagree with corrected replay fail closed and remain quarantined, rather than being rewritten or grandfathered. Preserve old evidence with its original implementation identity.

Publication stages and fsyncs `.binding.pending`, validates retained content/identities under lock, links `binding.json`, syncs the directory and validates again. **Removing pending is the publication linearization point**; a linked binding or `failure.json` marked complete is insufficient while pending remains. `ledger.PublicationStop()` is a one-way callable token with `set()`, `is_set()` and `wait(timeout)`. Passed as `record(cancelled=token)`, it serializes stop acceptance against pending unlink: a stop accepted first prevents publication; a stop accepted after commit does not retroactively unseal it. `GuardSampler.halt` uses this token. Ordinary cancellation callbacks remain cooperative, with a final post-validation poll; they do not provide the token's atomic stop-versus-commit ordering.

Reproduce stop-boundary cases by requesting stop during the last snapshot and each final binding validation while pending exists; each must refuse and recover unsealed. Keep a no-stop control and a stop-after-commit control. A refused attempt still needs durable failure evidence and retained-byte accounting; interruption during revocation must leave pending until failure is durable. These are process-death boundaries, **not a universal power-loss guarantee**, hostile-writer protection or a storage hardware qualification.

Guard output `ledger_seal_status="verified"` means a seal verified at record time; `"not_verified"` means no such verification. Neither asserts stop ordering or fresh recovery. A valid seal, successful cold recovery, host qualification and study support are separate results: guard refusal can coexist with an intact seal. `--record` cannot overwrite, write inside checkouts or create parents. `qualify_flow` exit **0** means issue-free report (even simulation), **1** hard-fail/evidence/storage error, **2** usage/destination error. JSON errors avoid echoing supplied paths. Simulation success proves no persistent or host qualification.

## Host workload: pressure is not pull

On macOS, `tools.benchmark_flow` generates synthetic rates (book 1–200/s, tape 1–100/s), measures this host's record/recovery and reserves resources; it is not a feed benchmark. Examples, each requiring a distinct new root on the boot filesystem outside every checkout:

```sh
.venv/bin/python -B -m tools.benchmark_flow --book-rate 20 --tape-rate 10 --seconds 3600 --plan-only
.venv/bin/python -B -m tools.benchmark_flow --book-rate 20 --tape-rate 10 --seconds 3 --items 8 --stall 0.2 --root "$OUT/pressure"
.venv/bin/python -B -m tools.benchmark_flow --book-rate 10 --tape-rate 5 --seconds 3600 --pull --root "$OUT/pull"
```

Default open-loop pressure; `--paced` follows wall-clock targets; `--pull` waits for writer credit **before requesting** events, not open-loop capacity. `--items`, `--bytes`, `--age-ns` cap queues; refusal retains partial/failure evidence. `--plan-only` reads host preflight but writes nothing. JSON gives `qualification`, `sealed_hour`, record/recovery and guard status. Exit **0** means accepted full hour or plan-only preflight; **2** refused. Shorter settled runs cannot qualify a full hour. Pass retained charges through `--sealed-bytes`, `--auxiliary-bytes`, `--failed-attempt-bytes`; zero defaults do not audit disk. Host guards and measured acknowledgement/service do not make synthetic Work clocks observed deadlines.

Keep outputs private: raw event shapes, inferred observations and possibly sensitive fields are not publication licenses. This workflow neither establishes research/retention/redistribution rights nor authorizes collection, trading, spending or a later measurement. No B.3 authority follows. The pinned historical audit concerned a different implementation and recording, with no historical consumer-application witness; do not attribute its measured availability to this synthetic oracle or infer how a source would behave now. Never transfer earlier host rates, service times, disk accounting, availability or numerical receipts to corrected code or different framing. Pull pacing is not open-loop capacity, synthetic Work timestamps are not observed deadlines, and settled byte accounting is not a continuous peak measurement. Review support, missingness, host scope and permissions separately before any new decision.
