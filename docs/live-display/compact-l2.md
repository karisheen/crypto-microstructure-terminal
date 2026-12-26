# Hyperliquid compact L2: bounded display qualification

## Decision and scope

The [aggregate evidence](../evidence/hyperliquid-compact-l2.json) records two complete paired runs: six default perpetuals, 85 seconds each, 510 seconds of observed slot time.
Ordinary `l2Book` (`slow20`) was requested first in every qualifying pair; compact `l2` ran concurrently on the same authorized transport budget.
Startup-inclusive time-current rose from **31.423161% to 96.987611%**, a **65.564450 percentage-point** gain.
There were **863 actual compact diffs, 18 non-initial exact 20-by-20 matches, and zero matched mismatches**; matches are pair observations, not independent evidence from each lane.
**Decision:** use compact depth for that public display profile. The paired comparison measured native publication, not a browser or a long-term availability guarantee.
Qualification is limited to unaggregated depth 20, verified active default-perpetual metadata, and personal display; it does not qualify spot, builder namespaces, larger depth, capture, or exact event flow.
Public endpoints do not confer permission to record, redistribute, or trade. Only aggregate operational counters are published here, never reusable market histories or individual event timestamps.

## Protocol, sources, and implementation pins

- [Published subscriptions](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/subscriptions) specify `l2` with `c`, optional `s`/`m`, an initial `s` snapshot, and `u` or compressed `c` diffs; this profile omits aggregation options.
- Decode compressed diffs as canonical base64, raw DEFLATE, UTF-8, then exact JSON. Remove indices from the **previous** sorted side before upserting by price; diffs omit order counts.
- [Heartbeat rules](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/timeouts-and-heartbeats) describe a 60-second server silence timeout and application ping/pong; neither acknowledgments nor heartbeats refresh book freshness.
- [Published limits](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits) include 10 sockets, 30 new sockets/minute, 1,000 subscriptions, and 2,000 outbound messages/minute per IP; local shared limits remain authoritative and may be stricter.
- [Precision rules](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/tick-and-lot-size) require metadata-bound size precision and perpetual price precision, with the integer-price exception; validation uses exact Decimal, not float rounding.
- Flowsurface's [book](https://github.com/flowsurface-rs/flowsurface/blob/78f2fdd78394439d213eb1a1fe8aa8a4dc8f7704/exchange/src/adapter/hub/hyperliquid/book.rs) and [stream](https://github.com/flowsurface-rs/flowsurface/blob/78f2fdd78394439d213eb1a1fe8aa8a4dc8f7704/exchange/src/adapter/hub/hyperliquid/stream.rs) illustrate the positional reconstruction and `type=l2, c=coin` subscription without precision overrides.
- [NautilusTrader's compact reconstruction](https://github.com/nautechsystems/nautilus_trader/blob/32da20f640e4b52829265c56e9db6e7b46fa488f/crates/adapters/hyperliquid/src/websocket/l2.rs) accepts equal timestamps. Tapephase rejects ties rather than guessing whether a snapshot already includes a same-time update.
- These are protocol comparisons, not copied implementations or independent live correctness oracles. Published documentation is mutable; commit links pin the implementation comparisons.
- Measurement implementation revision: `db1b4de12ac518b0ae5ca16028a4211acdb49674`; [observer](../../tools/measure_hyperliquid_l2.py), [decoder](../../src/workstation/adapters/hyperliquid_l2.py), and [display owner](../../src/workstation/display_profile.py).
- Decoder strategy/revision is `hyperliquid-compact-l2-v1`; provenance distinguishes `feed=l2`, `order_counts=unavailable`, and reconstructed `ws_delta` from ordinary snapshot depth. Neither source claims exact event flow.

## Admissions, clocks, and stop rules

Admission requires the existing operator-authorized personal-display configuration and attestation, restricted to Hyperliquid, with the original primary, duration, and port.
The ordinary command lock, OS singleton, and retirement handoff remain in force; there is no alternate launcher, connector, host, or bare-socket bypass.
Metadata resolves through the started profile before measurement. Two private supervisors occupy an otherwise empty profile; no quote owners, registry leases, sinks, discovery, or outstanding HTTP scope may coexist.
Pairs share normal authority, pacing, budget, and the display worker. Subsequent ownership inherits the previous deadline and charges; restarting does not replenish allowance.
The comparison accepts distinct BTC/ETH/SOL/HYPE/AAVE/PENDLE symbols, 2–300 seconds per slot, at most 900 seconds total, and only the remaining authorized allowance.
Host: shared Intel, two physical cores, 8 GiB RAM, macOS Ventura; measurement priority adjustment +12.
The nominal 15-second host guard stops on pressure level other than 1, swapouts above 32,768 4-KiB pages per sample, or three consecutive sampled idle readings below 12%.
Protocol incompatibility, input loss, overflow/capacity pressure, authority refusal, owner contamination, deadline, and cancellation also stop or censor measurement; they cannot be retried around the permit.
Readiness integrates monotonic elapsed slot time, including startup and the final silence tail; a valid source receipt expires after 5 seconds without new eligible evidence.
Startup is unavailable time, not an already-established stale book. After-both statistics begin only once both snapshots exist; stale episodes and recoveries are censored at slot boundaries.
Receive/exchange interarrival statistics include valid books within one connection epoch. Local processing spans decode start through normalization; receipt-to-publication spans local receipt through native publication, including queue/dispatch.
Processing/publication populations include successful control transactions, not just changed books. Rejected transactions are counted separately, not silently assigned successful latency.
Histogram p50/p95/p99 are 1.15-ratio bucket upper bounds capped at observed maxima, not exact quantiles; no slot quantiles are pooled.
Authorization, lock/retirement handoff, resource preflight/cooldown, and metadata acquisition are outside the slot denominator. Metadata startup was separately recorded as 2.370362/2.392710 seconds for the two completed runs.
Owner joining/cleanup is outside the fixed observation cut; pre-cut worker failures can still invalidate the result. Observer classification/join overhead is not separately isolated by stage timing.
No DNS/TLS/provider-to-client one-way, browser, end-to-end UI, or process wall-time performance claim is made.

## Completed paired evidence

All UTC windows below are on **2026-12-26**; windows identify run boundaries, not individual market events.

| Run | UTC window | Slots | Idle % | Pressure | Swapout pages | Host samples |
| --- | --- | --- | --- | --- | --- | --- |
| strict-alts | 05:13:06–05:17:25 | HYPE, AAVE, PENDLE; 85 s each | 60–94 | 1 | 0 | 17 |
| strict-reseed | 05:18:51–05:23:09 | BTC, ETH, SOL; 85 s each | 85–94 | 1 | 0 | 17 |

Disk activity ranges were 0.04–13.70 and 0–4.18 MB/s; load ranges 1.63–2.90 and 1.59–2.56 respectively. These are conditions, not isolated-machine benchmarks.
Each row below covers exactly 85 seconds. C = compact; L = ordinary slow20. Current percentages include cold startup; exact counts require full depth on both sides of both books.

| Instrument | Current L / C % | Gain pp | Books L / C | Compact diffs | Exact 20×20 |
| --- | --- | --- | --- | --- | --- |
| HYPE | 31.9036 / 97.0354 | 65.131768 | 6 / 150 | 149 | 4 |
| AAVE | 29.3922 / 96.9818 | 67.589545 | 5 / 126 | 125 | 3 |
| PENDLE | 33.1903 / 97.0078 | 63.817491 | 6 / 140 | 139 | 1 |
| BTC | 29.3937 / 96.9849 | 67.591195 | 5 / 154 | 153 | 3 |
| ETH | 29.3916 / 96.9559 | 67.564387 | 5 / 152 | 151 | 3 |
| SOL | 35.2676 / 96.9599 | 61.692314 | 6 / 147 | 146 | 4 |

The literal native gates were >90% aggregate current, ≥30 pp improvement, substantial positive effect for each representative liquid instrument, ≥100 diffs, ≥10 non-initial full-depth matches across ≥3 liquid instruments, zero unexplained mismatches, and no observed overflow or invalid publication.
The completed evidence exceeds those numerical gates, with matches in all six instruments, including BTC/ETH/SOL/HYPE. Independent authored-oracle, negative-gate, bounded-recovery, and no-false-refresh checks remain separate required offline gates.
C delivered 869 valid books (six seeds plus 863 diffs: 100 plain and 763 compressed); L delivered 33 snapshots and no diffs. Successful transactions/raw frames were 899/899 versus 63/63.
After both snapshots, C remained current for all 494.636817 observed seconds: zero stale episodes or recoveries. L had 31 stale episodes and 26 recoveries; longest observed stale interval was 13.566115 seconds.
No completed-run reconnects, invalid books, decode/protocol faults, or queue overflows were observed; queue-count high-water was one per lane. Each slot joined two owners and left zero connections/openings; both profiles retired.

## Data costs and local timing bounds

Bytes are application payload bytes, not IP/TLS traffic or billing. Charged bytes include both directions; the inbound columns include controls. Every slot charged two attempts, ten outbound-message/subscription-budget units, and zero HTTP requests; ten units do not mean ten distinct channels.
CPU is whole-process CPU consumed during the pair, not decoder-only CPU. RSS is process high-water, not per-instrument allocation or incremental resident memory.

| Instrument | Inbound bytes L / C | Charged pair bytes | Pair CPU ms | RSS MiB |
| --- | --- | --- | --- | --- |
| HYPE | 8,981 / 39,399 | 48,647 | 806.346 | 57.980469 |
| AAVE | 7,431 / 26,935 | 34,633 | 962.593 | 57.980469 |
| PENDLE | 9,343 / 29,923 | 39,537 | 1,040.615 | 57.980469 |
| BTC | 8,306 / 57,847 | 66,418 | 1,145.603 | 57.796875 |
| ETH | 8,347 / 49,873 | 58,485 | 1,099.486 | 57.824219 |
| SOL | 9,118 / 38,357 | 47,740 | 1,058.209 | 57.832031 |

Total inbound bytes were 51,526 L versus 242,334 C: the observed freshness improvement cost more traffic, despite compact encoding. No equal-cadence compression ratio is inferred.
All timings below are milliseconds, rounded to three decimals. The evidence includes selected histograms for receive and exchange spacing, processing, receipt-to-publication and queue delay.

| Instrument | C receive p50 / p95 / p99 / max | L receive max | C processing p95 / max | C publish p95 / max | L publish p95 / max |
| --- | --- | --- | --- | --- | --- |
| HYPE | 550.160 / 727.587 / 1092.184 / 1092.184 | 18563.909 | 3.124 / 3.505 | 3.592 / 4.066 | 3.147 / 3.147 |
| AAVE | 632.684 / 1272.554 / 2225.704 / 3222.265 | 18394.318 | 3.592 / 4.247 | 4.131 / 5.612 | 4.138 / 4.138 |
| PENDLE | 632.684 / 1106.568 / 1272.554 / 2120.887 | 18478.198 | 3.124 / 3.618 | 3.592 / 4.192 | 3.725 / 3.725 |
| BTC | 550.160 / 632.684 / 727.587 / 797.581 | 18377.587 | 3.124 / 5.430 | 3.592 / 5.796 | 3.438 / 3.438 |
| ETH | 550.160 / 727.587 / 836.725 / 850.475 | 18520.867 | 3.124 / 3.558 | 3.592 / 3.977 | 3.625 / 3.625 |
| SOL | 550.160 / 727.587 / 1269.846 / 1269.846 | 18463.960 | 3.124 / 4.087 | 3.592 / 4.465 | 4.739 / 4.739 |

C timing sample counts were 155/131/145/159/157/152 successful transactions in table order; L counts were 11/10/11/10/10/11. Interarrival sample counts are valid books minus one seed per slot.
C maximum queue delays in that order were 0.701/0.887/2.004/0.941/0.866/0.715 ms. Maximum exchange-time gaps were 1088/3226/2176/608/625/1206 ms, versus 18489/18430/18438/18376/18494/18421 ms for L.
The disparity is principally observed source cadence, not proof of provider intent or a faster local decoder; sparse L samples make its upper quantiles particularly weak.

## Preliminary, stopped, and rejected observations

These observations are disclosed, not pooled into the completed-run adoption table. Current percentages are L / C; durations are observed paired slot time, not process runtime.

| Run | UTC window | Observed scope | Current L / C % | Exact matches | Qualification exclusion |
| --- | --- | --- | --- | --- | --- |
| dialect-btc | 04:36:14–04:36:47 | BTC, 30.000393 s | 39.285307 / 98.169808 | 1, depth unclassified | Exploratory; compact requested first |
| main-six | 04:36:58–04:44:03 | Six × approximately 70 s | 31.511114 / 99.218391 | 2, depth unclassified | Exploratory; compact requested first |
| legacy-first-six | 04:48:25–04:48:55 | BTC prefix, 26.877713 s | 40.261736 / 90.445766 | 1, depth unclassified | Guard stop: 64,036 swapout pages |
| legacy-core | 04:50:06–04:56:10 | BTC/ETH/SOL × approximately 120 s | 30.507930 / 97.870318 | 16, depth unclassified | Pre-review observer |
| strict-six | 05:06:20–05:11:05 | BTC/ETH/SOL × 85 s; HYPE 26.608120 s | 31.892214 / 96.394227 | 10 full-depth | Guard stop: 93,748 swapout pages |
| strict-core | 05:17:50–05:17:56 | BTC prefix, 2.653082 s | 79.830759 / 4.348977 | 0 | Non-increasing first compact diff; refused |

The first two observers were `a4da11491f`; the next two were `fb1a6843d4`. The earlier observer discarded completed candidates still lacking watermark confirmation at five seconds; discarded observations cannot be retrospectively recounted.
Earlier evidence also lacked the explicit 20-by-20 subset and had receipt, shutdown, and membership biases identified in review; corrected strict observations use `db1b4de12ac518b0ae5ca16028a4211acdb49674`.
Main-six recorded 30,561 swapout pages, below the stop threshold, but is not an unloaded benchmark. Legacy-core followed a 30-second stable preflight with no swapouts.
Strict-six stopped despite sampled idle 64–86% and pressure level 1: swapouts alone triggered the guard. Its three completed slots are excluded along with its interrupted fourth slot from the adoption table.
Strict-core recorded three compact raw frames, two successful transactions, one rejection/gap, and no confirmed match. Equal versus earlier timestamp was not distinguished; it must not be described as a proven tie.
The refused chain published no reconstructed update. The measurement was cancelled and retired; strict-reseed was a **new** paired measurement after cooldown/host checks, not measured automatic production recovery. No periodic host sample occurred in the short rejected run.
All listed runs left zero connections/openings and retired. Historical 33.8966% readiness came from approximately 1-Hz polling over 462.251 seconds across 11 slots, some interrupted. It is not the simultaneous baseline.

## Sensitivity, correctness, and limitations

Including every actual post-review prefix gives 794.261201 seconds, C/L current **96.467783% / 31.751162%**, 28 exact full-depth matches, zero matched mismatches, and one compact invalid input.
That broader population raises maximum C receipt-to-publication to 118.691583 ms and processing to 10.059908 ms; the clean-run timing maxima must not be substituted for it.
A deliberately adverse sensitivity allocates all 55 seconds between rejected and replacement owners against C and in favor of L: **90.220319% / 36.171105%**.
Those 55 seconds derive from rounded UTC process boundaries and were not observed feed time; this is a hypothetical bound, not recovery credit or proof of production availability.
Exact joins compare instrument, epoch, timestamp, side order, and every Decimal price/size; no nearest-time joins, count comparisons, or missing-value fills are allowed.
Both receipts must be fresh at completion, within the five-second retention limit. Confirmation requires strictly later watermarks from both streams; the retained completed candidate contains only timestamp/outcome/depth status, not levels.
Timestamp ties/regressions, epoch crossings, stale members, and unresolved tails are excluded or retract affected evidence. Join capacity is 128; completed-run high-water was 10, with zero evictions.
Across the six completed slots, 869 compact and 33 ordinary books yielded 18 confirmed pairs. Of the 866 unmatched observations, 589 expired, 221 were watermark-unmatched, and 56 were right-censored (50 keys, including six tentative pairs). Zero matched mismatches says nothing about the other 845 reconstructed diffs.
A subsequent observer-only correction remembers stale timestamps without letting them confirm pairs: a fresh repeat of an excluded stale key is not unique. None of these six slots had a stale input at comparison time, late exclusion, tie or retraction; each lane’s join input count equals its accepted book count. There is no retroactive reprocessing of market data.
The decoder atomically validates both sides, unique old indices/upsert prices, ordering/spread/depth, symbol/epoch/ordinal identity, precision, and increasing timestamps. Rejection clears the chain until a fresh seed.
Local bounds are 128 KiB envelopes and 64 KiB compressed/inflated data, plus depth 20; they are not provider-advertised maxima. Order counts remain unavailable, not invented zeros.
No sequence/checksum establishes silent-loss freedom. A valid-looking dropped diff can escape detection; native timestamps are sanity checks, not continuity proofs. Finite sampled instruments/conditions cannot establish long-term availability.

## Recovery and verification approach

Production selection is confined to the verified default-perpetual display book key at depth 20; ordinary catalog/capture/replay and other source contracts remain separate.
A protocol failure invalidates publication, joins producers/decode work, and requires a new connection-local acknowledgment and seed under the existing cooldown and authority.
After two qualifying faults across distinct epochs (`decode:compact_*`, acknowledgment timeout, or valid-snapshot timeout), the next authorized WS epoch switches once to ordinary slow20 with `compact_protocol_fallback` provenance; there is no REST baseline.
Fault counting is cumulative for that owner. Ordinary disconnect/quiet/capacity does not by itself select fallback; denial, expiration, closure, and exhausted budgets cannot be bypassed. Neither fallback nor heartbeats extend five-second freshness.
Offline reproduction uses only authored inputs in the existing Python 3.13 development environment, without dependency downloads, provider access, market recordings, or display activation:

```sh
python -m pytest -q tests/test_workstation_hyperliquid_l2.py tests/test_workstation_l2_oracle.py
python -m pytest -q tests/test_workstation_compact_lifecycle.py tests/test_workstation_compact_display.py
python -m pytest -q tests/test_workstation_measure_hyperliquid_l2.py tests/test_workstation_public_boundary.py
```

The authored target oracle starts from independently specified full books, generates transitions, and compares every level, including lexical Decimal preservation; negative cases cover malformed compression/schema, ambiguous time, missing seeds, and undetectable loss limitations.
Lifecycle/display cases exercise real owners with authored transports: no false refresh, rejected publication, epoch fencing, worker cancellation/join, exact selection, one-way fallback, and denial/closure. Measurement cases cover receipt freshness, watermark confirmation, full-depth subsets, cut-time faults, censoring, and owner cleanup.
Local checks covered the independent oracle, negative paths, paired observers, ordinary ingestion and production fallback. In the loopback test a disconnect did not switch protocols; two later invalid prefixes on separate connections did. The prior book remained ineligible through the ordinary ACK until a new `l2Book` snapshot arrived.

## Rendered display check

The production build at `aea5574e77` ran under the same personal-display controls, narrowed to Hyperliquid. The earlier comparison session had already closed and expired, and its rolling window had elapsed. A separate display session was started for this check, then rejoined with its existing ledger and deadline. This was not another paired observation.
One fresh, loopback-only Chromium 145.0.7632.6 context used the normal Market directory controls at 1440×900. Renderer limit one, low-end mode and bounded caches reduced browser pressure; this is a functional smoke, not a normal-hardware latency benchmark.

| Primary | First observed current compact book (ms) | Distinct accepted revisions observed | Joint book/tape + DOM check (ms) |
| --- | ---: | ---: | ---: |
| BTC | 1,438 | 3 | 6,767 |
| ETH | 4,390 | 3 | 5,591 |
| BTC revisit | 780 | 5 | 2,854 |

Durations start immediately before navigation or Open, not backend launch. The driver sampled the matching document generation, bounded two-sided book, explicit `ws_delta`/`l2` coverage, independent current non-history print and one book/trade owner pair. It required three or more observed revisions, visible bid/ask, both readiness labels, the grouped ladder and two animation-frame opportunities. This is neither time to first paint nor a per-update latency measurement.
System → Channels → selected primary book showed **Compact L2** with missing counts and sequence disclosed. The successful check saw 73 browser socket frames, zero sampled current books beyond five seconds, zero forbidden connections or page errors, no root overflow and zero remaining document owners before service retirement. No market values or screenshots were retained.
The 05:50:46–05:51:04 UTC browser window had one host sample (64% idle, pressure 1, zero swapouts). Earlier attempts were not passes: a Node observer initialization error, then two guard stops (87,046 and 50,851 swapout pages). The latter reached BTC and ETH but not the final BTC check. All owned services were stopped. A separate offline Chromium run passed authored display isolation and System diagnostics at desktop and 390px; those fixtures do not establish public-feed delivery.

## Repeating the comparison

For another authorized measurement, first run those offline gates, obtain the original operator admission, and use only the established display-owner lifecycle and its shared transport. The internal comparison function neither starts nor acquires a profile.
Begin with the predeclared 24–35-second BTC dialect check, then sequential representative pairs within authorized allowance and host guards; the original six-symbol plan was 55–70 seconds each, while corrected qualification used two three-symbol runs at 85 seconds each.
Request L first, record aggregate counters and UTC/host conditions, preserve every rejected/partial prefix, and keep the literal gates above. Do not create a concurrent service or reset budgets to finish a sample.
On any stop, cancel and join both owners, close and retire the profile, and record zero remaining connections/openings before another authorized handoff; publish aggregates only. The offline commands and this outline do not themselves authorize network access.
