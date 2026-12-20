import { VersionedStore, DELIVERY_KINDS } from './versioned-store.js';
import { scopeOfTask } from './control-task-policy.js';
import { ariadStateDbRefInTask } from './state-db-refs.js';
import { resolveReplannedTasks } from './replan-resolution.js';
import { resolveTriagedFixPlacement, assertNoInsertionCycle, TERMINAL_TASK_STATES } from './triaged-fix.js';

// De-materialized task store for DB-first (versionedTree) projects
// (owner model, 2026-10-31). Two trees, one store file:
// - the FEATURE tree (contracts in the versioned store) is the reference
//   SoT and is never executed;
// - the MILESTONE/task tree lives as versioned specs (draft -> prod);
// - the scheduler executes the prod task tree directly: this facade
//   presents the runtime store's task interface, but delivery tasks are
//   read as prod spec joined with their exec record (VersionedStore
//   .effectiveTasks) and written to the exec record only. No spec is
//   ever copied into the runtime task table.
// Planning/control tasks, the project record, planning requests and
// issues remain in the runtime store - that is control-plane machinery,
// not a copy of the plan. Anything not implemented here is delegated to
// the runtime store via the Proxy fallback.
//
// insertTriagedFixTask is implemented on the facade: a triaged fix
// lands as an embedded exec record in the current milestone's task
// list, like any other delivery task (owner model, 2026-12-19).
const SPEC_OWNED_FIELDS = new Set([
  'taskKind', 'title', 'intent', 'parentId', 'dependsOn', 'interfaceIds',
  'featureId', 'checkIds', 'executionMode', 'acceptanceCriteria', 'testStrategy',
  'logicalRefs', 'milestoneId', 'unifiedTaskSchemaVersion', 'insertedDependsOn',
]);

export class VersionedTaskStore {
  constructor(runtimeStore) {
    if (!runtimeStore?.filePath) throw new Error('VersionedTaskStore requires a runtime store with filePath');
    this.runtime = runtimeStore;
    this.versioned = new VersionedStore(runtimeStore.filePath);
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop in target) {
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        const delegated = target.runtime[prop];
        return typeof delegated === 'function' ? delegated.bind(target.runtime) : delegated;
      },
      set(target, prop, value) {
        if (prop in target) { target[prop] = value; return true; }
        target.runtime[prop] = value;
        return true;
      },
    });
  }

  get filePath() { return this.runtime.filePath; }
  get db() { return this.runtime.db; }

  close() {
    try { this.versioned.close(); } catch { /* already closed */ }
  }

  reopen(reason) {
    // One shared connection underneath: the runtime store's reopen
    // re-establishes it for both sides; the versioned side only drops
    // its memoized views and re-syncs to the new handle.
    try { this.runtime.reopen(reason); } finally { this.versioned.refresh(); }
  }

  specFirstSeenAt(taskId) {
    return this.versioned.specFirstSeenAt(taskId);
  }

  featureDepths(projectId) {
    return this.versioned.featureDepths();
  }

  #effectiveById() {
    return new Map(this.versioned.effectiveTasks().map(t => [t.id, t]));
  }

  #isVersionedTask(id) {
    return this.#effectiveById().has(id);
  }

  getTask(id) {
    const eff = this.#effectiveById().get(id);
    if (eff) return eff;
    return this.runtime.getTask(id);
  }

  // Same query surface as the runtime store: no generic listTasks.
  listTasksByStates(projectId, states) {
    return this.#list(projectId, { states });
  }

  listTasksByFlow(projectId, flowId) {
    return this.#list(projectId, { flowId });
  }

  listTasksByScope(projectId, scope) {
    return this.#list(projectId, { scope });
  }

  listAllTasks(projectId) {
    return this.#list(projectId, { all: true });
  }

  listHumanDecisions(projectId) {
    return this.runtime.listHumanDecisions(projectId);
  }

  #list(projectId, filter) {
    const merged = new Map();
    const runtimeTasks = filter.all === true
      ? this.runtime.listAllTasks(projectId)
      : filter.states ? this.runtime.listTasksByStates(projectId, filter.states)
        : filter.flowId ? this.runtime.listTasksByFlow(projectId, filter.flowId)
          : this.runtime.listTasksByScope(projectId, filter.scope);
    for (const task of runtimeTasks) merged.set(task.id, task);
    for (const task of this.versioned.effectiveTasks()) {
      if (task.projectId === projectId) merged.set(task.id, task);
    }
    return [...merged.values()].filter(task => {
      if (Array.isArray(filter.states) && filter.states.length > 0 && !filter.states.includes(task.state)) return false;
      if (filter.scope && scopeOfTask(task) !== filter.scope) return false;
      if (filter.flowId && task.flowId !== filter.flowId) return false;
      return true;
    });
  }

  createTask(task) {
    if (scopeOfTask(task) === 'delivery') {
      if (this.getTask(task.id)) throw new Error(`task id already exists: ${task.id}`);
      this.versioned.upsertExecTask(structuredClone(task), { embedded: true });
      return this.getTask(task.id);
    }
    return this.runtime.createTask(task);
  }

  updateTask(id, expectedVersion, patch) {
    const eff = this.#effectiveById().get(id);
    if (!eff) return this.runtime.updateTask(id, expectedVersion, patch);
    if (eff.version !== expectedVersion) throw new Error(`task version conflict: ${id}`);
    const execPatch = {};
    for (const [key, value] of Object.entries(structuredClone(patch ?? {}))) {
      if (SPEC_OWNED_FIELDS.has(key)) continue;
      if (['id', 'projectId', 'version', 'updatedAt', 'specMissing'].includes(key)) continue;
      execPatch[key] = value;
    }
    const existing = this.versioned.getExecTask(id);
    if (existing) {
      this.versioned.updateExecTask(id, execPatch);
    } else {
      // A spec task with no exec record reports version 1; seed the
      // record first so this write lands at version 2 and optimistic
      // concurrency keeps the runtime store's semantics.
      this.versioned.upsertExecTask({ id, projectId: eff.projectId }, { embedded: false });
      this.versioned.updateExecTask(id, execPatch);
    }
    return this.getTask(id);
  }

  appendTaskHistory(id, expectedVersion, entry, patch = {}) {
    if (!this.#isVersionedTask(id)) return this.runtime.appendTaskHistory(id, expectedVersion, entry, patch);
    const current = this.getTask(id);
    if (!current) throw new Error(`unknown task: ${id}`);
    if (current.version !== expectedVersion) throw new Error(`task version conflict: ${id}`);
    return this.updateTask(id, expectedVersion, {
      ...patch,
      history: [...(current.history ?? []), structuredClone(entry)],
    });
  }

  // Triaged fix (owner model, 2026-12-19): the fix is a general
  // delivery task inserted into the current milestone's task list as
  // an embedded exec record - no issue queue, no queue field. The TL
  // decides where it lands: beforeTaskIds targets that have not
  // finished gain the fix as a prerequisite (spec tasks record the
  // edge as insertedDependsOn on their exec record, so the spec's own
  // dependsOn stays version-owned; effectiveTasks unions the two).
  // Milestone/feature placement follows triaged-fix.js.
  insertTriagedFixTask({ projectId, issueId, actor, task, beforeTaskIds = [] }) {
    if (actor !== 'tech_lead') throw new Error('FIX_TASK_REQUIRES_TECH_LEAD');
    if (!this.runtime.getProject(projectId)) throw new Error('unknown project');
    const issue = this.runtime.getIssue(issueId);
    if (!issue || issue.projectId !== projectId) throw new Error('unknown project issue');
    if (['RESOLVED', 'CLOSED', 'REJECTED', 'DUPLICATE'].includes(issue.state)) throw new Error('issue is closed');
    if (!task?.id || (task.taskKind != null && !DELIVERY_KINDS.includes(task.taskKind))) throw new Error('delivery fix task id required');
    const stateDbRef = ariadStateDbRefInTask(task);
    if (stateDbRef) throw new Error(`fix task targets the Ariad state database (${stateDbRef}) - delivery tasks change project files only; task and plan data are changed by the Tech Lead via ariad_tree_patch`);
    if (!Array.isArray(beforeTaskIds) || new Set(beforeTaskIds).size !== beforeTaskIds.length) throw new Error('invalid insertion targets');
    if (this.getTask(task.id)) throw new Error('fix task id already exists');
    for (const dep of task.dependsOn ?? []) {
      if (dep === task.id) throw new Error('fix task cannot depend on itself');
      if (!this.getTask(dep)) throw new Error(`unknown dependency: ${dep}`);
    }
    const beforeTasks = beforeTaskIds.map(id => {
      if (id === task.id) throw new Error('fix task cannot be inserted before itself');
      const target = this.getTask(id);
      if (!target || target.projectId !== projectId) throw new Error(`unknown insertion target: ${id}`);
      return target;
    });
    const placement = resolveTriagedFixPlacement({
      task, beforeTasks, deliveryTasks: this.listTasksByScope(projectId, 'delivery'),
    });
    assertNoInsertionCycle({
      fixId: task.id, fixDependsOn: task.dependsOn ?? [],
      parentId: placement.parentId, beforeTasks, allTasks: this.listAllTasks(projectId),
    });
    const refs = [...new Set([...(task.issueRefs ?? []), issueId])];
    const { queue: _queue, ownerMilestoneId: _om, ownerFeatureId: _of, ...taskSpec } = structuredClone(task);
    const { queue: _inputQueue, ...taskInput } = taskSpec.input ?? {};
    const fix = {
      ...taskSpec, projectId,
      taskKind: task.taskKind ?? 'FEATURE_TASK', issueRefs: refs,
      parentId: placement.parentId, milestoneId: placement.milestoneId,
      featureId: placement.featureId, checkIds: placement.checkIds,
      stage: task.stage ?? (task.taskKind === 'ART_TASK' ? 'artist' : 'developer'), state: task.state ?? 'READY', execution: task.execution ?? null,
      input: { ...taskInput, issueRefs: refs },
      history: [...(task.history ?? []), { type: 'TL_INSERT_FIX_TASK', issueId, milestoneId: placement.milestoneId, insertedBefore: beforeTaskIds, at: new Date().toISOString() }],
    };
    const entryStage = fix.taskKind === 'ART_TASK' ? 'artist' : 'developer';
    if (fix.state !== 'READY' || fix.stage !== entryStage || fix.execution) throw new Error(`fix task must start READY/${entryStage}`);
    const created = this.createTask(fix);
    for (const target of beforeTasks) {
      if (TERMINAL_TASK_STATES.has(target.state)) continue;
      this.#wireInsertedPrerequisite(target, fix.id);
    }
    const assignedTaskIds = [...new Set([...(issue.assignedTaskIds ?? []), fix.id])];
    this.runtime.updateIssue(issueId, {
      state: 'ASSIGNED', assignedTaskIds,
      triage: { ...(issue.triage ?? {}), disposition: 'ASSIGNED', decidedBy: 'tech_lead', insertedBefore: beforeTaskIds },
    });
    return created;
  }

  // Record fixId as a prerequisite of target, wherever target lives:
  // an embedded exec task or a runtime task takes a plain dependsOn;
  // a spec task takes insertedDependsOn on its exec record (seeded
  // with the effective execution face when none exists yet).
  #wireInsertedPrerequisite(target, fixId) {
    const exec = this.versioned.getExecTask(target.id);
    if (exec?.embedded) {
      const dependsOn = [...new Set([...(target.dependsOn ?? []), fixId])];
      this.versioned.updateExecTask(target.id, { dependsOn });
      return;
    }
    if (this.#isVersionedTask(target.id)) {
      const insertedDependsOn = [...new Set([...(exec?.data?.insertedDependsOn ?? []), fixId])];
      if (exec) {
        this.versioned.updateExecTask(target.id, { insertedDependsOn });
      } else {
        this.versioned.upsertExecTask({
          id: target.id, projectId: target.projectId, insertedDependsOn,
          state: target.state, stage: target.stage,
          history: target.history ?? [], execution: target.execution ?? null,
          artifacts: target.artifacts ?? null,
        }, { embedded: false });
      }
      return;
    }
    const fresh = this.runtime.getTask(target.id);
    const dependsOn = [...new Set([...(fresh.dependsOn ?? []), fixId])];
    this.runtime.updateTask(target.id, fresh.version, { dependsOn });
  }

  // Same rule as the runtime store, evaluated over the merged task view
  // so fixes living as embedded exec records resolve their issues when
  // they finish.
  reconcileAssignedIssues(projectId) {
    const resolved = [];
    for (const issue of this.runtime.listIssues(projectId, { states: ['ASSIGNED'] })) {
      const ids = issue.assignedTaskIds ?? [];
      if (ids.length === 0) continue;
      if (!ids.every(id => this.getTask(id)?.state === 'DONE')) continue;
      this.runtime.updateIssue(issue.id, {
        state: 'RESOLVED',
        resolution: { kind: 'ASSIGNED_TASKS_DONE', taskIds: [...ids], at: new Date().toISOString() },
      });
      resolved.push(issue.id);
    }
    return resolved;
  }

  // Planning-batch completion: the runtime store settles the batch in
  // its own tables (request states, issue bookkeeping); the facade then
  // resolves any debugger-requested task replans against the merged
  // spec+exec view, so a task parked in WAITING_REPLAN is obsoleted when
  // the split replaced it or returns to READY when its spec survived
  // (see replan-resolution.js).
  completePlanningBatch(projectId, batchId) {
    const batch = this.runtime.completePlanningBatch(projectId, batchId);
    resolveReplannedTasks(this, projectId, batch);
    return batch;
  }

  // Composite executor routes, composed over the routed primitives (the
  // runtime store's own versions transact inside its task table only;
  // here the two sides share one file but not one transaction - the
  // same atomicity the promotion path always had).
  applyExecutorBlockedRoute({ taskId, expectedVersion, patch, transitionHistory, blockedRoute, planningRequest = null }) {
    if (!blockedRoute?.taskId || blockedRoute.taskId === taskId) throw new Error('invalid blocked task route');
    const blocked = this.getTask(blockedRoute.taskId);
    if (!blocked) throw new Error(`unknown blocked task: ${blockedRoute.taskId}`);
    const current = this.getTask(taskId);
    if (!current || current.version !== expectedVersion) throw new Error(`task version conflict: ${taskId}`);
    if (blocked.projectId !== current.projectId) throw new Error('cross-project debugger route');
    if (current.input?.blockedTaskId !== blocked.id) throw new Error('debugger blocked task mismatch');
    if (current.stage !== 'project_debugger' || current.state !== 'RESULT_READY') throw new Error('debugger not ready to route');
    if (blocked.state !== 'SYSTEM_BLOCKED') throw new Error('blocked task is not system blocked');
    const updatedBlocked = this.appendTaskHistory(blocked.id, blocked.version, blockedRoute.history, blockedRoute.patch);
    let updated = this.updateTask(taskId, expectedVersion, patch);
    if (transitionHistory) updated = this.appendTaskHistory(taskId, updated.version, transitionHistory);
    if (planningRequest) this.runtime.enqueuePlanningRequest({ ...planningRequest, projectId: current.projectId });
    return { task: updated, blockedTask: updatedBlocked };
  }

  applyExecutorPlanningRequest({ taskId, expectedVersion, patch, transitionHistory, planningRequest, skipTaskIds = [] }) {
    if (!planningRequest?.id) throw new Error('missing executor planning request');
    const current = this.getTask(taskId);
    if (!current || current.version !== expectedVersion) throw new Error(`task version conflict: ${taskId}`);
    let updated = this.updateTask(taskId, expectedVersion, patch);
    if (transitionHistory) updated = this.appendTaskHistory(taskId, updated.version, transitionHistory);
    this.runtime.enqueuePlanningRequest({ ...planningRequest, projectId: current.projectId });
    for (const id of skipTaskIds) {
      const skipped = this.getTask(id);
      if (skipped && skipped.projectId !== current.projectId) throw new Error('cross-project skipped task');
      if (skipped?.state === 'READY') this.updateTask(id, skipped.version, { state: 'SKIPPED', execution: null });
    }
    return updated;
  }
}
