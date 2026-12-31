# <img src="frontend/public/assets/tapephase.svg" width="30" height="30" alt=""> Tapephase Terminal

**Market Microstructure & Quantitative Research**

*Read the flow. Replay the market. Test the hypothesis.*

Tapephase is a self-hosted research terminal for crypto spot and perpetual
futures. Compare native order books across exchanges, trace a price move back
to the tape, and check which observations a study could have used at decision time.

[Run locally](#run-the-terminal) · [Replay two BTC bursts](#replay-two-btc-selling-bursts) · [Run a research check](#quantitative-research) · [Operator manual](docs/QUICKSTART.md) · [CI](https://github.com/karisheen/crypto-microstructure-terminal/actions/workflows/offline.yml)

<a href="docs/media/tapephase-midnight.png"><img src="docs/media/tapephase-midnight.png" width="1920" alt="Tapephase Terminal in Midnight showing the HYPE perpetual historical study from Hydromancer Reservoir, 17 November 2026 UTC: candles, sampled L2 and crossed fills"></a>

*HYPE perpetual in Midnight · [Hydromancer Reservoir](docs/live-display/reservoir.md) ·
17 November 2026 UTC. The offline study combines one-minute candles, one
top-20 book sample per side per minute and crossed fills. The tape is partial.*

[Hydromancer B.V.](https://hydromancer.xyz) publishes
[Reservoir](https://reservoir.hydromancer.xyz) under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Tapephase filters markets and time intervals, removes account, order and trade
identifiers, and renders an offline subset with derived summaries.
[Source revision, scope and attribution](docs/live-display/reservoir.md#data-credit-and-terms).
Independent presentation without Hydromancer or Hyperliquid endorsement.

## Terminal features

| Workspace | What you can investigate |
| --- | --- |
| **Markets** | Press `/` outside a text field to browse **Discover all**. Compare exact listings by venue, product, quote and settlement. Browsing the local catalog opens no subscriptions. |
| **Flow Lab** | Link the footprint, volume profile, signed delta and cumulative volume delta (CVD) to the **Tape** and **Depth map**. Compare bookmarked intervals or pin an exact print price and **Trace level** across book samples. |
| **Perp lens** | Pin a qualified Hyperliquid observation and compare funding, open interest and mark or oracle prices on the same market and clock. |
| **Recording and replay** | Replay a verified local recording with its original clocks and gaps. Use **Event Docket** to compare event details and stage an explicit seek. |
| **Paper accounting** | Inspect spot IOC and isolated perpetual scenarios with explicit fees, latency, inventory, collateral and risk assumptions in ordinary operator mode. |
| **Research tools** | Audit the depth available in an eligible native recording or run synthetic experiments on timing, data loss and selection bias. |

## Replay two BTC selling bursts

With the [macOS launcher](docs/QUICKSTART.md#tapephase-and-lob-on-macos) installed, run
`tapephase replay`. From a [fresh checkout](#fresh-checkout), open the bundled
historical study instead. Both routes work without a provider connection.

1. Keep **BTC** selected, open **Flow Lab** and use the default **10-second** interval.
2. Select **04:08:10 UTC** and choose **Bookmark interval**. Select **04:08:40 UTC** to open **Interval comparison**.
3. Open **Tape** and select **04:08:40.612**. Compare **All group prints** with **Exact prices**. Check **Final group age** before interpreting the response.

Signed delta is aggressive buy volume minus aggressive sell volume. Both
intervals show net selling. Compare how price moved during and after each
interval, in basis points (1 bp = 0.01%).

| BTC perpetual · 17 November 2026 | 04:08:10–20 UTC | 04:08:40–50 UTC |
| --- | ---: | ---: |
| Signed delta, BTC | −4.99182 | −6.11926 |
| In-bin response, bp | −0.1540 | +0.4438 |
| Event VWAP → next VWAP, bp | −0.1976 | +0.4646 |
| Final group → next VWAP, bp | −0.1748 | +0.0203 |

**Why does the second response shrink from +0.4646 to +0.0203 basis points?**
At 04:08:40.612, 21 sells account for 98.91% of the interval’s volume. They
pull its volume-weighted average price (VWAP) toward 64,920 USDT. The final
group trades at 64,923 USDT. Both calculations use the same next-interval
VWAP of about 64,923.13 USDT. Only the starting price changes in
`10,000 × (next VWAP / starting price − 1)`.

Both intervals share the **04:08:00.021 UTC** book sample. Neither provides a fresh
two-sided quote at the decision time. These comparisons describe observed prints
and cannot establish an executable markout or identify a passive buyer.
[Inspect the calculation and an ETH example](docs/live-display/reservoir.md#btc-benchmarks-and-an-eth-reset).

**Where did the selling concentrate?** Of the second interval’s **29 prints**,
**21** are sells at **04:08:40.612** across six prices. In that group, **64,923 USDT**
has the most prints (12 for 0.87866 BTC), but **64,919** has the most volume
(2 for 2.15750 BTC). The ties do not establish an ordered sweep or a single order.
[Try the Tape filters and six-price split](docs/live-display/reservoir.md#tape-exercise-one-price-or-six).

Pin **64,922** in **Exact prices**, open **Trace level** and inspect the bid.
**At timestamp** shows **3 sells** for 1.23817 BTC. **Between samples** includes
those three in **5 sells** for 1.24736 BTC at that price. Check **Depth map**:
from 04:08:00.021 to 04:09:00.005, displayed size fell from 2.00260 to
1.10480 BTC. Adding observed sells to the change gives **+0.34956 BTC**.
That residual is arithmetic, not observed replenishment.
[Trace the bid and check the cutoff](docs/live-display/reservoir.md#trace-a-price-level).

<details>
<summary>Switch BTC → HYPE and play the historical study at 4×</summary>

![Tapephase in Midnight switching from BTC to HYPE perpetual and playing through the 04:10 UTC sampled book, using Hydromancer Reservoir data from 17 November 2026](docs/media/tapephase-market-switch.gif)

*Actual UI · BTC → HYPE · 4× historical playback across the 04:10 UTC book sample,
2026-11-17 · [Hydromancer Reservoir](https://reservoir.hydromancer.xyz).
The top 20 levels per side update once a minute. The source, CC BY 4.0
attribution and changes above apply to both assets.*

</details>

## Quantitative research

**Can every burst have an observed outcome and still leave no bursts to compare?**
The offline F10 experiment reproduces that failure using synthetic BTC perpetual
quotes and trades. It runs independently of Flow Lab and the historical study.

From the repository root after [Python setup](#fresh-checkout), run the two
scenarios below. They require no exchange connection or recording.

```sh
.venv/bin/python -B -m tools.qualify_flow --scenario lag-trap --campaign
.venv/bin/python -B -m tools.qualify_flow --scenario combined --campaign
```

Each campaign simulates five one-hour sessions with a decision every ten seconds.
The report retains all **1,800 scheduled observations**, including failed or
unavailable decisions. Read the pooled totals alongside each comparison.

| Scenario | What the report shows | What to check |
| --- | --- | --- |
| `lag-trap` | All 100 on-time bursts have observed outcomes. Both burst comparisons retain **0 of 100**. | The earlier quote needed for the lagged return is stale before every burst. Only nonbursts survive the comparison. |
| `combined` | 180 of 200 resolved triggers finish on time. Of those, 162 have usable outcomes. | Two successive 90% retention rates leave **81%** overall. All 1,729 paired quote and trade outcomes are zero even though the predictors vary. |

### What was known at the decision time?

A trade can reach the machine before the cutoff and reach the research consumer
afterward. F10 assigns whole batches by application time, checks the health of
the delivery path from receipt and freezes the inputs at the cutoff.

```mermaid
flowchart TD
    Q["Best bid and offer"] --> A["Apply complete batches"]
    T["Trade prints"] --> A
    A --> D["Freeze inputs at cutoff D"]
    H["Channel health and timing"] --> D
    D --> W["Check completion before D + 250 ms"]
    D --> Y["Measure midpoint change for 10 s from D + 250 ms"]
    W --> S["Audit paired observations"]
    Y --> S
    H --> S
```

The midpoint is the average of the best bid and ask. F10 measures its change
in basis points. A later fault report can exclude a score while preserving
the original decision. Separate source and consumer journals let replay check
what arrived against what the consumer used.
[Inspect the timing rules](docs/FLOW_QUALIFICATION.md#receipt-health-and-reproducible-boundary-cases)
or [record and recover a synthetic attempt](docs/FLOW_QUALIFICATION.md#persist-and-recover-a-synthetic-attempt).

### Which observations can answer each question?

| Report | Research question | Required comparison |
| --- | --- | --- |
| **M01** | Does trade information add to quotes? | Compare lagged midpoint return and spread (M0) with the same inputs plus normalized signed flow, log-transformed trade count and volume (M1). |
| **H** | Does a burst label add information? | Compare M1 with M1 plus the current burst sign (M2). |
| **K** | Does recency matter? | Compare current and recorded 60-second-old burst signs on the same ordinary-flow baseline. |

Check which rows survive from **inputs** to **ready** to **scored** for each
question. The `comparison_supported` flag combines the H and K checks. M01 has
its own paired population. M01 adds three predictors together, so it cannot
isolate the contribution of trade direction. The tools check availability and
variation. They fit no forecast and establish no trading edge.

For an existing native BTC recording, the separate
[depth qualification audit](docs/REPLAY.md#offline-native-depth-qualification)
checks two-sided coverage and matched variance windows.
[Flow qualification guide](docs/FLOW_QUALIFICATION.md) ·
[Research protocols](docs/STRATEGY_RESEARCH.md)

## Run the terminal

### Installed launcher

**On macOS, [install `tapephase` and `lob`](docs/QUICKSTART.md#tapephase-and-lob-on-macos)**
after the locked setup below. Use either command from any directory. No activation,
repository navigation, browser URL or background login job is needed.

**Already using `lob`?** It remains fully supported. Both names control the same
services and use the same configuration, watchlists and limits. Keep your existing
checkout and browser profile. Try `tapephase replay` for the offline study.

| Command | What opens or changes |
| --- | --- |
| `tapephase` | Your configured workspace and browser. An authorized live display defaults to Hyperliquid BTC perpetual. |
| `tapephase status` | Readiness, time left, socket count and independent quote, book and trade health. |
| `tapephase watch perps` | Explicitly replace the one connected live tab's quote watches with a configured list. |
| `tapephase replay` | The offline Reservoir study pictured above, without contacting providers. |
| `tapephase restart` | Restart a running display within its existing acquisition allowance. |
| `tapephase stop` | Close the managed displays and release subscriptions. |
| `tapephase --help` | Commands, browser options and configuration path. |

No live authority ships with the repository. Configure only venues you are
permitted to view privately. Tapephase reuses a running service. It never renews an
expired session. After expiry, review access before explicitly using `tapephase new`.
Provider refusals and rolling limits remain in force.

### Fresh checkout

From a fresh checkout's root, with **uv 0.8.4** and **Node 22.22.0 / npm 10.9.4**
installed, run this POSIX shell block on macOS, Linux or WSL. It installs locked
dependencies and builds the frontend. Installation needs network access. The
authored terminal runs offline. No exchange account, keys, wallet or database is needed.

```sh
uv python install 3.13.5 &&
UV_PROJECT_ENVIRONMENT="$PWD/.venv" uv sync --locked --python 3.13.5 --group dev &&
npm --prefix frontend ci &&
npm --prefix frontend run build &&
env -i PATH="/usr/bin:/bin" HOME="$HOME" UV_PROJECT_ENVIRONMENT="$PWD/.venv" \
  "$PWD/.venv/bin/python" -B -m src.workstation.cli display --authored --port 8026
```

Open **http://127.0.0.1:8026/?study=reservoir** in one fresh tab for the bundled
**historical study** shown above. This route on the existing `--authored` server
does not open a provider feed or acquire data at runtime. Select a historical market
and press **Play** to advance the initially paused study.

**http://127.0.0.1:8026/** without the study query opens the **authored synthetic**
terminal instead. Both are offline, with non-loopback networking denied.
Python serves the frontend. Press **Ctrl-C** to stop it.
See [historical source and method](docs/live-display/reservoir.md),
[development setup](docs/DEVELOPMENT.md) and [display controls](docs/live-display/README.md).

<details>
<summary>Optional macOS startup preparation</summary>

After the locked Python 3.13 sync above, run once from the checkout root before a later launch.

```sh
(
  unset PYTHONPYCACHEPREFIX
  .venv/bin/python -m compileall -j 1 -q --invalidation-mode checked-hash \
    .venv/lib/python3.13/site-packages src tools
)
```

Use only trusted source and dependencies. This optional step prepares bytecode
without starting services or configuring autostart. Checked hashes detect
source changes. They cannot establish whether code is trustworthy. See the
[measured startup scope](docs/CORE_PERFORMANCE.md#optional-checked-hash-startup-preparation).

</details>

### Display and operator modes

**Display-only** provides a read-only view of quotes, books, trades, studies and
registered replay. Its API supports stateless hypothetical cost and proposal-risk
calculations. Recording, raw export, paper accounting, the journal and research
execution remain unavailable in this mode, including during demo and replay.

<details>
<summary>Launch the synthetic demo with paper accounting and local research</summary>

**Ordinary operator** mode adds managed recording/replay, paper accounting, journal
and offline research. After the setup above, run the synthetic demo from the repository root.

```sh
umask 077
STATE="$(mktemp -d "${TMPDIR:-/tmp}/lob-demo.XXXXXX")" &&
env -i PATH="/usr/bin:/bin" HOME="$HOME" UV_PROJECT_ENVIRONMENT="$PWD/.venv" \
  "$PWD/.venv/bin/python" -B -m src.workstation.cli serve \
  --host 127.0.0.1 --port 8000 --state-dir "$STATE"
```

The demo starts paused. Open **http://127.0.0.1:8000/** and press **Play**.
Use a durable private state directory instead of temporary storage for work you want to keep.
Neither launch grants permission to collect public data. For authorized viewing,
follow the [personal display procedure](docs/live-display/README.md#human-public-use-only-with-independent-permission).
Keep ordinary `serve --network` and probes out of that workflow.

</details>

## Charts, recording and replay

The bundled Reservoir study covers **BTC, ETH, SOL, HYPE, AAVE and PENDLE**
Hyperliquid default perpetuals. All six settle in USDC. HYPE is quoted in USDC
and the other five in USDT. The playhead spans **04:06:00–04:10:30 UTC on
17 November 2026** and starts paused at 04:09:31.

In **Flow Lab**, press **T** for Tape or **L** for Trace level with focus
outside text entry. Use **Open cell tape** to filter by a footprint price band.
In the main Tape list, Up/Down and Home/End select and pin a row immediately,
stopping Follow. No Enter is needed. In **Exact prices** and **All group prints**,
those keys move only focus; activate a button to pin its price or print.
Selecting a row or price does not seek. **Jump to group** pins and pauses at
that timestamp; **Jump to interval** pauses at the last included instant of a
closed historical bucket.
**Follow tape** tracks the newest admitted group. **Freeze replay** stops Follow
and pauses at the displayed cutoff. **Market overview** lets you switch markets.

Native **Resting → Flow Lab** freezes the last painted chart while the underlying
source continues. Close and reopen for a new snapshot. Pins and bookmarks
are local to the investigation.
[Walk through both modes](docs/live-display/reservoir.md#flow-lab).

<details>
<summary>How Flow Lab handles tied prints, cutoffs and CVD resets</summary>

**Latest timestamp group** shows count, side volumes and VWAP for fills sharing
a timestamp. Stepping admits the whole group together. The sampled book keeps
its source time between replacements. The extract cannot reveal internal fill
order or the intervening book, receipt times, accounts, mark or funding history.

**Minimum tape size** applies to a whole timestamp group or an individual
print, in base units. At 6 BTC the 21-sell group qualifies, but every individual
print falls short. Filters leave interval totals and responses unchanged. Clearing filters
reveals a retained print on its results page without changing the pin.
[Compare group and print filters](docs/live-display/reservoir.md#repeatable-minimum-size-filter).

Native Flow Lab has no Follow or clock seek. Both paths label their source, clock
and partial intervals. Initial selection prefers the highest-volume qualifying
burst, with closed or populated intervals as fallbacks. Ranking is retrospective.
Changing interval width preserves a manual selection’s latest included instant
or a Tape pin’s exact group time. Its CVD run and classification can change.
Rewinding before the pin removes it and any later evidence.

Volume multiples require five consecutive closed intervals in one segment,
each with positive volume and known sides. Both next-VWAP comparisons require
the selected interval and its immediate successor to qualify and close.
Neither comparison enters candidate selection. The exclusive cutoff is the
playhead plus 1 ms in Reservoir and the earlier of current time and requested
end in native replay. Native Tape groups by admission time, retaining original
receipts separately. Neither clock establishes when an observation reached the screen.

**Empty flow, unknown side and zero delta have different meanings.** An empty
interval lacks an observation. Prints with only unknown sides have volume
but no signed delta. Balanced known buys and sells can produce zero delta.

The overview’s **observed signed total** starts at the beginning of the extract.
Flow Lab’s **CVD since** names the start of the eligible run and its reset cause.
At ETH **04:09:49.999 UTC**, five-second CVD is **+0.7276 ETH** since 04:09:40
because the prior bin is empty. Ten-second CVD and the observed signed total
are both **−286.6875 ETH**. Changing the bin width changes where the sum starts.

</details>

<details>
<summary>Depth coverage, imbalance and displayed rebounds</summary>

| Measure | What it covers |
| --- | --- |
| **Grid imbalance** | Displayed native depth cells, each a `[low, high)` price range that can span multiple ticks. |
| **Top-20 imbalance** | The levels in a Reservoir book sample. |
| **±1 bp imbalance** | Pre-grid sizes inside an inclusive midpoint band. Both outer edges need independent coverage. Missing coverage or a zero denominator makes this unavailable. |
| **Common adaptive display OBI** | A symmetric band limited by the shortest covered side across all eligible, same-quote markets with verified base units. This band can change between observations. |

A same-side rebound within a price bin cannot prove replenishment.
Reservoir only compares matching prices across sparse minute samples. Native
**Book receipt age** and **Sample lag** distinguish receipt from sampling.
Two samples can bracket a print's admission even if both books arrived earlier.
Reservoir supplies the sample time alone. Missing depth stays unknown.
For an exact native print, check the requested side’s enclosing bin at each
sample. An explicit zero is a bin total; an absent bin is unavailable. Neither
supplies an exact resting size. A book and print sharing a clock reading have
no known order. **Snapshot sweep** uses a fixed, strictly earlier Reservoir
book; **Compare synthetic paths** illustrates why matching endpoints cannot
identify what happened between samples. Neither reconstructs actual fills.

Tapephase preserves source prices, sizes and exact totals. VWAP is approximate.
Responses display four decimal places in bp and a signed `<0.0001` for smaller
nonzero values. Multiples display two decimals. Classification uses unrounded
values. A stalled response or fading flow alone cannot prove absorption.

[Exact rules and limits](docs/live-display/reservoir.md#flow-lab-definitions).

</details>

Ordinary recording is explicit and scoped. Switching the displayed market
leaves capture scope unchanged. Verified recordings support **deterministic
causal replay** with original identity, metadata, clocks and gaps. Reconnecting
cannot restore missing history. Offline replay and local research catalogs work
without provider access. An absent catalog stays unavailable.

Charts use **TradingView Lightweight Charts 5.3.0** alongside native footprint
and liquidity rendering. Venue candles follow exchange time. Session candles
use admitted trades and projected receive time. The two histories stay separate.
A drop in displayed size alone cannot distinguish a fill from a cancellation.

[Charts](docs/VISUALIZATION.md) · [Recording](docs/RECORDING.md) ·
[Replay](docs/REPLAY.md) · [Market intelligence](docs/market-intelligence-pr8/README.md)

## Markets and live display

**[Personal live display](docs/live-display/README.md#human-public-use-only-with-independent-permission)**
is opt-in, local and read-only. Check the [current venue decisions](docs/live-display/venues.md)
and [provider terms and regional access](docs/live-display/admission.md)
for each venue before use. Public endpoints alone do not grant data-use
rights. Keep live data and derived charts private. This mode does not authorize recording, redistribution or research capture.
Sessions default to one hour and can run up to eight hours within rolling traffic limits.

**Open** selects a primary market. **Monitor** adds a quote watch. Analytical
books, individual trades and derivative context have separate subscriptions
and independent freshness checks. A current quote can coexist with a stale
book. Missing prices, sizes or trades stay unavailable.

<details>
<summary>Selections, saved lists, context pins and clock limits</summary>

**Perp lens pins need comparable clocks.** Compare observations within the
same scope and monitor clock, with increasing monotonic receipt times. Wall
time cannot fill missing clock evidence. Funding retains its supplied rate,
payment terms and interval. A missing interval stays unknown. In ordinary
replay, **Event Docket** flags a continuity warning for a native rejection on
both the selected event and its pin. Staging a seek still requires **Seek**.

[Context and pin limits](docs/live-display/reservoir.md#separate-native-context-and-replay-pins).

**Save list** stores only a version and exact favorite and monitored IDs in
the browser. Saved watches never reconnect automatically. **Restore list**
checks every saved monitored ID against current metadata before requesting
replacement quote watches. It never substitutes products or changes the primary market.
**Forget list** removes the saved IDs without stopping current watches.

**Refresh listings → Refresh and reconnect** refreshes one venue after the
other live owners close. Success retains the eligible primary and resets to
starter watches. Failure leaves the session disconnected. Neither Restore
nor Refresh extends the deadline or changes acquisition rights.

[Selection, saved lists and refresh](docs/live-display/README.md#select-monitor-and-inspect).

**Check the units before comparing prices.** Tapephase uses native decimal
strings, backend Decimal calculations and pinned contract specifications.
A shared ticker can hide differences in economic exposure. USD, USDT and
USDC, spot and perpetual products, and wrapped assets remain distinct.
Indicative comparisons supply no FX conversion, consolidated liquidity or
executable spread.

</details>

### Public crypto coverage

**Hyperliquid display depth.** Eligible live default-perpetual books use
compact `l2` reconstruction capped at 20 levels per side. This cannot establish
sequence continuity or exact event flow. Repeated qualifying protocol faults
can trigger a fresh slow20 WebSocket feed within the same limits. Recovery
uses no REST baseline. Inspect **System → Channels → Selected primary · book
→ Native book feed** to identify the source. This path applies only to live
display and leaves spot, authored feeds, recording and replay unchanged.

[Compact scope, recovery and evidence](docs/live-display/compact-l2.md).

**Synthetic coverage** includes Coinbase Advanced spot, Kraken spot-v2,
Binance.US spot-v3 and Hyperliquid native spot and default perpetuals.
The authored catalog contains 51 active instruments and 12 starter watches.
Check current listings and live access independently.

**Hyperliquid product identity.** Spot `@107` HYPE/USDC, HYPE perpetual and
wrapped assets retain their native identities. Ordinary default perpetuals
are USDT-denominated with independently resolved collateral. **HYPE and PURR
are USDC-denominated exceptions**. Tapephase assumes no stablecoin parity.

Where supplied, mark, oracle, open interest in base units, hourly funding and
24-hour quote notional (`dayNtlVlm`) each have distinct meanings. A missing
index or funding countdown stays unavailable. Context, best bid and offer,
depth and individual trades age independently.

[Native contracts and limits](docs/ADAPTER_HYPERLIQUID.md).

<details>
<summary>What the bounded display sessions actually observed</summary>

One private session showed **13 simultaneously current quotes over six
sockets**. It covered BTC, ETH and SOL USD spot on Coinbase Advanced, Kraken
and Gemini, plus BTC, ETH, SOL and HYPE default perpetuals on Hyperliquid.
All four perpetuals had derivative context. The selected HYPE market had
current trades and a stale book. No Coinbase US perpetual passed discovery
in that session. These counters confer no publication rights.

An earlier [three-venue session](docs/live-display/README.md#observed-scope-and-limits)
showed nine current quotes over five sockets and Hyperliquid BTC book and tape.
Book age sometimes exceeded five seconds before recovering on the same
connection. Neither session establishes uninterrupted depth, complete execution
history, analytical readiness on every venue, latency guarantees or legal clearance.

</details>

<details>
<summary>Optional Gemini, Coinbase CDE and PerpFinder coverage</summary>

- **Gemini US spot** (`ws-v1`) requires explicit authorization and bounded
  candidate checks. Broader candidates require one-symbol verification. Best
  quotes, selected one-second top-20 replacement depth and individual trades
  arrive separately. Coverage excludes derivatives and continuous full depth.
  [Personal-use conditions and launch](docs/live-display/README.md#gemini-us-spot-personal-display).
- **Coinbase CDE** (`--coinbase-us-perps` plus Coinbase authorization) supports
  price-only watches for verified **BIP / ETP / SLP / XPP** non-expiring roots.
  Exact IDs, bid, ask, mid, spread and supplied last are available. Unresolved
  quantity units exclude sizes and volume. The watch supplies no tape, analytical
  book, context, candles or primary selection. Match-triggered delivery can
  miss quote changes.
- **PerpFinder** (`--perpfinder`) supplies an aggregated funding reference on
  manual request for a verified Hyperliquid default perpetual. Its 30-second
  cooldown says nothing about freshness. Rate, interval, source age, update
  time and quality stay separate from native context. The reference cannot
  qualify a book, tape or funding payment.

[Conditional CDE and PerpFinder launch, rights and limits](docs/live-display/README.md#integrated-opt-in-launch-hype-primary-cde-prices-and-funding-reference).
Enabling an option does not establish feed availability, trading eligibility or publication rights.

</details>

<details>
<summary>Ten core adapters and their native product limits (display-only opt-ins above)</summary>

| Adapter | Implemented native families and important limits |
| --- | --- |
| Binance global | Spot `spot-v3` and USDT USDⓈ-M perpetuals `usdm-v1`. Perpetuals use aggregate trades and bounded books. Only spot uses spot diff reconstruction. |
| Binance.US | Spot `spot-v3` with bounded partial books. Separate venue identity. |
| Bybit | `v5-spot` and USDT linear crypto perpetuals `v5-linear`. Excludes inverse, dated and TradFi perpetual products. |
| OKX | `v5-spot` and supported linear crypto perpetual swaps `v5-swap` with five-level replacement books. |
| Bitget | `v2-spot` and USDT crypto perpetuals `v2-usdt-futures` with five-level replacement books. |
| Coinbase | Advanced Trade spot `advanced-trade`. The separate `advanced-cde` watches above support quotes only. |
| Kraken | Spot WebSocket v2 `spot-v2` with subscribed-depth books. |
| KuCoin | Classic spot `classic-spot` with bounded REST books and trades. No WebSocket or continuous tape. |
| Hyperliquid | `info` native spot and default perpetuals. Ordinary books use slow20 replacements. Compact `l2` is restricted to eligible live display books. Builder perpetuals with unresolved denomination are unsupported. |
| Deribit | `jsonrpc-v2` BTC/ETH inverse perpetuals only. USD quote and native BTC/ETH settlement. |

[Asian adapters](docs/ADAPTERS_ASIAN.md) · [USD adapters](docs/ADAPTERS_USD.md) · [Hyperliquid](docs/ADAPTER_HYPERLIQUID.md)

</details>

## Exact local workflows and limits

Spot immediate-or-cancel orders and isolated perpetual paper accounting require
verified instrument metadata and explicit assumptions about inventory, collateral,
fees, latency and risk. Gaps freeze the affected accounting. Passive queue fills
and market impact are outside the simulation.

Offline research uses chronological splits, purging and embargoes to separate
observations. The research runner evaluates independent scenarios. It has no
shared portfolio inventory or autonomous order routing. Tapephase provides no
private exchange execution, signing or withdrawals.

[Costs](docs/COSTS.md) · [Paper controls](docs/TERMINAL.md#paper-workflow-spot-and-isolated-perpetuals) ·
[Research boundaries](docs/STRATEGY_RESEARCH.md). Tapephase is research software and provides no trading advice.

## Repository and evidence

| Area | Implementation | Where to start |
| --- | --- | --- |
| Terminal | [React and TypeScript](frontend/) | [Display guide](docs/live-display/README.md) · [Terminal controls](docs/TERMINAL.md) · [Auction desk](docs/trader-first-terminal/README.md) · [Chart desk](docs/analytical-workstation-pr91/README.md) |
| Market data and replay | [Python workstation](src/workstation/) | [System contracts](docs/CONTRACTS.md) · [API](docs/API.md) · [Analytics](docs/ANALYTICS.md) · [Legacy client](docs/LEGACY.md) |
| Research | [F10 engine](src/workstation/f10/) · [CLI](tools/qualify_flow.py) · [Local catalogs](src/market_intelligence/) | [Offline flow qualification](docs/FLOW_QUALIFICATION.md) · [Timing tests](tests/test_workstation_f10_oracle.py) · [Journal tests](tests/test_workstation_f10_ledger.py) |
| Verification | [Offline checks](tools/check.sh) · [CI workflow](.github/workflows/offline.yml) | [Development setup](docs/DEVELOPMENT.md) · [Stability review](docs/STABILITY_REVIEW.md) · [Readiness and limits](docs/READINESS.md) |

Each browser document owns its session and replay cursor. Feeds may be shared
while selections remain independent. Local catalogs use no default acquisition.

### Engineering benchmarks

| Question | Measurement |
| --- | --- |
| What affects local startup and search? | [Catalog and retained-tick work](docs/CORE_PERFORMANCE.md#local-startup-and-exact-frontend-work) |
| What does the built frontend do on authored inputs? | [Offline display check](docs/CORE_PERFORMANCE.md#authored-quote-context) |
| How much work does a book update require? | [Fixed increments and one-price updates](docs/CORE_PERFORMANCE.md#fixed-tick-and-lot-validation) |
| How does history size affect the tape? | [Append, retire and rebuild trade studies](docs/CORE_PERFORMANCE.md#retained-trade-processing) |

Each benchmark describes a bounded workload. A synthetic producer can wait for
the consumer to catch up. A live feed can keep sending data.
[Host workload limits](docs/FLOW_QUALIFICATION.md#host-workload-pressure-is-not-pull)
explain why offline throughput cannot establish live capacity.

### Credits and licenses

The order-flow frontend adapts **zadescoxp and contributors' [order-flow-screener](https://github.com/zadescoxp/order-flow-screener)**
[v2.1.0](https://github.com/zadescoxp/order-flow-screener/tree/2b451b5e3d9c3220b06fa6497b13996b3841b583)
under [Apache-2.0](frontend/public/licenses/order-flow-screener-Apache-2.0.txt).
[TradingView](https://www.tradingview.com/) supplies [Lightweight Charts](https://github.com/tradingview/lightweight-charts/tree/v5.3.0).
Market data comes from separate sources. Retain the chart library’s [license](frontend/public/licenses/lightweight-charts-Apache-2.0.txt),
[NOTICE](frontend/public/licenses/lightweight-charts-NOTICE.txt) and visible attribution.
[Design references](docs/live-display/research.md) distinguish reviewed Depth v0.5.1,
order-flow-screener v2.8.0, Flowsurface and NautilusTrader from adapted code, with source
licenses and conceptual boundaries. No external screenshots or recordings are reused.
[Notices](frontend/public/THIRD_PARTY_NOTICES.txt) and [licenses](frontend/public/licenses/) cover individual components. Tapephase is independent and has no upstream endorsement.
