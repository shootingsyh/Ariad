import { isNonretryableProviderFailure } from './nonretryable-provider-failure.js';
import { isInTransientCooldown, isTransientProviderFailure, transientRetryCooldownMs, transientWindowExpired } from './transient-provider-failure.js';
import { RoleResultDispatcher } from './role-result-dispatcher.js';
import { graphKey } from './sqlite-store.js';
import { buildExecutionGraph, partitionExecutionGraphs } from './execution-graph.js';
import { auditTasks, orderCandidates } from './dispatch-fairness.js';
import { createNextPlanningBatch, isPlannerTask, plannerPhaseReady } from './planner-flow.js';
import { releaseParkedTasks } from './replan-resolution.js';
import { DEFAULT_RESIDENCY_CONFIG, evaluateMediaSwitch, residencyBatchInFlight, residencyBatchSettled, serviceForRequirements } from './service-residency.js';
import { applyTaskEvent } from './state-machine.js';
import { developerTaskPolicyFailure, isApprovalGateTask } from './developer-task-policy.js';
import { controlTaskPolicyFailure, isAdhocAnalysis, scopeOfTask, TASK_KINDS } from './control-task-policy.js';

// Task-pinned local model (2026-11-20; capacity raised to 2 by owner,
// 2026-12-09): the 'local-llm' resource serves up to LOCAL_LLM_CAPACITY
// task pipelines at a time, matching the llama server's --parallel
// slots. A task that starts an attempt on it holds a slot until the task
// finishes (DONE/SKIPPED/OBSOLETE) or parks (NEEDS_HUMAN/SYSTEM_BLOCKED/
// BLOCKED); while every slot is held, other tasks' local stages are not
// dispatched, so a holding task runs developer -> reviewer
// -> reviewer without losing its slot in between. Stages on other
// resources (cloud roles) are unaffected and keep running in parallel.
// The holds are task ids on the project record, re-validated against the
// holders' live state on every tick, so a stale hold can never wedge the
// queue.
export const LOCAL_LLM_RESOURCE = 'local-llm';
const LOCAL_HOLD_ACTIVE_STATES = new Set(['READY', 'WORKING', 'RESULT_READY']);
export function activeLocalLlmHolder(tasks, holderId) {
  if (!holderId) return null;
  const holder = tasks.find(task => task.id === holderId);
  return holder && LOCAL_HOLD_ACTIVE_STATES.has(holder.state) ? holder : null;
}

// Concurrent local pipelines, bounded by the llama server's slot count
// (production runs --parallel 2). The ResourcePool carries the same
// capacity for the per-attempt 'local-llm' claim; the two must agree.
export const LOCAL_LLM_CAPACITY = 2;

// Effective local-llm concurrency: the serving stack decides (llama.cpp
// dual slot = 2, muse-inference --concurrency 4 = 4). The daemon maps
// its localLlmCapacity config key onto this env var at startup.
export function localLlmCapacity() {
  const configured = Number(process.env.ARIAD_LOCAL_LLM_CAPACITY);
  return Number.isInteger(configured) && configured >= 1 ? configured : LOCAL_LLM_CAPACITY;
}

// Per-project local-slot quota (owner, 2026-12-19: two projects at
// once, two local slots each). project.localSlots caps how many
// local-llm pipelines THIS project may hold concurrently; the
// daemon-wide localLlmCapacity (shared ResourcePool) still bounds
// the total across projects, so one project cannot starve another
// once both carry a quota. Unset/null means no per-project cap -
// the project may use the whole global capacity (the pre-quota
// behavior). 0 means no local work at all (cloud roles only).
export function projectLocalLlmCap(project) {
  const slots = project?.localSlots;
  if (Number.isInteger(slots) && slots >= 0) return Math.min(slots, localLlmCapacity());
  return localLlmCapacity();
}

// Holder ids on the project record. Projects written before the
// capacity-2 change carry a single localLlmHolderTaskId; it still counts
// as one hold until the record is next written in the new shape.
export function localLlmHolderIdsOf(project) {
  const ids = project?.localLlmHolderTaskIds;
  if (Array.isArray(ids) && ids.length) return [...new Set(ids.filter(id => typeof id === 'string' && id))];
  return project?.localLlmHolderTaskId ? [project.localLlmHolderTaskId] : [];
}

// The subset of holders whose pipelines are still live this tick.
export function activeLocalLlmHolders(tasks, project) {
  return localLlmHolderIdsOf(project)
    .map(id => tasks.find(task => task.id === id))
    .filter(holder => holder && LOCAL_HOLD_ACTIVE_STATES.has(holder.state));
}

// Interruption ends a task's local pipeline: the run is gone, so the
// task-pinned hold must not survive on the project record. A holder
// knocked back to READY by an interruption would otherwise keep the
// local model while never running again - its own prerequisites may
// themselves be local work queued behind the hold (SRPG
// M-authoritative-srpg-delivery, 2026-12-04). The task re-takes the
// hold when it is next STARTed (see the dispatch loop below).
export function releaseLocalLlmHold(store, projectId, taskId) {
  const project = store.getProject?.(projectId);
  if (!project) return false;
  const ids = localLlmHolderIdsOf(project);
  if (!ids.includes(taskId)) return false;
  const next = ids.filter(id => id !== taskId);
  store.updateProject?.(projectId, project.version, {
    localLlmHolderTaskIds: next,
    localLlmHolderTaskId: next[0] ?? null,
  });
  return true;
}

// True when the task's latest attempt verdict is an interruption: the
// last word on its pipeline is SYSTEM_INTERRUPTION, with no role result
// or recovery after it. A holder between stages instead ends its last
// attempt with ROLE_RESULT and keeps the hold.
export function localHoldWasInterrupted(task) {
  const history = task?.history ?? [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const type = history[i]?.type;
    if (type === 'ROLE_RESULT' || type === 'SYSTEM_RECOVERY') return false;
    if (type === 'SYSTEM_INTERRUPTION') return true;
  }
  return false;
}

// Ids of the tasks the execution graphs currently consider
// runnable (READY with every prerequisite satisfied). Used by the
// residency escape below: a batch member that is not runnable
// cannot produce work inside its window. A graph failure degrades
// to the empty set; the caller only uses this to release a window
// that has nothing in flight, and state-only settlement still
// applies on the next pass if the release was wrong.
function runnableTaskIds(tasks) {
  const ids = new Set();
  try {
    const states = new Map(tasks.map(task => [task.id, task.state]));
    for (const { graph } of partitionExecutionGraphs(tasks, states)) {
      for (const task of graph.tasks) {
        if (graph.isRunnable(task)) ids.add(task.id);
      }
    }
  } catch { /* degrade to state-only settlement */ }
  return ids;
}

function topologicalOrder(tasks, externalStates = null) {
  const graph = buildExecutionGraph(tasks, externalStates);
  return graph.order.map(id => graph.byId.get(id));
}

function partitionGraphs(tasks, externalStates = null) {
  return partitionExecutionGraphs(tasks, externalStates).map(({ key, graph }) => ({ key, tasks: graph.tasks }));
}

function systemFailureCount(task) {
  let count = 0;
  const history = task.history ?? [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry?.type === 'ROLE_RESULT' || entry?.type === 'SYSTEM_RECOVERY') break;
    if (entry?.type === 'SYSTEM_INTERRUPTION' && entry?.consumeAttempt !== false) count += 1;
  }
  return count;
}

export class V2Scheduler {
  constructor({ store, roles, providers, resources, uxReviewEnabled = false, residency = null, externalArt = null }) {
    this.store = store;
    this.roles = roles;
    this.providers = providers;
    this.resources = resources;
    this.residency = residency;
    // () => boolean: artist bound to the external provider. External
    // art needs no resident media service, so residency windows never
    // open for it and local work is never gated by art demand.
    this.externalArt = externalArt;
    this.residencyIncidents = new Set();
    this.resultExecutor = new RoleResultDispatcher({ store, roles, uxReviewEnabled });
  }

  // Service residency management (see service-residency.js): one local
  // GPU, two resident services. While the media service is resident, the
  // local-llm dispatch gate is shut and only the residency batch's media
  // work runs. The residency record is durable on the project, so a
  // daemon restart mid-window resumes here: an unsettled batch simply
  // continues, a settled one closes by restarting llamacpp first.
  // Returns the active media residency, or null when llamacpp is
  // resident (the standing state).
  async #manageResidency(projectId, allTasks, localHolder, { mayOpen = true } = {}) {
    const ops = this.residency;
    const config = { ...DEFAULT_RESIDENCY_CONFIG, ...(ops.config ?? {}) };
    const project = this.store.getProject(projectId);
    let residency = project?.serviceResidency ?? null;
    const nowMs = Date.now();

    if (residency?.service === 'media') {
      ops.writeHold?.({ windowId: residency.openedAt ?? null, mediaType: residency.mediaType ?? null });
      let settled = residencyBatchSettled(allTasks, residency);
      if (!settled && !residencyBatchInFlight(allTasks, residency)) {
        // Nothing in the batch is producing work. Re-check with
        // runnability: a member that cannot run inside this window
        // (unmet prerequisites - typically local work the window
        // itself is gating) must not hold the window hostage.
        const runnable = runnableTaskIds(allTasks);
        settled = residencyBatchSettled(allTasks, residency, {
          isRunnable: task => runnable.has(task.id),
        });
      }
      const budgetOut = residency.mediaType === 'video'
        && nowMs - (Date.parse(residency.openedAt ?? '') || nowMs) > config.videoBudgetMs
        && !residencyBatchInFlight(allTasks, residency);
      if (settled || budgetOut) {
        const started = await ops.startService('llama');
        if (started?.status === 'started' || started?.status === 'already-up') {
          try {
            const fresh = this.store.getProject(projectId);
            if (fresh?.serviceResidency) {
              this.store.updateProject?.(projectId, fresh.version, { serviceResidency: null });
            }
          } catch { /* a lost clear degrades to a retry next pass */ }
          ops.clearHold?.();
          return null;
        }
        this.#recordResidencyIncident(projectId, 'ART_WINDOW_RESTART_FAILED', residency.openedAt ?? 'unknown');
        return residency; // the gate stays shut until the restart lands
      }
      return residency;
    }

    if (!mayOpen) return null;
    // A switch is taken only once the resident service has drained:
    // no task holds the local model and no local attempt is in flight.
    // Triggers are state-based, so a decision that cannot be taken yet
    // re-fires on a later pass once the drain completes.
    const localBusy = Boolean(localHolder) || allTasks.some(task =>
      task.state === 'WORKING' && (task.execution?.resources ?? []).includes(LOCAL_LLM_RESOURCE));
    const decision = evaluateMediaSwitch({ tasks: allTasks, nowMs, config });
    if (!decision || localBusy) return null;
    ops.writeHold?.({ windowId: null, mediaType: decision.mediaType });
    const stopped = await ops.stopService('llama');
    if (stopped?.status !== 'stopped' && stopped?.status !== 'already-down') {
      this.#recordResidencyIncident(projectId, 'ART_WINDOW_STOP_FAILED', decision.mediaType);
      ops.clearHold?.();
      return null;
    }
    residency = {
      service: 'media',
      mediaType: decision.mediaType,
      batchTaskIds: decision.taskIds,
      reason: decision.reason,
      openedAt: new Date(nowMs).toISOString(),
    };
    try {
      const fresh = this.store.getProject(projectId);
      this.store.updateProject?.(projectId, fresh.version, { serviceResidency: residency });
    } catch { /* a lost write degrades to per-pass re-evaluation */ }
    return residency;
  }

  #recordResidencyIncident(projectId, type, key) {
    const dedupe = `${projectId}:${type}:${key}`;
    if (this.residencyIncidents.has(dedupe)) return;
    this.residencyIncidents.add(dedupe);
    if (typeof this.store.recordIncident !== 'function') return;
    this.store.recordIncident({ projectId, taskId: null, type });
  }

  #settlePlanningBatches(projectId) {
    for (const batchId of this.store.listClaimedPlanningBatches(projectId)) {
      const flowId = `planner:${projectId}:${batchId}`;
      const tasks = this.store.listTasksByFlow(projectId, flowId);
      if (tasks.length > 0 && tasks.every(task => ['DONE', 'SKIPPED'].includes(task.state))) {
        this.store.completePlanningBatch(projectId, batchId);
      }
    }
  }

  async tick(projectId, { adhocOnly = false, pauseDelivery = false } = {}) {
    const initialProject = this.store.getProject(projectId);
    if (!initialProject) throw new Error(`unknown project: ${projectId}`);
    await this.resultExecutor.advanceResults(projectId, { adhocOnly });
    if (!adhocOnly) {
      this.store.reconcileAssignedIssues?.(projectId);
      this.#settlePlanningBatches(projectId);
      releaseParkedTasks(this.store, projectId);
    }

    if (!adhocOnly && this.store.hasUnplannedPlanningRequests(projectId)) {
      createNextPlanningBatch({ store: this.store, projectId });
    }

    const project = this.store.getProject(projectId);
    if (!project) throw new Error(`unknown project: ${projectId}`);

    const allTasks = this.store.listAllTasks(projectId);
    let localHolders = adhocOnly ? [] : activeLocalLlmHolders(allTasks, project);
    const localCap = projectLocalLlmCap(project);
    const localHolderIds = new Set(localHolders.map(holder => holder.id));
    // A human-approved PM review remains resumable after its planning request
    // has been marked PLANNED. It must finish the review gate before Delivery
    // may be considered, without reopening unrelated planning work.
    const resumedHumanReview = allTasks.some(task =>
      isPlannerTask(task)
      && task.stage === 'pm'
      && ['READY', 'WORKING', 'RESULT_READY'].includes(task.state)
      && (task.history ?? []).some(entry => entry.type === 'HUMAN_DECISION')
    );
    const planningBlocked = this.store.hasUnplannedPlanningRequests(projectId)
      || this.store.hasActiveNodePlanningJobs(projectId) || resumedHumanReview;
    const deliveryEnabled = project.deliveryEnabled !== false;
    const isUnifiedDiagnostic = task =>
      task.stage === 'project_debugger' && scopeOfTask(task) === 'control' && Boolean(task.input?.blockedTaskId);
    // An open media residency's batch keeps running even while
    // planning is active: the batch was snapshotted when the window
    // opened, and planning does not contend for the GPU.
    const openBatchIds = project?.serviceResidency?.service === 'media'
      ? new Set(project.serviceResidency.batchTaskIds ?? [])
      : new Set();
    let schedulableTasks = adhocOnly
      ? allTasks.filter(isAdhocAnalysis)
      : planningBlocked
        ? allTasks.filter(task => isPlannerTask(task) || isUnifiedDiagnostic(task) || isAdhocAnalysis(task) || [TASK_KINDS.NODE_PLANNING, TASK_KINDS.GLOBAL_REVIEW].includes(task.taskKind) || openBatchIds.has(task.id))
        : allTasks.filter(task =>
            (!isPlannerTask(task) || isUnifiedDiagnostic(task))
            && (scopeOfTask(task) !== 'delivery' || deliveryEnabled)
          );
    if (pauseDelivery && !adhocOnly) {
      // Paused by a pending human decision: delivery-scope tasks are
      // not dispatch candidates this pass. Result advancement and the
      // planning-batch claim above already ran, and every non-delivery
      // task below keeps moving, so the machinery that can answer the
      // gate (a replan's planning flow, a diagnosis, a submitted
      // result) is never frozen by the wait itself.
      schedulableTasks = schedulableTasks.filter(task => scopeOfTask(task) !== 'delivery');
    }
    // Planning phase gate (TL general agent, 2026-12-19): batch
    // records carry no dependsOn chain; a phase record dispatches
    // only once the phase before it settled (requirements-delta ->
    // TL -> pm-review).
    if (!adhocOnly) {
      const byFlow = new Map();
      for (const task of allTasks) {
        if (!task.flowId) continue;
        if (!byFlow.has(task.flowId)) byFlow.set(task.flowId, []);
        byFlow.get(task.flowId).push(task);
      }
      schedulableTasks = schedulableTasks.filter(task =>
        !isPlannerTask(task) || plannerPhaseReady(task, byFlow.get(task.flowId) ?? []));
    }
    // Service residency: manage the GPU residency before building
    // candidates. An open media residency gates the dispatch loop
    // below. A new window opens on the residency triggers alone
    // (batch size / max wait / blocked consumer / idle machine):
    // planning activity does not veto it - planning runs on cloud
    // roles, never contends for the GPU, and the batch is a snapshot
    // taken at open time (owner rule, 2026-12-06). A human-gate
    // delivery pause still holds windows shut.
    let mediaResidency = null;
    if (this.residency && !adhocOnly && project.artPipeline?.enabled === true && !this.externalArt?.()) {
      mediaResidency = await this.#manageResidency(projectId, allTasks, localHolders[0] ?? null, {
        mayOpen: !pauseDelivery && deliveryEnabled,
      });
    }
    const candidates = [];
    // Workflow parents are orchestrators, never Pi role sessions.
    // They must not be dispatched until a durable workflow executor owns them.

    const allTaskStates = new Map(allTasks.map(task => [task.id, task.state]));
    for (const { key, graph } of partitionExecutionGraphs(schedulableTasks, allTaskStates)) {
      for (const task of graph.tasks) {
        if (!graph.isRunnable(task) || task.taskKind === TASK_KINDS.WORKFLOW) continue;
        // Approval gates are control-plane authorization records, never
        // developer work: the developer-task policy refuses them, and one
        // gate in a plan must not fail the whole tick and block unrelated
        // delivery work. Skip them like workflow parents above.
        if (task.stage === 'developer' && isApprovalGateTask(task)) continue;
        candidates.push({
          task,
          graphKey: key,
          impact: graph.downstreamImpact(task.id),
        });
      }
    }

    // Single delivery queue (owner, 2026-12-19): triaged fixes are
    // general tasks in the milestone list and order like all work.
    // A soft order applies (owner, 2026-11-22): feature
    // work first, integration next, milestones last - integration and
    // milestone runs are the expensive whole-product checks and must not
    // fire before the leaf work they verify has landed. Inside a tier,
    // deeper feature-tree work (closer to the leaves) goes first. Only
    // then does downstream impact decide, with stable tie-breakers so
    // scheduling stays reproducible. The soft order never overrides
    // dependsOn: only runnable tasks are candidates at all. Starvation
    // aging in orderCandidates ranks above the soft order only inside a
    // candidate's own tier group: it never crosses a tier, so an aged
    // milestone cannot jump ahead of feature work (owner, 2026-12-03).
    const featureDepths = this.store.featureDepths?.(projectId) ?? null;
    const tierRank = candidate => (candidate.task.taskKind === TASK_KINDS.INTEGRATION_TASK ? 1
      : candidate.task.taskKind === TASK_KINDS.MILESTONE_TASK ? 2 : 0);
    const depthRank = candidate => featureDepths?.get(candidate.task.featureId) ?? 0;
    candidates.sort((a, b) =>
      tierRank(a) - tierRank(b)
      || depthRank(b) - depthRank(a)
      || b.impact - a.impact
      || a.graphKey.localeCompare(b.graphKey)
      || a.task.id.localeCompare(b.task.id)
    );

    // Dispatch fairness (SRPG 2026-11-14): impact-ordered dispatch has no
    // aging, so a runnable low-impact task can starve for a whole iteration
    // while higher-impact work keeps arriving — and nothing alarms. Age
    // starved runnable work to the front of this tick and record each
    // starved task once so project status can name it.
    const fairnessAudit = auditTasks(
      schedulableTasks.filter(task => scopeOfTask(task) === 'delivery'),
      {
        nowMs: Date.now(),
        firstSeenAt: new Map(
          schedulableTasks
            .filter(task => scopeOfTask(task) === 'delivery')
            .map(task => [task.id, this.store.specFirstSeenAt?.(task.id) ?? task.createdAt ?? null])
            .filter(([, at]) => at != null),
        ),
      },
    );
    const fairnessById = new Map(fairnessAudit.map(entry => [entry.id, entry]));
    if (typeof this.store.listIncidents === 'function' && typeof this.store.recordIncident === 'function') {
      const seenStarved = new Set(
        this.store.listIncidents(projectId)
          .filter(incident => incident?.type === 'TASK_DISPATCH_STARVED')
          .map(incident => incident?.taskId),
      );
      for (const entry of fairnessAudit) {
        if (!entry.starved || seenStarved.has(entry.id)) continue;
        this.store.recordIncident({
          projectId,
          taskId: entry.id,
          type: 'TASK_DISPATCH_STARVED',
          runnableSince: new Date(entry.runnableSinceMs).toISOString(),
          waitMs: entry.waitMs,
        });
        seenStarved.add(entry.id);
      }
    }
    const orderedCandidates = orderCandidates(
      candidates,
      fairnessById,
      candidate => tierRank(candidate),
    );

    const started = [];

    for (const candidate of orderedCandidates) {
      const task = this.store.getTask(candidate.task.id);
      if (task.state !== 'READY') continue;
      // A task cooling down after a transient provider failure is not
      // dispatchable yet; START clears retryNotBefore when it runs.
      if (isInTransientCooldown(task)) continue;

      // Rebuild the task's graph from fresh durable state before claiming it.
      const graphTasks = task.flowId
        ? this.store.listTasksByFlow(projectId, task.flowId)
        : scopeOfTask(task) === 'delivery'
          ? this.store.listTasksByScope(projectId, 'delivery')
          : this.store.listAllTasks(projectId);
      const sameGraphTasks = graphTasks
        .filter(item => graphKey(item) === graphKey(task));
      const graph = buildExecutionGraph(sameGraphTasks, new Map(this.store.listAllTasks(projectId).map(t => [t.id, t.state])));
      const fresh = graph.byId.get(task.id);
      if (!graph.isRunnable(fresh)) continue;

      const controlPolicyFailure = controlTaskPolicyFailure(task);
      if (controlPolicyFailure) {
        throw new Error(`${controlPolicyFailure}: refusing to dispatch task ${task.id}`);
      }
      const policyFailure = developerTaskPolicyFailure(task, {
        // Legacy pre-v3 hand-created tasks lacked milestone metadata;
        // enforce ownership for projects whose delivery plan is compiled.
        requireMilestone: (project.deliveryPlanVersion ?? 0) > 0,
      });
      if (policyFailure) {
        throw new Error(`${policyFailure}: refusing to dispatch developer task ${task.id}`);
      }

      // Legacy stages removed 2026-12-19 (test_engineer/tester merged
      // into developer): dispatch those tasks as developer instead of
      // crashing the whole project tick on unknown role.
      const stage = (task.stage === 'test_engineer' || task.stage === 'tester')
        ? 'developer' : task.stage;
      let role;
      try { role = this.roles.get(stage); } catch { continue; }
      const spec = role.prepare({ project, task });
      if (!spec?.provider) throw new Error(`role ${task.stage} produced no provider`);
      const requirements = spec.resources ?? [];
      // While a task holds the local model, no other task's local stage
      // may start; the holder's own stages and all cloud stages proceed.
      if (!adhocOnly && requirements.includes(LOCAL_LLM_RESOURCE)
        && !localHolderIds.has(task.id) && localHolders.length >= localCap) continue;
      // Residency gate: a stage whose service is not resident waits.
      // Media work dispatches only inside its residency batch; local
      // work waits out a media residency. Cloud stages (no service
      // requirement) are unaffected either way.
      if (this.residency && !adhocOnly) {
        const neededService = serviceForRequirements(requirements);
        if (neededService === 'media') {
          if (!mediaResidency || !(mediaResidency.batchTaskIds ?? []).includes(task.id)) continue;
        } else if (neededService === 'llama' && mediaResidency) {
          continue;
        }
      }
      if (!this.resources.claim(requirements, task.id)) continue;

      const priorAttempts = (task.history ?? []).filter(entry =>
        entry?.type === 'ROLE_RESULT'
        || (entry?.type === 'SYSTEM_INTERRUPTION' && entry?.consumeAttempt !== false)
      ).length;
      const attemptId = `${projectId}:${task.id}:${task.stage}:${priorAttempts + 1}`;
      const idempotencyKey = `ariad:v2:${attemptId}`;

      try {
        this.store.updateTask(task.id, task.version, applyTaskEvent(task, 'START', {
          retryNotBefore: null,
          execution: {
            provider: spec.provider,
            externalId: null,
            attemptId,
            idempotencyKey,
            role: task.stage,
            completionProtocol: spec.completionProtocol ?? 'provider_terminal',
            protocolVersion: spec.completionProtocol === 'role_result_tool' ? 'role-result-v2' : 'provider-terminal-v1',
            projectVersion: project.activeVersion ?? project.projectVersion ?? 0,
            executionCapabilities: structuredClone(spec.executionCapabilities ?? []),
            provenance: structuredClone(spec.executionProvenance ?? {}),
            startedAt: new Date().toISOString(),
            resources: structuredClone(requirements),
            sessionPolicy: spec.sessionPolicy ?? role.sessionPolicy ?? 'fresh',
          },
        }));
      } catch (error) {
        this.resources.release(task.id);
        if (String(error?.message).includes('version conflict')) continue;
        throw error;
      }

      // A task's first local dispatch takes a hold for its pipeline
      // while a slot is free; holders keep theirs across stages.
      if (!adhocOnly && requirements.includes(LOCAL_LLM_RESOURCE)
        && !localHolderIds.has(task.id) && localHolders.length < localCap) {
        localHolders = [...localHolders, task];
        localHolderIds.add(task.id);
        try {
          const fresh = this.store.getProject(projectId);
          if (fresh && !localLlmHolderIdsOf(fresh).includes(task.id)) {
            const next = [...activeLocalLlmHolders(allTasks, fresh).map(holder => holder.id), task.id];
            this.store.updateProject?.(projectId, fresh.version, {
              localLlmHolderTaskIds: next,
              localLlmHolderTaskId: next[0] ?? null,
            });
          }
        } catch { /* a lost hold write degrades to per-attempt dispatch */ }
      }

      try {
        const provider = this.providers.get(spec.provider);
        const handle = await provider.start({
          ...spec,
          projectId,
          taskId: task.id,
          role: task.stage,
          taskKind: task.taskKind,
          scope: scopeOfTask(task),
          flowId: task.flowId ?? null,
          sessionPolicy: spec.sessionPolicy ?? role.sessionPolicy ?? 'fresh',
          attemptId,
          idempotencyKey,
        });
        const current = this.store.getTask(task.id);
        this.store.updateTask(task.id, current.version, {
          execution: {
            ...current.execution,
            externalId: handle?.externalId ?? handle?.id ?? null,
          },
        });
        started.push(task.id);
      } catch (error) {
        const current = this.store.getTask(task.id);
        const failure = error?.message ?? String(error);
        // Transient provider unavailability is an environment condition:
        // it does not consume an attempt, and the task waits out a
        // cooldown instead of burning its retries inside the provider's
        // recovery window. Only an outage that outlives the maximum
        // transient window escalates to SYSTEM_BLOCKED.
        const transient = isTransientProviderFailure(failure);
        const blocked = transient
          ? transientWindowExpired(current)
          : isNonretryableProviderFailure(failure) || systemFailureCount(current) >= 2;
        this.store.appendTaskHistory(task.id, current.version, {
          type: 'SYSTEM_INTERRUPTION',
          role: task.stage,
          failure,
          consumeAttempt: !transient,
          ...(transient ? { transient: true } : {}),
          at: new Date().toISOString(),
        }, applyTaskEvent(
          current,
          blocked ? 'BLOCK_SYSTEM_FAILURE' : 'RETRY_SYSTEM_FAILURE',
          {
            execution: null,
            retryNotBefore: transient && !blocked
              ? new Date(Date.now() + transientRetryCooldownMs()).toISOString()
              : null,
          },
        ));
        if (blocked && localHolderIds.has(task.id)) {
          localHolders = localHolders.filter(holder => holder.id !== task.id);
          localHolderIds.delete(task.id);
        }
        this.resources.release(task.id);
      }
    }

    // The task snapshot rides along so the caller (project state
    // derivation in the same reconcile pass) does not list every task
    // a second time in the same pass.
    return { started, tasks: allTasks };
  }
}

export { topologicalOrder, partitionGraphs };
