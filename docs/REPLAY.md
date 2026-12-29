# Headless replay and recorder ownership

## Public interfaces

`RecordingReader(path)` verifies a completed capture before replay. Use
`ReplaySession(reader, mode="raw" | "normalized", observers=(),
checkpoint_policy="fallback" | "reject")` from `src.workstation.replay`.
[RECORDING.md](RECORDING.md) is the storage-format authority: new writes use
storage version 3, intact version-2 captures remain readable, and wire version
remains 1. New captures retain a stable `.active-v3` marker: preallocated `P`
becomes shared-map `C` under publication/deadline arbitration after manifest and
catalog publication. Historical v2/v3 `.active` captures remain readable.
This protects intact fresh sessions only from normal traversal and retention by
the qualified v2 revision `c635e64ca0654d689b2f3e10947735610ed7121e`; it is not
downgrade support or general old-writer safety. Keep version-isolated managed
roots; see [RECORDING.md](RECORDING.md) for publication and protection limits.

- `step(count=1)` synchronously applies complete source-message transactions and
  returns delivered batches. It pauses paced playback first.
- `await play(speed=Decimal("1"))` runs until paused or finished. `pause()` wakes a
  pending pacing wait. `set_speed(Decimal(...))` changes pacing without changing
  reconstruction. Speeds must be positive finite Decimals.
- `await run_to_end()` runs unpaced, yielding to the event loop between batches;
  `await run_to_end(speed=Decimal("100"))` uses the actual paced path.
- `seek(ordinal, event_index=0)` pauses and resolves the event to the **end of its
  complete delivered transaction**, then clears future state and restores/recomputes
  up to that delivery. `seek(0)` returns to the empty initial projection. Receive
  ordinals can go backward between delivered batches from different streams;
  they are not replay order. Ordinal/event coordinates need not uniquely identify
  a delivery: the disk reader resolves the earliest matching delivery, never a
  nearest event or a partial transaction. An absent position raises.
  `cursor.delivery_index` is the authoritative cursor; its ordinal/event fields
  describe the last event of that delivered transaction.
- `seek_delivery(index)` selects an exact delivery transaction (zero clears the
  projection), without round-tripping through possibly nonunique ordinal/event
  coordinates. An absent delivery raises. The terminal uses this coordinate;
  CLI `seek`/`--seek` use the receive ordinal/event index above.
- `books()`, `book_hash`, `state_hash`, `cursor`, `status`, `checkpoint_status`, and
  `clock` expose the resulting state. `close()` releases the replay iterator;
  the caller owns the reader lifetime.

Only one task may own playback. Controls are single-event-loop operations, not
thread-safe mutation APIs. A paused presentation never pauses capture.

Failures while reading the next delivery, applying it, or rebuilding the projection
fence the session as `failed`; they do not roll back a partially applied projection
or observer group. An absent or invalid seek target rejected before rebuilding
does not fence a healthy session or clear an existing failure; it may still pause
playback. `step`, playback, `books()`, and hash publication reject continuation
through `require_healthy()`. Owners must also call it before publishing retained
observer state or diagnostic cursor/clock fields. A successful explicit seek
(including zero/reset) rebuilds the prefix and clears the fence; pause, speed
changes and a failed rebuild do not.

### Inspect admitted deliveries in the terminal

**Event docket → Read event window** explicitly reads a bounded admitted window
for the current primary; filtering, selecting and bookmarking returned rows do
not broaden that read. Bookmarks are bounded, in memory and scoped to admitted
owner/generation, clock and metadata evidence. Rewind or loss of admission can
invalidate them. Read continuity warnings on both the selected event and its
bookmark: a native rejection is a boundary, not an ordinary acknowledgement or
an HTTP generation conflict. Subsequent snapshots do not repair missing history.

**Stage delivery for seek**, including from a bookmark, only fills the existing
delivery target. Press **Seek** separately to reconstruct that exact complete
transaction. Selecting or pinning an event neither moves replay nor changes the
current book. See [terminal investigation](TERMINAL.md#investigate-admitted-events)
for the operator controls.

## Offline native-depth qualification

From the repository root with its Python 3.13 environment, run:

```sh
python -m tools.qualify_depth CAPTURE
```

Replace `CAPTURE` with the path to one completed local capture. This offline
command verifies the capture and audits normalized replay; JSON goes to stdout.
The implemented selection is one matching book/trades pair for the pinned
default-namespace Hyperliquid native BTC perpetual, with supported metadata,
WebSocket transport and `ws_snapshot` source mode; it is not a generic
cross-venue qualifier. The selected streams must have matching pinned
descriptors, including lexical Decimal precision; numerically equal lot sizes
with different stored scales can impose different native price rules.
Inspect the receipt identity, source/coverage evidence
and `study` together, including exclusions and missing support. Retain the actual
receipt and source revision for comparisons; do not infer identities from this
example. No real run or result is claimed here.

Interpret the result before attempting any research:
- `status="failed"` is a command/verification/audit failure, with nonzero exit
  status and no partial study. Resolve the capture or invocation failure first.
- `status="fenced"` also exits nonzero. The diagnostic study may be present, but
  loss, source or admission evidence prevents native eligibility. Inspect
  `counts` and `loss_boundaries`; do not promote apparently supported examples
  from a fenced receipt.
- `status="audited"` exits zero, not a passed support gate. Synthetic identities
  can be audited while `synthetic_machinery_only=true` and
  `native_capture_eligible=false`. Synthetic detection uses recorded identity
  markers and demo/synthetic source declarations across all clock-contributing
  deliveries, including unrelated streams that can close a study label. Native
  BTC declarations alone cannot override that evidence. This is not independent
  source authentication.
- `native_capture_eligible` requires no synthetic marker or audit fence and at
  least one admitted book and nonhistory trade. `study_eligible` additionally
  requires at least one fully supported paired origin; neither flag enforces
  the proposed 90%/30-origin support gate. Inspect admission counts when native
  eligibility is false, and candidate/exclusion accounting when study
  eligibility is false. More elapsed capture time alone cannot repair invalid
  provenance, missing channels or insufficient band reach.
- `research_qualified` is always false. There is no model fit or held-out result.

The receipt hashes identify manifest bytes and recorded revision/provenance
declarations; verification checks stored integrity and consistency, not who
produced the capture or whether its declared source is genuine. Pinned metadata
and a lack of synthetic markers do not authenticate a native feed.

**Verified normalized replay is not raw replay.** Capture verification checks
stored evidence and normalized reconstruction still validates reducers.
Qualification does not re-decode every raw frame and compare its exact normalized
batch: that is the separate raw replay path described below. Neither path
upgrades recorded source quality, fills missing history or proves authenticity.
Instrument metadata identifies native units/economics; it is not feed access,
trading permission, credentials or authorization to start a recorder.

The `native-depth-v1` study reports bounded coverage/eligibility diagnostics,
including observed versus changed books, two-sided band reach, residual-depth
support and at most one supported baseline/realized-label example. It is not a
complete training dataset. It uses atomic-delivery receive-monotonic frontier
time, not playback speed or exchange time. Every delivery advances that frontier,
including unrelated deliveries; only the first **admitted book or trade** after
a boundary anchors a run. Empty or unrelated deliveries can close cutoffs in an
existing run, but cannot start one or refresh a book or tape.

The frozen study's paired-coverage denominator includes only reached origins
within anchored runs, not every minute of the recording. Unanchored time, runs
shorter than a minute and unreached tails can be absent from that denominator;
a high ratio is not whole-session availability. One admitted trade establishes
the segment's tape requirement, so a later zero-count minute cannot distinguish
quiet trading from a silently failed channel. The receipt does not supply a
whole-session coverage grid or per-window proof of tape health.

Receive highwater is also not publication highwater. Evidence received before
a cutoff may have been published after it; `native-depth-v1` does not gate on
publication or establish what a particular consumer knew at that cutoff.
Missing or incomparable publication stamps cannot repair that limitation.
These are limits of the frozen audit, not changes to its policy or receipt.

A book whose original receive time is behind the replay high-water mark is
excluded (`book_receive_behind_frontier_exclusions`) and breaks continuity; it
is never retimed to extend freshness. This is not a blanket exclusion of
late-delivered prints: otherwise admitted nonhistory trades count in their
delivery-frontier bin even when their original receive time is older.
Admission requires successful reduction of the complete transaction; retained
normalized input alone does not prove acceptance. Duplicate, sequence-rejected,
reducer-rejected and subscription-history prints do not count. Each trade must
satisfy the pinned instrument's native price and size rules, including
significant-digit precision and lot alignment; invalid prices or sizes never
supply tape evidence or native eligibility.

The baseline trade feature counts eligible nonhistory trade events, not
delivery batches: all admitted prints in a batch count individually. For origin
`o`, include prints whose delivery frontier falls in `[o-60s,o)`; a delivery
exactly at `o` belongs to the following minute.

Clock/source boundaries clear both channels. Origins are anchor +60s, +120s,
and so on as the frontier reaches them. The first origin lacks the strict-before
price at the anchor and is excluded; the final reached origin has a pending
label and is also not eligible. A boundary interrupts an unfinished label.
`pending_baseline` is diagnostic, not a supported pair. Candidate counts retain
these exclusions; no extrapolation closes an unfinished tail. Label-quality
counters (`label_missing_book`, `label_stale_book`, `label_missing_tape`) cover
completed labels only, not observed partial-label failures in interrupted or
pending labels. Those unfinished origins remain in the candidate denominator
and interruption/incomplete-label counts; zero label-quality exclusions do not
certify their observed endpoints. See the linked method for count identities,
timing rules and actionable missing-support reasons.

See [the study method and stopping gate](STRATEGY_RESEARCH.md#native-btc-depth-qualification--offline-native-depth-v1)
for the one-minute feature/label contract, mechanical-shift controls, sample-loss
accounting and prespecified held-out comparison. The qualifier performs no
fitting, trade simulation or causal inference, and does not launch or persist a
normal Research attempt. It changes no provider, authentication, recording,
server or live execution configuration. Existing replay, research and recorder
protocols remain authoritative.

## One reconstruction implementation

Live ingestion and raw replay call the same `ingestion.decode_frame` and
`normalize_events` functions and the same built-in venue reducers. Raw replay
reads the original indexed `RawFrame`; it never reconstructs exchange JSON from
normalized events. It verifies the resulting exact normalized batch against the
stored batch, including checksum annotations and lexical Decimal scale.
Normalized replay bypasses source decoding, not reducer validation. Rejected,
ignored and bootstrap-staged source inputs still reach the reducer; a subsequent
recorded Gap remains a separate transaction. Coinbase Advanced trades not admitted
by connection-sequence validation are delivered as
`Control("ack", "unaccepted_trade_sequence", dedup_key[:4096])`, retaining their
event index, raw provenance and sequence. These exclusions neither acknowledge a
subscription nor refresh its market watchdog or enter trade dedup. Raw replay
derives the same exclusion from the original frame; recorded trades cannot waive
sequence rejection.

Every public frame-derived envelope, including adapter acknowledgments,
heartbeats, rejections, resets and disconnects, carries `RawFrame.ref()`:
`RawRef(file_id="raw:<sha256(UTF8(stream_id))>", frame_ordinal=..., payload_sha256=...)`.
The identifier names a **logical per-stream raw dataset**, not a rotated file
path. Storage indexes resolve its session/stream/ordinal to physical bytes. The
reader and raw replay require the matching indexed frame, reference and receive
provenance; dropping raw bytes cannot turn a public control into a local event.
Observed local protocol-pong frames also require this raw linkage.

Genuinely local supervisor evidence uses `local_control_ref(stream_id, ordinal)`.
Its `local:<sha256(UTF8(stream_id))>` identifier is a reserved **local-control marker**, not an
existing raw file or an exchange payload. SHA256 of empty bytes is only the fixed
marker convention. Shared `is_local_control(event)` requires that exact marker,
matching ordinal, and a Gap or `source_change`, `clock_tick`, `reset`, or
`disconnect` control. These are the only events allowed without indexed raw.
A marker conflicting with indexed raw at the same stream/ordinal is rejected.
An absent reference does not certify either origin. The shared wrapping boundary
issues local markers only for supervisor-local controls; public adapter controls
always receive raw linkage.

`RecordingProjection` owns reducers, modes and bounded dedup state. Its
`process_raw(frame, segment_id=..., source_mode=...)` is also the offline demo's
source ingress; `apply_batch(RecordedBatch(...))` supplies normalized controls.
Local source changes and gaps are recorded evidence, not invented exchange
messages. Observed protocol pongs use the same live local-frame decode path.
A source change starts a fresh epoch/segment using the recorded mode. REST uses
`make_snapshot_reducer`, removing WebSocket bootstrap/sequence/checksum claims
while retaining the adapter's real price/depth rules and configured poll cadence.
Unknown history/depth is never filled.
When a capture attaches after an earlier live capture loss, source-change local
evidence carries `detail="capture_incomplete"`; the fresh projection preserves
that sticky quality flag instead of promoting the source to complete.

Adapter construction is allowlisted by the native venue catalog. A capture
cannot name an executable class. Revision/configuration compatibility is checked
before reconstruction. The only current constructor option is Hyperliquid's
public `dex`; unsupported configurations are rejected.

Dedup uses the shared live scope and bounded insertion-order rules. Captures may
intentionally exclude other active streams, whose activity can evict the live
global dedup cache. Actual normalized `duplicate_trade` exclusions are therefore
authoritative recorded **local processing evidence**: raw replay verifies the
original decoded trade identity and complete receive provenance, runs the same
reducer, and permits the verified duplicate-trade exclusion transform, including
older explicit duplicate exclusions on sequence-rejected Coinbase frames. Those
frames still cannot train dedup. Missing/conflicting annotations fail exact-batch
verification. Replay does not invent unrecorded-stream history or re-deduplicate
accepted recorded trades.
Checkpoint dedup state and the projection hash describe selected-capture
downstream state, not the full hidden registry history; no global seed is needed.

## Clock, identity and hashes

`ReplayClock.reading` is the eligibility clock: its monotonic time is the current
recorded clock's receive high-water mark, never an older cross-stream delivery.
Thus delivering receive-20 before receive-10 cannot make an already-observed book
spuriously appear to originate in the future. Its wall time is absent because no
alignment is inferred. `source_reading` preserves the most recently delivered
source's original clock ID, receive-monotonic time and receive-wall time; all
stored envelopes remain unchanged.

Virtual pacing advances by nonnegative differences against each recorded clock's
high-water mark. A new clock starts with zero inferred elapsed time. Clock
switches are counted, not converted into an invented synchronized timeline.
Exchange times never sort or pace global replay. Speed affects waiting only and
is excluded from hashes and eligibility. Optional recorded processing and
publication stamps do not change this receive-clock contract.

An envelope's `publish_mono_ns`, when present, identifies its recorded local
publishing stage in that clock's scope. It is not the replay receive high-water
mark, a consumer-completion timestamp or proof of browser availability. A
publication highwater would track publication evidence rather than receive
evidence; the two must not be substituted. Compare stamps only within compatible
recorded clock/scope evidence. Missing stamps stay unknown, never receive-time
fallbacks or zeros; historical stamps cannot be subtracted from today's
monotonic clock. The server Frame's `published_mono_ns` instead describes current
presentation publication and cannot fill a missing historical event stamp.
A consumer-availability study would need its own cutoff and downstream evidence;
this replay clock and frozen `native-depth-v1` do not implement that study.

Books retain original source identity, quality, mode and receive provenance.
Replay is a presentation mode, not a rewrite of recorded source quality.
`book_hash` is SHA256 of the canonical wire tuple of books in stream-ID order.
`state_hash` includes canonical reducer state, protocol buffers, quality,
sequence/order and captured dedup state; the diagnostic last-event envelope is
excluded because accepted checksum annotations and duplicate exclusion payloads
legitimately differ before/after normalization. Immutable checkpoint payloads
remain complete and lossless, including that envelope. Registered observer
checkpoint bytes and version/identity extend the session state hash. The clock's
own `state_hash` captures source readings, virtual elapsed time and discontinuity
frontiers independently of playback speed.

The projection digest preserves the exact canonical preimage
`dumps((states, dedup))`: `states` is the stream-ID-sorted tuple of
`(str(stream_id), source_mode, ReducerState-with-last_event-None)`, and `dedup`
is the insertion-ordered tuple of captured dedup identities. Incremental hashing
and bounded dedup chunks do not change the envelope, ordering or canonical bytes.
This canonical digest is distinct from lexical checkpoint/raw-delivery evidence:
equal Decimal values can have equal canonical hashes while retaining different
scale-sensitive stored bytes.

Each state-hash read obtains fresh checkpoint state bytes. A stream's canonical
fragment is reused only when those bytes are plain immutable `bytes` and exactly
equal to its previously validated bytes; revision or object identity alone is
not proof. Otherwise the entire `ReducerState` is wire-decoded before dropping
diagnostic `last_event`, including that envelope's validation. The 128-character
integer-text gate and default native Decimal text/policy bounds still apply;
canonicalization cannot sanitize invalid input. Fragment storage is local to one
projection, at most 256 entries and 1 MiB of combined original/canonical payload
bytes (not an RSS bound). Oversized/unadmitted fragments are recomputed, affected
streams invalidate on application, and restore clears the cache. No state or
fragment cache is shared across sessions.

## Checkpoints and bounded seek

The recorder's writer thread owns its own deterministic projection. It never
reads a mutable live reducer concurrently. Offers from live callbacks enqueue
immutable raw/event records; decoding remains live, while checkpoint
serialization, file compression and database work remain on the writer.
This deliberately pays a second reduction cost to obtain race-free, complete
protocol checkpoints. Checkpoint objects are cached until the associated stream
changes, avoiding repeated serialization when an unchanged stream participates
in a cross-stream checkpoint group. Performance measurements belong to the
integration evidence; no unmeasured throughput claim is implied here.

A checkpoint group has one actual delivery index and identical auxiliary bytes
containing the stream modes/epochs, complete-state hashes and dedup history.
Restore requires the entire group, compatible metadata/adapter/config/strategy,
and matching capacities/capabilities. Initial untouched reducers are recreated
from explicit auxiliary epoch/mode state. Partial groups, duplicate stream
checkpoints, duplicate auxiliary stream entries and duplicate/over-capacity dedup
histories are rejected; duplicate entries never silently overwrite one another.
Restored epoch, segment and capture-completeness must agree with the auxiliary
stream entry; matching state hashes alone do not establish that agreement.
Embedded reducer levels and their duplicate Book must retain exact lexical
Decimal spelling. The outer checkpoint Book may be either an exact lexical copy
or wholly canonicalized, never a per-field mixture; restore adopts the embedded
lexical state.

For every positive disk checkpoint delivery, each stream's checkpoint
ordinal/event must belong to a captured transaction for that stream within the
delivery prefix. It need not be the prefix's final delivery: cross-stream order
can regress receive ordinals, and unchanged-stream aliases retain earlier
positions. Aliases additionally require a direct matching anchor and no
intervening delivery for that stream. Delivery zero is always the empty
projection; native checkpoints at zero are skipped.

New v3 explicit-checkpoint provenance triggers an additional full normalized
prefix reconstruction, comparing complete checkpoint state, including dedup and
bookless streams. If full state differs but canonical projection hashes agree,
a second reconstruction from zero in raw mode may establish the exact state:
every raw transaction must match the stored normalized bytes, including verified
duplicate-trade diagnostics. Hash agreement alone never accepts the difference.
Older v2/v3 captures lack this authorship metadata; membership, reference and
restore-consistency checks still apply, but do not retrospectively prove that an
explicitly supplied state equals linear reconstruction. Neither provenance
metadata nor content hashes provide cryptographic authentication or general
tamperproofing.

Restore validates a separate candidate before replacing the projection.
`checkpoint_status` reports restoration or the explicit incompatibility reason;
`fallback` discards incompatible projected state and reconstructs from the
beginning, while `reject` raises.

Checkpoint membership and any required explicit-state reconstruction precede
clock reconstruction on both cold and warm paths. Clock witnesses do not stand
in for reducer, diagnostic or observer history.

Clock reconstruction has a narrow warm-reader optimization. Only an exact
`RecordingReader` with a complete, successfully verified capture and every batch
of the checkpoint prefix still in its decoded-batch cache can supply witnesses.
Verification proves contiguous deliveries and one manifest clock domain; the
warm lookup checks the entire indexed prefix and each normalized file's declared
kind/path safety. First, receive-monotonic maximum and final batches (without
duplicate objects) then reproduce the exact clock: elapsed time is maximum minus
first receive time, eligibility is the maximum, source reading/cursor come from
the final delivery, and clock switches are zero. Receive times need not increase
in delivery order. This is an O(prefix) cache/index proof, **not O(1) seek** or
permission to skip validation.

Cold/evicted prefixes, unverified or incomplete readers and generic replay sources
use the full prefix batch scan for clock reconstruction instead; multiple-clock
generic sources retain their frontier/switch semantics. After either path,
deliveries following the restored checkpoint are applied through the target.
Iterators and bounded caches avoid an unbounded event list, not linear work or
uniform seek speed; explicit-state reconstruction can require additional passes.

Reader caches are not integrity certificates. Full file hashes, index/count/
provenance and checkpoint-reference dependencies are validated by `verify()`;
cached evidence retains declared-file and symlink checks, including referenced
checkpoint/auxiliary paths, rather than rehashing every file on each hit.
The separate path-construction cache is capped at 128 entries / 256 KiB (or lower
manifest limits), admits only paths up to 256 characters / three components, and
rechecks symlinks on hits. Other valid paths remain uncached. This cap is distinct
from the five evidence LRUs' per-cache count/byte budgets; neither changes
capture limits. See [reader safety and limits](RECORDING.md).

## Derived observers and no future leakage

`ReplayObserver` defines `observer_id`, `version`, `reset()`,
`on_batch(batch, books, clock)`, `checkpoint() -> bytes`, and `restore(bytes)`.
The terminal registers its actual analytical/paper/history observers at this
boundary. `ReplaySession.seek` and `seek_delivery` reset **every** observer and
recompute the requested prefix from the beginning. This remains the authoritative
reference and fallback. Persisted recorder checkpoints contain projection state,
not observer histories. Neither a projection checkpoint nor warm clock witnesses
can shorten an observer rebuild. Only the terminal worker can instead continue
a [private, command-free cut](#terminal-navigation-cuts).

Observer IDs must be unique. For each delivery, the active observer
group receives one shared immutable book tuple, created lazily once; no tuple is
built when no observer needs it. This shares an immutable view, not mutable
observer state or cross-session history.

`DeliveryDigestObserver` is a concrete bounded audit consumer: it counts batches
and events and hashes exact delivered evidence in merge order. It has validated
checkpoint restoration and provides deterministic no-future-state regression
coverage; it is not presented as trading analytics.

Paper can freeze at its last valid accounting prefix (for example, a bounded
funding catch-up failure) while replay continues delivering market data to the
other observers. A later market cursor therefore does not certify later paper
accounting. Seek/reset reconstructs the prefix; it is not automatic continuation
of the frozen ledger. Opening a persisted paper audit is read-only. Explicit
resume first reconstructs and validates a matching demo/recording prefix before
replacing active accounting; live archives cannot resume into a new owner.
See [Paper freeze, archive and resume](TERMINAL.md#freeze-archive-replay-and-resume).

For active Paper accounting, a scoped source loss freezes the last valid prefix
when affected active keys have pending-order or open-perpetual dependencies.
Without those dependencies it still invalidates affected current, source and
delayed books before arrivals can use them. An unscoped observation loss freezes
an active run regardless of dependencies. Canonical loss keeps subscriptions and
consumed-liquidity reservations intact; nonfreezing departures retire their keys.
Frozen accounting retains historical observations, clock and delivery with loss
provenance, not a later market frontier.

Retained projection books, heartbeats and unrelated callbacks cannot rearm missing
observations. A matching native book update after the boundary must establish the
delivered Book's transaction identity and final as-of, then pass through feed
delay. Controlled replay/recorded batches contain exactly one stream/key with
contiguous event indexes; the whole-projection book tuple is not new evidence for
unrelated keys. Control-only callbacks may refresh an existing observation's
quality, not replace its accepted frontier or lexical depth. A newer same-authority
native book update invalidates retained current, source and delayed depth even
without a published Book. Native sequence-invalid controls also invalidate that
authority; stale retained healthy books and heartbeats cannot repair it.
For example, a first Coinbase heartbeat with connection sequence 0 and one
rejected with a sequence gap can both produce an empty book tuple. Replay
passes the matching native reducer's invalid integrity to Paper in the latter
case. Absence alone is not a rejection of an ordinary control.

Fresh configuration creates independent accounting with durable, exact creation
inputs: ordered active book keys and the accepted Book tuple, preserving lexical
Decimal representation. Omitted `books` captures Paper's current source observations,
not the replay projection's retained tuple; explicit `books=()` captures no books.
Missing or invalidated observations stay absent. Explicit in-scope Books, including
ineligible diagnostic evidence, are retained as supplied; acceptance does not waive
fill eligibility. For example, a trade-stream gap affecting a book may remove it
from Paper while projection retains it. Implicit or explicitly empty configuration
must remain bookless on reopen; explicitly supplying `(book,)` is a different
baseline that can legitimately fill if eligible.

Reconstruction uses that stored baseline, not a callback at the original creation
delivery. A delivery-zero run activates on reset and replays delivery-zero commands;
the core permits creation with an explicit clock, while the runtime command path
still requires a source observation for its clock. A positive-delivery run remains
inactive before its creation cut and activates there with its stored creation clock
and inputs. Earlier losses cannot veto that independent run; clock equality cannot
replace delivery authority. Feed delay is measured from creation, not the Book's
old as-of or reopen time. Activation reschedules the exact baseline; no creation
or later callback may backfill it with retained or future books.

Paper uses its own SQLite `user_version` 3, independent of recording storage version
3 and wire version 1. Read-only stores accept versions 2/3 without migration;
writers accept 0/1/2/3 and upgrade 0/1/2 transactionally to 3. The immutable initial
run and baseline are stored atomically, with a SHA-256 binding of the normalized
initial `PaperRun` and exact lexical baseline bytes. This is consistency evidence,
not authentication. Migration never invents missing creation inputs. Summaries and
archives remain readable, but reconstruction fails with
`paper_run_baseline_unavailable` for missing evidence (including legacy runs) or
`paper_run_baseline_invalid` for malformed/inconsistent evidence or incompatible
baseline scope. Reopen requires constructor book streams covering the baseline's
active keys, with exact lexical descriptor matches to the run's pinned instruments
for those keys. Transport descriptors cannot authorize other metadata versions:
the run's captured versions seed authority, and command versions join only as
their commands are applied. Neither a retained projection nor an archive can
supply authority.

Paper checkpoints are prefix state, not a substitute for that baseline. Restore
checks run/revision, activation and applied-command cuts, active scope and delayed
evidence bounds; mismatches include `checkpoint_run_revision_mismatch`,
`checkpoint_activation_mismatch` and `checkpoint_command_cut_mismatch`. Restore
rebuilds version authority from the run, applied commands and saved checkpoint
instruments, never later transport descriptors or unapplied commands. These checks
do not certify arbitrary checkpoint accounting against linear replay. With any
Paper run the runtime still rebuilds all deliveries; persisted recorder checkpoints
do not contain Paper history. The correction neither repairs nor certifies old
archives. Dynamic live cohort changes are not replayed across ownership, and live
archives cannot resume under a new owner.

Archive reads remain audit-only (`archived_not_live_projection`), with
`archive_command_revision_superseded` when appropriate. Candidate reconstruction
suppresses archive writes until explicit publication; unapplied future commands
also block publication. Freeze evidence can be recorded at the unchanged accounting
frontier, but a frozen archive is never replaced by later or unfrozen reconstruction.
If reconstruction finds the same economic transition at a later callback, the
original archive clock/delivery cut remains when command revision and all other
evidence, including lexical bytes, are unchanged. Failed resume, rewind and fresh
child configuration cannot rewrite historical accounting into an invented prefix.

On opening perpetual exposure, the funding cursor uses the run's same-clock
wall/monotonic anchor, not a later receive-wall skew, preventing that skew from
skipping funding boundaries. Funding preflight uses the actual state left by
preceding applied commands, not future intentions. An ambiguous over-bound estimate
is resolved against earlier pending arrivals, in order, in an isolated accounting
projection; genuine overflow still fails before active accounting mutation.
A dependent source gap freezes first without funding the missing interval.
These are Paper accounting rules; replay clock witnesses are never used to project
observer history.

### Conditions for future observer-state reuse

This is the prerequisite contract for any reuse, including the restricted
terminal path below. A reuse path needs all the following authority at one exact delivery cut;
satisfying individual checks would not, by itself, prove safe continuation.

- **Source/index/content:** bind the candidate to the verified capture, selected
  scope, exact indexed prefix and its raw/normalized content, including checkpoint
  origins and current auxiliary dependencies. Preserve that evidence's ownership
  and validity through publication. Changed files, indexes, provenance or reference
  targets invalidate the proof; eviction requires reacquiring missing evidence,
  not trusting a cache key. A session name, path, row position, object identity or
  valid outer hash cannot authorize a substituted future row.
- **Stream and configuration authority:** retain exact stream/key and lexical
  instrument metadata, source mode, epoch/segment, completeness and adapter/
  reducer/configuration compatibility at the cut. Replacement, loss, reset,
  metadata changes or changed capacities/capabilities require revalidation or
  reconstruction of affected state. Later transport descriptors, numeric equality
  and an unrelated stream's heartbeat cannot authorize an earlier observation.
- **Projection state:** preserve lexical reducer/protocol buffers, bookless and
  untouched streams, diagnostics needed by consumers, ordered bounded dedup state
  and the complete auxiliary group. Apply the checkpoint membership and alias
  rules above; an intervening same-stream delivery invalidates alias reuse even
  if prices are unchanged. Canonical book/state hashes do not establish lexical
  equality, full group agreement or prefix authorship.
- **Commands and Paper:** bind ordered commands and their applied cut/revision,
  the immutable run and exact creation baseline (including absent versus supplied
  books), activation delivery/clock and only versions authorized by the run and
  applied commands. Retain orders, balances/exposure, consumed-liquidity
  reservations, funding anchors/cursors, freeze reason and accounting frontier,
  and feed/decision/order latency queues with their exact ordering and maturity.
  Loss must revoke observations before dependent due work; recovery must require
  genuine new evidence. Revised commands, creation inputs, scope or version
  authority invalidate reuse. A later market cursor cannot advance a frozen
  accounting prefix, replenish reservations or supply missing baseline evidence.
- **Visual and other observer state:** bind the exact registered observer group,
  IDs/versions, policies and configuration, not just projection books. Preserve
  visual source identity, clock scope/epoch (including A → B → A), receive anchors,
  sampling boundaries, retained histories, floors, coverage/truncation and pending
  evidence; see [visual checkpoint rules](VISUALIZATION.md#receive-clock-display-projection).
  Include each other observer's own windows, accumulators and pending work.
  Identity, policy or retention changes invalidate incompatible state; equal
  rendered output or matching audit-digest bytes cannot certify another observer.
- **Ownership and publication:** restore into isolated candidate owners; immutable
  evidence may be shared, mutable containers may not alias the active owner or
  another session. Validate projection, clock and the entire observer group before
  one publication boundary. Rejecting a candidate must leave active ownership and
  suffix continuation untouched; no partial observer restore or archive write may
  escape. This is a future reuse requirement, not a rollback guarantee for current
  failed seeks, which retain the failure-fence behavior described above.
- **D0, clock and suffix:** at delivery zero restore the empty market projection
  and reset clock, while honoring explicit delivery-zero Paper activation/commands
  and configured observer identity. Positive creation cuts stay inactive before
  creation. Preserve source readings, high-water/frontier and discontinuity state,
  not only elapsed time or the last ordinal; speed remains irrelevant. From each
  accepted cut, subsequent deliveries and commands must produce the same concrete
  owner state and eligibility/refusals as independent expectations from the authored
  prefix and suffix, including ties, loss, recovery and eviction.

Acceptance therefore needs independent, deterministic integer/lexical expectations
at cuts **and after continuation**, with successful recovery controls and precise
historical/behavioral negatives. Rebuild-versus-restore parity using shared code,
round-tripping checkpoint bytes or equal hashes alone is insufficient. Such
synthetic evidence covers its stated profiles, not every observer or live history.
Legacy unmarked checkpoints retain their documented authorship limits; legacy
Paper data cannot acquire missing creation authority through reuse. The warm-reader
clock witness proves only the narrow clock reconstruction described above: it is
neither an observer-history witness nor permission to skip any of these obligations.

### Terminal navigation cuts

The terminal retains up to **three** positive, successfully reconstructed cuts
per client, LRU within **64 MiB** of accounted immutable records, tuples and
bytes (not RSS; shared evidence is charged independently across cuts). Only an
explicit seek or selection can admit one. Playback, queries and speculative
future deliveries never populate the cache. The worker picks the greatest
compatible cut **at or before** the target for the exact selected key; a new
instrument needs its own prefix. Reset is always ordered D0. Failed owners,
generic sources, nonstandard observers and incompatible scopes use the reference
path. **Any** Paper run or alert command history, even inactive or removed at
this cursor, disqualifies the group. There is no cache of configured accounting.

- In memory, only the demo generator owns the backing indexes, immutable
  descriptor and full ordered batch/raw evidence. Constructed or replaced
  sources do not inherit its authority. Disk reuse requires the original verified
  complete immutable index and a compact capture (at most 256 files and 32 MiB
  declared content). Under the existing shared reader lease, check publication,
  paths, manifest and **all** declared file hashes, including index, raw,
  checkpoints and auxiliary dependencies, before and after navigation. Drop
  decoded batch **and** row-group caches populated outside verified navigation
  before reusing evidence. A changed dependency reports unavailable, not a
  successful fallback through potentially stale evidence. This is not protection
  against concurrent adversarial writes outside the ownership protocol.
- Native immutable reducer states preserve lexical levels, identity sharing,
  diagnostics and protocol buffers; reconstruction recreates independent maps
  and ordered dedup. Restore all clock frontiers and the entire linked observer
  group into a new owner, including original visual sample/metric charges and
  unconfigured Paper observations. Recheck the restored cut before applying the
  suffix through ordinary delivery dispatch. Original private authorship and
  immutable source authority are mandatory; comparing a round trip is only
  an additional consistency check.
- Reject an incompatible candidate before replacing the active owner. The
  reference rebuild remains available; a real suffix failure is fenced, not
  retried. Publication is a single worker operation under the client lock.
  Old query epochs, fitted price steps, presentation deltas and pending ACKs
  cannot cross it. Seek preserves the current time bucket; selection resets it
  to one second. Neither changes speed. No candidate archive publication,
  cross-client reuse, storage migration or extra history retention in the UI.

## Durable recorder leases

`await RecorderBinding.start(registry, recorder, keys, client_id=None)` from
`subscriptions` acquires independent recorder leases and registers canonical
stream descriptors before offering any data. Construct `Recorder` first using
`registry.session_id`, `registry.clock_id`, and `registry.recording_config`.
The binding retains the recorder after browser/client leases close.
`await binding.stop()` joins source ownership, detaches sinks, releases recorder
leases and finalizes the capture. The registry remains caller-owned.

Attaching to an already active owner explicitly joins and restarts that owner at
a fresh source epoch, rather than pretending the recording contains an earlier
bootstrap. Intentional attach, stop, final lease release and registry close use
the same graceful ownership boundary: `request_stop()` quiesces producer tasks
and new receive offers; the owner finishes its in-flight normalization, joins
transport producers and drains already-captured queued frames **inside** the
WebSocket context, before waiting for its close handshake. A slow peer close
cannot consume the required-input drain budget first. After transport cleanup,
the owner emits one final boundary and detaches required sinks; the completed
drain result is reused, not attempted again after close. Remaining browser leases
then restart their owner. Cached/presented old books are invalidated during these
boundaries. This intentionally trades a visible reconnect for truthful capture
scope, but ordinary stopping does not discard required input.

`SupervisorConfig.stop_drain_timeout` defaults to five seconds and is recorded
in registry capture configuration. It bounds the drain budget from the stop
request, including in-flight work. A decoder already running in a thread must
still be joined before another epoch can own the reducer; Python cannot safely
terminate that thread. Its completed normalization is retained even after the
deadline. If that was the last required input, capture remains complete and
`shutdown_slow` reports slowness separately. Only queued work actually abandoned
at the deadline produces known-loss Gap evidence and an incomplete capture.
Actual decoder, queue, transport and sink faults retain their normal invalidation
and loss behavior. Graceful shutdown never relabels a failed capture complete.

Client disconnect retires registry identity locks/generation state only when all
in-flight or waiting client operations, leases and queues are gone. Repeated
short-lived distinct clients do not consume lifetime capacity, and concurrent
operations never create competing locks for one client identity.

## Validation entry points

The integration owner runs `pytest tests/test_replay.py
 tests/test_replay_binding.py tests/test_replay_shutdown.py tests/test_workstation_ingestion.py` together with
recording/CLI regressions. `python -m src.workstation.cli demo`, `inspect`, and
`replay` exercise the actual headless interfaces; see `DEMO.md` for CLI options.
No execution result is claimed by this document.
