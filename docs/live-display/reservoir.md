# Reservoir historical study

With the [installed launcher](../../README.md#run-the-terminal), run
`tapephase replay` to open this offline study, then choose **Flow Lab** beside
the playback controls. This is distinct from replaying an authorized native
recording in the ordinary terminal.

Open **http://127.0.0.1:8026/?study=reservoir** after building the current frontend and starting the loopback-only `--authored` server as in [the local display guide](README.md#exact-offline-launch). For an already-current `frontend/dist`, from the repository root:

```sh
env -i PATH="/usr/bin:/bin" HOME="$HOME" UV_PROJECT_ENVIRONMENT="$PWD/.venv" \
  "$PWD/.venv/bin/python" -B -m src.workstation.cli display --authored --port 8026
```

This is a **local, historical** study, not the authored synthetic feed, a native exchange replay, or a live provider connection. It does not acquire market data at runtime, represent an account or offer execution. The Data source control in the app links to this source context. The selected default is BTC; the six native Hyperliquid perpetuals are BTC, ETH, SOL, HYPE, AAVE and PENDLE, in that order. These are USDC-settled contracts; the quoted denomination is USDT except HYPE (USDC). Do not equate them with Coinbase/Kraken spot products.

## Scope and clock

The expressly selected source day is **2026-11-17 UTC**. The playhead spans **04:06:00–04:10:30 UTC inclusive**, initially paused at **04:09:31 UTC** at 4× speed. The 1-minute publisher OHLCV candles run from **00:40:00 through 04:09:00 UTC** (end 04:10:00 exclusive), and a bar appears only once it has closed by the playhead. Missing bars remain missing. Book states are actual **top-20-per-side, once-per-minute** replacements shown with their source block time; between replacements the last sampled state is held, not interpolated or marked fresh. Prints are only the `crossed=true` fill rows in the selected interval, filtered to these markets and shown at their source timestamps (including ties); they are **not** a complete order-event or account tape. Derived spread, depth, flow and liquidity views describe only this bounded subset. Exact source decimals are retained; no funding, index or mark series, wallet/position data, order or trade IDs, quote/event continuity, or intervening L2 changes are included. Do not infer live freshness, causality within tied timestamps, an exchange receipt, or a complete trading history from this study.

**Latest timestamp group** combines the selected market's admitted fills at its
latest exact source UTC timestamp: count, buy/sell base volume and group VWAP,
without choosing a last side or price from tied rows. This is a group within the
bounded source subset, not a market-wide timestamp sequence. Reservoir admits
only buy/sell fills;
unknown-side evidence is handled separately in native Flow Lab, not this header.
A unique timestamp retains its single-print readout. **Next execution** remains
enabled until the fixed extract endpoint, independent of whether any future
print exists. Activating it explicitly pauses at the next timestamp group,
or at the known extract end if none remains. Its enabled state therefore does
not reveal future activity. Execution stepping admits the entire tied group
together; row order does not establish causality.
The overview's **observed signed total** is known
buy minus sell size since the extract start through the playhead, not the
width-dependent, continuity-qualified CVD run in Flow Lab.

## Flow Lab

The historical **Flow Lab** replaces the market overview beneath the study's
persistent header and transport; **Market overview** returns to it. The lab uses
only the selected market's observed prefix through the playhead, not the rest of
the bundled file. **Footprint** (the default) with volume profile, **Tape** and
**Depth map** share the selected interval with the delta/CVD timeline, ranked
intervals and investigation rail. Tape replaces the main plot, not the transport
or investigation context. **Flow interval** offers 5, 10, 15 or 30 seconds,
initially 10. Historical analytical updates remain limited to 10 Hz; opening
Tape neither requests more history nor changes source sampling.

In the native terminal, select **Resting** and open **Flow Lab** from the chart.
This is a document-local, frozen view of the exact last painted chart snapshot,
not a new subscription or history request. The source continues underneath;
**Close Flow Lab** and reopen to inspect a newer snapshot. Native Flow Lab does
not seek the source clock. UTC sources show UTC times; monotonic sources show
elapsed time from the retained window's start, not invented UTC. The source,
units, warnings and partial state belong to that snapshot. Admission requires
verified instrument/base-unit identity and an unambiguous source/clock scope.
Ineligible observations are withheld, not repaired with another source; inspect
the warnings and coverage before interpreting missing evidence.

Native exact-print evidence keeps the original receipt reference beside the
admission/replay frontier used for buckets. Late receipts can share a frontier
without sharing an original receipt time; grouping follows that frontier, not
a fabricated delivery order. **Grid continuity segment** in the native inspector
is the `/visualization` grid's continuity digest, preferentially based on book
identity; it is not the original event's `/market-data` `source_identity.segment_id`
or the scoped browser eligibility key. A continuity break can change the grid
digest without a new original event segment. The visible grid segment does not
override withheld eligibility or establish raw event provenance.
Neither receipt nor frontier proves publication or screen availability before
a decision cutoff. Publication limits, depth sampling and display retention
are separate from these clocks; this descriptive view supplies no decision-time
execution or latency qualification.

If native prints remain visible but **CVD & burst classification withheld**
appears, read its labeled reason and **Source & method**. In particular,
`trade_history_truncated` means missing trades cannot be located within the
opening snapshot, so continuity-dependent analysis is withheld across the
entire opening chart window. Visible prints and known-side totals do not repair
that loss. **Close Flow Lab**, choose a shorter **Range** in chart **More**, then
reopen to inspect a new snapshot. It may still be truncated; this does not
guarantee recovery. Changing **Flow interval** only changes analytical bucket
width inside the frozen snapshot, not the chart Range or its coverage.

The opening chart window and lab display bounds are different: the footprint
and timeline retain at most the latest **120 analytical bins**, while Depth map
separately displays at most the latest **48 eligible, distinct depth samples**
from the source window. Its ordered projection view window remains 48 logical
samples; viewport clipping does not create additional observations.
The header's depth count describes source-window samples, not just those displayed.
Footprint groups prices into at most **96 [low, high) rows**, coarsening grouping
when needed; Depth map draws at most
**128 native or 96 historical supplied rows per side per sample** and labels
omissions. Depth totals include all rows in the admitted sample, not only those
drawn. None of these bounds represents full-market coverage or changes evidence
eligibility.

**Partial** means a bucket's full time interval has not been observed; it cannot
be classified as a burst. **Withheld** means evidence fails a measure's
eligibility requirements, even in a closed bucket. Closing a bucket does not
repair ambiguous continuity. Missing or withheld values are unavailable, not
zero. Synthetic sources remain explicitly labeled synthetic; observations do
not become live market evidence by opening the lab.

The initial selection prefers the **highest-volume qualifying burst** in the
retained window, then the highest-volume valid closed populated bucket (with an
unambiguous source segment and available VWAP), then the highest-volume populated
bucket, then the latest bucket. This is **retrospective selection**, not an
advance alert. Ranked candidates likewise describe already observed activity;
later response does not enter classification or ranking. On rewind, a default
chosen retrospectively at a later cutoff is discarded and chosen again using
only the rewound prefix, even if its old interval overlaps that prefix. Interval
overlap does not make the later choice available at an earlier cutoff.

An operator-selected interval stays selected while retained, but a rewind
within that bin clips the selection to its admitted part. Later time coordinates,
pins and outcomes that have lost admission are discarded, not held for automatic
restoration when playback advances. An interval with no retained admitted part
cannot remain selected. When changing **Flow interval**, the selection's latest
still-admitted included instant is the stable reference: select the new bucket
containing that instant, rather than reranking to a different event. An explicit
Tape pin instead anchors the exact selected group timestamp through
5/10/15/30-second regrouping while that observation remains admitted.
This preserves the time being compared, not its volume, CVD anchor or closure
status across widths. Neither interval selection nor a pin moves the playhead.

Tape pins are separate from exploratory hover and from **Bookmark interval**.
A group pin can narrow to an exact price or an individual constituent; its
constituent number identifies source enumeration, not venue execution order.
Returning to Footprint locates the containing grouped cell while retaining the
exact price and group time. Switching views retains Tape's filters and page,
but stops Follow. Selecting a different interval clears the pin and cell band.
Pins and bands do not survive incompatible market/source/clock scope, loss of
retained evidence or rewind before the pinned observation, even while Tape is
hidden. They are in memory, not a saved investigation.

### Walkthrough: BTC, then HYPE

1. Run `tapephase replay`. Leave BTC selected at the initial paused
   **04:09:31 UTC**, open **Flow Lab**, and keep **Flow interval** at 10 seconds.
   Start with a closed bucket; the bucket containing the playhead is partial.
2. Select an interval in the timeline or event list. Inspect the footprint's
   executed sell/buy quantities, unknown-side volume and profile. Choose **Tape**
   (or press **T** with lab focus outside text entry) to read exact timestamp
   groups and their prints. Without a manual pin, detail starts at the largest
   matching group, labeled as a default rather than a pin or alert. A large
   observed size is a question to investigate, not a signal to trade.
3. Use **Bookmark interval**, select another closed bucket and read
   **Interval comparison**. Check the timestamp groups and baseline before
   interpreting a volume multiple or response. Bookmarks are local, in memory;
   they do not persist or carry evidence across market/owner boundaries.
4. Switch to **Depth map**. Check source sample times rather than treating the
   held minute sample as ten-second depth history. A sparse bucket may have
   prints but no new book observation. Changing the price/side in that sample
   keeps the selected flow interval; navigating to a different sample can change
   it. Use **Trace depth row** to investigate that deliberate book sample/side
   without treating the browsing cursor as a committed level. Rebound
   comparisons describe sampled sizes only, not replenishment events
   or hidden liquidity. Read **Book receipt age** separately from **Sample lag**,
   both measured to the selected exclusive cutoff. Reservoir has only source
   sample UTC, not a receipt clock; its source-sample age is not delivery latency.
5. **Jump to interval** pauses the historical transport at the selected closed
   interval's last included instant (`end − 1 nanosecond`, mapped to the study's
   millisecond clock). In Tape, **Jump to group** instead pins and pauses at the
   active group's exact timestamp, mapped to that same clock. These are explicit
   seek actions, unlike selecting a row or price. Neither reveals beyond the
   admitted prefix; rewinding removes later evidence from every view. Advance
   the transport explicitly to inspect later data.
6. Choose **Market overview**, switch to HYPE and repeat in that market's own
   scope. BTC is USDT-quoted and HYPE USDC-quoted; both settle in USDC. Do not
   subtract their price levels or treat the quote currencies as equivalent.
   Compare the questions and evidence quality, not a consolidated tape.

### Tape exercise: one price or six?

Use the bundled BTC perpetual on **2026-11-17 UTC**, initially paused at
**04:09:31**, with a **10-second** Flow interval. Quantities below are **BTC**;
prices are **USDT**, not settlement collateral. Intervals are start-inclusive
and end-exclusive. These teaching examples describe the selected crossed-fill
subset, not the frequency of such activity in the market.

1. Select **04:08:10–04:08:20 (A)** in the timeline or interval list and choose
   **Tape**. Use **Clear tape filters**, **Timestamp groups**, side **all** and
   a blank **Minimum tape size**. Read the all-interval count and signed delta,
   then select the **04:08:13.457** group. Read its size, largest constituent and
   distinct-price count in **Timestamp evidence**.
2. **Bookmark interval**, then select **04:08:40–04:08:50 (B)** and inspect
   **04:08:40.612**. Keep the interval comparison separate from the timestamp
   detail: neither group is the whole ten-second interval.

   | Observation | A | B |
   | --- | ---: | ---: |
   | All interval prints | 32 | 29 |
   | All interval buy minus sell, BTC | -4.99182 | -6.11926 |
   | Selected group UTC | 04:08:13.457 | 04:08:40.612 |
   | Group prints (all sells) | 17 | 21 |
   | Group size, BTC | 5.87318 | 6.16114 |
   | Largest individual print, BTC | 1.68746 | 1.15526 |
   | Distinct exact prices | 1 | 6 |
   | Exact price or span, USDT | 64,930 | 64,918–64,923 |

3. In B's detail choose **Exact prices**. Read count and volume independently:

   | Exact price, USDT | Prints | Sold, BTC |
   | --- | ---: | ---: |
   | 64,923 | 12 | 0.87866 |
   | 64,922 | 3 | 1.23817 |
   | 64,921 | 1 | 0.10646 |
   | 64,920 | 1 | 0.61614 |
   | 64,919 | 2 | 2.15750 |
   | 64,918 | 2 | 1.16421 |
   | **Whole timestamp group** | **21** | **6.16114** |

   The most prints occurred at 64,923; the most volume occurred at 64,919.
   Six exact prices at one timestamp do not establish an ordered sweep.
4. Pin **64,922**, then choose **All group prints**. The narrow pin is **three
   sells / 1.23817 BTC**, not the **21 / 6.16114 BTC** whole group or the
   **29 prints** in the interval. All 21 constituents remain available, including
   equal-looking records; the two 0.00018 BTC prints at 64,923 are distinct rows.
   Select a constituent to pin that record rather than every print at its price.
   Return to **Footprint** to see the containing cell and exact pin. A grouped
   footprint cell is a price band, not necessarily one exact price.
5. From a populated footprint cell, use **Open cell tape**, or **T** while that
   cell is focused. This opens the cell's interval with its **[low, high)** band
   and clears the previous pin. It is not a drill from the whole-window profile.
   A held footprint cell remains that cell only while its evidence is retained;
   losing it expires the hold rather than silently selecting the point of control
   (POC) or another cell. Select another populated cell explicitly to drill again.
   For a concrete drill, first clear tape filters, then return to **Footprint**
   and open B's **[64,920, 64,930)** row at **10-USDT price grouping** (not the
   10-second time width). With side **all** and a blank minimum, the cell's
   in-band evidence is **22 prints / 2.85284 BTC**. **Timestamp groups** instead
   represents **27 prints / 6.17477 BTC**: it retains whole matching groups,
   including their out-of-band prints. Those larger totals are not the cell's
   executed quantity. Toggle only to **Individual prints**, keeping the cell
   band, side **all** and the minimum blank, to isolate the exact footprint
   evidence: **22 prints / 2.85284 BTC**. Timestamp detail still shows its whole
   group, not just the cell's constituents.

   Use **Clear tape filters** to remove the band before comparing unrestricted
   intervals; that control does not clear a valid pin. Do not clear the band
   when reconciling individual-print results to the footprint cell.

#### Repeatable minimum-size filter

1. On B, clear filters, choose **Individual prints**, side **all**, and enter
   **6** in **Minimum tape size**. The unit is **BTC per print**: none of B's
   selected group's constituents qualifies. An empty result is not no activity;
   the all-interval summary remains present.
2. Change only to **Timestamp groups**. The threshold is now **BTC per whole
   exact-timestamp group**. B's **6.16114 BTC** group qualifies. Open it and use
   **All group prints** to recover all **21** constituents, not just prints
   individually larger than the minimum.
3. Select A and repeat both modes at **6 BTC**. Its **5.87318 BTC** group fails
   the group minimum too; its constituents also fail the individual minimum.
   No threshold changes the underlying interval totals, delta, eligibility,
   percentiles, response or classification.
4. Return to B, clear filters, and compare **Tape side** with a footprint-cell
   band. In group mode, a group qualifies when the **same constituent** matches
   both side and band; its full size is tested and the whole group is retained,
   including other sides/prices. In print mode, only qualifying individual
   records remain. Read the represented count and size against the all-interval
   totals: they cover all result pages, not only the current page. Detail always
   contains the full group: its count, size, price ladder and interval share are
   not recalculated from matching constituents.

**Find a pin after filtering.** In B, clear filters, select **Individual prints**
and set the minimum to **1 BTC**. Pin the **1.15526 BTC sell at 64,919**
(constituent 19 at 04:08:40.612). Choose **Clear tape filters**. Tape reveals
the same record on the second page, **26–29 / 29 prints**, not the other sell
at that price. Use **Previous tape page** to browse the first 25 prints.
Switching detail between **Exact prices** and **All group prints** keeps your
chosen page and the pin. **Next tape page** returns to the pinned row.

On compact screens, use the record number to identify the pin after clearing
filters or returning to its page. In **All group prints**, groups with multiple
pages have their own **Previous** and **Next** buttons. Returning to the pinned
constituent's page reveals that record, not just another print at its price.

**A matching group can contain an excluded print.** In A, clear filters and pin
the **0.01232 BTC sell at 64,930** at **04:08:13.950** in **Individual prints**.
Set **Tape side** to **Buy**. The sell leaves the results but remains pinned
and marked **outside filter**. Switch to **Timestamp groups**. The group
qualifies through its **0.02802 BTC buy at 64,931**. Its two prints total
**0.04034 BTC**; the selected sell is still outside the filter. Choosing the
buy in **All group prints** changes the pin, not the filter or playhead.

Ordinary nonnegative decimal minimums such as `0`, `.5` and `1.` are accepted;
blank means no threshold. Negative, exponent, malformed or overlong input
produces an invalid-filter state with no matching rows, not a zero-size market.
An unknown-side filter is meaningful for eligible native evidence; Reservoir
contains only buy/sell fills.

**Navigation and replay.** Tape lists the selected market's admitted groups
newest timestamp first, not a market-wide execution sequence. In the main Tape
list, Up/Down and Home/End move the selection across pages and pin the selected
row immediately, stopping Follow. No Enter is needed. Left/Right changes the
selected interval. Tab reaches the controls and price/constituent buttons;
hover does not commit a pin.

In historical Tape, **Follow tape** follows the newest admitted populated
interval and newest group during playback without seeking. Manual
interval/row/price selection or a view switch stops Follow. Explicitly turning
**Follow tape** off pins the exact group currently displayed in detail, even if
that group is outside the active filter; it does not seek or pause playback.
Keyboard focus entering **Timestamp evidence** also stops Follow and locks its
displayed group without seeking. In **Exact prices** and **All group prints**,
Up/Down and Home/End move only focus. Activate the price or constituent button
to narrow the pin.

**Freeze replay** while following likewise pins the displayed exact group,
including a filtered-out group, and stops Follow. It pauses at the currently
displayed analytical prefix, not at the group's timestamp or a newer hidden
clock; resume with the ordinary transport. Filters do not replace that pin with
a matching group. **Jump to group** is a separate, explicit rewind and pause at
the group's timestamp. Native Flow Lab is already frozen and offers neither
Follow nor these replay seeks. Selecting or focusing a group never admits its
future.

### Trace a price level

Return to BTC interval B, clear filters and select **04:08:40.612** in
**Timestamp groups**. Pin **64,922
USDT** in **Exact prices** (or pin one of its constituents), and choose **Trace
level** beside the main plot controls, or press **L** with lab focus outside
text entry. The investigation opens in the existing right rail; **Back to
events** returns to the interval investigation without seeking. Hover, a
footprint price band and an unpinned group do not choose an exact resting
level. A deliberate **Trace depth row** in Depth map is a separate entry from
an observed book price and side. The selected market, time and admitted
evidence stay linked across views; selecting an incompatible interval, changing
market/source/clock scope or rewinding past the anchor invalidates evidence
that is no longer admitted.

Choose resting **bid** for these observed sells. The compact ledger keeps the
pinned timestamp and exact price visible while comparing **At timestamp** with
**Between samples**: each column has its own dated bounds, observed-print count
and separate sell, buy, unknown-side and all-observed quantities. **At timestamp**
reports **three sells / 1.23817 BTC at 64,922**, retaining every admitted tied
print at that price even if a constituent or filter was selected. The wider
column counts observed prints at the *same exact price* inside the adjacent
book bracket; when the pin falls inside that bracket, the narrow prints are
already part of the wider count, **not an additional amount**. Widening does
not change the pin or seek. Narrow scope does not use a later book to report
change or residual. Read the observations separately from the calculations:

| BTC bid at 64,922 USDT, 2026-11-17 UTC | Observed value |
| --- | ---: |
| 04:08:00.021 sampled bid, away from best bid | 2.00260 BTC |
| 04:08:40.612 selected exact timestamp | 3 sells · 1.23817 BTC |
| Strictly between the two samples, including two later sells | 5 sells · 1.24736 BTC |
| 04:09:00.005 sampled bid, now best bid | 1.10480 BTC |

| Calculation between samples | Result |
| --- | ---: |
| Displayed change = 1.10480 − 2.00260 | −0.89780 BTC |
| Residual = change + observed sells = −0.89780 + 1.24736 | +0.34956 BTC |

The wider five-print quantity is **not** B's 21-print timestamp-group total
or B's interval quantity; the two additional same-price sells occurred at
**04:08:59.167** and **04:08:59.263**. "Away" then "best" describe two dated
samples, not a continuous best-bid visit. **+0.34956 BTC** is an arithmetic
residual against the *observed crossed-fill subset*, not measured additions,
replenishment, net order flow or iceberg size. Sparse top-20-per-side minute
books and incomplete executions leave the intervening path, cancellations,
missing fills, queues and participants unresolved. A dated sample's age is not
its freshness or a continuous quote. The ledger presents sample times, status,
age, sizes, any original order counts, change and eligible residual before
optional explanation; its disclosure retains the exact print ledger, sample
trail and sampled two-sided best quotes, spread and **touch imbalance**. The
current market header quote is not evidence at this selected event.

To check the boundary, seek explicitly to **04:09:00.004**. Reservoir's
millisecond-inclusive cursor then supplies exclusive analytical end
**04:09:00.005**. The book whose source time equals that end is **not yet
admitted**: its end size, change and residual are unavailable, while the
selected earlier prints and earlier book can remain visible. The arithmetic
cutoff is not itself a book observation. At cursor **04:09:00.005**, the end
becomes **04:09:00.006** and that sample can be used if eligible. Rewind
removes the later evidence again; a missing endpoint never becomes zero.

A different ETH pin illustrates a **coincident observation**, not an ordered
fill: at **04:07:00.054**, two buys at **1,828.4** total **0.0096 ETH**
while a book with that same timestamp reports a **best ask of 131.148 ETH
(18 orders)** at that price. The earlier **04:06:00.036** book instead reports
a **19.3244 ETH bid** there; the later **04:08:00.021** book reports an
**away-from-best ask of 364.6315 ETH**. Show the tied book separately from the
strictly earlier/later cards. The book and buys share a clock reading; neither
can be placed first. This remains unresolved on either resting side, even if
an adjacent sample is missing or shows only the opposite side. No change,
residual or snapshot sweep is available across this tie.

For a **mixed-side** example, pin SOL **72.683** at **04:08:29.752**. The
two prints show **8.78 SOL bought** and **0.01 SOL sold** at the same price
and time. Choose a resting side to inspect it. That choice neither orders the
prints nor establishes which resting orders traded. Keep the two amounts
separate; neither a residual nor a one-sided snapshot sweep follows.

**Snapshot sweep** is a separate optional, counterfactual calculation on the
entire **6.16114 BTC sell timestamp group**, not just the **1.23817 BTC** at
64,922. Only an eligible exact, two-sided Reservoir book sampled **strictly
before** the group is used: its *fixed, dated* displayed bids are walked from
highest to lowest against group size, never updated from the prints or a later
book. The 04:08:00.021 sample is **40.591 seconds earlier** than this group;
its age is disclosed, not relabeled event-time depth. Read matched size,
unfilled remainder, consumed levels and last displayed level. A full walk
within one displayed level has that exact level price as its hypothetical VWAP;
a full walk across multiple levels displays an **approximate** size-weighted
average. Insufficient top-20 depth has a remainder and **no full-walk VWAP**,
not extrapolated levels. A frozen prior book and unordered tied fills cannot
establish the actual sweep, operational fill, cost, parent order or execution
order. It is a different question from the 64,922 bid trace.

Open **Explain this event** to separate observed prints and dated book sizes
from calculated changes and residuals. Read what remains unresolved and what
would distinguish *displayed-state sequences*. That would require complete,
ordered, exact-price book updates and clock-aligned fills. Even that history
alone would not identify participants or hidden liquidity.

**Compare synthetic paths** is a separate teaching
exercise, not BTC or live evidence: at a synthetic bid of 100, both paths
start and end with 10 lots and show one sale of eight lots at the bid. Dense dated
observations distinguish the authored **10 → 2 → 10** after-sale and
**10 → 18 → 10** before-sale displayed sequences; **Samples only** omits
their intermediate observations, leaving identical observed endpoints and
prints compatible with both. Neither proves causation, participants or the
unobserved updates between samples.

The source supplies neither parent-order IDs nor trader identity or order
within a timestamp tie; group size does not mean one order or one print.

### BTC benchmarks and an ETH reset

At 10 seconds, compare BTC **04:08:10–20 UTC (A)** and **04:08:40–50 UTC (B)**.
These are alternate summaries of the same bounded source rows, not markouts:

| Measurement | A | B |
| --- | ---: | ---: |
| Signed delta, BTC | -4.99182 | -6.11926 |
| In-bin response, bp | -0.1540 | +0.4438 |
| Event VWAP, USDT (approximate) | 64,930.14762 | 64,920.11537 |
| Final group UTC / VWAP, USDT | 04:08:18.021 / 64,930 | 04:08:48.052 / 64,923 |
| Final group age at interval end | 1.979s | 1.948s |
| Event VWAP → next VWAP, bp | -0.1976 | +0.4646 |
| Final group → next VWAP, bp | -0.1748 | +0.0203 |

B's 21 sells at **04:08:40.612** total 6.16114 BTC, about 98.91% of its
interval's volume. They pull event VWAP toward 64,920; the final group was
already at 64,923 before classification. Its next interval VWAP is approximately
64,923.13184. Thus **+0.4646 versus +0.0203 bp** is chiefly a reference-price
difference, not a post-decision executable return. Both events share the
04:08:00.021 book sample; neither has a fresh decision-time two-sided quote in
this extract. No fill availability, costs, passive absorption or P&L follows.

With Reservoir's inclusive millisecond playhead, B closes at **04:08:49.999**.
Both next-interval comparisons remain unavailable at **04:08:59.998** and can
appear at **04:08:59.999**, when the next exclusive end reaches 04:09:00.

For ETH at **04:09:49.999 UTC**, select the final closed interval and compare
5- and 10-second widths at that same included instant. The 5-second CVD is
**+0.7276 ETH**, labeled **CVD since 04:09:40 UTC · prior bin empty** after the
empty 04:09:35–40 bucket. The 10-second CVD and extract-start observed signed
total are **-286.6875 ETH**: the wider bucket includes earlier prints and does
not have that empty-bin reset. A sign change here is a changed accumulation
run, not changed underlying fills.

### Flow Lab definitions

These are bounded summaries of observations, not complete-market estimates:

- **Window and intervals:** retain at most the latest 120 buckets. Buckets are
  half-open `[start, end)`, aligned to 5/10/15/30-second multiples of clock zero,
  including empty buckets. The observed window includes its start and excludes
  its end. For Reservoir its exclusive end is the playhead plus 1 millisecond;
  native snapshots end at the earlier of the requested grid end and known
  current time, without adding a millisecond.
  A bucket is **closed** only when its whole interval has been temporally
  observed. That does not establish continuous data coverage.
- **Volume and delta:** for observed base sizes, let `B` be buy volume, `S` sell
  volume and `U` unknown-side volume. Total `V = B + S + U`; signed delta
  `D = B − S`. Unknown-side prints contribute to total, profile and VWAP, never
  to signed delta. Subscription history is excluded; native prints without a
  known base size are excluded explicitly, not replaced with zero. An interval
  without observed prints has unavailable volume and delta, not measured zeros.
  Unknown-side-only activity has observed volume but unavailable signed delta;
  balanced known buys and sells can have a genuine delta of zero. With mixed
  known/unknown sides, delta describes only the known-side portion.
- **Tape groups and exact prices:** a group contains every admitted print at
  exactly the same grouping timestamp, regardless of side. Reservoir uses source
  UTC; native uses the admission frontier, with original receipt evidence retained
  separately. Groups are newest first; exact-price rows are descending by exact
  price. Constituent order is original source enumeration, not inferred sequence.
  Equal-looking records are not deduplicated. Group/price totals separate buy,
  sell and unknown size; unknown-only evidence is not a measured known-side zero.
  The largest group is selected by exact total size; an equal maximum uses the
  earliest timestamp. A group's share is its size divided by all interval size,
  not filtered size; a zero denominator is unavailable.
- **Tape size distribution:** median (p50), p90 and maximum use individual sizes
  across **all interval prints**, not group sizes, the active pin, matching rows
  or one page. For `n > 0`, sort exact sizes ascending and use nearest-rank
  `ceil(p × n)` (one-based) for p50 and p90; an even-count median is not the mean
  of the central pair. No prints means unavailable statistics.
- **Tape rates:** prints/s is all interval print count divided by the fixed
  interval duration; buy/s and sell/s are known-side base size divided by that
  same duration. Rates require a populated, closed interval with an unambiguous
  eligible segment. Any unknown-side print, even one of zero size, withholds
  buy/s and sell/s, not merely that print's contribution. These are averages over
  a bounded interval, not instantaneous arrival rates or a complete-market tape.
  Partial/ambiguous intervals can retain exact prints and size distributions
  while withholding rates; changing a filter never repairs eligibility.
  Terminating decimal rates are returned exactly, without a six-place limit.
  Nonterminating division is labeled `≈` and truncated, not rounded, to six
  fractional digits; a positive nonterminating result below that display
  precision uses `<0.000001`, never zero.
- **VWAP and CVD:** `VWAP = Σ(price × size) / Σ(size)` over admitted prints.
  CVD sums delta within the current eligible run, not exchange-wide flow or the
  overview's extract-start observed signed total. It requires positive volume,
  fully known sides and unambiguous continuity. **CVD since** shows the actual
  accumulation start and reason: extract/window/partial start, display limit,
  prior bin empty, unknown side, continuity gap, segment change or zero volume.
  A current empty bucket has unavailable CVD with reason **empty bin**; a later
  restart says **prior bin empty**. Missing/mixed segments and unknown sides break
  the run rather than being bridged. Changing bucket width can change emptiness,
  the run's anchor and even its sign. Missing evidence is not measured zero.
- **Volume multiple:** `M = V / ((V₋₁ + V₋₂ + V₋₃ + V₋₄) / 4)`.
  The current bucket and all four previous buckets must be closed, have positive
  volume and fully known print sides, and have valid, unambiguous continuity in
  the same source segment. The four previous buckets must be adjacent, not
  arbitrary earlier active buckets; otherwise the multiple is unavailable.
  Unknown-side activity can therefore have volume and VWAP but no multiple,
  and cannot supply a qualifying baseline for a later multiple.
- **Burst candidate:** a closed, unambiguous bucket with `M ≥ 2`, at least
  **3 prints**, no unknown-side volume, and
  `max(B, S) / V ≥ 0.70`. Partial or ambiguous intervals are not classified.
- **In-bin response:** group prints by their exact timestamp, retaining
  ties. With positive volume, fully known sides, valid unambiguous continuity
  and at least **2 distinct timestamps**,
  `response bp = 10,000 × (VWAP of last timestamp group / VWAP of first timestamp group − 1)`.
  This descriptive response can appear in a partial bucket, but partial buckets
  cannot qualify as candidates or supply a volume multiple. One timestamp, even
  with many prints, has no response. Tied prints do not establish an internal
  causal order.
- **Stalled candidate:** a burst with `|response bp| ≤ 1`. This is an
  **absorption candidate only**, not proof of passive absorption, trader
  identity or intent.
- **Fading candidate:** only the immediately next bucket after a burst, with
  fully known sides and nonzero volume on the burst's dominant side no greater
  than one third of that side's burst volume. It must be closed and unambiguous,
  without crossing a source-segment boundary. This is an **exhaustion candidate
  only**, not a reversal prediction.
- **Event VWAP → next VWAP:**
  `10,000 × (immediately next bucket VWAP / selected bucket VWAP − 1)`.
- **Final group → next VWAP:**
  `10,000 × (immediately next bucket VWAP / selected bucket final timestamp-group VWAP − 1)`.
  Both comparisons require both buckets to be closed, positive-volume, fully
  attributed and continuous in the same unambiguous segment. Neither appears
  early, enters selection/ranking, skips an empty next bucket or constitutes
  a markout. Advancing Reservoir can close a pending interval only within the
  fixed extract's maximum coverage. A next interval whose exclusive end lies
  beyond that immutable maximum is **Unavailable**, not pending, even before
  playback reaches the endpoint. Advancing cannot repair gaps or unknown sides;
  an unavailable result is not zero.
- **Final group age:** selected exclusive cutoff minus the final group's
  timestamp, with its exact time, volume and VWAP retained. For closed events
  the cutoff is the interval end, not the next interval's end. Reservoir uses
  source UTC; native grouping and this age use the admission frontier, explicitly
  distinct from original receipt age. An old final group is not a fresh quote.

Source print prices and sizes and exact quantity totals remain exact in
inspection. Derived displays have limited precision: inspector/comparison VWAP
is approximate, truncated to eight significant digits; multiples use two decimal
places. Response labels use four decimals with an explicit `+` or ASCII `-`;
nonzero magnitudes below 0.0001 bp display `+<0.0001 bp` or `-<0.0001 bp`, while
zero is unsigned `0.0000 bp` and missing evidence is **Unavailable**. Thresholds
use unrounded arithmetic: even `+1.0000 bp` can exceed the 1 bp stalled cutoff.
Ages use exact timestamp differences before formatting (for example `4.100s`,
or `<0.001s` for a positive submillisecond age); exact evidence remains available.
Compact plot labels are not authoritative. Tape filtering, price membership,
quantity addition, ranking and percentiles use exact decimals, not shortened
labels. Size thresholds are in the displayed source base unit, never quote
notional or a substituted contract unit. Original print price/size strings remain
available; summed decimals can omit insignificant trailing zeros. Tape shares
and relative count/volume bars are presentation aids: a nonzero share below
0.01% is labeled `<0.01%`, and a share below 100% that would round to 100% is
`>99.99%`, not a false endpoint. Small nonzero rates remain distinguishable
from zero; missing evidence stays unavailable. A broad price span, high print
rate, signed trade volume and in-bin response are descriptive observations,
not an execution path. Signed volume is not displayed book imbalance or
order flow imbalance (OFI) derived from book changes.

### Depth evidence: bins, samples and rebound eligibility

An exact level trace is distinct from the depth map's coarse painted area.
For a print target, **At timestamp** includes all admitted records at its exact
price and timestamp, regardless of side. **Between samples** reports the
separate observed same-price subtotal strictly inside the adjacent sampled-book
bracket, not the interval or whole timestamp group; a narrow subtotal inside
that bracket is **included**, not added again. Both scopes preserve actual
sell, buy, unknown-side and all-observed print counts and quantities. If the
earlier sample is absent, the wider subtotal starts at the admitted inclusive
window start; if the later is absent, it runs through the admitted **exclusive
cutoff**. These are explicitly open windows, **not** measured book-to-book
intervals; no missing sample time, size or derived change is supplied.
Endpoint-time prints are listed separately: a book and print at the same time
cannot be causally ordered. A book coincident with the pin is visible as a
**tied observation**, not a strictly earlier/later endpoint or an ordered
execution path. A depth-row target instead compares its selected book sample
with the immediately preceding retained sample, not a convenient earlier
matching row; it has **no pinned-print subtotal**. Side must be chosen
explicitly when tied prints have mixed or unknown attribution; unknown-side
volume cannot be signed or assigned to a resting side. Known-side flow remains
an observed subset, not a complete execution record.

Displayed **change = later same-side exact size − earlier same-side exact
size** requires two comparable, strictly ordered, reported price rows. The
**arithmetic residual = change + observed sells** for a bid or **change +
observed buys** for an ask uses only observed prints strictly between those
samples at that price. It is withheld if the interval has no admitted later
book, ambiguous/tied sample timing, a missing or out-of-depth price, bins,
partial/ambiguous coverage, continuity gaps, timestamp-boundary trades,
unknown or opposite-side prints or no positive relevant same-price trade.
The displayed change can remain available when only execution evidence
fails the residual's stricter gates. Explicitly measured zero differs from
an omitted level. Original order counts, if supplied, describe the sampled
level and cannot be inferred from size. A valid two-sided sampled book can
also supply best bid/ask, spread and **touch imbalance** from exact best-level
sizes only; these are dated book observations, not synchronized trades.
Neither this residual nor touch imbalance is **microprice** or **OFI**:
microprice would require a contemporaneous qualified two-sided touch, and
book-change OFI requires ordered, continuous book updates that these sparse
samples and native display bins do not provide.

The same bounds as Depth map apply: at most **48 eligible distinct retained
samples** and **128 native or 96 historical drawn rows per side per sample**.
A trace cannot recover an omitted row from the full sample total or replace an
evicted sample with an older match.

**Check the requested native side at each sample.** Native depth cells aggregate
displayed size over **`[low, high)` price bins**, where `high = low + display
step`. A print at `high` belongs to the next bin. A reported **zero bid** is a
measured bid-bin total. If the bid bin is missing or omitted, the bid is
**unavailable**, even if the same bin reports a zero or positive ask. An ask
cannot supply a missing bid, or vice versa.

- From an **exact print**, the trace counts prints at that price. A reported
  enclosing bin gives its bounds and aggregate size only. Even at the lower
  edge it supplies no exact resting size, change or residual.
- From **Trace depth row**, the pin identifies the displayed bin and side.
  The wider count covers prints throughout that bin, not just its lower edge.
  The display step need not equal an exchange tick.

Native rebound evidence is a **same-bin, same-side displayed decrease →
rebound**, not a same-price event.
Different underlying prices can contribute to that bin at each observation.
Reservoir instead compares the **same exact price and side** in sparse,
once-per-minute top-20 snapshots; it supplies no intervening depth history.

**Grid imbalance** is `100 × (bid base − ask base) / (bid base + ask base)`
over the supplied native grid cells, not the whole book. Inspect the exact
**[low, high)** bounds, missing cells, partial coverage and whether either best
quote lies outside them. Reopening from a differently ranged chart can change
its sign on the same book; panning an already frozen lab does not change inputs.
**Top-20 imbalance** is the corresponding ratio over Reservoir's admitted
top-20-per-side sample, not a symmetric price band.

**±1 bp imbalance** is independently covered evidence around the exact two-sided
midpoint `m`: sum base sizes at exact prices in **[m × 0.9999, m × 1.0001]**,
including both endpoints, then apply that same ratio. Both sides must reach
their outer boundary. Native sums are evaluated before display-grid clipping or
coarsening; they are not reconstructed from pixels or supplied cells. Reservoir
uses its exact sampled rows and the same coverage requirement, without extending
beyond top-20. Uncovered edges, ineligible/legacy missing evidence or a native
work-limit rejection remain unavailable; a zero denominator is not a ratio.
Neither this fixed band nor the grid establishes full depth or continuity.

The separate terminal **common adaptive display OBI** uses the entire expected
eligible same-quote cohort with verified common base units. Its midpoint is the
pooled best-bid/ask midpoint; its symmetric radius is the shortest retained
distance to an outer edge across **both sides of every member**. Every member
must cover the band and have both best quotes inside it. Sums include endpoints
and use each member's retained exact rows, not the merged ladder's 100-row cap.
Missing/ambiguous members, absent sides or a crossed/locked pooled book withhold
OBI with a reason, not a zero. Inspect exact base-depth sums, radius, midpoint,
quote and member count; the plotted ratio is a floating-point projection.
Exact ±100% means actual one-sided depth. A two-sided ratio that would round or
saturate to an endpoint is labeled as bounded inside it, not exactly ±100%.
History and EMA α=0.15 count one observation per changed ordered set of native
member book revisions/receipts, even when plotted values are unchanged.
Repeated polls and heartbeats do not add observations; this is not a count of
every exchange event or a synchronized member snapshot. History joins only
contiguous supported observations; unavailability, ownership, epoch, metadata
or rewind boundaries break it, not trade-only gaps or settings.
This adaptive measure is neither the fixed ±1 bp ratio, OFI nor executable
liquidity.

For native samples, the ledger reveals **both** the original book receipt
clock and its sampling/admission frontier, not a single inferred event time.
**Book receipt age** is cutoff minus original book receipt; **Sample lag** is
cutoff minus sampling frontier. A book received at 6.000s, sampled at 10.000s
and inspected at 10.100s has **4.100s** receipt age but **0.100s** sample lag.
Native monotonic clocks are labeled elapsed, never invented UTC. Reservoir has
only source sample UTC: any matching sample ages are not independent receipt
evidence. Missing or incomparable clocks stay unavailable; neither age
guarantees persistence or publication. Check both clocks against the exclusive
cutoff: a sample or receipt at that boundary is not admitted. Two successive
samples with equal receipt times do not establish two ordered book observations.
A later sample with an **earlier** receipt is a clock regression, not a tie.
Neither pair supports a change or residual. Even strictly increasing receipts
may fail to bracket a print. For example, books sampled at 10s and 11s but
received at 9.9s and 10.2s both arrived before the print's 10.5s admission.
The sample times bracket that admission; the receipts do not. Neither clock
regressed.

A rebound requires three consecutive retained comparable samples in the same
nonempty segment, with strictly increasing sample and observation times and the
selected side/bin (or Reservoir price) present in all three. The middle size must
decrease from the first and the last must increase from the middle. It need not
return to the original size. These gates identify an eligible displayed pattern,
not actual known refill, inferred fills, cancellations, hidden liquidity or intent.
A missing row/side is unknown, not zero; an explicitly observed zero is distinct.
No qualifying pattern means unavailable evidence, not proof that no rebound
occurred. The inspector uses a retained prior sample, never a future substitute,
and shows its age against the selected cutoff rather than asserting persistence.
**No retained prior sample** does not mean depth was never observed: when older
samples are omitted by the 48-sample display cap, a prior observation may have
been evicted. No current depth value is inferred from missing retained evidence.

The Reservoir prints are only `crossed=true` source fills, not every trade or
order event. Their source timestamps include ties, without a receipt clock or
invented delivery ordering. Reservoir book evidence remains **once-per-minute,
top-20-per-side** samples. No intervening state, full depth, fills,
cancellations, queue position or replenishment is inferred from disappearing or
reappearing size; an absent price is not known zero. Eligibility is not a
continuity certificate. These tools neither record data nor execute orders.

### Separate native context and replay pins

**Perp lens** opens from the qualified Hyperliquid default-perpetual primary
quote, not from Reservoir: this study has no mark, oracle, funding or OI series.
It uses already supplied context without new requests. Mark/oracle premium is
`10,000 × (mark / oracle − 1)` bp; a separate mark/index premium uses the same
formula only when an index is actually supplied. Neither is spot basis.
Funding shows the supplied raw fraction and `raw fraction × 10,000` bp.
This quote-monitor lane supplies no rate interval: it remains **unknown**.
Hyperliquid's documented hourly payment frequency does not establish the raw
rate's interval, an eight-hour formula period or a realized payment. No rescaling,
annualization, payment countdown or oracle-as-index substitute is invented.
OI is in base units; 24-hour notional retains its native quote denomination,
not base volume.

An explicit, in-memory pin compares qualified observations only within the same
scope and monitor lifetime. Both must supply the same opaque monitor clock ID
and distinct, increasing monotonic receipt timestamps. Elapsed time is their
monotonic difference, never a receive-wall fallback; wall times remain labeled
evidence and clock corrections cannot lengthen the elapsed comparison. Missing,
equal, backward or incomparable clock evidence withholds comparison. Inspect OI
change and premium/funding change alongside each field's clock and age. Funding
change is `10,000 × (current raw fraction − pinned raw fraction)` bp when both
fractions are supplied and the comparison is otherwise eligible. It is not a
verified same-period rate change: both rate intervals remain unknown, and
documented hourly payment frequency does not qualify them.
Stale or missing fields are unavailable, not zero or a substitute source.
Market, metadata, epoch, monitor replacement or reset boundaries invalidate
the comparison.
Repricing unchanged base OI is not new positioning; these observations identify
neither long/short ownership nor realized funding settlement.

In an **ordinary offline replay**, open **Event Docket**, explicitly read an
admitted delivery window and select an event row. Pin admitted rows to compare
two exact envelopes, including delivery, clocks, provenance, native units and
partial/unknown coverage. Pins are bounded, in memory and scoped to the admitted
owner, generation, clock and metadata; rewind or loss of admission can invalidate
them. A native **rejection** is explicitly a continuity boundary: inspect its
reason/detail warning on both the selected row and its pin, just as for other
gap/reset boundaries. An ordinary acknowledgement is not such evidence; a
native rejection is distinct from an HTTP generation rejection. Filters and
windows do not authorize broader history reads. Staging a
bookmarked delivery only fills the existing seek intent: press **Seek** separately
to reconstruct. It is not an implicit seek or new read. Docket delivery pins and
Flow Lab interval bookmarks are separate; Reservoir does not invent deliveries.
Neither these pins nor Perp lens enable recording, execution or additional
data-use rights. See [ordinary replay](../REPLAY.md) for its existing prerequisites.

## Playback clock correction

Playback retains fractional elapsed time instead of discarding it at each display update. Rates **1×, 2×, 4×, 8× and 16×** advance from a browser monotonic anchor; integer offsets are floored before adding the historical timestamp so rounding cannot reveal a future sample. Display updates remain gated at 50 historical milliseconds, except the exact endpoint. Pause settles pending progress without charging paused wall time; resume and rate changes preserve fractions and settle the old rate first. Explicit seeks discard pending pre-seek time. Playback stops exactly at the endpoint, including a final partial interval; Play there restarts with a fresh clock at the study start.

[Historical clock evidence](../evidence/reservoir-clock.json) preserves the original before/after aggregates and arithmetic results with their source commits; **these are historical measurements, not a new run**. One offline PENDLE 4× run per condition in Chromium 145.0.7632.6 at 1440×900 observed **302 before / 301 after** advancing playhead `datetime` mutations, paired passively with `document.timeline.currentTime` for about five seconds from the first advancing commit. Final historical-time residual was **−183 ms before / approximately −0.4 ms after**. These observations are not independent replications or physical-paint/GPU measurements. The separate 10-second arithmetic control covers **15 cases** (60/120/144 Hz × five rates), comparing an old arithmetic model—not the old app—with the corrected helper and pause settlement; all corrected cases reached the expected presented and pause-settled endpoint.

The browser observations used a **shared, non-quiescent host**; the corrected window included 34,112 host-global swapout pages (approximately 133.25 MiB), with no attribution established. This is a playback correctness correction, not a controlled speedup, submillisecond accuracy guarantee, denser market data or native replay/processing latency claim.

## Data credit and terms

Data: **Hydromancer Reservoir**, published by Hydromancer B.V., [reservoir.hydromancer.xyz](https://reservoir.hydromancer.xyz), [hydromancer.xyz](https://hydromancer.xyz), [Reservoir documentation](https://docs.hydromancer.xyz/reservoir). Source: the [official Hugging Face mirror, pinned revision `6b40203b4363771c26d4b1ecfda7dca92263e3d4`](https://huggingface.co/datasets/Hydromancer/hyperliquid-reservoir/tree/6b40203b4363771c26d4b1ecfda7dca92263e3d4). [Hydromancer's specific Reservoir grant](https://hydromancer.xyz/docs/reservoir/license-and-attribution) expressly covers official mirrors and use in products, dashboards, filtering and adaptation under [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/). Changes: filtered native-perp markets and UTC intervals, retained the sampled L2 levels and crossed fill side/price/size, removed all account and trade identifiers, projected the values into an offline JSON subset, and rendered historical charts and derived summaries in this application's own UI. This is an independent presentation, not affiliated with or endorsed by Hydromancer or Hyperliquid. The data and this study are provided **as is**, without warranty; the CC license does not license the rest of this application, provider marks or unrelated feeds.

The pinned mirror files used are `candles_1m/candles_1m_2026-11-17.parquet`, `orderbooks_perps/orderbooks_perps_2026-11-17.parquet`, and `fills_perp/hyperliquid/fills_perp_hyperliquid_2026-11-17.parquet`. The candles file is read whole; only the first row group plus the needed `crossed` column chunk of the other two are fetched. The selected `dex=hyperliquid`, `asset_class=perp` rows are filtered offline; no address, account, order or trade identifier columns are read into the projection. This is a dated repository snapshot, not a feed. The [dataset card](https://huggingface.co/datasets/Hydromancer/hyperliquid-reservoir/blob/6b40203b4363771c26d4b1ecfda7dca92263e3d4/README.md) documents missing no-trade candle minutes and one-minute book snapshots.

[Hydromancer's general Terms §6](https://hydromancer.xyz/terms) restrict redistribution of its services/data **as a standalone data product** without prior written consent, while the specific Reservoir CC BY grant explicitly allows mirroring and redistribution with attribution. This own-UI historical display relies on the specific dashboard grant; do not assume that the textual tension is settled for a public raw-file or derived-dataset release. Seek written clarification from `data@hydromancer.xyz` before such a standalone release. The grant does not clear direct live market publication. In particular, [Coinbase Market Data Terms §3.2](https://www.coinbase.com/legal/market_data) require express written consent for third-party raw **and derived** display (contact `marketdata@coinbase.com` or [data sales](https://data.coinbase.com/contact)); [Kraken Global Terms §8](https://www.kraken.com/legal/global-terms) direct other-purpose permission requests to `marketdata@kraken.com`; independent [Hyperliquid API support](https://hyperliquid.gitbook.io/hyperliquid-docs/support/faq/building-on-hyperliquid/i-have-api-related-questions) routes API questions to the official Discord, but public-media rights for an independent live API display were not established. Neither this source license nor public API accessibility approves publication of the earlier mixed-venue live session or a provider-app screenshot.

## Reproduce the bounded offline projection

Acquire **only** the six pinned HTTPS byte ranges below from the official mirror; no AWS account, API key, provider endpoint, broad dataset loader, repository clone, or mass download is needed. These exact ranges total **50,347,149 bytes**, excluding HTTP metadata; the larger book/fill files must **not** be fetched whole. Run from the repository root with a working `.venv` containing the project's offline projection dependencies. The `curl` command requires a successful final HTTP **206**, exact byte length and matching SHA-256 before projection; HTTPS is mandatory even across redirects. Choose a new private temporary directory and do not publish its files.

```sh
set -e
REV=6b40203b4363771c26d4b1ecfda7dca92263e3d4
BASE="https://huggingface.co/datasets/Hydromancer/hyperliquid-reservoir/resolve/$REV"
INPUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/reservoir-study.XXXXXX")"
chmod 700 "$INPUT_DIR"
fetch_range() {
  path=$1 range=$2 name=$3 length=$4 digest=$5
  status=$(curl --proto '=https' --proto-redir '=https' \
    --silent --show-error --fail --max-redirs 3 -L \
    --range "$range" --max-time 120 --max-filesize "$length" \
    --output "$INPUT_DIR/$name" --write-out '%{http_code}' "$BASE/$path")
  test "$status" = 206
  test "$(wc -c < "$INPUT_DIR/$name" | tr -d ' ')" = "$length"
  printf '%s  %s\n' "$digest" "$INPUT_DIR/$name" | shasum -a 256 -c -
}
fetch_range candles_1m/candles_1m_2026-11-17.parquet 0-7606852 candles.parquet 7606853 b7fe651dcc8ed71be6ed092e20468e755963dd303ad62867a7efe9948331b291
fetch_range orderbooks_perps/orderbooks_perps_2026-11-17.parquet 0-33557262 book-prefix 33557263 26c769c9944b0a55d83fd998f58dde7a9a928d61adcdb272b883a7ce49a8bbde
fetch_range orderbooks_perps/orderbooks_perps_2026-11-17.parquet -3878 book-footer 3878 baa8c42de2076057fad42a1a01d0fdaf4cd1e051bfad4aecc5cc48f13a9f0c03
fetch_range fills_perp/hyperliquid/fills_perp_hyperliquid_2026-11-17.parquet 0-9056993 fills-prefix 9056994 fa4897b1d0e065b82acde8bc0f11f72e380158f0c3f4d1f8935e136d85f142bc
fetch_range fills_perp/hyperliquid/fills_perp_hyperliquid_2026-11-17.parquet 50736740-50837772 crossed 101033 69cb40246ccae5c7f5c6314668a982d6904ceade0e1581e00bc3fb6b2d5c12aa
fetch_range fills_perp/hyperliquid/fills_perp_hyperliquid_2026-11-17.parquet -21128 fills-footer 21128 dac4135849af976e980e9298239656e3b3218df4c09eb701a4529825f2f02a70
"$PWD/.venv/bin/python" -m tools.reservoir_study "$INPUT_DIR" > frontend/src/history/reservoir.json
```

The projection reconstructs sparse Parquet views at the original file offsets (book total size **76,646,805** bytes; fills **354,687,179** bytes) and reads only row group 0, filtering before conversion. Its compact deterministic JSON is the sole historical source bundled into the frontend. Remove the private temporary directory when finished; never commit source ranges or feed them to an online service. This procedure does not authorize acquiring or publishing other data.
