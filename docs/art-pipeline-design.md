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

## Scheduling: service residency

The contended physical resource is the local GPU, capacity 1. Two
services want it resident: llamacpp, serving the `local-llm` resource
the local roles require, and the media stack (ComfyUI, audio bridges),
serving the `local-media` resource an ART_TASK's artist stage requires.
Only one service is resident at a time, and switching is expensive
(stop, start, model reload), so work for the non-resident service is
grouped: it accumulates until a batch justifies a switch. These rules
live in `src/v2/service-residency.js` and are not art-specific - any
future GPU-competing service joins by declaring its resource the same
way. Where no residency ops are configured (no local service to
contend with), none of this engages and ART_TASKs dispatch flat by
priority.

ART_TASKs are the highest-priority class. In contended mode their
artist stage is *excluded from normal dispatch* - the scheduler's
residency gate lets media work run only inside its residency batch,
and holds local-llm work while the media service is resident. Cloud
stages (TL/PM/critic, art_reviewer) are unaffected in both states.
Batches are per media type: image, video, and audio never mix
(different pipelines, VRAM profiles, runtimes).

A switch to the media service is decided when any trigger fires for a
media type:

1. **Blocked consumer** - a non-art task is otherwise READY and is
   blocked only by unfinished ART_TASK dependencies: switch as soon
   as the resident service drains, regardless of batch size.
2. **Accumulation** - pending ART_TASKs of one media type reach 10,
   or the oldest pending one has waited 24 hours.
3. **Idle machine** - no local demand is waiting (the only ready
   local work is itself blocked on this art): run the pending art.
   This is also the cold-start case: a project that starts with an
   art backlog does its art first. A momentary gap between local
   tasks is not idle - ready local work counts as demand.

Switch protocol:

```text
trigger fires
  -> drain: no switch while a task holds the local model or a local
     attempt is in flight (never preempt; tasks are atomic) - the
     decision is state-based and re-fires once the drain completes
  -> write the ensure hold marker, stop llamacpp (full stop; sleep
     leaves ~1.5 GB resident and any stray request wakes it, a full
     stop is deterministic and restart costs ~15 s)
  -> persist the residency record on the project {service, mediaType,
     batchTaskIds, reason, openedAt} and run the batch: the batch
     pins the residency until every task in it is DONE or routed out
     (debugger / human gate), so the artist -> art_reviewer -> fix
     loop stays inside one residency instead of ping-ponging switches
  -> clear the hold marker, restart llamacpp, resume local dispatch
```

Inside a batch, tasks run blocked-consumer-first, then in feature
order, oldest first. Video batches carry a budget (default 60 minutes
of generation wall-clock per window, configurable): tasks past the
budget roll to the next window once nothing is in flight.

If the llamacpp restart fails, the local dispatch gate stays closed,
no attempt is issued against a dead port, and the failure is raised
as a system incident; the close is retried on later passes. The
residency record is durable, so a daemon that dies mid-window
recovers by resuming here: an unsettled batch continues, a settled
one closes by restarting llamacpp before any local dispatch.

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
