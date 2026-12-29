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

## Flow Lab

The historical **Flow Lab** replaces the market overview beneath the study's
persistent header and transport; **Market overview** returns to it. The lab uses
only the selected market's observed prefix through the playhead, not the rest of
the bundled file. Its footprint and volume profile, **Depth map**, delta/CVD
timeline, ranked intervals and exact-print inspector share one selected bucket.
**Flow interval** offers 5, 10, 15 or 30 seconds, initially 10.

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
from the source window. The header's depth count describes source-window
samples, not just those displayed. Footprint groups prices into at most **96
[low, high) rows**, coarsening grouping when needed; Depth map draws at most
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
later response does not enter classification or ranking. Manual selection stays
on its interval while retained.

### Walkthrough: BTC, then HYPE

1. Run `tapephase replay`. Leave BTC selected at the initial paused
   **04:09:31 UTC**, open **Flow Lab**, and keep **Flow interval** at 10 seconds.
   Start with a closed bucket; the bucket containing the playhead is partial.
2. Select an interval in the timeline or event list. Inspect the footprint's
   executed sell/buy quantities, unknown-side volume and profile, then read the
   exact prints. A large observed size is a question to investigate, not a signal
   to trade.
3. Use **Bookmark interval**, select another closed bucket and read
   **Interval comparison**. Check the timestamp groups and baseline before
   interpreting a volume multiple or response. Bookmarks are local, in memory;
   they do not persist or carry evidence across market/owner boundaries.
4. Switch to **Depth map**. Check source sample times rather than treating the
   held minute sample as ten-second depth history. A sparse bucket may have
   prints but no new book observation. Changing the price/side in that sample
   keeps the selected flow interval; navigating to a different sample can change
   it. Rebound comparisons describe sampled sizes only, not replenishment events
   or hidden liquidity. The displayed age is sample-to-selected-cutoff lag, not
   measured delivery latency or a freshness guarantee.
5. **Jump to interval** pauses the historical transport at the selected closed
   interval's last included instant (`end − 1 nanosecond`, mapped to the study's
   millisecond clock). It cannot reveal beyond the current cursor; rewinding removes
   later evidence from the lab. To inspect later data, advance the transport
   explicitly first.
6. Choose **Market overview**, switch to HYPE and repeat in that market's own
   scope. BTC is USDT-quoted and HYPE USDC-quoted; both settle in USDC. Do not
   subtract their price levels or treat the quote currencies as equivalent.
   Compare the questions and evidence quality, not a consolidated tape.

### Flow Lab definitions

These are bounded summaries of observations, not complete-market estimates:

- **Window and intervals:** retain at most the latest 120 buckets. Buckets are
  half-open `[start, end)`, aligned to 5/10/15/30-second multiples of clock zero,
  including empty buckets. The observed window includes its start and excludes
  its end. For Reservoir its exclusive end is the playhead plus 1 millisecond;
  native snapshots end at the earlier of the grid end and known current time.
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
- **VWAP and CVD:** `VWAP = Σ(price × size) / Σ(size)` over admitted prints.
  CVD accumulates known delta within the selected window, not exchange-wide or
  session-lifetime flow. CVD requires positive volume, fully known sides and
  unambiguous continuity. Empty or ambiguous buckets have no CVD value; unknown
  sides, missing buckets and missing/mixed source segments break accumulation
  rather than being bridged. Missing evidence is not zero.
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
- **Within-bucket response:** group prints by their exact timestamp, retaining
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
- **After interval:** both the selected bucket and the immediately next bucket
  must be closed, have positive volume and fully known sides, and have valid
  unambiguous continuity in the same segment.
  `after bp = 10,000 × (next bucket VWAP / selected bucket VWAP − 1)`.
  It is shown separately, never used to select or rank a candidate and never
  exposed before that later interval is observed. Advancing Reservoir can close
  a pending bucket or supply later observations; it does not repair unknown
  sides or gaps in earlier evidence. An unavailable multiple is not necessarily
  waiting for transport progress, and a missing later response is not zero.

Source print prices and sizes and exact quantity totals remain exact in
inspection. Derived displays have limited precision: inspector/comparison VWAP
is approximate, truncated to eight significant digits; multiples and responses
are shown to two decimal places. Thresholds use unrounded arithmetic, not those
labels: a response displayed as 1.00 bp can exceed the 1 bp stalled cutoff.
Compact plot labels are not authoritative.

### Depth evidence: bins, samples and rebound eligibility

Native depth cells aggregate displayed size over **`[low, high)` price bins**,
where `high = low + display step`. The lower edge is not an observed order price,
and the display step is not necessarily an exchange tick. Native rebound evidence
is a **same-bin, same-side displayed decrease → rebound**, not a same-price event.
Different underlying prices can contribute to that bin at each observation.
Reservoir instead compares the **same exact price and side** in sparse,
once-per-minute top-20 snapshots; it supplies no intervening depth history.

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
Funding shows its raw rate and `rate × 10,000` bp with the supplied interval and
payment semantics. OI is in base units; 24-hour notional retains its native quote
denomination, not base volume.

An explicit, in-memory pin compares same-session observations only when their
actual timestamps are distinct and the context remains qualified. Inspect OI
change and premium/funding change alongside each field's clock and age. Stale
or missing fields are unavailable, not zero or a substitute source.
Market, metadata, epoch or reset boundaries invalidate the comparison. Repricing
unchanged base OI is not new positioning; these observations identify neither
long/short ownership nor realized funding settlement.

In an **ordinary offline replay**, open **Event Docket**, explicitly read an
admitted delivery window and select an event row. Pin admitted rows to compare
two exact envelopes, including delivery, clocks, provenance, native units and
partial/unknown coverage. Pins are bounded, in memory and scoped to the admitted
owner, generation, clock and metadata; rewind or loss of admission can invalidate
them. Filters and windows do not authorize broader history reads. Staging a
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
