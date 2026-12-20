import { DatabaseSync } from 'node:sqlite';
import { acquireStoreConnection, ensureStoreHandle, openStoreHandle, releaseStoreConnection, reopenStoreConnection } from './store-connection.js';
import { recordDbIncident } from './db-open-guard.js';
import { createHash } from 'node:crypto';
import { isApprovalGateTask, developerTaskPolicyFailure } from './developer-task-policy.js';
import { controlTaskPolicyFailure, isDeliveryKind, scopeOfTask, TASK_KINDS } from './control-task-policy.js';
import { notifyHumanAttentionTransition } from './notifications.js';
import { resolveReplannedTasks } from './replan-resolution.js';
import { resolveTriagedFixPlacement, assertNoInsertionCycle, TERMINAL_TASK_STATES } from './triaged-fix.js';

function encode(value) {
  return JSON.stringify(value ?? null);
}

function decode(value) {
  return value == null ? null : JSON.parse(value);
}

function rowToProject(row) {
  if (!row) return null;
  return { ...decode(row.data_json), id: row.id, version: row.version, updatedAt: row.updated_at };
}

function rowToTask(row) {
  if (!row) return null;
  return normalizeStoredTask({
    ...decode(row.data_json),
    id: row.id,
    projectId: row.project_id,
    version: row.version,
    updatedAt: row.updated_at,
  });
}

function rowToIssue(row) {
  if (!row) return null;
  return {
    ...decode(row.data_json),
    id: row.id,
    projectId: row.project_id,
    fingerprint: row.fingerprint,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Reporters sometimes pass an existing issue's full id
// ('issue:<project>:<slug>') as the fingerprint. Used verbatim it both
// misses the dedup match against the bare-slug fingerprint and composes
// a doubled-prefix id ('issue:srpg:issue:srpg:...', SRPG 2026-11-30),
// which then leaks into human-gate task ids. Strip any leading issue-id
// prefix chain before the fingerprint is used for dedup or id minting.
function normalizeIssueFingerprint(fp, projectId) {
  let out = String(fp ?? '');
  for (;;) {
    if (projectId && out.startsWith(`issue:${projectId}:`)) {
      out = out.slice(`issue:${projectId}:`.length);
      continue;
    }
    if (out.startsWith('issue:')) {
      out = out.slice('issue:'.length);
      continue;
    }
    return out === '' ? String(fp ?? '') : out;
  }
}

function issueFingerprint(issue) {
  if (issue?.fingerprint) return String(issue.fingerprint);
  const stable = JSON.stringify({
    sourceKind: issue?.source?.kind ?? issue?.sourceKind ?? 'internal',
    sourceRef: issue?.source?.ref ?? issue?.sourceRef ?? null,
    sourceTaskId: issue?.sourceTaskId ?? null,
    title: issue?.title ?? '',
    description: issue?.description ?? '',
    affectedComponent: issue?.affectedComponent ?? null,
  });
  return createHash('sha256').update(stable).digest('hex').slice(0, 24);
}

// Canonical task shape: taskKind is the only type field. Stored-shape
// hygiene only: shadow type fields from the pre-convergence
// schema are stripped, and taskKind is trusted exactly as stored. Legacy
// type signals are NOT interpreted anywhere in the runtime; there is no
// built-in migration machinery — pre-convergence databases are
// canonicalized ad hoc, out of band, before this runtime reads them.
function normalizeStoredTask(task) {
  if (!task || typeof task !== 'object') return task;
  const input = { ...(task.input ?? {}) };
  delete input.taskKind;
  delete input.executionMode;
  const normalized = { ...task, input };
  delete normalized.executorType;
  delete normalized.scope;
  return normalized;
}

function normalizeTask(task) {
  const canonical = normalizeStoredTask({
    dependsOn: [],
    stage: 'developer',
    state: 'READY',
    input: {},
    history: [],
    artifacts: [],
    execution: null,
    ...structuredClone(task),
  });
  if (canonical.taskKind == null) {
    throw new Error(`task requires a valid taskKind: ${canonical.id ?? '<unknown>'}`);
  }
  const scope = scopeOfTask(canonical);
  if (scope === 'control' && (!canonical.flowId || typeof canonical.flowId !== 'string')) {
    throw new Error('control task requires flowId');
  }
  if (scope === 'delivery' && canonical.flowId != null) {
    throw new Error('delivery task cannot have flowId');
  }
  const normalized = { ...canonical, flowId: scope === 'control' ? canonical.flowId : undefined };
  const policyError = controlTaskPolicyFailure(normalized);
  if (policyError) throw new Error(policyError);
  return normalized;
}

function graphKey(task) {
  return scopeOfTask(task) === 'control' ? `control:${task.flowId}` : 'delivery';
}

// SQLITE_IOERR ("disk I/O error") is the signature of a stale cached
// connection on an otherwise healthy WAL file: other connections cycling
// the WAL leave this handle's view unusable while a fresh connection
// reads the same file fine (2026-11-01 reconcile-signal incident).
export function isDiskIoError(error) {
  if (!error) return false;
  if (error.errcode === 10) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /disk I\/O error/i.test(message);
}

// SQLITE_CORRUPT ("database disk image is malformed") raised through a
// long-lived handle is the same stale-view signature as SQLITE_IOERR:
// an external writer cycling the WAL leaves this handle reading
// recycled pages, so it reports corruption while a fresh connection
// reads the same file fine (2026-11-22: a role session edited the live
// store and the daemon's versioned handle then failed MALFORMED for
// ~80 minutes; the file was healthy throughout). A fresh connection is
// the authority - if a NEW handle also reports corruption, the file
// really is corrupt and the open guard refuses it; this classifier
// only decides which failures earn a reopen-and-retry.
export function isStaleStoreViewError(error) {
  if (!error) return false;
  if (isDiskIoError(error)) return true;
  if (error.errcode === 11) return true;
  const message = error instanceof Error ? error.message : String(error);
  if (/database disk image is malformed/i.test(message)) return true;
  return error.cause && error.cause !== error ? isStaleStoreViewError(error.cause) : false;
}

export class SQLiteV2Store {
  #box = null;
  #gen = 0;
  #released = false;

  constructor(file) {
    if (!file) throw new Error('SQLiteV2Store requires a database file path');
    this.filePath = file;
    this.#open();
  }

  // The shared connection for this file (store-connection.js): every
  // store over the same file reads the same live handle through the
  // box, and a reopen swaps it for all of them at once.
  get db() {
    if (this.#released || !this.#box) return null;
    this.#syncHandle();
    return this.#box.handle;
  }

  // Acquires this file's shared connection (guarded open: an existing
  // 0-byte or integrity-failing store is a hard failure, never a silent
  // fresh initialization - see db-open-guard.js) and applies pragmas
  // and schema on its handle; every schema statement is CREATE IF NOT
  // EXISTS, so re-applying after a reopen is idempotent.
  #open() {
    this.#box = acquireStoreConnection(this.filePath);
    this.#gen = openStoreHandle(this.#box, (db) => this.#initHandle(db));
  }

  #syncHandle() {
    this.#gen = ensureStoreHandle(this.#box, this.#gen, (db) => this.#initHandle(db));
  }

  #initHandle(db) {
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA synchronous=FULL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS v2_projects (
        id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS v2_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v2_tasks_project ON v2_tasks(project_id);
      CREATE INDEX IF NOT EXISTS idx_v2_tasks_project_state
        ON v2_tasks(project_id, json_extract(data_json, '$.state'));
      CREATE INDEX IF NOT EXISTS idx_v2_tasks_project_flow
        ON v2_tasks(project_id, json_extract(data_json, '$.flowId'));
      CREATE TABLE IF NOT EXISTS v2_planning_requests (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        state TEXT NOT NULL,
        batch_id TEXT,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v2_planning_project_state
        ON v2_planning_requests(project_id, state, sequence);
      CREATE TABLE IF NOT EXISTS v2_issues (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_v2_issues_project_fingerprint
        ON v2_issues(project_id, fingerprint);
      CREATE INDEX IF NOT EXISTS idx_v2_issues_project_state
        ON v2_issues(project_id, state, sequence);
      CREATE TABLE IF NOT EXISTS v2_system_incidents (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        task_id TEXT,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v2_incidents_project
        ON v2_system_incidents(project_id, sequence);
    `);
  }

  // Reopens the shared connection after a stale-view failure, through
  // the connection layer's non-destructive path: snapshot the
  // db/-wal/-shm trio first, verify the old handle is really closed
  // before its replacement opens, restore + latch faulted when the
  // guarded open refuses (store-connection.js). The old doctrine -
  // close blind, reopen, assume committed data untouched - is what
  // turned the 2026-11-25 transient I/O failure into a destroyed WAL.
  reopen(reason) {
    if (!this.#box || this.#released) return;
    reopenStoreConnection(this.#box, reason ?? null);
    this.#syncHandle();
  }

  createProject(project) {
    if (!project?.id) throw new Error('project.id is required');
    const now = new Date().toISOString();
    const data = { ...structuredClone(project) };
    delete data.version;
    delete data.updatedAt;
    this.db.prepare(
      'INSERT INTO v2_projects (id, data_json, version, updated_at) VALUES (?, ?, 1, ?)'
    ).run(project.id, encode(data), now);
    return this.getProject(project.id);
  }

  getProject(id) {
    return rowToProject(this.db.prepare('SELECT * FROM v2_projects WHERE id = ?').get(id));
  }

  updateProject(id, expectedVersion, patch) {
    const current = this.getProject(id);
    if (!current) throw new Error(`unknown project: ${id}`);
    if (current.version !== expectedVersion) throw new Error(`project version conflict: ${id}`);
    const next = { ...current, ...structuredClone(patch), id };
    delete next.version;
    delete next.updatedAt;
    const version = expectedVersion + 1;
    const now = new Date().toISOString();
    const result = this.db.prepare(
      'UPDATE v2_projects SET data_json = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?'
    ).run(encode(next), version, now, id, expectedVersion);
    if (result.changes !== 1) throw new Error(`project version conflict: ${id}`);
    return this.getProject(id);
  }

  #insertTask(task) {
    const normalized = normalizeTask(task);
    const now = new Date().toISOString();
    const data = { ...normalized };
    delete data.id;
    delete data.projectId;
    delete data.version;
    delete data.updatedAt;
    this.db.prepare(
      'INSERT INTO v2_tasks (id, project_id, data_json, version, updated_at) VALUES (?, ?, ?, 1, ?)'
    ).run(normalized.id, normalized.projectId, encode(data), now);
    const created = this.getTask(normalized.id);
    notifyHumanAttentionTransition(this.filePath, { projectId: normalized.projectId, task: created, fromState: null });
    return created;
  }

  createTask(task) {
    if (!task?.id) throw new Error('task.id is required');
    if (!task?.projectId) throw new Error('task.projectId is required');
    // Admission rule for planning tasks: they must be born inside a
    // planner batch flow.
    if (task.taskKind === TASK_KINDS.PLANNING && !String(task.flowId ?? '').startsWith('planner:')) {
      throw new Error('PLANNING_REQUIRES_PLANNER_FLOW');
    }
    return this.#insertTask(task);
  }

  // TL-only dynamic graph maintenance. A triaged fix is a general
  // delivery task inserted into the current milestone's task list
  // (owner model, 2026-12-19) - no issue queue, no queue field. The
  // TL decides where it lands: beforeTaskIds targets that have not
  // finished gain the fix as a dependsOn prerequisite. Milestone /
  // feature placement follows triaged-fix.js.
  insertTriagedFixTask({ projectId, issueId, actor, task, beforeTaskIds = [] }) {
    if (actor !== 'tech_lead') throw new Error('FIX_TASK_REQUIRES_TECH_LEAD');
    if (!this.getProject(projectId)) throw new Error('unknown project');
    const issue = this.getIssue(issueId);
    if (!issue || issue.projectId !== projectId) throw new Error('unknown project issue');
    if (['RESOLVED', 'CLOSED', 'REJECTED', 'DUPLICATE'].includes(issue.state)) throw new Error('issue is closed');
    if (!task?.id || (task.taskKind != null && !isDeliveryKind(task.taskKind))) throw new Error('delivery fix task id required');
    if (!Array.isArray(beforeTaskIds) || new Set(beforeTaskIds).size !== beforeTaskIds.length) throw new Error('invalid insertion targets');
    this.db.exec('BEGIN IMMEDIATE');
    try {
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
      const fix = normalizeTask({ ...taskSpec, projectId, taskKind: task.taskKind ?? TASK_KINDS.FEATURE_TASK, issueRefs: refs,
        stage: task.stage ?? (task.taskKind === TASK_KINDS.ART_TASK ? 'artist' : 'developer'),
        parentId: placement.parentId, milestoneId: placement.milestoneId,
        featureId: placement.featureId, checkIds: placement.checkIds,
        input: { ...taskInput, issueRefs: refs },
        history: [...(task.history ?? []), { type: 'TL_INSERT_FIX_TASK', issueId, milestoneId: placement.milestoneId, insertedBefore: beforeTaskIds, at: new Date().toISOString() }] });
      const entryStage = fix.taskKind === TASK_KINDS.ART_TASK ? 'artist' : 'developer';
      if (fix.state !== 'READY' || fix.stage !== entryStage || fix.execution) throw new Error(`fix task must start READY/${entryStage}`);
      const created = this.#insertTask(fix);
      for (const target of beforeTasks) {
        if (TERMINAL_TASK_STATES.has(target.state)) continue;
        const fresh = this.getTask(target.id);
        const dependsOn = [...new Set([...(fresh.dependsOn ?? []), fix.id])];
        this.updateTask(target.id, fresh.version, { dependsOn });
      }
      const assignedTaskIds = [...new Set([...(issue.assignedTaskIds ?? []), fix.id])];
      this.updateIssue(issueId, { state: 'ASSIGNED', assignedTaskIds,
        triage: { ...(issue.triage ?? {}), disposition: 'ASSIGNED', decidedBy: 'tech_lead', insertedBefore: beforeTaskIds } });
      this.db.exec('COMMIT');
      return created;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  createAdhocAnalysis({ projectId, id, requestedBy, instruction, context = null }) {
    if (!this.getProject(projectId)) throw new Error('unknown project');
    if (!id || !/^[a-zA-Z0-9_.:-]+$/.test(id)) throw new Error('invalid adhoc id');
    if (!['operator', 'user', 'pm'].includes(requestedBy)) {
      throw new Error('ADHOC_ANALYSIS_UNAUTHORIZED_ISSUER');
    }
    return this.createControlFlow({
      projectId,
      flowId: `adhoc:${projectId}:${id}`,
      tasks: [{
        id: `adhoc:${projectId}:${id}:analysis`,
        stage: 'tech_lead',
        taskKind: TASK_KINDS.ADHOC_ANALYSIS,
        input: { requestedBy, instruction, context },
      }],
    })[0];
  }

  createControlFlow({ projectId, flowId, tasks }) {
    if (!projectId) throw new Error('projectId is required');
    if (!flowId) throw new Error('flowId is required');
    if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('control flow requires tasks');

    const ids = new Set(tasks.map(task => task.id));
    if (ids.size !== tasks.length || ids.has(undefined)) throw new Error('control flow task ids must be present and unique');
    for (const task of tasks) {
      for (const dep of task.dependsOn ?? []) {
        if (!ids.has(dep)) throw new Error(`control flow task ${task.id} depends outside flow ${flowId}: ${dep}`);
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const created = tasks.map(task => this.#insertTask({
        ...task,
        projectId,
        flowId,
        taskKind: task.taskKind ?? (task.stage === 'project_debugger' ? TASK_KINDS.DIAGNOSTIC : TASK_KINDS.PLANNING),
      }));
      this.db.exec('COMMIT');
      return created;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getTask(id) {
    return rowToTask(this.db.prepare('SELECT * FROM v2_tasks WHERE id = ?').get(id));
  }

  // Content stamp for the task-list cache below: task versions only
  // ever grow (updateTask writes expectedVersion + 1) and creates add
  // rows, so (row count, version sum) changes on any write to the
  // project's tasks - including writes from another connection, which
  // is why this is read from the database itself instead of trusting
  // in-process invalidation hooks.
  #taskListStamp(projectId) {
    const row = this.db.prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(version), 0) AS s FROM v2_tasks WHERE project_id = ?',
    ).get(projectId);
    return `${row.n}:${row.s}`;
  }

  // There is deliberately no generic listTasks: every query names its
  // selector, and a full list is a separate, explicit method. A bare
  // full-ledger read is how the reconcile loop ended up re-parsing
  // 60MB of task JSON per pass (2026-11-22).
  listTasksByStates(projectId, states) {
    return this.#queryTasks(projectId, { states });
  }

  listTasksByFlow(projectId, flowId) {
    return this.#queryTasks(projectId, { flowId });
  }

  listTasksByScope(projectId, scope) {
    return this.#queryTasks(projectId, { scope });
  }

  listAllTasks(projectId) {
    return this.#queryTasks(projectId, { all: true });
  }

  // Projection: only the HUMAN_DECISION history entries across the
  // project, extracted in SQL. Planning prompts scan for owner
  // decisions; they must not parse every task blob to find them
  // (SRPG: 19 entries among 2,726 tasks).
  listHumanDecisions(projectId) {
    const rows = this.db.prepare(`
      SELECT t.id AS taskId,
             json_extract(je.value, '$.at') AS at,
             json_extract(je.value, '$.decision') AS decision
      FROM v2_tasks t, json_each(json_extract(t.data_json, '$.history')) je
      WHERE t.project_id = ? AND json_extract(je.value, '$.type') = 'HUMAN_DECISION'
    `).all(projectId);
    return rows.map(row => ({ taskId: row.taskId, at: row.at ?? null, decision: row.decision ?? null }));
  }

  #queryTasks(projectId, filter) {
    // Results are cached per (project, filter) and validated against
    // the content stamp above: session activity can wake reconcile
    // passes several times a second, and re-reading + re-parsing the
    // whole ledger on every pass pegged a core even after the filters
    // below landed (2026-11-22). Callers treat results as snapshots
    // and write through updateTask, so sharing the parsed objects
    // between passes is safe.
    const stamp = this.#taskListStamp(projectId);
    const cacheKey = `${projectId}|${JSON.stringify(filter)}`;
    const cache = this._listTasksCache ??= new Map();
    const hit = cache.get(cacheKey);
    if (hit && hit.stamp === stamp) return [...hit.tasks];
    // state and flowId live inside data_json, not in columns. When the
    // caller names them, push the predicate into SQL via json_extract so
    // non-matching rows are never parsed: the ledger keeps every historical
    // task, and hot paths (supervisor audit, scheduler) previously paid a
    // full-table JSON parse of all of it on every reconcile pass.
    const conditions = ['project_id = ?'];
    const params = [projectId];
    if (Array.isArray(filter.states) && filter.states.length > 0) {
      conditions.push(`json_extract(data_json, '$.state') IN (${filter.states.map(() => '?').join(', ')})`);
      params.push(...filter.states);
    }
    if (filter.flowId) {
      conditions.push(`json_extract(data_json, '$.flowId') = ?`);
      params.push(filter.flowId);
    }
    const tasks = this.db.prepare(
      `SELECT * FROM v2_tasks WHERE ${conditions.join(' AND ')} ORDER BY rowid`
    ).all(...params).map(rowToTask);
    const filtered = tasks.filter(task => {
      if (Array.isArray(filter.states) && filter.states.length > 0 && !filter.states.includes(task.state)) return false;
      if (filter.scope && scopeOfTask(task) !== filter.scope) return false;
      if (filter.flowId && task.flowId !== filter.flowId) return false;
      return true;
    });
    cache.set(cacheKey, { stamp, tasks: filtered });
    return filtered;
  }

  listControlFlows(projectId) {
    const grouped = new Map();
    for (const task of this.listTasksByScope(projectId, 'control')) {
      const items = grouped.get(task.flowId) ?? [];
      items.push(task);
      grouped.set(task.flowId, items);
    }
    return [...grouped.entries()].map(([flowId, tasks]) => ({ flowId, tasks }));
  }

  updateTask(id, expectedVersion, patch) {
    const current = this.getTask(id);
    if (!current) throw new Error(`unknown task: ${id}`);
    if (current.version !== expectedVersion) throw new Error(`task version conflict: ${id}`);

    const candidate = normalizeTask({ ...current, ...structuredClone(patch), id, projectId: current.projectId });
    if (graphKey(candidate) !== graphKey(current)) throw new Error('task graph membership is immutable');

    const next = { ...candidate, id, projectId: current.projectId };
    delete next.version;
    delete next.updatedAt;
    const version = expectedVersion + 1;
    const now = new Date().toISOString();
    const data = { ...next };
    delete data.id;
    delete data.projectId;
    const result = this.db.prepare(
      'UPDATE v2_tasks SET data_json = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?'
    ).run(encode(data), version, now, id, expectedVersion);
    if (result.changes !== 1) throw new Error(`task version conflict: ${id}`);
    const updated = this.getTask(id);
    notifyHumanAttentionTransition(this.filePath, { projectId: current.projectId, task: updated, fromState: current.state });
    return updated;
  }

  applyExecutorBlockedRoute({ taskId, expectedVersion, patch, transitionHistory, blockedRoute, planningRequest = null }) {
    if (!blockedRoute?.taskId || blockedRoute.taskId === taskId) throw new Error('invalid blocked task route');
    this.db.exec('BEGIN IMMEDIATE');
    try {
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
      if (planningRequest) this.enqueuePlanningRequest({ ...planningRequest, projectId: current.projectId });
      this.db.exec('COMMIT');
      return { task: updated, blockedTask: updatedBlocked };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  applyExecutorPlanningRequest({ taskId, expectedVersion, patch, transitionHistory, planningRequest, skipTaskIds = [] }) {
    if (!planningRequest?.id) throw new Error('missing executor planning request');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.getTask(taskId);
      if (!current || current.version !== expectedVersion) throw new Error(`task version conflict: ${taskId}`);
      let updated = this.updateTask(taskId, expectedVersion, patch);
      if (transitionHistory) updated = this.appendTaskHistory(taskId, updated.version, transitionHistory);
      this.enqueuePlanningRequest({ ...planningRequest, projectId: current.projectId });
      for (const id of skipTaskIds) {
        const skipped = this.getTask(id);
        if (skipped && skipped.projectId !== current.projectId) throw new Error('cross-project skipped task');
        if (skipped?.state === 'READY') this.updateTask(id, skipped.version, { state: 'SKIPPED', execution: null });
      }
      this.db.exec('COMMIT');
      return updated;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  appendTaskHistory(id, expectedVersion, entry, patch = {}) {
    const current = this.getTask(id);
    if (!current) throw new Error(`unknown task: ${id}`);
    if (current.version !== expectedVersion) throw new Error(`task version conflict: ${id}`);
    return this.updateTask(id, expectedVersion, {
      ...patch,
      history: [...(current.history ?? []), structuredClone(entry)],
    });
  }


  createIssue({ projectId, id = null, source = null, sourceTaskId = null, reportedBy = null, title, description, evidence = [], severity = 'medium', blocking = false, affectedComponent = null, affectedInterface = null, fingerprint = null, context = null, target = 'project' }) {
    if (!projectId || !this.getProject(projectId)) throw new Error('unknown project');
    if (!String(title ?? '').trim()) throw new Error('issue title is required');
    if (!String(description ?? '').trim()) throw new Error('issue description is required');
    const issue = {
      source: structuredClone(source ?? { kind: 'internal', ref: null }),
      sourceTaskId, reportedBy,
      title: String(title).trim(),
      description: String(description).trim(),
      evidence: structuredClone(evidence ?? []),
      severity,
      blocking: Boolean(blocking),
      affectedComponent,
      affectedInterface,
      context: structuredClone(context),
      target: target === 'platform' ? 'platform' : 'project',
      triage: null,
      planningRequestId: null,
      assignedTaskIds: [],
    };
    const fp = normalizeIssueFingerprint(issueFingerprint({ ...issue, fingerprint }), projectId);
    const existing = this.db.prepare('SELECT * FROM v2_issues WHERE project_id = ? AND fingerprint = ?').get(projectId, fp);
    if (existing) return rowToIssue(existing);
    const issueId = id ?? `issue:${projectId}:${fp}`;
    const now = new Date().toISOString();
    this.db.prepare("INSERT INTO v2_issues (id, project_id, fingerprint, state, data_json, created_at, updated_at) VALUES (?, ?, ?, 'OPEN', ?, ?, ?)")
      .run(issueId, projectId, fp, encode(issue), now, now);
    return this.getIssue(issueId);
  }

  getIssue(id) {
    return rowToIssue(this.db.prepare('SELECT * FROM v2_issues WHERE id = ?').get(id));
  }

  listIssues(projectId, { states = null } = {}) {
    let rows = this.db.prepare('SELECT * FROM v2_issues WHERE project_id = ? ORDER BY sequence').all(projectId);
    if (Array.isArray(states) && states.length > 0) rows = rows.filter(row => states.includes(row.state));
    return rows.map(rowToIssue);
  }

  updateIssue(id, patch) {
    const current = this.getIssue(id);
    if (!current) throw new Error(`unknown issue: ${id}`);
    const state = patch.state ?? current.state;
    const data = { ...current, ...structuredClone(patch) };
    delete data.id;
    delete data.projectId;
    delete data.fingerprint;
    delete data.state;
    delete data.createdAt;
    delete data.updatedAt;
    const now = new Date().toISOString();
    this.db.prepare('UPDATE v2_issues SET state = ?, data_json = ?, updated_at = ? WHERE id = ?')
      .run(state, encode(data), now, id);
    return this.getIssue(id);
  }

  hasActiveNodePlanningJobs(projectId) {
    return this.listTasksByScope(projectId, 'control').some(task =>
      task.taskKind === 'WORKFLOW' && !['DONE', 'SKIPPED'].includes(task.state));
  }

  enqueuePlanningRequest({ id, projectId, request, context = null }) {
    if (!id) throw new Error('planning request id is required');
    if (!projectId) throw new Error('planning request projectId is required');
    if (request == null || (typeof request === 'string' && request.trim() === '')) {
      throw new Error('planning request content is required');
    }
    if (!this.getProject(projectId)) throw new Error(`unknown project: ${projectId}`);
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO v2_planning_requests
       (id, project_id, state, batch_id, data_json, created_at, updated_at)
       VALUES (?, ?, 'PENDING', NULL, ?, ?, ?)`
    ).run(id, projectId, encode({ request: structuredClone(request), context: structuredClone(context) }), now, now);
    return this.getPlanningRequest(id);
  }

  getPlanningRequest(id) {
    const row = this.db.prepare(
      'SELECT * FROM v2_planning_requests WHERE id = ?'
    ).get(id);
    if (!row) return null;
    return {
      ...decode(row.data_json),
      id: row.id,
      projectId: row.project_id,
      sequence: row.sequence,
      state: row.state,
      batchId: row.batch_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listPlanningRequests(projectId, { states = null } = {}) {
    const rows = this.db.prepare(
      'SELECT * FROM v2_planning_requests WHERE project_id = ? ORDER BY sequence'
    ).all(projectId);
    return rows.map(row => ({
      ...decode(row.data_json),
      id: row.id,
      projectId: row.project_id,
      sequence: row.sequence,
      state: row.state,
      batchId: row.batch_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })).filter(item => !states || states.includes(item.state));
  }

  hasUnplannedPlanningRequests(projectId) {
    const row = this.db.prepare(
      "SELECT 1 AS found FROM v2_planning_requests WHERE project_id = ? AND state != 'PLANNED' LIMIT 1"
    ).get(projectId);
    return Boolean(row);
  }

  listClaimedPlanningBatches(projectId) {
    return this.db.prepare(
      "SELECT DISTINCT batch_id FROM v2_planning_requests WHERE project_id = ? AND state = 'CLAIMED' AND batch_id IS NOT NULL ORDER BY batch_id"
    ).all(projectId).map(row => row.batch_id);
  }

  createPlanningBatch({ projectId, batchId, requestIds, tasks }) {
    if (!projectId || !batchId) throw new Error('projectId and batchId are required');
    if (!Array.isArray(requestIds) || requestIds.length === 0) throw new Error('planning batch requires requests');
    if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('planning batch requires flow tasks');
    const flowId = `planner:${projectId}:${batchId}`;
    const ids = new Set(tasks.map(task => task.id));
    if (ids.size !== tasks.length || ids.has(undefined)) throw new Error('planner flow task ids must be present and unique');
    for (const task of tasks) {
      for (const dep of task.dependsOn ?? []) {
        if (!ids.has(dep)) throw new Error(`planner task ${task.id} depends outside flow ${flowId}: ${dep}`);
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const placeholders = requestIds.map(() => '?').join(',');
      const rows = this.db.prepare(
        `SELECT id, state FROM v2_planning_requests
         WHERE project_id = ? AND id IN (${placeholders})`
      ).all(projectId, ...requestIds);
      if (rows.length !== requestIds.length || rows.some(row => row.state !== 'PENDING')) {
        throw new Error('planning batch requests must all be PENDING');
      }
      const now = new Date().toISOString();
      this.db.prepare(
        `UPDATE v2_planning_requests
         SET state = 'CLAIMED', batch_id = ?, updated_at = ?
         WHERE project_id = ? AND id IN (${placeholders}) AND state = 'PENDING'`
      ).run(batchId, now, projectId, ...requestIds);

      const created = tasks.map(task => this.#insertTask({
        ...task,
        projectId,
        flowId,
        taskKind: task.taskKind ?? (task.stage === 'project_debugger' ? TASK_KINDS.DIAGNOSTIC : TASK_KINDS.PLANNING),
      }));
      this.db.exec('COMMIT');
      return { batchId, flowId, tasks: created };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  completePlanningBatch(projectId, batchId) {
    const now = new Date().toISOString();
    const batch = this.listPlanningRequests(projectId).filter(item => item.batchId === batchId);
    this.db.prepare(
      `UPDATE v2_planning_requests
       SET state = 'PLANNED', updated_at = ?
       WHERE project_id = ? AND batch_id = ? AND state = 'CLAIMED'`
    ).run(now, projectId, batchId);
    const delivery = this.listTasksByScope(projectId, 'delivery');
    // The TL's verified issueDispositions are the assignment record
    // when the fix was planned into the draft (no issueRefs stamped
    // on the spec tasks): the deterministic gate already verified
    // every claimed id exists, so completion links the issue to
    // those tasks and reconcileAssignedIssues can close it when
    // they finish. Without this the issue sat TRIAGED_UNASSIGNED
    // even though its fix task ran and completed (wordcount
    // batch-8, 2026-12-19).
    const dispositionAssigned = new Map();
    for (const task of this.listAllTasks(projectId) ?? []) {
      if (task?.input?.planningBatchId !== batchId) continue;
      for (const entry of task.history ?? []) {
        if (entry?.type !== 'ROLE_RESULT') continue;
        for (const disposition of entry.result?.issueDispositions ?? []) {
          if (!disposition?.issueId || !Array.isArray(disposition.assignedTaskIds)) continue;
          dispositionAssigned.set(disposition.issueId, disposition.assignedTaskIds);
        }
      }
    }
    for (const item of batch) {
      if (item.request?.purpose !== 'TRIAGE_AND_ASSIGN_ISSUE' || !item.request?.issueId) continue;
      const issueId = item.request.issueId;
      const assigned = [...new Set([
        ...delivery.filter(task => (task.issueRefs ?? []).includes(issueId)).map(task => task.id),
        ...(dispositionAssigned.get(issueId) ?? []),
      ])];
      const issue = this.getIssue(issueId);
      if (!issue) continue;
      this.updateIssue(issueId, {
        state: assigned.length > 0 ? 'ASSIGNED' : 'TRIAGED_UNASSIGNED',
        assignedTaskIds: assigned,
        triage: {
          planningBatchId: batchId,
          deliveryPlanVersion: this.getProject(projectId)?.deliveryPlanVersion ?? null,
          disposition: assigned.length > 0 ? 'ASSIGNED' : 'NO_ASSIGNEE_CREATED',
        },
      });
    }
    resolveReplannedTasks(this, projectId, batch);
    return this.listPlanningRequests(projectId).filter(item => item.batchId === batchId);
  }

  reconcileAssignedIssues(projectId) {
    const resolved = [];
    for (const issue of this.listIssues(projectId, { states: ['ASSIGNED'] })) {
      const ids = issue.assignedTaskIds ?? [];
      if (ids.length === 0) continue;
      if (!ids.every(id => this.getTask(id)?.state === 'DONE')) continue;
      this.updateIssue(issue.id, {
        state: 'RESOLVED',
        resolution: {
          kind: 'ASSIGNED_TASKS_DONE',
          taskIds: [...ids],
          at: new Date().toISOString(),
        },
      });
      resolved.push(issue.id);
    }
    return resolved;
  }

  recordIncident(incident) {
    if (!incident?.projectId) throw new Error('incident.projectId is required');
    const at = incident.at ?? new Date().toISOString();
    this.db.prepare(
      'INSERT INTO v2_system_incidents (project_id, task_id, data_json, created_at) VALUES (?, ?, ?, ?)'
    ).run(incident.projectId, incident.taskId ?? null, encode({ ...structuredClone(incident), at }), at);
    return { ...structuredClone(incident), at };
  }

  listIncidents(projectId) {
    return this.db.prepare(
      'SELECT * FROM v2_system_incidents WHERE project_id = ? ORDER BY sequence'
    ).all(projectId).map(row => ({
      sequence: row.sequence,
      ...decode(row.data_json),
      createdAt: row.created_at,
    }));
  }

  // Folds whatever WAL frames can currently be folded into the main
  // file (called after every tick). PASSIVE only, never TRUNCATE: a
  // checkpoint must never discard unfolded frames, and truncating from
  // this connection while other connections held the file was a
  // standing hazard (2026-11-25 post-mortem; the previous close() ran
  // wal_checkpoint(TRUNCATE) unconditionally before closing).
  checkpoint() {
    const db = this.db;
    if (!db) return;
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch (e) {
      recordDbIncident(this.filePath, 'STORE_CHECKPOINT_FAILED', String(e?.message ?? e));
      throw e;
    }
  }

  close() {
    if (this.#released) return;
    this.#released = true;
    if (this.#box) {
      releaseStoreConnection(this.#box);
      this.#box = null;
    }
  }
}

export { graphKey };
