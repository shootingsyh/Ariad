import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { SQLiteV2Store, isStaleStoreViewError } from '../v2/sqlite-store.js';
import { VersionedTaskStore } from '../v2/versioned-task-store.js';
import { DbHistory, restoreDbHistory as restoreDbHistoryFiles, ensureDbHistoryHook } from '../v2/db-history.js';
import { registerBeforeReopenHook } from '../v2/store-connection.js';
import { fileURLToPath } from 'node:url';
import { RoleRegistry } from '../v2/role-registry.js';
import { ProviderRegistry } from '../v2/provider-registry.js';
import { ResourcePool, ScopedResourcePool } from '../v2/resource-pool.js';
import { localLlmCapacity, releaseLocalLlmHold, V2Scheduler } from '../v2/scheduler.js';
import { V2Supervisor } from '../v2/supervisor.js';
import { FunctionProvider } from '../v2/function-provider.js';
import { ExternalProvider, isExternalModelRef } from '../v2/external-provider.js';
import { createDefaultV2Roles } from '../v2/default-roles.js';
import { ensureTakeoverReviewState } from '../v2/takeover-gate.js';
import { determinePlanPath, PLAN_GUIDANCE } from '../v2/plan-entry.js';
import { requirementsStatus } from '../v2/project-docs.js';
import { applyTaskEvent } from '../v2/state-machine.js';
import { TASK_KINDS, openDiagnosisGate, scopeOfTask } from '../v2/control-task-policy.js';
import { diagnosisTaskView } from '../v2/system-block-diagnosis.js';
import { escalatePlatformIssue, recordPlatformGateDecision } from '../v2/platform-issue-gate.js';
import { auditTasks } from '../v2/dispatch-fairness.js';
import { CURRENT_STORAGE_VERSION } from '../v2/schema-version.js';

/**
 * Standalone Ariad execution composition for one project.
 *
 * This class deliberately owns only Ariad orchestration. The provider owns the
 * primitive role run, while SQLite, scheduling, transitions and result
 * persistence remain in Ariad.
 */
export class StandaloneProjectRuntime {
  constructor({
    project,
    provider,
    resolveRoleModel,
    resolveRoleThinkingLevel = null,
    sharedResources = new ResourcePool({ 'local-llm': localLlmCapacity(), 'local-media': 1 }),
    sourceControl = null,
    executionCapabilities = [],
    executionProvenance = {},
    incidentSink = null,
    residencyOps = null,
    codeIntelligence = null,
    onStoreFatal = null,
    storeFatalThreshold = 3,
  }) {
    if (!project?.id || !project?.workspace || !project?.stateDb) {
      throw new Error('StandaloneProjectRuntime requires project id, workspace, and stateDb');
    }
    if (!provider) throw new Error('StandaloneProjectRuntime requires a provider');
    if (typeof resolveRoleModel !== 'function') {
      throw new Error('StandaloneProjectRuntime requires resolveRoleModel(role)');
    }

    this.project = project;
    this.projectId = project.id;
    this.provider = provider;
    this.resolveRoleModel = resolveRoleModel;
    this.resolveRoleThinkingLevel = resolveRoleThinkingLevel;
    this.codeIntelligence = codeIntelligence;
    this.onStoreFatal = onStoreFatal;
    this.storeFatalThreshold = storeFatalThreshold;
    this.consecutiveStoreFailures = 0;
    this.store = new SQLiteV2Store(project.stateDb);
    this.resources = new ScopedResourcePool(sharedResources, project.id);
    this.artifactRoot = join(project.workspace, '.ariad', 'artifacts');
    this.requestSequence = 0;

    if (!this.store.getProject(project.id)) {
      this.store.createProject({
        id: project.id,
        goal: project.goal ?? null,
        spec: project.goal ?? null,
        mode: project.mode ?? 'NEW',
        sourcePath: project.sourcePath ?? null,
        workspace: project.workspace,
        pmBinding: `pm:${project.id}`,
        deliveryEnabled: false,
        versionedTree: project.versionedTree === true,
        takeoverReviewRequired: (project.mode ?? 'NEW') === 'TAKEOVER',
        projectVersion: project.projectVersion ?? 0,
        activeVersion: project.activeVersion ?? 1,
        versionHistory: [],
        storageVersion: CURRENT_STORAGE_VERSION,
      });
    }
    ensureTakeoverReviewState(this.store, project.id);
    // DB-first projects execute the prod task tree in place: swap the
    // runtime store for the de-materialized facade before any role,
    // scheduler or supervisor sees it.
    if (this.store.getProject(project.id)?.versionedTree === true) {
      this.store = new VersionedTaskStore(this.store);
    }

    // The manifest (project.json) is the source of truth for the art
    // pipeline flag, but the scheduler reads the project from the
    // store, which never receives it: set-art-pipeline writes only
    // the manifest, so the residency gate saw artPipeline as undefined
    // and the media window could never open, no matter how many
    // ART_TASKs were pending (owner rule, 2026-12-06). Sync the
    // manifest flag into the store record here, at runtime
    // construction (project start); the flag can only change while
    // the project is stopped, so every start re-syncs it.
    const manifestArtPipeline = project.artPipeline?.enabled === true ? { enabled: true } : { enabled: false };
    const storedProject = this.store.getProject(project.id);
    if (storedProject && JSON.stringify(storedProject.artPipeline ?? null) !== JSON.stringify(manifestArtPipeline)) {
      try {
        this.store.updateProject(project.id, storedProject.version, { artPipeline: manifestArtPipeline });
      } catch { /* a failed sync degrades to the next start */ }
    }
    // Same manifest->store sync for the per-project local-slot quota:
    // the scheduler reads localSlots from the store project record.
    const manifestLocalSlots = Number.isInteger(project.localSlots) && project.localSlots >= 0
      ? project.localSlots : null;
    const storedForSlots = this.store.getProject(project.id);
    if (storedForSlots && (storedForSlots.localSlots ?? null) !== manifestLocalSlots) {
      try {
        this.store.updateProject(project.id, storedForSlots.version, { localSlots: manifestLocalSlots });
      } catch { /* a failed sync degrades to the next start */ }
    }

    // db-history (opt-in per project): a session rides the shared
    // store connection; the repo's pre-commit hook drains it into
    // .ariad/db-history on every project commit.
    this.dbHistory = null;
    if (project.dbHistory?.enabled === true) {
      this.dbHistory = new DbHistory({
        dbFile: project.stateDb,
        historyDir: join(project.workspace, '.ariad', 'db-history'),
        getHandle: () => { try { return this.store.db; } catch { return null; } },
        anchor: `storage:${CURRENT_STORAGE_VERSION}`,
      });
      registerBeforeReopenHook(box => this.dbHistory?.flushForReopen(box));
      try {
        ensureDbHistoryHook({
          workspace: project.workspace,
          projectId: project.id,
          cliFile: fileURLToPath(new URL('./cli.js', import.meta.url)),
        });
      } catch { /* hook installation is best-effort */ }
    }

    const providers = new ProviderRegistry();
    providers.register(provider);
    providers.register(new FunctionProvider());
    providers.register(new ExternalProvider());
    this.providers = providers;

    const roleRegistry = new RoleRegistry();
    const roleDefinitions = createDefaultV2Roles({
      store: this.store,
      providerId: provider.id,
      completionProtocol: 'provider_terminal',
      codeProviderId: 'ariad-code',
      workspace: project.workspace,
      sourceControl,
      uxReviewEnabled: project.uxReview?.enabled === true,
      artPipelineEnabled: project.artPipeline?.enabled === true,
      debugHoldAfterPlanReview: project.debug?.holdAfterPlanReview === true,
      artifactRoot: this.artifactRoot,
      executionCapabilities,
      executionProvenance,
      codeIntelligence,
      resolveRoleExecutionMetadata: role => ({
        modelRef: this.resolveRoleModel(role === 'ux_reviewer' ? 'reviewer' : role) ?? null,
        thinkingLevel: typeof this.resolveRoleThinkingLevel === 'function'
          ? this.resolveRoleThinkingLevel(role)
          : null,
      }),
      enqueuePlanning: ({ request }) => {
        this.store.enqueuePlanningRequest({
          id: `${project.id}:replan:${Date.now()}:${++this.requestSequence}`,
          projectId: project.id,
          request,
        });
      },
      reportIssue: issue => this.openIssue(issue),
      insertTriagedFixTask: args => this.store.insertTriagedFixTask({ ...args, projectId: this.projectId, actor: 'tech_lead' }),
      projectStoreFile: this.store.filePath ?? null,
    });
    for (const [name, definition] of Object.entries(roleDefinitions)) {
      roleRegistry.register(name, definition);
    }
    this.roles = roleRegistry;

    this.scheduler = new V2Scheduler({
      store: this.store,
      roles: roleRegistry,
      providers,
      resources: this.resources,
      residency: residencyOps,
      externalArt: () => isExternalModelRef(this.resolveRoleModel('artist')),
    });
    this.supervisor = new V2Supervisor({
      store: this.store,
      providers,
      resources: this.resources,
      incidentSink,
      startDiagnosisSession: async ({ projectId, task, attemptId }) => {
        // The supervisor runs the debugger session itself; this starter
        // is the runtime's half of that arrangement (the role registry
        // and the providers live here). The session runs on the blocked
        // task itself: no diagnostic task is created or scheduled.
        const project = this.store.getProject(projectId);
        const role = roleRegistry.get('project_debugger');
        const view = diagnosisTaskView(task);
        const spec = role.prepare({ project, task: view });
        if (!spec?.provider) throw new Error('project_debugger role produced no provider');
        const requirements = spec.resources ?? [];
        if (requirements.length && !this.resources.claim(requirements, task.id)) {
          throw new Error('diagnosis session resources unavailable');
        }
        try {
          const provider = providers.get(spec.provider);
          const handle = await provider.start({
            ...spec,
            projectId,
            taskId: task.id,
            role: 'project_debugger',
            taskKind: TASK_KINDS.DIAGNOSTIC,
            scope: scopeOfTask(view),
            flowId: `diagnostic:${projectId}`,
            sessionPolicy: spec.sessionPolicy ?? role.sessionPolicy ?? 'fresh',
            attemptId,
            idempotencyKey: `ariad:v2:${attemptId}`,
          });
          return {
            provider: spec.provider,
            externalId: handle?.externalId ?? handle?.id ?? null,
            completionProtocol: spec.completionProtocol ?? 'provider_terminal',
          };
        } catch (error) {
          this.resources.release(task.id);
          throw error;
        }
      },
    });
    this.supervisor.recover(project.id);
  }

  openIssue(issue = {}) {
    const created = this.store.createIssue({
      projectId: this.projectId,
      ...structuredClone(issue),
    });
    if (created.target === 'platform' && !['CLOSED', 'REJECTED'].includes(created.state)) {
      // Platform defects are not project work: no Tech Lead triage.
      // The report escalates straight to a human gate (owner decision,
      // 2026-11-27); see src/v2/platform-issue-gate.js.
      return escalatePlatformIssue(this.store, created).issue;
    }
    if (!created.planningRequestId && !['CLOSED', 'REJECTED'].includes(created.state)) {
      const requestId = `${this.projectId}:issue:${created.fingerprint}:${++this.requestSequence}`;
      this.store.enqueuePlanningRequest({
        id: requestId,
        projectId: this.projectId,
        request: {
          purpose: 'TRIAGE_AND_ASSIGN_ISSUE',
          issueId: created.id,
          issue: created,
          instruction: 'Triage this issue against the current feature/interface ownership. Reject duplicates/non-defects; otherwise assign the repair to the correct existing owner or revise the boundary if no valid owner exists. Create/update a bounded delivery repair task and preserve issueRefs=[issueId] on that task.',
        },
        context: { sourceKind: created.source?.kind ?? 'internal', issueId: created.id },
      });
      return this.store.updateIssue(created.id, { state: 'TRIAGE_PENDING', planningRequestId: requestId });
    }
    return created;
  }

  // The single planning entrance (owner, 2026-12-19; plan-entry.js):
  // begin-iteration / replan / takeover merged. The path is chosen
  // deterministically from state - no feature tree: takeover; tree
  // with the current milestone not terminal: replan; tree with every
  // delivery task terminal: iterate - and one PLAN request carrying
  // that path is enqueued for the next planning batch. The entrance
  // itself starts no work and creates no tasks; it never stops or
  // archives the project.
  //
  // Requirements first on the takeover path: building a tree from
  // unapproved requirements deadlocks at the validation gate, so when
  // the document is not human-approved the entrance enqueues the PM
  // authoring stage instead, carrying the instruction; the PM
  // transition enqueues the PLAN request once approval stands.
  enqueuePlan({ id, instruction } = {}) {
    if (!String(instruction ?? '').trim()) throw new Error('PLAN_REQUIRES_INSTRUCTION');
    const determined = determinePlanPath({
      store: this.store, projectId: this.projectId, workspace: this.project.workspace,
    });
    const { path } = determined;
    if (path === 'takeover' && determined.existingCode) {
      // A tree reverse-engineered from existing code parks once for
      // the human at PM review (the old takeover gate, now keyed on
      // the path instead of a creation mode).
      const record = this.store.getProject(this.projectId);
      if (record && record.takeoverReviewRequired !== true) {
        try {
          this.store.updateProject(this.projectId, record.version, { takeoverReviewRequired: true });
        } catch { /* a failed flag write degrades to PM review alone */ }
      }
    }
    if (path === 'takeover' && !requirementsStatus(this.project.workspace).approved) {
      const requestId = `${this.projectId}:requirements:${id ?? Date.now()}:${++this.requestSequence}`;
      const enqueued = this.store.enqueuePlanningRequest({
        id: requestId,
        projectId: this.projectId,
        request: {
          purpose: 'REQUIREMENTS_AUTHORING',
          requestedBy: 'project-owner',
          instruction,
          planPath: path,
          existingCode: determined.existingCode,
        },
        context: { sourceKind: 'project-owner-decision', planPath: path },
      });
      return { ...enqueued, path, stage: 'requirements-authoring', determined };
    }
    const requestId = `${this.projectId}:plan:${id ?? Date.now()}:${++this.requestSequence}`;
    const enqueued = this.store.enqueuePlanningRequest({
      id: requestId,
      projectId: this.projectId,
      request: {
        purpose: 'PLAN',
        path,
        requestedBy: 'project-owner',
        instruction,
        guidance: PLAN_GUIDANCE[path],
        existingCode: determined.existingCode,
      },
      context: { sourceKind: 'project-owner-decision', planPath: path },
    });
    return { ...enqueued, path, stage: 'planning', determined };
  }

  async tick({ schedule = true, adhocOnly = false, pauseDelivery = false } = {}) {
    try {
      const result = await this.#tickOnce({ schedule, adhocOnly, pauseDelivery });
      this.consecutiveStoreFailures = 0;
      return result;
    } catch (error) {
      if (!isStaleStoreViewError(error)) throw error;
      // A store handle can go stale underneath a healthy WAL file (other
      // connections cycling the WAL): every operation then fails with a
      // stale-view error (SQLITE_IOERR, or SQLITE_MALFORMED since
      // 2026-11-22) while a fresh connection works (2026-11-01 signal
      // incident; 2026-11-02 supervisor.audit -> listTasks; 2026-11-22
      // versioned listExecTasks). Reopen the project stores once and
      // retry the tick before the failure is allowed to park the project.
      this.store.reopen?.(error);
      try {
        const result = await this.#tickOnce({ schedule, adhocOnly, pauseDelivery });
        this.consecutiveStoreFailures = 0;
        return result;
      } catch (retryError) {
        if (isStaleStoreViewError(retryError)) {
          // The reopen did not heal it - this is not a stale view.
          // Count consecutive unhealed ticks; at the threshold the host
          // is told the store is fatal (the daemon exits and a fresh
          // process takes over) instead of retrying forever.
          this.consecutiveStoreFailures += 1;
          if (this.consecutiveStoreFailures >= this.storeFatalThreshold) {
            this.onStoreFatal?.(this.projectId, retryError);
          }
        }
        throw retryError;
      }
    }
  }

  async #tickOnce({ schedule = true, adhocOnly = false, pauseDelivery = false } = {}) {
    const audit = await this.supervisor.audit(this.projectId, { adhocOnly });
    const scheduled = schedule ? await this.scheduler.tick(this.projectId, { adhocOnly, pauseDelivery }) : { started: [] };
    this.store.checkpoint();
    return { audit, scheduled, status: this.status(scheduled?.tasks) };
  }

  resumeSystemBlocked(reason = 'MANUAL_RESUME') {
    const recovered = [];
    for (const task of this.store.listTasksByStates(this.projectId, ['SYSTEM_BLOCKED'])) {
      if (task.state !== 'SYSTEM_BLOCKED') continue;
      const lastFailure = [...(task.history ?? [])]
        .reverse()
        .find(entry => entry?.type === 'SYSTEM_INTERRUPTION');
      // A planning task parked in SYSTEM_BLOCKED at the debugger stage
      // has already received the debugger's terminal diagnosis. A manual
      // resume means the operator changed the conditions (for example
      // fixed the runtime the diagnosis blamed); re-running the debugger
      // on the same evidence only repeats its verdict and re-blocks the
      // task without the repairing role ever re-running (iterprobe
      // repair-1, 2026-10-31: two manual resumes, two identical
      // diagnoses, artifacts untouched). Route those back to the tech
      // lead with fresh gate-retry and debugger-recovery budgets (the
      // recovery count is per-incident like the gate retries: leaving it
      // spent makes the in-flow debugger's next RETRY_WITH_GUIDANCE
      // terminal instead of routing back to the tech lead, 2026-12-10
      // batch-774-775); the diagnosis stays in
      // history as evidence, and if the repair fails again the ladder
      // re-engages on its own.
      const planningDebuggerBlock = task.taskKind === 'PLANNING'
        && task.stage === 'project_debugger'
        && (task.history ?? []).some(entry => entry?.type === 'PLAN_DEBUGGER_DIAGNOSIS');
      const recoveryPatch = { execution: null };
      if (planningDebuggerBlock) {
        recoveryPatch.stage = 'tech_lead';
        recoveryPatch.input = {
          ...(task.input ?? {}), planGateRetries: 0, planDebuggerRecoveryCount: 0,
        };
      }
      this.store.appendTaskHistory(task.id, task.version, {
        type: 'SYSTEM_RECOVERY',
        role: task.stage,
        reason,
        previousFailure: lastFailure?.failure ?? null,
        recoveredToStage: planningDebuggerBlock ? 'tech_lead' : task.stage,
        at: new Date().toISOString(),
      }, applyTaskEvent(task, 'RECOVER', recoveryPatch));
      this.resources.release(task.id);
      recovered.push(task.id);
    }
    return recovered;
  }

  async cancelActive(reason = 'PROJECT_STOPPED') {
    const cancelled = [];
    for (const task of this.store.listTasksByStates(this.projectId, ['WORKING'])) {
      if (task.state !== 'WORKING') continue;
      const execution = task.execution;
      if (execution?.provider && execution?.externalId) {
        const provider = this.providers.get(execution.provider);
        await provider.cancel({
          externalId: execution.externalId,
          taskId: task.id,
        });
      }
      const current = this.store.getTask(task.id);
      this.store.appendTaskHistory(current.id, current.version, {
        type: 'SYSTEM_INTERRUPTION',
        role: current.stage,
        failure: reason,
        consumeAttempt: false,
        cancelled: true,
        at: new Date().toISOString(),
      }, applyTaskEvent(current, 'CANCEL', {
        execution: null,
      }));
      this.resources.release(current.id);
      releaseLocalLlmHold(this.store, this.projectId, current.id);
      cancelled.push(current.id);
    }
    return cancelled;
  }

  submitDecision(decision) {
    const tasks = this.store.listTasksByStates(this.projectId, ['NEEDS_HUMAN', 'SYSTEM_BLOCKED']);
    const gateTask = tasks.find(item => item.state === 'NEEDS_HUMAN');
    const task = gateTask ?? tasks.find(item =>
      item.state === 'SYSTEM_BLOCKED' && openDiagnosisGate(item));
    if (!task) throw new Error('project has no pending human decision');
    const systemDiagnosis = Boolean(openDiagnosisGate(task))
      || (task.stage === 'project_debugger' && Boolean(task.input?.blockedTaskId));
    if (!gateTask && systemDiagnosis) {
      // The gate lives on the blocked task itself (supervisor-managed
      // diagnosis): the operator's decision means the blamed cause is
      // repaired, so record it and recover the task to READY in the
      // same step. Leaving it SYSTEM_BLOCKED for a follow-up manual
      // resume stranded decided tasks indefinitely (2026-12-19: two
      // artist tasks decided after the Ember catalog fix never
      // re-dispatched).
      const updated = this.store.appendTaskHistory(task.id, task.version, {
        type: 'HUMAN_DECISION',
        decision,
        at: new Date().toISOString(),
      }, applyTaskEvent(task, 'RECOVER', { execution: null, diagnosisRun: null }));
      return {
        taskId: updated.id,
        decision,
        systemDiagnosis,
        blockedTaskId: task.id,
        taskState: updated.state,
      };
    }
    const humanGate = task.taskKind === TASK_KINDS.HUMAN_GATE;
    const updated = this.store.appendTaskHistory(task.id, task.version, {
      type: 'HUMAN_DECISION',
      decision,
      at: new Date().toISOString(),
    }, applyTaskEvent(task, 'HUMAN_DECISION', {
      execution: null,
    }, { systemDiagnosis, humanGate }));
    if (humanGate) recordPlatformGateDecision(this.store, task, decision);
    return {
      taskId: updated.id,
      decision,
      systemDiagnosis,
      blockedTaskId: systemDiagnosis ? task.input?.blockedTaskId ?? null : null,
      taskState: updated.state,
    };
  }


  // External queue: tasks parked on the external provider awaiting an
  // operator submission, plus READY tasks whose stage is bound
  // external but not yet dispatched. Same shape for any role - the
  // contract and the latest reviewer rejection ride along when the
  // task carries them, so the operator can produce without digging
  // through the store.
  externalQueue() {
    const tasks = this.store.listTasksByStates(this.projectId, ['READY', 'WORKING'])
      .filter(task => task.execution?.provider === 'external'
        || (task.state === 'READY' && isExternalModelRef(this.resolveRoleModel(task.stage))));
    return {
      queue: tasks.map(task => {
        const rejection = [...(task.history ?? [])].reverse().find(entry =>
          entry?.type === 'ROLE_RESULT' && entry?.outcome === 'NOT_PASS');
        return {
          taskId: task.id,
          title: task.title ?? null,
          taskKind: task.taskKind,
          stage: task.stage,
          state: task.state,
          mediaType: task.mediaType ?? task.contract?.mediaType ?? null,
          contract: task.contract ?? task.input?.contract ?? null,
          acceptanceCriteria: task.acceptanceCriteria ?? [],
          execution: task.execution
            ? { provider: task.execution.provider, attemptId: task.execution.attemptId, startedAt: task.execution.startedAt ?? null }
            : null,
          latestRejection: rejection
            ? { role: rejection.role, summary: rejection.summary ?? '', result: rejection.result ?? null, completedAt: rejection.completedAt ?? null }
            : null,
        };
      }),
    };
  }

  // Complete a parked external execution with operator-produced
  // artifacts. Records the same ROLE_RESULT the supervisor writes for
  // a provider-terminal completion - same shape, same history, same
  // result-executor routing - which for an operatorSubmit ART_TASK
  // accepts the work directly (DONE, no art_reviewer; owner rule
  // 2026-12-19) - so no parallel protocol exists.
  externalSubmit(taskId, { summary = '', artifacts = [] } = {}) {
    const task = this.store.getTask(taskId);
    if (!task || task.projectId !== this.projectId) throw new Error(`unknown task: ${taskId}`);
    if (task.state !== 'WORKING' || task.execution?.provider !== 'external') {
      throw new Error(`task ${taskId} is not parked on the external provider (state=${task.state}, provider=${task.execution?.provider ?? 'none'}); wait for dispatch first`);
    }
    if (!String(summary).trim()) throw new Error('external-submit requires a summary (include provenance: tool/model/prompt)');
    if (!Array.isArray(artifacts) || artifacts.length === 0) {
      throw new Error('external-submit requires at least one --artifact path');
    }
    const workspace = resolve(this.project.workspace);
    const checked = artifacts.map(artifact => {
      const absolute = resolve(workspace, String(artifact));
      const rel = relative(workspace, absolute);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`artifact outside project workspace: ${artifact}`);
      }
      if (!existsSync(absolute)) throw new Error(`artifact does not exist: ${artifact}`);
      return rel;
    });
    const updated = this.store.appendTaskHistory(task.id, task.version, {
      type: 'ROLE_RESULT',
      role: task.stage,
      outcome: 'PASS',
      summary: String(summary),
      keyPoints: [],
      artifacts: checked,
      result: {
        operatorSubmit: true,
        submittedBy: this.resolveRoleModel(task.stage) ?? 'external',
        attemptId: task.execution.attemptId ?? null,
      },
      executionContext: null,
      completedAt: new Date().toISOString(),
    }, applyTaskEvent(task, 'COMPLETE', {
      execution: null,
      artifacts: [...(task.artifacts ?? []), ...checked],
    }));
    this.resources.release(task.id);
    return { taskId: updated.id, state: updated.state, stage: updated.stage, artifacts: checked };
  }

  status(tasks = null) {
    // The tick passes the scheduler's task snapshot from this same pass;
    // listing again here re-parsed the whole ledger a second time per
    // pass. Standalone callers (CLI status) omit it and list fresh.
    tasks ??= this.store.listAllTasks(this.projectId);
    const project = this.store.getProject(this.projectId);
    // Dispatch fairness (SRPG 2026-11-14): READY conflates three states —
    // runnable and queued, blocked on unfinished dependencies, and
    // runnable-but-starved. Name the latter two so the watch and the
    // operator stop reading a synthetic READY as real progress.
    const fairnessAudit = auditTasks(
      tasks.filter(task => scopeOfTask(task) === 'delivery'),
      {
        nowMs: Date.now(),
        firstSeenAt: new Map(
          tasks
            .filter(task => scopeOfTask(task) === 'delivery')
            .map(task => [task.id, this.store.specFirstSeenAt?.(task.id) ?? task.createdAt ?? null])
            .filter(([, at]) => at != null),
        ),
      },
    );
    return {
      projectId: this.projectId,
      deliveryEnabled: project?.deliveryEnabled === true,
      storageVersion: project?.storageVersion ?? 1,
      tasks: {
        total: tasks.length,
        ready: tasks.filter(task => task.state === 'READY').length,
        working: tasks.filter(task => task.state === 'WORKING').length,
        resultReady: tasks.filter(task => task.state === 'RESULT_READY').length,
        done: tasks.filter(task => task.state === 'DONE').length,
        blocked: tasks.filter(task => task.state === 'SYSTEM_BLOCKED').length,
        needsHuman: tasks.filter(task => task.state === 'NEEDS_HUMAN').length,
      },
      activeTasks: tasks
        .filter(task => !['DONE', 'SKIPPED', 'OBSOLETE'].includes(task.state))
        .map(task => ({ id: task.id, stage: task.stage, state: task.state })),
      starvedTasks: fairnessAudit
        .filter(entry => entry.starved)
        .map(entry => ({ id: entry.id, runnableSinceMs: entry.runnableSinceMs, waitMs: entry.waitMs })),
      blockedTasks: fairnessAudit
        .filter(entry => !entry.runnable && entry.blockedBy.length > 0)
        .map(entry => ({ id: entry.id, blockedBy: entry.blockedBy })),
    };
  }

  captureDbHistory() {
    if (!this.dbHistory) return { captured: false, reason: 'db-history is not enabled for this project' };
    return this.dbHistory.capture();
  }

  restoreDbHistory() {
    if (!this.dbHistory) throw new Error('db-history is not enabled for this project');
    const stamp = new Date().toISOString().replaceAll(':', '').replaceAll('.', '');
    const target = join(this.project.workspace, '.ariad', 'db-history', `restored-${stamp}.db`);
    return restoreDbHistoryFiles(this.dbHistory.historyDir, target);
  }

  close() {
    try { this.dbHistory?.capture(); } catch { /* best-effort */ }
    this.codeIntelligence?.close?.();
    this.store.close();
  }
}
