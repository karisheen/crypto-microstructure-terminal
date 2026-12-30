# <img src="frontend/public/assets/tapephase.svg" width="30" height="30" alt=""> Tapephase Terminal

**Market Microstructure & Quantitative Research**

*Read the flow. Replay the market. Test the hypothesis.*

Tapephase is a self-hosted, multi-exchange crypto research terminal. Compare
native spot and perpetual markets, inspect liquidity and order flow, or work
offline with historical studies and deterministic recording replay.

<a href="docs/media/tapephase-midnight.png"><img src="docs/media/tapephase-midnight.png" width="1920" alt="Tapephase Terminal in Midnight showing the HYPE perpetual historical study from Hydromancer Reservoir, 17 November 2026 UTC: candles, sampled L2 and crossed fills"></a>

*HYPE perpetual · actual Midnight UI · Hydromancer Reservoir, 2026-11-17 UTC.
Historical 1m candles, once-per-minute top-20-per-side L2 and `crossed=true` fills;
not live delivery, full depth or a complete tape.*

Data: [Hydromancer Reservoir](https://reservoir.hydromancer.xyz), published by
[Hydromancer B.V.](https://hydromancer.xyz), under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Changes: filtered markets/time intervals, omitted account/order/trade identifiers,
projected an offline subset, and rendered charts and derived summaries in this UI.
[Source revision, exact scope and attribution](docs/live-display/reservoir.md).
Independent presentation; no Hydromancer or Hyperliquid endorsement.

[Start locally](#run-the-terminal) · [Operator manual](docs/QUICKSTART.md) · [Display guide](docs/live-display/README.md) · [System contracts](docs/CONTRACTS.md)

## Terminal features

- **Browse native markets.** Press `/` outside text entry for **Discover all**:
  search the admitted local catalog by exact identity, symbol, venue or product,
  with quote/settlement/availability filters. This broad market modal is separate
  from the compact **Monitored** quote list; browsing does not acquire data.
- **Compare venues.** Monitor exact spot/perpetual listings, including Coinbase
  Advanced and Kraken USD spots and Hyperliquid native products where permitted.
  **Open** selects a primary; **Monitor**, analytical comparisons and context are
  separate actions. Quote watches do not acquire every market's book or tape.
- **Read order flow.** Follow price and volume alongside the ladder and tape.
  Inspect footprint, volume profile, VWAP, cumulative delta and book imbalance.
- **Study history.** Open the bundled Reservoir study without a provider connection,
  or replay a separately authorized recording with its original delivery evidence.
  The sampled historical study does not invent a delivery sequence.
- **Investigate in Flow Lab.** From native **Resting**, open **Flow Lab** on the
  last painted chart snapshot; or run `tapephase replay` and use **Flow Lab** beside
  the historical transport. Switch the linked main plot between **Footprint**,
  **Tape** and **Depth map** alongside delta/CVD and candidate intervals. Inspect
  exact timestamp groups, individual prints and exact-price splits without
  moving the playhead. Pin an exact price or depth row, then use **Trace level**
  (or **L** with lab focus) to inspect the same level in the investigation rail.
  [Workflow and definitions](docs/live-display/reservoir.md#flow-lab).
- **Compare observations, not positions.** **Perp lens** at a qualified Hyperliquid
  default-perpetual primary compares supplied context with an explicit local pin.
  Ordinary offline replay **Event Docket** pins compare exact event envelopes and
  stage a delivery for an explicit seek. Neither feature records data or executes orders.
- **Test a hypothesis.** Did the spread widen before a burst of buying, or after?
  Develop a discretionary view, then use separately authorized data to test it
  systematically under explicit cost and latency assumptions.

<details>
<summary>Historical workflow: switch BTC → HYPE and play at 4×</summary>

![Tapephase in Midnight switching from BTC to HYPE perpetual and playing through the 04:10 UTC sampled book, using Hydromancer Reservoir data from 17 November 2026](docs/media/tapephase-market-switch.gif)

*Actual UI · BTC → HYPE · 4× historical playback across the 04:10 UTC book sample,
2026-11-17 · [Hydromancer Reservoir](https://reservoir.hydromancer.xyz).
Once-per-minute top-20-per-side L2 and crossed fills, not continuous depth or live
delivery; the source, CC BY 4.0 attribution and changes above apply to both assets.*

</details>

The offline study offers exactly **BTC, ETH, SOL, HYPE, AAVE and PENDLE**
Hyperliquid default perpetuals (`hyperliquid:info:perpetual:<symbol>`).
All are USDC-settled; HYPE is USDC-quoted, the other five USDT-quoted.
The playhead covers **2026-11-17 04:06:00–04:10:30 UTC**, initially paused at
04:09:31. Books retain their source sample time between replacements; fills retain
source timestamps, including ties. **Latest timestamp group** summarizes tied
fills by count, side volumes and VWAP without inventing an internal execution
order; stepping admits the group together. **Next execution** stays enabled until
the fixed extract endpoint, without revealing whether future prints exist.
Activating it pauses at the next group, or at the known extract end if none remains.
No intervening L2, receipt clock, complete order history, account data, mark or
funding series is fabricated.
[Open it locally](#run-the-terminal); it is neither a live feed nor native exchange
recording replay.

**Try BTC → HYPE in Flow Lab.** Run `tapephase replay`, keep BTC selected and open
**Flow Lab**. At the default 10-second interval, select a closed bucket and open
**Tape** (or press **T** with lab focus outside text entry). Inspect timestamp
groups and use **Bookmark interval** before selecting another bucket to compare.
Switch to **Depth map** to check which minute-stamped book samples actually exist.
**Jump to interval** pauses at a closed bucket's last included instant;
**Jump to group** pins and pauses at the active timestamp group. Merely selecting
a row or exact price does not seek, and neither jump reveals future evidence.
Return with **Market overview**, choose HYPE and repeat
within its own scope:
BTC's USDT prices and HYPE's USDC prices are not interchangeable.
For a benchmark comparison, select BTC **04:08:10** and **04:08:40 UTC** at
10 seconds. The latter's **Event VWAP → next VWAP** is **+0.4646 bp**, but
**Final group → next VWAP** is **+0.0203 bp**: most of the difference precedes
classification and reflects the reference price, not an executable markout.
Read **In-bin response** and **Final group age** alongside both.
[BTC A/B and ETH reset examples](docs/live-display/reservoir.md#btc-benchmarks-and-an-eth-reset).

**One price or six?** BTC's A interval contains **32 prints**; its
**04:08:13.457** group has **17 sells / 5.87318 BTC at one price**. B contains
**29 prints**; its **04:08:40.612** group has **21 sells / 6.16114 BTC across six
prices**. Set **Minimum tape size** to **6 BTC**: neither group's constituents
passes in **Individual prints**, but B passes in **Timestamp groups**. Expand
**All group prints** to retain all 21 records. In **Exact prices**, 64,923 USDT
has **12 prints / 0.87866 BTC**, while 64,919 has **2 / 2.15750 BTC**: the largest
count and largest volume are different. Pinning 64,922 narrows to **3 / 1.23817
BTC**, not the whole group or interval. Open **Trace level** to keep that exact
price and time while comparing the bid's dated samples: **2.00260 BTC** at
04:08:00.021 (away from best) and **1.10480 BTC** at 04:09:00.005 (best).
**Between samples** counts **five observed sells / 1.24736 BTC** at this price;
the displayed change is **−0.89780 BTC**, and change plus observed sells is
**+0.34956 BTC**, an arithmetic residual, **not measured replenishment**.
At playhead **04:09:00.004**, the exclusive arithmetic boundary is
**04:09:00.005**, not an admitted book: the later sample and both derived
quantities remain unavailable. The compact ledger keeps pinned-price and
wider observed same-price subtotals separate (not additive), with dated book
states, ages and conditional arithmetic; missing endpoints leave open windows.
Mixed/unknown sides require an explicit resting-side choice; a print/book tie
has no causal ordering. Native book receipt and sampling clocks are separate.
Optional **Snapshot sweep** uses only a fixed, strictly prior eligible book and
the whole one-sided timestamp group: a full single-level hypothetical VWAP is
that exact level price, a multi-level one is approximate, and insufficient
displayed depth yields no full-walk VWAP. Neither it nor **Compare synthetic
paths** reconstructs actual fills or unseen order changes.
[Trace walkthrough and limits](docs/live-display/reservoir.md#trace-a-price-level).
Group totals are not parent orders, ordered sweeps or inferred participant actions.
[Step-by-step counts, six-price split and filter exercise](docs/live-display/reservoir.md#tape-exercise-one-price-or-six).

Tape filters leave all-interval totals, nearest-rank p50/p90, maximum and response
unchanged. Group-mode side/price filters require a matching constituent but retain
the full group; print mode keeps matching records only. Represented count and size
cover every result page. Invalid decimal minimums and no matches are distinct
from no executions; a filtered-out pin is labeled, not silently removed.
**Open cell tape** applies the footprint cell's **[low, high)** band, not an
exact-price assumption. **Clear tape filters** removes that band without clearing
a valid pin. Return to Footprint to locate its containing cell; hover is not a pin.

Historical **Follow tape** follows the newest admitted populated interval/group
without seeking. Manual selection, switching views or **Freeze replay** stops it;
Freeze pauses at the displayed analytical prefix, and ordinary transport resumes
playback. Historical analytical updates remain capped at 10 Hz. View switches
retain filters/page, not permission to retain future evidence: rewind, retention
or incompatible source/clock scope invalidates affected pins and bands.

Native **Resting → Flow Lab** instead freezes the last painted chart at open;
the underlying source continues. Close and reopen for a new snapshot. Native
Flow Lab has neither Follow nor clock seek. Level tracing there respects the
original receipt and admission clocks and native **[low, high)** display bins:
an exact print price is not an exact resting bin price. Neither native bins nor
the sparse historical book reconstruct an ordered event path. Both paths label
their source, clock and partial intervals; local bookmarks and pins are not saved.
Initial selection prefers the highest-volume qualifying burst, with
closed/populated fallbacks; selection and ranking are retrospective, not advance
alerts. Changing interval width preserves a manual interval selection's latest
included instant; a Tape pin instead keeps its exact group timestamp. Neither
preserves the CVD run or classification.
Tape's prints/s uses fixed interval duration and requires a populated, closed,
eligible interval; any unknown-side print withholds buy/s and sell/s, even at
zero size. Exact prints may remain available when rates or classification fail.
Multiples require a closed, positive-volume, fully known-side current interval
and four adjacent qualifying closed intervals in the same segment. Both
next-VWAP comparisons require the selected and immediately next intervals to
qualify and close; neither enters candidate selection. Reservoir's exclusive
cutoff is playhead + 1 ms; native uses the earlier of current time and requested
end without that addition. Original native receipt evidence remains separate
from the admission/replay frontier used for grouping; neither establishes
publication or screen availability at a decision cutoff.

Advancing playback does not repair unknown sides or gaps. Empty flow is
unavailable, not zero; unknown-side-only flow has volume but no signed delta.
Balanced known buys and sells can have genuine zero delta. Historical overview
**observed signed total** starts at the extract start; Flow Lab's **CVD since**
names the eligible run's start and reset cause. At ETH **04:09:49.999 UTC**,
5-second CVD is **+0.7276 ETH** since 04:09:40 (**prior bin empty**), while
10-second CVD and the observed signed total are **-286.6875 ETH**. The same
fills can have different accumulation anchors after rebucketing; gaps stay gaps.

Native depth cells represent **`[low, high)` display bins**, not individual prices
or necessarily exchange ticks. **Grid imbalance** describes those bounded cells;
**Top-20 imbalance** describes Reservoir's sample. **±1 bp imbalance** instead
requires independent coverage of both exact midpoint-band outer edges, includes
both endpoints and uses pre-grid sizes. Missing coverage or a zero denominator
is unavailable. The separate **common adaptive display OBI** uses a symmetric
band limited by the shortest covered side across every eligible same-quote,
verified-base member, not a fixed band, OFI or the merged ladder cap.

Eligible same-bin, same-side displayed rebounds do not establish actual refill;
Reservoir's same-price comparisons are limited to sparse minute samples.
**Book receipt age** and **Sample lag** separate underlying native book receipt
from sampling; Reservoir has source-sample UTC only, not delivery latency.
Missing depth is unknown, not zero. Source prices, sizes and exact totals remain
exact; Tape thresholds, ranking and price membership use unrounded decimals in
source base units, not quote notional. Compact labels, shares and relative bars
are presentation, not authoritative totals; derived VWAP is approximate.
Signed trade volume is not book imbalance or book-change OFI.
Responses show four decimal bp with signed
`<0.0001` for smaller nonzero values; multiples use two decimals. Thresholds use
unrounded values. Candidate bursts, stalled response and fading flow describe
observations, not trader identity, absorption proof or a price forecast.
[Exact rules and limits](docs/live-display/reservoir.md#flow-lab-definitions).

**Perp lens pins need comparable clocks.** Same-scope observations must carry
the same monitor-lifetime clock ID and increasing monotonic receipts; missing
clock evidence never falls back to wall time. Funding retains its supplied rate,
interval and payment semantics; an absent interval stays unknown. In ordinary
replay **Event Docket**, a native rejection carries a continuity warning on both
the selected event and its pin. Staging remains separate from pressing **Seek**.
[Context and pin limits](docs/live-display/reservoir.md#separate-native-context-and-replay-pins).

**Lists and refresh are explicit.** Favorites are passive exact IDs. Optional
**Save list / Restore list / Forget list** store only a version and favorite/monitor
IDs in browser-local storage, not observations; saved watches never auto-subscribe.
Restore validates the whole list against current eligible metadata without
substituting missing products. **Refresh listings → Refresh and reconnect** refreshes
one selected venue only, after releasing this document's live owner and requiring
other live owners to close. Success retains the exact eligible primary but resets
to starter watches, not old comparisons/context; failure does not auto-reconnect.
Neither action renews acquisition rights or the deadline.
[Selection, saved lists and refresh](docs/live-display/README.md#select-monitor-and-inspect).

**Precision is part of the evidence.** Native decimal strings and backend Decimal
calculations are authoritative, not shortened labels or chart pixels. Quantities retain
native base/contract units and pinned contract specifications; sorting/comparison
requires matching economic legs, not just a shared ticker. USD, USDT and USDC,
spot/perpetual products and wrapped assets remain distinct. Indicative comparisons
supply neither FX conversion, consolidated liquidity nor executable spreads.

**Fresh quotes are not fresh depth.** Bid/ask and ticker last have their own
freshness and provenance. Ticker last is not an individually inspected execution.
Native depth and individual trades, where supplied, belong to explicitly selected
analytical subscriptions; their readiness is independent of quotes and candles.
Missing, stale or unknown evidence stays unavailable—not zero or a silent substitute.

**Hyperliquid display depth.** Eligible live default-perpetual analytical books use
compact `l2` reconstruction, bounded to 20 levels per side—not full depth,
sequence-verified continuity or exact event flow. Repeated qualifying protocol
faults can select a fresh slow20 WebSocket replacement source within the same
authority and limits; no REST baseline is used. Inspect **System → Channels →
Selected primary · book → Native book feed** for the actual source and its limits.
Spot, authored feeds and ordinary adapter/capture/replay contracts are unchanged.
[Compact scope, recovery and evidence](docs/live-display/compact-l2.md).

### Public crypto coverage

**Observed in private display, not a live availability guarantee.** One bounded
session showed **13 simultaneously current quotes over six sockets**: BTC, ETH
and SOL USD spot on Coinbase Advanced, Kraken and Gemini, plus BTC, ETH, SOL and
HYPE default perpetuals on Hyperliquid. All four perpetuals had derivative
context. HYPE was the selected market; individual trades were current while
its native book was stale. No Coinbase US perpetual passed discovery in that
session. These are operational counters, not permission to publish the feeds.

An earlier [three-venue session](docs/live-display/README.md#observed-scope-and-limits)
showed nine current quotes over five sockets and Hyperliquid BTC book and tape.
Book age sometimes exceeded five seconds before recovering on the same
connection. Neither session establishes uninterrupted depth, complete execution
history, analytical readiness on every venue, latency guarantees or legal clearance.

**Qualified on synthetic feeds:** four display families—Coinbase Advanced spot,
Kraken spot-v2, Binance.US spot-v3 and Hyperliquid native spot/default perpetuals.
The authored catalog has 51 active instruments and 12 starter watches, not the
entire native universe. Synthetic listings do not establish current listings or
live access.

**Hyperliquid native products and context.** Spot symbols such as `@107` HYPE/USDC
remain distinct from HYPE perpetual; wrapped spot assets do not become their
underlyings. Ordinary default perpetuals are USDT-denominated with independently
resolved settlement collateral; **HYPE/PURR are USDC-denominated exceptions**.
No stablecoin FX equivalence follows. Where supplied, **mark**, **oracle**, **OI in
base units**, **funding with a one-hour payment interval**, and **24h native
quote-denominated notional** (`dayNtlVlm`) are separate context, not ticker last,
executable prices or base volume. An absent index is not replaced by oracle;
no funding countdown is invented. Context, BBO, book and individual prints age
independently. [Native contracts and limits](docs/ADAPTER_HYPERLIQUID.md).

**Additional opt-ins and limits:**

- **Gemini US spot** (`ws-v1`): explicit venue authorization and bounded candidate
  verification; broader candidates require one-symbol verification. Quote BBO,
  selected one-second top-20 replacement depth and individual trades are separate
  lanes—not full depth, event-complete flow or derivatives. No invented ticker
  last or funding/OI context. Ordinary discovery and authored defaults are unchanged.
  [Personal-use conditions and launch](docs/live-display/README.md#gemini-us-spot-personal-display).
- **Coinbase CDE price-only watches** (`--coinbase-us-perps` plus Coinbase
  authorization): only verified **BIP / ETP / SLP / XPP** non-expiring roots, not
  every CDE future or INTX. Exact native IDs are retained. Genuine ticker bid/ask,
  mid/spread and supplied last only: unresolved wire quantity units mean no sizes,
  volume, tape, analytical book, context, candles or primary selection. Match-triggered
  ticker delivery does not establish continuously complete BBO.
- **PerpFinder** (`--perpfinder`) is a separate manual aggregated funding-reference
  supplier for a selected verified Hyperliquid default perpetual, not another native
  venue or automatic refresh. Its 30-second request cooldown is not freshness.
  Supplied rate/interval, source age, update time and quality remain separate from
  native context; it cannot qualify a book, tape or funding payment.

[Conditional CDE and PerpFinder launch, rights and limits](docs/live-display/README.md#integrated-opt-in-launch-hype-primary-cde-prices-and-funding-reference).
Enabling an option does not establish feed availability, trading eligibility or publication rights.

<details>
<summary>Ten core adapters and their native product limits (display-only opt-ins above)</summary>

| Adapter | Implemented native families and important limits |
| --- | --- |
| Binance global | Spot `spot-v3`; USDT USDⓈ-M perpetuals `usdm-v1`. Perpetual tape uses aggregate trades; bounded perpetual books are not spot diff reconstruction. |
| Binance.US | Spot `spot-v3`; bounded partial books. Separate venue, not a fallback identity for Binance global. |
| Bybit | `v5-spot` and USDT linear crypto perpetuals `v5-linear`; not inverse, dated or TradFi perpetual products. |
| OKX | `v5-spot` and supported linear crypto perpetual swaps `v5-swap`; five-level replacement books. |
| Bitget | `v2-spot` and USDT crypto perpetuals `v2-usdt-futures`; five-level replacement books. |
| Coinbase | Core Advanced Trade spot `advanced-trade`; not the Coinbase Exchange API or analytical derivatives. Separate conditional `advanced-cde` quote-only watches are described above. |
| Kraken | Spot WebSocket v2 `spot-v2`; subscribed-depth books, not futures. |
| KuCoin | Classic spot `classic-spot`; bounded REST books/trades, no implemented WebSocket or continuous tape. |
| Hyperliquid | `info` native spot and default perpetuals; ordinary books use slow20 replacements. Eligible live display default-perpetual books use bounded compact `l2`, with guarded slow20 WebSocket fallback; neither proves full continuity or exact event flow. Builder-perpetual channels unsupported where denomination is unresolved. Wrapped spot assets retain native identity. |
| Deribit | `jsonrpc-v2` BTC/ETH inverse perpetuals only; USD quote, native BTC/ETH settlement. No options or dated futures. |

[Asian adapters](docs/ADAPTERS_ASIAN.md) · [USD adapters](docs/ADAPTERS_USD.md) · [Hyperliquid](docs/ADAPTER_HYPERLIQUID.md)

</details>

**[Personal live display](docs/live-display/README.md#human-public-use-only-with-independent-permission)**
is opt-in, local and read-only. Check the [current venue decisions](docs/live-display/venues.md)
and [provider terms and regional access](docs/live-display/admission.md)
for each venue; historical findings are not permanent approval. Public endpoints do
not grant data-use rights. Keep live data and derived
charts private. This mode does not authorize recording, redistribution or research capture.
Sessions default to one hour and can run up to eight hours within rolling traffic limits.

## Run the terminal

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
| `tapephase restart` | Gracefully restart a running display, not its acquisition allowance. |
| `tapephase stop` | Close the managed displays and release subscriptions. |
| `tapephase --help` | Commands, browser options and configuration path. |

No live authority ships with the repository. Configure only venues you are
permitted to view privately. Tapephase reuses a running service; it never renews an
expired session. After expiry, review access before explicitly using `tapephase new`.
Provider refusals and rolling limits remain in force.

### Fresh checkout

From a fresh checkout's root, with **uv 0.8.4** and **Node 22.22.0 / npm 10.9.4**
installed, run this POSIX shell block on macOS, Linux or WSL. It installs locked
dependencies and builds the frontend. Installation needs network access; the authored
terminal does not connect to providers. No exchange account, keys, wallet or database is needed.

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
Python serves the frontend; Ctrl-C stops it.
See [historical source and method](docs/live-display/reservoir.md),
[development setup](docs/DEVELOPMENT.md) and [display controls](docs/live-display/README.md).

**Optional macOS startup preparation.** After the locked Python 3.13 sync above,
run once from the checkout root, before a later launch:

```sh
(
  unset PYTHONPYCACHEPREFIX
  .venv/bin/python -m compileall -j 1 -q --invalidation-mode checked-hash \
    .venv/lib/python3.13/site-packages src tools
)
```

Use only trusted source and dependencies. This prepares bytecode; it does not
start services, configure autostart or become a launch/CI gate. Checked hashes
detect source changes, not whether code is trustworthy. See the
[measured startup scope](docs/CORE_PERFORMANCE.md#optional-checked-hash-startup-preparation).

**Display-only** is volatile and read-only: quotes, book/tape, studies, registered replay
and stateless hypothetical costs/proposal-risk calculations via API. Recording, raw export,
Paper, journal and research execution stay unavailable, including in demo/replay.

**Ordinary operator** mode adds managed recording/replay, paper accounting, journal
and offline research. After the same installation/build, launch its synthetic demo:

```sh
umask 077
STATE="$(mktemp -d "${TMPDIR:-/tmp}/lob-demo.XXXXXX")" &&
env -i PATH="/usr/bin:/bin" HOME="$HOME" UV_PROJECT_ENVIRONMENT="$PWD/.venv" \
  "$PWD/.venv/bin/python" -B -m src.workstation.cli serve \
  --host 127.0.0.1 --port 8000 --state-dir "$STATE"
```

Open **http://127.0.0.1:8000/** and press **Play**; the synthetic demo starts paused.
Use a durable private state directory instead of temporary storage for work you want to keep.
Neither command authorizes public
acquisition: use the linked personal-display procedure only if independently permitted,
not ordinary `serve --network` or a probe.

## Charts, recording and replay

Price/volume uses **TradingView Lightweight Charts 5.3.0** alongside native footprint/liquidity
rendering. Venue OHLCV uses exchange time; session candles use admitted trades and projected
receive time. Histories are not stitched together; demo/replay cannot fetch today's candles
to repair gaps. Sampled resting liquidity is not continuous depth; disappearing size does
not identify fills, cancellations or intent. Unknown trade attribution stays unknown.

Ordinary recording is explicit and scoped; switching the displayed market does not
change capture scope. Verified recordings support **deterministic causal replay** with
original identity, metadata, clocks and gaps. Reconnect cannot restore missing history.
Offline replay and local research catalogs need no provider acquisition; an absent
catalog is unavailable, never sample market evidence.
See [charts](docs/VISUALIZATION.md), [recording](docs/RECORDING.md),
[replay](docs/REPLAY.md) and [market intelligence](docs/market-intelligence-pr8/README.md).

## Exact local workflows and limits

Ordinary spot IOC and isolated perpetual paper accounting require verified pinned metadata
and explicit inventory/collateral, fee, latency and risk assumptions. Passive queue fills
and market impact are not modeled; gaps freeze affected accounting. Offline chronological,
purged/embargoed research retains outcomes and stress assumptions—not a portfolio backtest
or autonomous strategy runner. No private exchange execution, signing or withdrawals.
See [costs](docs/COSTS.md), [paper controls](docs/TERMINAL.md#paper-workflow-spot-and-isolated-perpetuals)
and [research boundaries](docs/STRATEGY_RESEARCH.md). Research software, not trading advice.

## Repository and evidence

React/TypeScript in `frontend/` presents the desk; Python in `src/workstation/` owns exact
analytics, adapters, recording/replay and simulations. Each browser document owns its
session and replay cursor; feeds may be shared, selections are not. `src/market_intelligence/`
reads local catalogs with no default acquisition. The [legacy Streamlit client](docs/LEGACY.md)
uses the same native API.

The [offline flow qualification guide](docs/FLOW_QUALIFICATION.md) covers synthetic
F10 support, persisted replay and host-workload limits. The
[offline display check](docs/CORE_PERFORMANCE.md#authored-quote-context)
measures the built terminal against authored inputs. It does not need a live
feed or a local recording. The separate
[core reducer comparison](docs/CORE_PERFORMANCE.md#fixed-tick-and-lot-validation)
measures fixed-increment reuse and one-distinct-price tuple updates on synthetic
books, not UI performance.

[API](docs/API.md) · [Analytics](docs/ANALYTICS.md) · [Terminal controls](docs/TERMINAL.md) · [Auction desk guide](docs/trader-first-terminal/README.md) · [Chart desk guide](docs/analytical-workstation-pr91/README.md) ·
[Stability review](docs/STABILITY_REVIEW.md) · [Readiness and limits](docs/READINESS.md)

The [retained trade benchmark](docs/CORE_PERFORMANCE.md#retained-trade-processing)
separates appending prints from retiring history and rebuilding studies.
Newer [catalog and exact retained-tick measurements](docs/CORE_PERFORMANCE.md#local-startup-and-exact-frontend-work)
separate local search work, study reconstruction and optional startup preparation.
They are bounded offline comparisons, not per-key screen, production-capacity or
live-delivery guarantees.

### Credits and licenses

The order-flow frontend adapts **zadescoxp and contributors' [order-flow-screener](https://github.com/zadescoxp/order-flow-screener)**
[v2.1.0](https://github.com/zadescoxp/order-flow-screener/tree/2b451b5e3d9c3220b06fa6497b13996b3841b583)
under [Apache-2.0](frontend/public/licenses/order-flow-screener-Apache-2.0.txt).
[TradingView](https://www.tradingview.com/) supplies [Lightweight Charts](https://github.com/tradingview/lightweight-charts/tree/v5.3.0),
not market data: retain its [license](frontend/public/licenses/lightweight-charts-Apache-2.0.txt),
[NOTICE](frontend/public/licenses/lightweight-charts-NOTICE.txt) and visible attribution.
[Design references](docs/live-display/research.md) distinguish reviewed Depth v0.5.1,
order-flow-screener v2.8.0, Flowsurface and NautilusTrader from adapted code, with source
licenses and conceptual boundaries. No external screenshots or recordings are reused.
[Notices](frontend/public/THIRD_PARTY_NOTICES.txt) and [licenses](frontend/public/licenses/) cover components, not the whole repository. Independent project; no upstream endorsement.
