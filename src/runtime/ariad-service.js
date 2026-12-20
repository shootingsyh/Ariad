import { existsSync } from 'node:fs';

import { ResourcePool } from '../v2/resource-pool.js';
import { localLlmCapacity } from '../v2/scheduler.js';
import { ReconcileTrigger } from '../v2/reconcile-trigger.js';
import { SQLiteReconcileSignal } from '../v2/sqlite-reconcile-signal.js';
import { FileReconcileWake } from '../v2/file-reconcile-wake.js';
import { SQLiteV2Store } from '../v2/sqlite-store.js';
import { VersionedTaskStore } from '../v2/versioned-task-store.js';
import { VersionedStore } from '../v2/versioned-store.js';
import { requirementsStatus } from '../v2/project-docs.js';
import { isAdhocAnalysis, openDiagnosisGate } from '../v2/control-task-policy.js';
import { requireCompleteRoleModels, requiredModelRoles } from './role-models.js';
import { MemoryCurator } from './memory-curator.js';
import { StandaloneProjectRuntime } from './standalone-project-runtime.js';
import { PROJECT_CONTROL_MACHINE, deriveProjectExecutionState } from '../v2/state-machine.js';
import {
  createProjectCodeIntelligence,
  inspectProjectCodeCapabilities,
  requireRuntimeDependencies,
} from './code-intelligence/project-capabilities.js';
import { join } from 'node:path';
import { restoreDbHistory as restoreDbHistoryFiles } from '../v2/db-history.js';
import { provisionProjectComfyui } from './comfyui-provisioning.js';

export class AriadService {
  constructor({
    manager,
    provider,
    logger = null,
    sharedResources = new ResourcePool({ 'local-llm': localLlmCapacity(), 'local-media': 1 }),
    reconcileWakePath = null,
    safetyIntervalMs = 10 * 60 * 1000,
    onProjectEvent = null,
    onStoreFatal = null,
    memoryCurator = null,
    residencyOps = null,
  }) {
    if (!manager) throw new Error('AriadService requires manager');
    if (!provider) throw new Error('AriadService requires provider');
    this.manager = manager;
    this.provider = provider;
    this.logger = logger;
    this.sharedResources = sharedResources;
    this.onProjectEvent = onProjectEvent;
    this.onStoreFatal = onStoreFatal;
    this.memoryCurator = memoryCurator ?? (provider?.id === 'pi-agent-session' ? new MemoryCurator({ provider, logger }) : null);
    this.residencyOps = residencyOps;
    this.runtimes = new Map();
    this.signals = new Map();
    this.codeCapabilities = new Map();

    this.externalWake = reconcileWakePath
      ? new FileReconcileWake(reconcileWakePath, {
          onError: error => this.logger?.warn?.(
            `Ariad cross-process wake failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        })
      : null;

    this.trigger = new ReconcileTrigger({
      reconcile: () => this.reconcile(),
      readGeneration: () => this.readGeneration(),
      safetyIntervalMs,
      onError: error => this.logger?.error?.(
        `Ariad reconcile failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
      ),
    });
  }

  signalFor(project) {
    if (!project?.stateDb || !existsSync(project.stateDb)) return null;
    let signal = this.signals.get(project.id);
    if (!signal) {
      signal = new SQLiteReconcileSignal(project.stateDb);
      this.signals.set(project.id, signal);
    }
    return signal;
  }

  readGeneration() {
    let generation = 0;
    for (const project of this.manager.list()) {
      try {
        generation += this.signalFor(project)?.read() ?? 0;
      } catch (error) {
        // One project's unreadable state DB must not starve every other
        // project: ReconcileTrigger reads the summed generation BEFORE it
        // runs reconcile(), so a throw here used to block the whole daemon
        // (2026-11-01: one signal's disk I/O error froze all projects,
        // including a healthy SRPG whose plan result was already in).
        this.logger?.warn?.(
          `Ariad reconcile signal unreadable for project ${project.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return generation;
  }

  wake(reason = 'event') {
    const accepted = this.trigger.wake(reason);
    if (!accepted) this.externalWake?.emit(reason);
    return accepted;
  }

  async start() {
    this.externalWake?.start(() => this.trigger.wake('external-process'));
    await this.reconcile();
    this.trigger.start();
  }

  async stop() {
    this.externalWake?.stop();
    this.trigger.stop();
    for (const signal of this.signals.values()) signal.close();
    this.signals.clear();
    for (const runtime of this.runtimes.values()) runtime.close();
    this.runtimes.clear();
    await this.memoryCurator?.close?.();
    await this.provider.close?.();
  }

  runtimeFor(project) {
    let runtime = this.runtimes.get(project.id);
    if (!runtime) {
      const capabilities = this.codeCapabilities.get(project.id)
        ?? inspectProjectCodeCapabilities(project.workspace);
      this.codeCapabilities.set(project.id, capabilities);
      const codeIntelligence = createProjectCodeIntelligence(project, capabilities);
      runtime = new StandaloneProjectRuntime({
        project,
        provider: this.provider,
        sharedResources: this.sharedResources,
        codeIntelligence,
        resolveRoleModel: role => this.manager.status(project.id).roleModels?.[role] ?? null,
        onStoreFatal: this.onStoreFatal,
        residencyOps: this.residencyOps,
      });
      this.runtimes.set(project.id, runtime);
    }
    return runtime;
  }

  list() {
    return this.manager.list().map(project => this.status(project.id));
  }

  status(name) {
    const project = this.manager.status(name);
    const runtime = this.runtimes.get(project.id);
    if (runtime) return {
      ...project,
      runtime: 'standalone',
      codeCapabilities: this.codeCapabilities.get(project.id) ?? null,
      ...runtime.status(),
    };

    if (project.stateDb && existsSync(project.stateDb)) {
      const rawStore = new SQLiteV2Store(project.stateDb);
      const durableProject = rawStore.getProject(project.id);
      // DB-first projects hold their delivery tasks as versioned specs,
      // not runtime rows - read them through the de-materialized facade.
      const store = durableProject?.versionedTree === true ? new VersionedTaskStore(rawStore) : rawStore;
      try {
        const tasks = store.listAllTasks(project.id);
        return {
          ...project,
          runtime: 'standalone',
          codeCapabilities: this.codeCapabilities.get(project.id) ?? null,
          storageVersion: durableProject?.storageVersion ?? 1,
          tasks: {
            total: tasks.length,
            ready: tasks.filter(task => task.state === 'READY').length,
            working: tasks.filter(task => task.state === 'WORKING').length,
            resultReady: tasks.filter(task => task.state === 'RESULT_READY').length,
            done: tasks.filter(task => task.state === 'DONE').length,
            blocked: tasks.filter(task => task.state === 'SYSTEM_BLOCKED').length,
            needsHuman: tasks.filter(task => task.state === 'NEEDS_HUMAN' || openDiagnosisGate(task)).length,
          },
        };
      } finally {
        if (store !== rawStore) store.close();
        rawStore.close();
      }
    }
    return { ...project, runtime: 'standalone', codeCapabilities: this.codeCapabilities.get(project.id) ?? null };
  }

  async ensureRunning(name, audit = {}) {
    const current = this.manager.status(name);
    requireCompleteRoleModels(current.roleModels ?? {}, {
      roles: requiredModelRoles({
        artistEnabled: current.features?.artist?.enabled !== false,
        artPipelineEnabled: current.artPipeline?.enabled === true,
      }),
    });
    requireRuntimeDependencies();
    this.codeCapabilities.set(current.id, inspectProjectCodeCapabilities(current.workspace));
    const project = this.manager.setDesiredState(
      name,
      PROJECT_CONTROL_MACHINE.resolve(current.desiredState, 'START'),
      { ...audit, action: 'START' },
    );
    if (['FAILED', 'SUCCEEDED'].includes(project.executionState)) {
      this.manager.setExecutionState(name, 'IDLE');
    }
    // An empty NEW project enters regular planning; only PM may authorize delivery.
    // Born-DB-first projects are versioned from creation: the versioned
    // branch below owns their first planning request.
    if (project.mode === 'NEW') {
      const store = this.runtimeFor(project).store;
      if (store.getProject(project.id)?.versionedTree !== true
        && store.listAllTasks(project.id).length === 0 && store.listPlanningRequests(project.id).length === 0) {
        store.enqueuePlanningRequest({
          id: `initial-plan:${project.id}`,
          projectId: project.id,
          request: { purpose: 'INITIAL_PLAN', instruction: project.goal || 'Plan and deliver the requested project.' },
          context: { bootstrap: true },
        });
      }
    }
    // A DB-first project fresh from begin-iteration has an empty store
    // and no production version yet: starting it enters version
    // planning whatever its mode (the NEW-only rule above predates
    // iteration; an iterated TAKEOVER project otherwise sits idle).
    {
      const store = this.runtimeFor(project).store;
      const record = store.getProject(project.id);
      if (record?.versionedTree === true
        && store.listAllTasks(project.id).length === 0
        && store.listPlanningRequests(project.id).length === 0) {
        const versioned = new VersionedStore(store.filePath);
        let prod = null;
        try { prod = versioned.getProdVersion(); } finally { versioned.close(); }
        if (!prod) {
          // Requirements first (design 2026-10-31; owner model
          // 2026-12-19: feature docs are generated FROM requirements):
          // when the requirements document is not human-approved, the
          // iteration starts with the PM authoring stage;
          // decomposition is enqueued only after that stage completes
          // against the approved document. This must not require the
          // docs regime to be adopted already - a brand-new project
          // has no docs yet, and letting the feature pass create them
          // first deadlocks decompose at the requirements gate.
          if (!requirementsStatus(project.workspace).approved) {
            store.enqueuePlanningRequest({
              id: `requirements:${project.id}`,
              projectId: project.id,
              request: { purpose: 'REQUIREMENTS_AUTHORING', instruction: record.goal || 'Author the version requirements document (describing the product as it actually stands today, carried forward, with the new requirements folded in), and obtain human approval.' },
              context: { bootstrap: true, iteration: true },
            });
          } else {
            store.enqueuePlanningRequest({
              id: `initial-plan:${project.id}`,
              projectId: project.id,
              request: { purpose: 'INITIAL_PLAN', instruction: record.goal || 'Plan the project version from the approved requirements.' },
              context: { bootstrap: true, iteration: true },
            });
          }
        }
      }
    }
    this.wake('running');
    return this.status(name);
  }

  async ensurePaused(name, audit = {}) {
    const current = this.manager.status(name);
    if (current.desiredState === 'STOPPED') {
      throw new Error(`project ${current.id} is STOPPED; start or resume it before pausing`);
    }
    this.manager.setDesiredState(
      name,
      PROJECT_CONTROL_MACHINE.resolve(current.desiredState, 'PAUSE'),
      { ...audit, action: audit.action === 'SOFT_STOP' ? 'SOFT_STOP' : 'PAUSE' },
    );
    this.wake('paused');
    return this.status(name);
  }

  async ensureResumed(name, audit = {}) {
    const current = this.manager.status(name);
    requireCompleteRoleModels(current.roleModels ?? {}, {
      roles: requiredModelRoles({
        artistEnabled: current.features?.artist?.enabled !== false,
        artPipelineEnabled: current.artPipeline?.enabled === true,
      }),
    });
    requireRuntimeDependencies();
    this.codeCapabilities.set(current.id, inspectProjectCodeCapabilities(current.workspace));
    this.manager.setDesiredState(
      name,
      PROJECT_CONTROL_MACHINE.resolve(current.desiredState, 'RESUME'),
      { ...audit, action: 'RESUME' },
    );
    // Recovery of system-blocked tasks is a task-level affair (owner
    // decision 2026-12-06): a resume recovers whatever tasks are
    // blocked, independent of the project execution-state label, which
    // no longer derives from blocked tasks. A stale FAILED label left
    // by a reconcile-loop failure still resets to IDLE on recovery.
    const runtime = this.runtimeFor(this.manager.status(name));
    const recoveredTasks = runtime.resumeSystemBlocked('MANUAL_RESUME');
    if (recoveredTasks.length && current.executionState === 'FAILED') {
      this.manager.setExecutionState(name, 'IDLE');
    }
    this.wake('resumed');
    return { ...this.status(name), recoveredTasks };
  }

  async ensureStopped(name, audit = {}) {
    const current = this.manager.status(name);
    const project = this.manager.setDesiredState(
      name,
      PROJECT_CONTROL_MACHINE.resolve(current.desiredState, 'STOP'),
      { ...audit, action: 'STOP' },
    );
    const runtime = this.runtimes.get(project.id);
    let cancelledTasks = [];
    if (runtime) {
      cancelledTasks = await runtime.cancelActive('PROJECT_STOPPED');
      runtime.close();
      this.runtimes.delete(project.id);
    }
    this.wake('stopped');
    return { ...this.status(name), cancelledTasks };
  }

  deriveExecutionState(runtime, tasks = null) {
    tasks ??= runtime.store.listAllTasks(runtime.projectId);
    const hasPlanning = runtime.store.hasUnplannedPlanningRequests(runtime.projectId);
    return deriveProjectExecutionState({ tasks, hasPlanning });
  }

  createOperatorAnalysis(name, { id, instruction }) {
    const project = this.manager.status(name);
    const runtime = this.runtimeFor(project);
    const task = runtime.store.createAdhocAnalysis({
      projectId: project.id,
      id,
      requestedBy: 'operator',
      instruction,
    });
    this.wake('operator-adhoc-analysis');
    return { projectId: project.id, taskId: task.id, taskKind: task.taskKind, state: task.state };
  }

  createOperatorReplan(name, { id, instruction }) {
    const project = this.manager.status(name);
    const runtime = this.runtimeFor(project);
    const enqueued = runtime.enqueueLocalReplan({ id, instruction });
    this.wake('operator-local-replan');
    return { projectId: project.id, requestId: enqueued.id, purpose: 'LOCAL_REPLAN', state: enqueued.state };
  }

  async provisionComfyui(name) {
    // Deliberately independent of the live runtime, like dbRestore:
    // provisioning is initialize-time machine setup, and it must also
    // work for a stopped project or one whose store cannot open.
    const project = this.manager.status(name);
    if (project.features?.comfyui?.enabled !== true) {
      this.manager.writeManifest(name, {
        features: { ...(project.features ?? {}), comfyui: { enabled: true } },
      });
    }
    return provisionProjectComfyui({ workspace: project.workspace });
  }

  dbCapture(name) {
    const project = this.manager.status(name);
    return this.runtimeFor(project).captureDbHistory();
  }

  dbRestore(name) {
    // Deliberately independent of the live runtime: restore matters
    // most exactly when the store cannot open at all.
    const project = this.manager.status(name);
    if (project.dbHistory?.enabled !== true) throw new Error('db-history is not enabled for this project');
    const stamp = new Date().toISOString().replaceAll(':', '').replaceAll('.', '');
    const historyDir = join(project.workspace, '.ariad', 'db-history');
    return restoreDbHistoryFiles(historyDir, join(historyDir, `restored-${stamp}.db`));
  }

  openIssue(name, issue) {
    const project = this.manager.status(name);
    const runtime = this.runtimeFor(project);
    const opened = runtime.openIssue(issue);
    this.wake('issue-opened');
    return opened;
  }

  listIssues(name, states = null) {
    const project = this.manager.status(name);
    const runtime = this.runtimeFor(project);
    return runtime.store.listIssues(project.id, { states });
  }

  externalQueue(name) {
    const project = this.manager.status(name);
    return this.runtimeFor(project).externalQueue();
  }

  externalSubmit(name, taskId, submission) {
    const project = this.manager.status(name);
    const result = this.runtimeFor(project).externalSubmit(taskId, submission);
    this.wake('external-submit');
    return result;
  }

  async submitDecision(name, decision) {
    const project = this.manager.status(name);
    const runtime = this.runtimeFor(project);
    const result = runtime.submitDecision(decision);
    this.manager.setExecutionState(
      name,
      result.systemDiagnosis ? 'FAILED' : 'IDLE',
    );
    this.wake('human-decision');
    return { result, project: this.status(name) };
  }

  async reconcileProject(project) {
    if (project.desiredState === 'STOPPED') {
      // A stopped project never schedules planning or delivery. Explicit
      // operator analyses run in an isolated control-only lane instead.
      // Keep the project lifecycle STOPPED and do not derive its status
      // from these independent analysis tasks.
      let runtime = this.runtimes.get(project.id);
      const pendingAnalysis = tasks => tasks.some(task =>
        isAdhocAnalysis(task) && ['READY', 'WORKING', 'RESULT_READY'].includes(task.state)
      );
      let pending = false;
      if (runtime) {
        pending = pendingAnalysis(runtime.store.listTasksByStates(project.id, ['READY', 'WORKING', 'RESULT_READY']));
      } else if (existsSync(project.stateDb)) {
        // Do not initialize the full runtime for ordinary stopped projects.
        // In particular, keep the stopped SRPG project completely untouched.
        const probe = new SQLiteV2Store(project.stateDb);
        try {
          pending = pendingAnalysis(probe.listTasksByStates(project.id, ['READY', 'WORKING', 'RESULT_READY']));
        } finally {
          probe.close();
        }
      }
      if (pending) {
        runtime ??= this.runtimeFor(project);
        try {
          await runtime.tick({ adhocOnly: true });
        } catch (error) {
          this.logger?.error?.('Ariad ad-hoc analysis failed for ' + project.id + ': ' +
            (error instanceof Error ? error.stack ?? error.message : String(error)));
        }
      } else if (runtime) {
        runtime.close();
        this.runtimes.delete(project.id);
      }
      return;
    }

    const runtime = this.runtimeFor(project);
    if (project.executionState === 'SUCCEEDED') return;

    const beforeState = project.executionState;
    try {
      // A pending human decision pauses new delivery dispatch, not the
      // reconcile loop itself. Result harvesting, execution polling,
      // diagnosis and planning-batch claims all live in the tick, and a
      // decision delivered as a replan is claimed by the very tick the
      // wait would otherwise suspend (SRPG 2026-11-23/24: a diagnosis
      // gate froze the loop for a day - a finished session's result was
      // never harvested and the operator's defer replan sat unclaimed
      // behind the gate it was sent to answer).
      const tickResult = await runtime.tick({
        schedule: project.desiredState === 'RUNNING',
        pauseDelivery: project.executionState === 'NEEDS_HUMAN',
      });
      const nextState = this.deriveExecutionState(runtime, tickResult?.scheduled?.tasks);
      if (nextState !== beforeState) this.manager.setExecutionState(project.id, nextState);
      if (nextState !== beforeState && ['NEEDS_HUMAN', 'FAILED', 'SUCCEEDED'].includes(nextState)) {
        await this.onProjectEvent?.(this.status(project.id), nextState);
      }
    } catch (error) {
      this.manager.setExecutionState(project.id, 'FAILED');
      this.logger?.error?.(
        `Ariad project ${project.id} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
      );
      if (beforeState !== 'FAILED') await this.onProjectEvent?.(this.status(project.id), 'FAILED');
    }
  }

  async reconcile() {
    for (const project of this.manager.list()) {
      await this.reconcileProject(project);
      try {
        await this.memoryCurator?.tick?.(this.manager.status(project.id));
      } catch (error) {
        this.logger?.warn?.(
          `Ariad memory curator scheduling failed for ${project.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
