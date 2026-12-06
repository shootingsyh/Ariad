# Art pipeline: dedicated ART_TASK, resource-window scheduling

Status: design v2, direction approved by the project owner on 2026-12-05 and
revised the same day after implementation review. Not yet implemented.
Activation is per-project and dormant by default (see Rollout).

## Background

Art production is currently embedded in ordinary delivery tasks: a spec task
carries an `art` field and the executing roles produce the assets as a side
effect of doing the task (SRPG spec v620: 40 of 281 tasks carry `art`).
Production and integration are therefore coupled in one task. The visible
symptoms are fidelity-repair chains (assets produced inside a task do not match
what the integrating task needed, so a repair task is opened against the whole
task) and GPU contention: ComfyUI (Z-Image Turbo, ~19.3 GB of bf16 weights)
shares the single local GPU with llamacpp and currently coexists only through
dynamic load/unload plus WDDM paging. Its free-VRAM self-report across WSL is
unreliable (reports 23.2 GB free where 6.4 GB is real), so coexistence by
headroom measurement is not trustworthy.

## Principles

- **Separation is general; windows are a resource policy.** Splitting artifact
  production into its own task kind, with contracts fixed at planning time,
  is unconditional. The batching and GPU-window machinery below exists only
  because production is contended here: the art tools need the local GPU
  exclusively while llamacpp holds it, and the art roles run on different
  models (cloud Muse) than the local LLM roles. Where production has no
  contended local resource — everything on network models and services —
  ART_TASKs dispatch normally by priority and no window ever opens. The
  scheduler must derive window behaviour from declared resource requirements,
  not hard-code it to art.
- Contracts are decided at planning time, never negotiated at execution time.
- Local tasks are atomic: resource transitions happen only at task
  boundaries, never by preempting a WORKING task.

## Core model

A new task kind, member of DELIVERY_KINDS:

```text
taskKind = "ART_TASK"
```

An ART_TASK produces artifact files and nothing else. It does not modify game
code, scenes, or integration state. Its spec is a contract, fixed at planning
time:

- `mediaType`: `image` | `video` | `audio`
- `featureId`: the feature the artifacts belong to
- `contract.outputs[]`: for each output — target path, format, dimensions
  (or duration for video/audio), style references, and acceptance points the
  reviewer can check against the file itself
- `contract.inputs[]`: reference assets the producer may rely on
- `contract.consumers[]`: the tasks that will integrate these artifacts
  (required — re-verification after a fix depends on it)

The contract outputs are carried in the task's `interfaceIds`, so the existing
interface-seal mechanism and `gateSignature` protect them: a TL replan that
changes a contract goes through the same change protection as an interface
change.

A task that needs an artifact declares it as an input and points `dependsOn`
at the ART_TASK that produces it. One ART_TASK may serve several consumers of
the same feature. Non-art tasks must not carry art production specs; the `art`
field on ordinary tasks is retired as a production mechanism.

ART_TASKs have no code and no test plan: their flow definition skips TE/tester
and the standard testPlan generation.

## Roles

- **artist** (Muse Spark) is the only role that may invoke the media
  production tools (comfyui, comfyui-bridge, audio bridges). Tool policy
  enforces this where it already lives: the MCP_ROLES gate in
  `pi-agent-session-provider` plus the `art-capabilities.js` capability
  catalogue — those tools exist only inside ART_TASK executions. No other
  task, including integration tasks, can start the artist.
- **art_reviewer** (new role) is the ux_reviewer analogue for artifacts. It
  visually inspects the produced files themselves and judges them against the
  contract outputs (format, dimensions, style, acceptance points) — file
  existence is not evidence. PASS completes the ART_TASK. NOT_PASS returns it
  to the artist; repeated failure routes to the debugger, mirroring the
  ux_reviewer route. An under-specified contract is a planning defect:
  art_reviewer rejects it back to the TL instead of failing the artist.
  The role is pinned to Muse Spark in the RoleRegistry defaults, with
  `config set-roles` validation on top: the art pipeline is cloud by design,
  and the reviewer must be able to run while llamacpp is stopped (see
  Scheduling), so a project must not be able to silently bind it to the
  local model. (ux_reviewer running on the local model is by design and is
  unaffected.)
- Application-layer roles (developer, tester, reviewer, ux_reviewer) only
  integrate and verify artifacts in situ. If an integrated artifact is
  defective, the finding becomes an issue addressed to the TL; the TL triages
  it into a new ART_TASK. The application layer never commissions production
  directly.

## Planning rules (TL)

When the TL compiles the feature tree into the task tree, every artifact need
in a feature is extracted into ART_TASK(s) with complete contracts, bound to
that feature, and consumers are wired with `dependsOn` edges to them.
Artifact requirements discovered later follow the same route: issue -> TL ->
ART_TASK.

**Re-verification is part of the fix.** A DONE consumer never re-opens on its
own, so when the TL triages an artifact-defect issue it must create, together
with the fix ART_TASK, a re-verification task for each affected consumer in
`contract.consumers[]`, depending on the fix ART_TASK. Without this the
repaired artifact is never re-integrated and the fidelity-repair chain this
design exists to kill reappears in a new shape.

## Scheduling

ART_TASKs are the highest-priority class. How they run depends on resource
contention, per the principles above:

- **Uncontended** (production tools need no exclusive local resource): art
  tasks dispatch by normal priority order. No batching, no windows.
- **Contended** (the local case: production needs the GPU that llamacpp
  holds): art tasks are *excluded from normal dispatch* — the scheduler
  filters ART_TASKs out of `orderCandidates` outside a window — and execute
  only inside batch windows. Windows are per media type: image, video, and
  audio batches never mix (different pipelines, VRAM profiles, runtimes) and
  follow the same rules.

Window triggers, any of:

1. **Project start** — a project starts or recovers (recovery settled, not
   merely daemon start) with a pending art backlog: art runs first. Cloud
   planning (TL/PM/critic) is unaffected and proceeds in parallel.
2. **Accumulation** — pending ART_TASKs of one media type reach 10, or the
   oldest pending one has waited 24 hours.
3. **Blocked consumer** — a non-art task is otherwise READY and is blocked
   only by unfinished ART_TASK dependencies: open a window immediately,
   regardless of batch size.

Inside a window, tasks run blocked-consumer-first, then in feature order,
oldest first.

Window protocol:

```text
local dispatch gate closes (one choke point, shared with the local-LLM
semaphore: no new local permits are issued)
  -> drain: wait until the local holder set is empty (never preempt)
  -> stop llamacpp (full stop; see below) and set the ensure hold marker
  -> run the media batch: artist -> art_reviewer loop until every task in
     the batch is DONE or routed out (debugger / human gate)
  -> clear the hold marker, restart llamacpp
  -> reopen the dispatch gate
```

llama service control is a new capability of `local-model-service` (today it
only has `ensureLocalModelService`): explicit stop and start, owned by the
window protocol. While a window is open it writes a hold marker that the
llama-ensure cron checks before acting — during a window the service is
*intentionally* down, and ensure must not resurrect a competing instance
with its own flags or race the unit for the port. If the restart fails, the
dispatch gate stays closed, local attempts are never issued against a dead
port, and the failure is raised as a system incident.

Full stop, not idle sleep: sleep leaves ~1.5 GB resident and any stray
request wakes the server mid-batch; a full stop is deterministic and the
measured restart cost is ~15 s.

Video windows carry a budget (default: 60 minutes of generation wall-clock
per window, configurable per project); tasks beyond the budget roll to the
next window so one video batch cannot starve the local queue for hours.

Window state is durable, not in-memory: which window is open, for which
media type, and its phase live in the store. If the daemon dies mid-window,
recovery first restarts llamacpp and closes the gate normally, then resumes
dispatch; a window that cannot close within its timeout raises a human gate
rather than holding the GPU forever, with a manual override to force-close.

## Migration

Existing projects migrate through the normal TL replan flow, never by ad hoc
spec edits. For SRPG: the 40 art-bearing tasks in spec v620 are split into
ART_TASKs plus consumer tasks with rewired `dependsOn` edges — with one
exception class. A task that already has execution history is *started* for
promotion-protection purposes (e.g. the HP-bar task, READY with an artist
PASS): it is not split in place. Its already-produced artifacts are
registered as a born-satisfied ART_TASK whose outputs point at the existing
files and whose history references the original task; the original task
finishes under the old rules. The full split applies to tasks without
execution history. Structural cleanup of the exception class, if wanted
later, goes through the retire-adoption channel, not the migration.

## Rollout

- Project-level binding `artPipeline.enabled`, dormant by default, following
  the `uxReview.enabled` precedent. Projects without the binding keep the
  exact current flow.
- Landing order: (1) ART_TASK kind + artist/art_reviewer roles + flow
  (dormant); (2) TL planning rules + critic contract review; (3) llama
  stop/start + ensure hold alignment; (4) window protocol last.
- Validate on a probe project first: ART_TASK lifecycle, tool-policy
  enforcement, dispatch exclusion, drain/stop/restart, blocked-consumer
  trigger, art_reviewer evidence discipline, mid-window daemon recovery.
- Each step lands independently and is separately reversible.

## Risks and open points

- **Contract quality is the single point of failure.** If TL contracts are
  vague, separation amplifies rework instead of removing it. The
  art_reviewer planning-defect rejection is the feedback signal; contract
  completeness should be part of the critic's planning review.
- **Art review costs Muse calls.** Per-artifact vision review is small next
  to generation iteration, but it is a new standing cloud cost and belongs in
  the per-role cost ledger.
- **Batch latency.** Non-blocking art can wait up to 24 h by design. The
  blocked-consumer trigger is the escape hatch; if it fires often, the
  accumulation thresholds are wrong, not the trigger.
