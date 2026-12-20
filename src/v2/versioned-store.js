import { DatabaseSync } from 'node:sqlite';
import { acquireStoreConnection, ensureStoreHandle, openStoreHandle, releaseStoreConnection, reopenStoreConnection } from './store-connection.js';
import { ariadStateDbRefInTask } from './state-db-refs.js';
import { createHash } from 'node:crypto';

// Versioned spec store (DB-first architecture, 2026-10-31):
// - Task/contract SPECS live in spec_versions (draft -> prod via promotion).
// - EXECUTION records live in exec_tasks and persist across spec versions.
// - The scheduler-facing task view is prod specs joined with exec records.

// The delivery-kind list lives in control-task-policy.js; this module
// used to carry a duplicate copy, which drifted (ART_TASK shipped in
// one list and not the other). Re-export the single source.
import { DELIVERY_KINDS } from './control-task-policy.js';
export { DELIVERY_KINDS };
const GATE_STATES_FROZEN = ['DONE', 'NEEDS_HUMAN', 'SYSTEM_BLOCKED'];
const GATE_STATES_IN_FLIGHT = ['WORKING', 'RESULT_READY'];
// Terminal states carry no unfinished work, so a draft may drop their
// specs without losing anything the promotion gate exists to protect.
const GATE_STATES_TERMINAL = ['SKIPPED', 'OBSOLETE'];

// Executed work survives in the exec record even when the task itself is
// back in READY between stages: a recorded role result, a consumed
// interruption (the attempt ran and may have left working-tree changes),
// or a live execution handle. A task with none of these has never started.
function hasExecutedWork(data) {
  if (!data) return false;
  if (data.execution) return true;
  return (data.history ?? []).some(entry =>
    entry?.type === 'ROLE_RESULT'
    || (entry?.type === 'SYSTEM_INTERRUPTION' && entry?.consumeAttempt !== false));
}

// A started task sits between stages (typically READY) with executed
// stages already in its history: not frozen, not in flight, but dropping
// or re-signing its spec would orphan the finished stages.
function isStartedTask(state, data) {
  return !GATE_STATES_FROZEN.includes(state)
    && !GATE_STATES_IN_FLIGHT.includes(state)
    && !GATE_STATES_TERMINAL.includes(state)
    && hasExecutedWork(data);
}

function nowIso() { return new Date().toISOString(); }
function encode(v) { return JSON.stringify(v ?? null); }
function decode(v) { return v == null ? null : JSON.parse(v); }

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}
function sha256(text) { return createHash('sha256').update(text).digest('hex'); }

export function gateSignature(spec) {
  if (!spec) return null;
  return stableStringify({
    parentId: spec.parentId ?? null,
    executionMode: spec.executionMode ?? null,
    dependsOn: [...(spec.dependsOn ?? [])].sort(),
    checkIds: [...(spec.checkIds ?? [])].sort(),
  });
}

function fail(code, message, details = undefined) {
  const err = new Error(message);
  err.code = code;
  if (details !== undefined) err.details = details;
  throw err;
}


// Patchable spec fields for patchTask / patchContract (owner design,
// 2026-11-22): a patch names only the fields it changes, validated
// against this schema; every other field of the existing spec is
// preserved by construction.
export const TASK_PATCH_FIELDS = ['taskKind', 'title', 'parentId', 'dependsOn', 'featureId', 'checkIds', 'intent', 'acceptanceCriteria', 'acceptanceCriterionIds', 'testStrategy', 'issueRefs', 'art', 'ux', 'mediaType', 'contract', 'executionMode', 'logicalRefs', 'milestoneId', 'unifiedTaskSchemaVersion', 'retirement'];
export const CONTRACT_PATCH_FIELDS = ['nodeType', 'parentId', 'checks'];

export class VersionedStore {
  #box = null;
  #gen = 0;
  #released = false;

  constructor(file) {
    if (!file) throw new Error('VersionedStore requires a database file path');
    this.filePath = file;
    this.#open();
  }

  // The shared connection for this file (store-connection.js): this
  // store reads the same live handle as the runtime store, and a
  // reopen swaps it for both at once. The effective-tasks memo is tied
  // to the handle generation: a reopen invalidates it.
  get db() {
    if (this.#released || !this.#box) return null;
    this.#syncHandle();
    return this.#box.handle;
  }

  // Acquires this file's shared connection (same guarded open as the
  // runtime store - see db-open-guard.js) and applies pragmas and
  // schema on its handle; every schema statement is CREATE IF NOT
  // EXISTS, so re-applying after a reopen is idempotent.
  #open() {
    this.#box = acquireStoreConnection(this.filePath);
    this.#gen = openStoreHandle(this.#box, (db) => this.#initHandle(db));
    this._effectiveTasksCache = null;
  }

  #syncHandle() {
    const gen = ensureStoreHandle(this.#box, this.#gen, (db) => this.#initHandle(db));
    if (gen !== this.#gen) {
      this.#gen = gen;
      this._effectiveTasksCache = null;
    }
  }

  #initHandle(db) {
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA synchronous=FULL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS spec_versions (
        version INTEGER PRIMARY KEY,
        state TEXT NOT NULL,
        base_version INTEGER,
        created_by TEXT,
        created_at TEXT NOT NULL,
        approved_by TEXT,
        approved_at TEXT,
        requirements_hash TEXT,
        content_hash TEXT
      );
      CREATE TABLE IF NOT EXISTS spec_tasks (
        version INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        PRIMARY KEY (version, task_id)
      );
      CREATE TABLE IF NOT EXISTS spec_contracts (
        version INTEGER NOT NULL,
        contract_id TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        PRIMARY KEY (version, contract_id)
      );
      CREATE TABLE IF NOT EXISTS exec_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        embedded INTEGER NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_exec_tasks_project ON exec_tasks(project_id);
      CREATE TABLE IF NOT EXISTS issues (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        state TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  // See SQLiteV2Store.reopen: the shared connection is re-established
  // through the connection layer's non-destructive path
  // (store-connection.js); this store sees the new handle via the box.
  reopen(reason) {
    this._effectiveTasksCache = null;
    if (!this.#box || this.#released) return;
    reopenStoreConnection(this.#box, reason ?? null);
    this.#syncHandle();
  }

  // The shared handle was reopened by another store over this file:
  // drop memoized views and re-sync. Never reopens anything itself.
  refresh() {
    this._effectiveTasksCache = null;
    if (!this.#box || this.#released) return;
    this.#syncHandle();
  }

  close() {
    if (this.#released) return;
    this.#released = true;
    if (this.#box) {
      releaseStoreConnection(this.#box);
      this.#box = null;
    }
  }

  #metaGet(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }
  #metaSet(key, value) {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  initProject(projectId) {
    if (!projectId) throw new Error('projectId is required');
    this.#metaSet('project_id', projectId);
    return projectId;
  }
  get projectId() { return this.#metaGet('project_id'); }

  #versionRow(version) {
    return this.db.prepare('SELECT * FROM spec_versions WHERE version = ?').get(version) ?? null;
  }
  listVersions() {
    return this.db.prepare('SELECT * FROM spec_versions ORDER BY version').all();
  }
  getProdVersion() {
    const v = this.#metaGet('prod_version');
    return v == null ? null : Number(v);
  }
  getOpenDraft() {
    return this.db.prepare("SELECT * FROM spec_versions WHERE state = 'draft' ORDER BY version DESC LIMIT 1").get() ?? null;
  }

  createDraft({ createdBy = null, requirementsHash = null } = {}) {
    if (this.getOpenDraft()) fail('DRAFT_ALREADY_OPEN', 'a draft version is already open');
    const prod = this.getProdVersion();
    const maxRow = this.db.prepare('SELECT MAX(version) AS m FROM spec_versions').get();
    const version = (maxRow?.m ?? 0) + 1;
    const ts = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO spec_versions (version, state, base_version, created_by, created_at, requirements_hash) VALUES (?, ?, ?, ?, ?, ?)')
        .run(version, 'draft', prod, createdBy, ts, requirementsHash);
      if (prod != null) {
        this.db.prepare('INSERT INTO spec_tasks (version, task_id, spec_json) SELECT ?, task_id, spec_json FROM spec_tasks WHERE version = ?')
          .run(version, prod);
        this.db.prepare('INSERT INTO spec_contracts (version, contract_id, contract_json) SELECT ?, contract_id, contract_json FROM spec_contracts WHERE version = ?')
          .run(version, prod);
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return this.#versionRow(version);
  }

  // The open draft named as the base of a live PM plan revision is the
  // lineage the next planning batch must CONTINUE, not a scratch draft:
  // discarding it forces the revision to be re-derived from prod, which
  // is how already-accepted fixes kept evaporating between revision
  // rounds (SRPG 2026-11-02: drafts v64-v69 were each re-seeded from
  // prod v63 and discarded, so the same PM findings survived five
  // rounds). The planning tables share this database file in
  // production; a store file without them (unit fixtures) simply has
  // no revision base.
  revisionBaseDraftVersion() {
    const draft = this.getOpenDraft();
    if (!draft) return null;
    try {
      const table = this.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'v2_planning_requests'").get();
      if (!table) return null;
      const rows = this.db.prepare("SELECT data_json FROM v2_planning_requests WHERE state IN ('PENDING', 'CLAIMED')").all();
      for (const row of rows) {
        let parsed = null;
        try { parsed = JSON.parse(row.data_json); } catch { continue; }
        const request = parsed?.request ?? null;
        if (request?.purpose === 'PM_PLAN_REVISION' && Number(request?.rejectedDraftVersion) === draft.version) return draft.version;
      }
    } catch { return null; }
    return null;
  }

  discardDraft({ force = false } = {}) {
    const draft = this.getOpenDraft();
    if (!draft) fail('NO_OPEN_DRAFT', 'no draft version is open');
    if (!force && this.openDraftIsRevisionLineage()) {
      fail('DRAFT_IS_REVISION_BASE', `draft v${draft.version} belongs to the lineage of a pending PM plan revision; discarding it would drop the fixes that revision exists to carry - continue the lineage with openRevisionDraft instead (an operator may force-discard through the debug checkpoint)`);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM spec_tasks WHERE version = ?').run(draft.version);
      this.db.prepare('DELETE FROM spec_contracts WHERE version = ?').run(draft.version);
      this.db.prepare("UPDATE spec_versions SET state = 'discarded' WHERE version = ?").run(draft.version);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return draft.version;
  }

  // The open draft is protected while a live PM revision targets its
  // lineage: either it IS the named rejected draft, or it is the
  // revision continuation minted from a superseded named draft
  // (createRevisionDraft below). Discarding either drops the fixes the
  // revision exists to carry.
  openDraftIsRevisionLineage() {
    if (this.revisionBaseDraftVersion() != null) return true;
    const draft = this.getOpenDraft();
    if (!draft) return false;
    try {
      const table = this.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'v2_planning_requests'").get();
      if (!table) return false;
      const rows = this.db.prepare("SELECT data_json FROM v2_planning_requests WHERE state IN ('PENDING', 'CLAIMED')").all();
      for (const row of rows) {
        let parsed = null;
        try { parsed = JSON.parse(row.data_json); } catch { continue; }
        const request = parsed?.request ?? null;
        if (request?.purpose !== 'PM_PLAN_REVISION') continue;
        const named = this.#versionRow(Number(request?.rejectedDraftVersion));
        if (named && named.state === 'superseded' && named.base_version === draft.base_version && named.created_at <= draft.created_at) return true;
      }
    } catch { return false; }
    return false;
  }

  // A PM revision continues the rejected draft's LINEAGE but not its
  // version identity: mint the next version seeded from the rejected
  // draft and close the rejected one as 'superseded', its content
  // retained for diffing and audit (owner directive 2026-11-02: an
  // update gets a new minor version). Editing the rejected version in
  // place left every round answering to the same version number, so
  // PM reports named a draft whose content had already changed
  // underneath the name (SRPG batch-75: repairs landed in v70 in
  // place; PM, owner and TL all still called it "v70").
  createRevisionDraft({ createdBy = null } = {}) {
    const draft = this.getOpenDraft();
    if (!draft) fail('NO_OPEN_DRAFT', 'no open draft exists to continue as a new version');
    if (this.revisionBaseDraftVersion() !== draft.version) {
      fail('NOT_A_REVISION_BASE', `draft v${draft.version} is not the rejected draft named by a pending PM plan revision - if this batch's revision draft is already open, continue it with applyOps; openRevisionDraft only mints the next version from the named rejected draft`);
    }
    const maxRow = this.db.prepare('SELECT MAX(version) AS m FROM spec_versions').get();
    const version = (maxRow?.m ?? 0) + 1;
    const ts = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE spec_versions SET state = 'superseded' WHERE version = ?").run(draft.version);
      this.db.prepare('INSERT INTO spec_versions (version, state, base_version, created_by, created_at, requirements_hash) VALUES (?, ?, ?, ?, ?, ?)')
        .run(version, 'draft', draft.base_version, createdBy, ts, draft.requirements_hash);
      this.db.prepare('INSERT INTO spec_tasks (version, task_id, spec_json) SELECT ?, task_id, spec_json FROM spec_tasks WHERE version = ?')
        .run(version, draft.version);
      this.db.prepare('INSERT INTO spec_contracts (version, contract_id, contract_json) SELECT ?, contract_id, contract_json FROM spec_contracts WHERE version = ?')
        .run(version, draft.version);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { ...this.#versionRow(version), supersededVersion: draft.version };
  }

  listSpecTasks(version) {
    return this.db.prepare('SELECT task_id, spec_json FROM spec_tasks WHERE version = ? ORDER BY rowid')
      .all(version).map(r => ({ ...decode(r.spec_json), id: r.task_id }));
  }
  getSpecTask(version, taskId) {
    const row = this.db.prepare('SELECT spec_json FROM spec_tasks WHERE version = ? AND task_id = ?').get(version, taskId);
    return row ? { ...decode(row.spec_json), id: taskId } : null;
  }
  // First-seen time of a task in the versioned spec: the created_at of the
  // earliest spec version containing it. Dispatch fairness uses it as the
  // earliest moment a dependency-free task could have started; a task
  // whose prerequisites completed later uses the latest prerequisite
  // completion instead (see dispatch-fairness.js).
  specFirstSeenAt(taskId) {
    const row = this.db.prepare(
      'SELECT MIN(sv.created_at) AS first_seen FROM spec_versions sv JOIN spec_tasks st ON st.version = sv.version WHERE st.task_id = ?'
    ).get(taskId);
    return row?.first_seen ?? null;
  }
  listSpecContracts(version) {
    return this.db.prepare('SELECT contract_id, contract_json FROM spec_contracts WHERE version = ? ORDER BY rowid')
      .all(version).map(r => ({ ...decode(r.contract_json), id: r.contract_id }));
  }
  getSpecContract(version, contractId) {
    const row = this.db.prepare('SELECT contract_json FROM spec_contracts WHERE version = ? AND contract_id = ?').get(version, contractId);
    return row ? { ...decode(row.contract_json), id: contractId } : null;
  }

  // Depth of every feature contract in the prod feature tree: a root
  // contract (no parent in the version) is depth 1, each parentId hop
  // adds one. The scheduler's soft order uses it to run leaf-ward
  // feature work before shallow feature work. Memoized on the prod
  // pointer, like effectiveTasks: contracts never change inside a
  // version, so a promotion is the only invalidation.
  featureDepths() {
    const prod = this.getProdVersion();
    const cached = this._featureDepthsCache;
    if (cached && cached.prodVersion === prod) return cached.depths;
    const depths = new Map();
    if (prod != null) {
      const byId = new Map(this.listSpecContracts(prod).map(c => [c.id ?? c.nodeId, c]));
      const depthOf = (id, seen) => {
        if (depths.has(id)) return depths.get(id);
        if (seen.has(id)) return 0; // cycle guard; validation forbids cycles
        seen.add(id);
        const parent = byId.get(id)?.parentId;
        const depth = parent != null && byId.has(parent) ? depthOf(parent, seen) + 1 : 1;
        depths.set(id, depth);
        return depth;
      };
      for (const id of byId.keys()) depthOf(id, new Set());
    }
    this._featureDepthsCache = { prodVersion: prod, depths };
    return depths;
  }

  // ---- TL draft writes -------------------------------------------------

  #validateTaskSpec(task, errors) {
    if (!task || typeof task !== 'object') { errors.push('task spec must be an object'); return; }
    if (!task.id || typeof task.id !== 'string') errors.push('task.id is required');
    if (!DELIVERY_KINDS.includes(task.taskKind)) errors.push(`task ${task.id ?? '?'}: taskKind must be one of ${DELIVERY_KINDS.join('/')}`);
    if (!task.title || typeof task.title !== 'string' || !task.title.trim()) errors.push(`task ${task.id ?? '?'}: title is required`);
    if (task.dependsOn !== undefined && !Array.isArray(task.dependsOn)) errors.push(`task ${task.id}: dependsOn must be an array`);
    if (task.interfaceIds !== undefined && !Array.isArray(task.interfaceIds)) errors.push(`task ${task.id}: interfaceIds must be an array`);
    if (task.acceptanceCriteria !== undefined && task.acceptanceCriteria !== null
      && typeof task.acceptanceCriteria !== 'string' && !Array.isArray(task.acceptanceCriteria)) {
      errors.push(`task ${task.id}: acceptanceCriteria must be an array of criteria or a single criterion string`);
    }
  }

  #validateArtContract(task, byId, errors) {
    const id = task.id ?? '?';
    if (task.taskKind !== 'ART_TASK') {
      if (task.art?.required === true) {
        errors.push(`task ${id}: art.required production belongs in an ART_TASK on an art-pipeline project - extract the production into an ART_TASK with a complete contract and let this task consume it via dependsOn`);
      }
      return;
    }
    const mediaType = task.mediaType ?? task.contract?.mediaType ?? null;
    if (!['image', 'video', 'audio'].includes(mediaType)) {
      errors.push(`task ${id}: ART_TASK mediaType must be image, video, or audio`);
    }
    const contract = task.contract;
    if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
      errors.push(`task ${id}: ART_TASK requires a contract object with outputs, inputs, and consumers`);
      return;
    }
    const outputs = contract.outputs;
    if (!Array.isArray(outputs) || outputs.length === 0) {
      errors.push(`task ${id}: contract.outputs must name at least one output`);
    } else {
      outputs.forEach((output, i) => {
        const at = `task ${id}: contract.outputs[${i}]`;
        if (!output || typeof output !== 'object') { errors.push(`${at} must be an object`); return; }
        if (typeof output.path !== 'string' || !output.path.trim()) errors.push(`${at}.path is required`);
        if (typeof output.format !== 'string' || !output.format.trim()) errors.push(`${at}.format is required`);
        const dims = output.dimensions;
        const hasDims = dims && Number.isFinite(dims.width) && dims.width > 0 && Number.isFinite(dims.height) && dims.height > 0;
        const hasDuration = (Number.isFinite(output.duration) && output.duration > 0)
          || (typeof output.duration === 'string' && output.duration.trim().length > 0);
        if (mediaType === 'image' && !hasDims) errors.push(`${at} requires dimensions {width, height} for image output`);
        if (mediaType === 'video' && !hasDims && !hasDuration) errors.push(`${at} requires dimensions {width, height} or a duration for video output`);
        if (mediaType === 'audio' && !hasDuration) errors.push(`${at} requires a duration for audio output`);
        if (!Array.isArray(output.acceptancePoints) || output.acceptancePoints.length === 0
          || output.acceptancePoints.some(point => typeof point !== 'string' || !point.trim())) {
          errors.push(`${at}.acceptancePoints must name at least one point the art reviewer can check against the file itself`);
        }
      });
    }
    const consumers = contract.consumers;
    if (!Array.isArray(consumers) || consumers.length === 0
      || consumers.some(consumer => typeof consumer !== 'string' || !consumer.trim())) {
      errors.push(`task ${id}: contract.consumers must name at least one consuming task (re-verification after a fix is routed through it)`);
    } else {
      for (const consumerId of consumers) {
        const consumer = byId.get(consumerId);
        if (!consumer) {
          errors.push(`task ${id}: contract.consumers names ${consumerId}, which is not a task in this version`);
        } else if (!(consumer.dependsOn ?? []).includes(id)) {
          errors.push(`task ${id}: consumer ${consumerId} does not depend on this ART_TASK - wire its dependsOn so production lands before integration`);
        }
      }
    }
  }

  #validateContract(contract, errors) {
    if (!contract || typeof contract !== 'object') { errors.push('contract must be an object'); return; }
    const id = contract.id ?? contract.nodeId;
    if (!id) errors.push('contract.id is required');
    const nodeType = contract.nodeType ?? contract.kind;
    if (!['feature', 'milestone'].includes(nodeType)) errors.push(`contract ${id ?? '?'}: nodeType must be feature|milestone`);
    if (nodeType === 'feature') {
      const checks = contract.checks;
      if (!Array.isArray(checks) || !checks.length) {
        errors.push(`contract ${id}: feature requires a non-empty checks list [{id, text}] - how it is verified, from the user perspective`);
      } else {
        const seen = new Set();
        checks.forEach((c, i) => {
          if (!c || typeof c.id !== 'string' || !c.id.trim() || typeof c.text !== 'string' || !c.text.trim()) {
            errors.push(`contract ${id}: checks[${i}] requires {id, text}`);
          } else if (seen.has(c.id)) errors.push(`contract ${id}: duplicate check id ${c.id}`);
          else seen.add(c.id);
          // Check provenance (owner, 2026-12-19): a check may carry
          // where it came from - "requirements" (approved document)
          // or "code-inferred" (reverse-engineered from existing
          // code on the takeover path, confidence low). The marker
          // rides the diff so reviewers can tell required behavior
          // from behavior the code merely happens to have.
          if (c && c.source != null && !['requirements', 'code-inferred'].includes(c.source)) {
            errors.push(`contract ${id}: checks[${i}].source must be requirements|code-inferred`);
          }
          if (c && c.confidence != null && !['low', 'medium', 'high'].includes(c.confidence)) {
            errors.push(`contract ${id}: checks[${i}].confidence must be low|medium|high`);
          }
          if (c && c.source === 'code-inferred' && c.confidence !== 'low') {
            errors.push(`contract ${id}: checks[${i}] is code-inferred and must carry confidence "low"`);
          }
        });
      }
    }
  }

  // Feature completion is derived, never stored (owner model
  // 2026-12-19): a check is done when a DONE task declaring it in
  // checkIds passed review (reviewer checkUpdates in history may
  // also mark it explicitly); a feature is complete exactly when
  // all its checks are done.
  featureCheckStatus(version) {
    const contracts = this.listSpecContracts(version);
    const tasks = this.listSpecTasks(version);
    const execById = new Map(this.listExecTasks().filter(e => !e.embedded).map(e => [e.id, e.data ?? {}]));
    const doneChecks = new Map();
    for (const t of tasks) {
      const exec = execById.get(t.id);
      if (!exec || exec.state !== 'DONE' || !t.featureId) continue;
      const set = doneChecks.get(t.featureId) ?? new Set();
      for (const cid of t.checkIds ?? []) set.add(cid);
      for (const h of exec.history ?? []) {
        for (const u of h?.result?.checkUpdates ?? []) {
          if (u?.status === 'done' && u.checkId) set.add(u.checkId);
        }
      }
      doneChecks.set(t.featureId, set);
    }
    return contracts.filter(c => (c.nodeType ?? c.kind) === 'feature').map(c => {
      const cid = c.id ?? c.nodeId;
      const done = doneChecks.get(cid) ?? new Set();
      const checks = (c.checks ?? []).map(ch => ({ id: ch.id, text: ch.text, ...(ch.source ? { source: ch.source } : {}), ...(ch.confidence ? { confidence: ch.confidence } : {}), done: done.has(ch.id) }));
      return { featureId: cid, checks, complete: checks.length > 0 && checks.every(ch => ch.done) };
    });
  }

  validateVersion(version, { requireUxDecision = false, requireArtContracts = false, requireUxDesignReference = false, requireCheckCoverage = false } = {}) {
    const errors = [];
    const tasks = this.listSpecTasks(version);
    const contracts = this.listSpecContracts(version);
    const taskIds = new Set(tasks.map(t => t.id));
    // Retirement-marked tasks (valid reason) are dropped at promote
    // and can never execute again; the execution-oriented gates
    // below exempt them, exactly as they exempt finished tasks. The
    // retirement guards further down (reason required, no stranded
    // live dependents) remain the protection.
    const retiredIds = new Set(tasks
      .filter(t => typeof t.retirement?.reason === 'string' && t.retirement.reason.trim())
      .map(t => t.id));
    for (const t of tasks) this.#validateTaskSpec(t, errors);
    for (const t of tasks) {
      const ref = ariadStateDbRefInTask(t);
      if (ref) errors.push(`task ${t.id}: targets the Ariad state database (${ref}) - delivery tasks change project files only; task and plan data are changed by the Tech Lead via ariad_tree_patch, never published as a task`);
    }
    // UX-review declaration gate (owner decision, 2026-11-24): on a
    // project that has opted into UX review, every task that can still
    // execute must carry an explicit ux.required declaration. The
    // reviewer PASS routes to the UX reviewer only when the task
    // declares ux.required === true, so an omitted declaration silently
    // skips the independent rendered-evidence review - eight SRPG
    // presentation tasks shipped that way before this gate existed.
    // The declaration is the planner's explicit decision (true when
    // acceptance is judged on rendered/visual evidence, false when it
    // is not); the platform does not guess which tasks are visual.
    // Finished tasks (DONE / SKIPPED / OBSOLETE in the exec record)
    // are exempt: their outcome can no longer change.
    if (requireUxDecision) {
      const execStates = new Map();
      for (const ex of this.listExecTasks()) {
        if (!ex.embedded) execStates.set(ex.id, ex.data?.state ?? null);
      }
      for (const t of tasks) {
        if (retiredIds.has(t.id)) continue;
        const state = execStates.get(t.id);
        if (state === 'DONE' || state === 'SKIPPED' || state === 'OBSOLETE') continue;
        if (typeof t.ux?.required !== 'boolean') {
          errors.push(`task ${t.id}: ux.required is not declared - this project has UX review enabled, so every task that can still execute must declare ux: {required: true} when its acceptance is judged on rendered/visual evidence, or ux: {required: false} when it is not`);
        }
      }
    }
    // Art contract gate (art pipeline design v2): on a project that has
    // enabled the art pipeline, production lives only in ART_TASKs and
    // every ART_TASK carries a complete contract the art reviewer can
    // check against the produced files. Dormant projects are not gated:
    // their art fields keep the legacy meaning until they opt in.
    if (requireArtContracts) {
      const byId = new Map(tasks.map(t => [t.id, t]));
      const execStates = new Map();
      for (const ex of this.listExecTasks()) {
        if (!ex.embedded) execStates.set(ex.id, ex.data?.state ?? null);
      }
      for (const t of tasks) {
        // Finished and retirement-marked ART_TASKs cannot execute
        // again, so their archival contract cannot block the draft -
        // same exemption the UX gates above/below already grant. A
        // retiring producer whose consumer was already replaced
        // otherwise has no valid contract left to write: naming the
        // removed consumer dangles, and wiring a live consumer to a
        // retiring task strands it (2026-12-10, SRPG draft v732 froze
        // at final-validate with no legal repair).
        if (retiredIds.has(t.id)) continue;
        const state = execStates.get(t.id);
        if (state === 'DONE' || state === 'SKIPPED' || state === 'OBSOLETE') continue;
        this.#validateArtContract(t, byId, errors);
      }
    }
    // UX design conformance gate (owner rule, 2026-12-06): once a
    // project has an approved UX design outline (.ariad/docs/
    // UX_DESIGN.md), every ART_TASK that can still execute must cite
    // it - in contract.inputs or in an output's styleReferences - so
    // the artist produces against the settled design and the art
    // reviewer judges against it. Finished tasks are exempt, same as
    // the UX-review declaration gate above.
    if (requireUxDesignReference) {
      const execStates = new Map();
      for (const ex of this.listExecTasks()) {
        if (!ex.embedded) execStates.set(ex.id, ex.data?.state ?? null);
      }
      for (const t of tasks) {
        if (t.taskKind !== 'ART_TASK') continue;
        if (retiredIds.has(t.id)) continue;
        const state = execStates.get(t.id);
        if (state === 'DONE' || state === 'SKIPPED' || state === 'OBSOLETE') continue;
        const refs = [
          ...(t.contract?.inputs ?? []),
          ...(t.contract?.outputs ?? []).flatMap(o => o?.styleReferences ?? []),
        ].map(r => String(r));
        if (!refs.some(r => r.includes('UX_DESIGN'))) {
          errors.push(`task ${t.id}: ART_TASK contract does not reference the approved UX design outline (.ariad/docs/UX_DESIGN.md) - cite it in contract.inputs or an output's styleReferences; UI art must conform to the settled UX design`);
        }
      }
    }
    for (const t of tasks) {
      // A retiring task's own edges die with it at promote; only live
      // tasks' references must resolve (and the stranded-dependent
      // guard below keeps live tasks off retired ones).
      if (retiredIds.has(t.id)) continue;
      if (t.parentId != null && !taskIds.has(t.parentId)) errors.push(`task ${t.id}: parentId ${t.parentId} not in version ${version}`);
      for (const dep of t.dependsOn ?? []) {
        if (dep === t.id) errors.push(`task ${t.id}: dependsOn itself`);
        else if (!taskIds.has(dep)) errors.push(`task ${t.id}: dependsOn ${dep} not in version ${version}`);
      }
    }
    // Sanctioned retirement (owner decision, 2026-11-27): a task may carry
    // retirement: { reason } to declare that a plan decision ends it without
    // completion. The reason is required (the audit trail for why executed
    // work was retired), and no task that stays live may keep depending on
    // or sitting under a retired task - rewire it or co-retire it in the
    // same version, so retirement never silently strands a dependent.
    for (const t of tasks) {
      if (t.retirement == null) continue;
      const reason = typeof t.retirement === 'object' ? t.retirement.reason : null;
      if (typeof reason !== 'string' || !reason.trim()) {
        errors.push(`task ${t.id}: retirement must be an object with a non-empty reason string`);
      }
    }
    if (retiredIds.size) {
      for (const t of tasks) {
        if (retiredIds.has(t.id)) continue;
        if (t.parentId != null && retiredIds.has(t.parentId)) {
          errors.push(`task ${t.id}: parentId ${t.parentId} is retired in this version - reparent the task or retire it in the same version`);
        }
        for (const dep of t.dependsOn ?? []) {
          if (retiredIds.has(dep)) {
            errors.push(`task ${t.id}: dependsOn retired task ${dep} - rewire the dependency or retire this task in the same version`);
          }
        }
      }
    }
    // Dependency cycle check (DFS over the execution prerequisite
    // relation: dependsOn edges plus the parentage edges the execution
    // graph derives - a parent requires its children first, so a cycle
    // can run through the task tree as well as across it, and it must
    // fail here at planning time rather than in the scheduler.)
    const byId = new Map(tasks.map(t => [t.id, t]));
    const childrenOf = new Map();
    for (const t of tasks) {
      if (t.parentId && byId.has(t.parentId)) {
        const kids = childrenOf.get(t.parentId) ?? [];
        kids.push(t.id);
        childrenOf.set(t.parentId, kids);
      }
    }
    const mark = new Map();
    const visit = (id, path) => {
      if (mark.get(id) === 1) { errors.push(`dependency cycle: ${[...path, id].join(' -> ')}`); return; }
      if (mark.get(id) === 2) return;
      mark.set(id, 1);
      for (const dep of byId.get(id)?.dependsOn ?? []) if (byId.has(dep) && !retiredIds.has(dep)) visit(dep, [...path, id]);
      for (const childId of childrenOf.get(id) ?? []) if (!retiredIds.has(childId)) visit(childId, [...path, id]);
      mark.set(id, 2);
    };
    for (const t of tasks) if (!retiredIds.has(t.id)) visit(t.id, []);
    for (const c of contracts) this.#validateContract(c, errors);
    // Check coverage (owner model 2026-12-19): every feature check
    // must be claimed by at least one live task's checkIds, and every
    // claimed checkId must exist on the task's feature. This is the
    // deterministic gate (owner model 2026-12-19).
    const contractById0 = new Map(contracts.map(c => [c.id ?? c.nodeId, c]));
    const claimed = new Map();
    for (const t of tasks) {
      if (retiredIds.has(t.id)) continue;
      const feature = t.featureId != null ? contractById0.get(t.featureId) : null;
      const validIds = new Set((feature?.checks ?? []).map(c => c.id));
      for (const cid of t.checkIds ?? []) {
        if (!feature) errors.push(`task ${t.id}: checkIds require featureId referencing a feature`);
        else if (!validIds.has(cid)) errors.push(`task ${t.id}: checkId ${cid} is not a check of feature ${t.featureId}`);
        else {
          const set = claimed.get(t.featureId) ?? new Set();
          set.add(cid); claimed.set(t.featureId, set);
        }
      }
    }
    if (requireCheckCoverage && tasks.some(t => !retiredIds.has(t.id))) {
      for (const c of contracts) {
        if ((c.nodeType ?? c.kind) !== 'feature') continue;
        const cid = c.id ?? c.nodeId;
        for (const ch of c.checks ?? []) {
          if (!claimed.get(cid)?.has(ch.id)) {
            errors.push(`feature ${cid}: check ${ch.id} is not claimed by any task checkIds - plan a task that implements it or remove the check`);
          }
        }
      }
    }
    // Flat milestones (owner model 2026-12-19): a milestone is a flat
    // task list, never a tree. Milestone tasks have no milestone
    // parent; delivery tasks parent directly under a milestone (or
    // stand alone), never under another delivery task.
    for (const t of tasks) {
      if (retiredIds.has(t.id) || t.parentId == null) continue;
      const parent = byId.get(t.parentId);
      if (!parent) continue;
      if (t.taskKind === 'MILESTONE_TASK' && parent.taskKind === 'MILESTONE_TASK') {
        errors.push(`task ${t.id}: milestone tasks must not nest - milestones are a flat ordered list, use dependsOn for ordering`);
      } else if (parent.taskKind !== 'MILESTONE_TASK') {
        errors.push(`task ${t.id}: parentId ${t.parentId} is not a milestone - tasks form a flat list under their milestone, ordering via dependsOn`);
      }
    }
    // Two trees, kept separate (owner model, 2026-10-31): contracts form the
    // FEATURE tree - the reference SoT, organized by parentId - while spec
    // tasks form the milestone/task tree and REFERENCE feature nodes via
    // featureId. Milestones never appear as feature structure.
    const contractById = new Map(contracts.map(c => [c.id ?? c.nodeId, c]));
    for (const c of contracts) {
      const cid = c.id ?? c.nodeId;
      if (c.parentId != null) {
        if (c.parentId === cid) errors.push(`contract ${cid}: parentId must not be itself`);
        else if (!contractById.has(c.parentId)) errors.push(`contract ${cid}: parentId ${c.parentId} not in version ${version}`);
        else if ((contractById.get(c.parentId).nodeType ?? contractById.get(c.parentId).kind) !== 'feature') {
          errors.push(`contract ${cid}: parentId ${c.parentId} is not a feature node`);
        }
      }
    }
    const cmark = new Map();
    const cvisit = (id, path) => {
      if (cmark.get(id) === 1) { errors.push(`feature tree cycle: ${[...path, id].join(' -> ')}`); return; }
      if (cmark.get(id) === 2) return;
      cmark.set(id, 1);
      const parent = contractById.get(id)?.parentId;
      if (parent != null && contractById.has(parent)) cvisit(parent, [...path, id]);
      cmark.set(id, 2);
    };
    for (const c of contracts) cvisit(c.id ?? c.nodeId, []);
    for (const t of tasks) {
      const target = t.featureId != null ? contractById.get(t.featureId) : null;
      if (t.taskKind === 'FEATURE_TASK') {
        if (t.featureId == null) errors.push(`task ${t.id}: FEATURE_TASK requires featureId referencing a feature-tree node`);
        else if (!target) errors.push(`task ${t.id}: featureId ${t.featureId} not in version ${version}`);
        else if ((target.nodeType ?? target.kind) !== 'feature') errors.push(`task ${t.id}: featureId ${t.featureId} is not a feature node`);
      } else if (t.taskKind === 'MILESTONE_TASK') {
        if (t.featureId != null) errors.push(`task ${t.id}: MILESTONE_TASK must not carry featureId - milestones organize the task tree, features live in the feature tree`);
      } else if (t.featureId != null && !target) {
        errors.push(`task ${t.id}: featureId ${t.featureId} not in version ${version}`);
      }
    }
    return errors;
  }

  // Legacy inheritance (2026-12-20): a draft seeded from a prod
  // version that predates the current data model (SRPG: 37 features
  // without checks, nested milestones) inherits validation errors
  // the draft did not introduce. Hard-failing on inherited errors
  // made migration impossible: applyTreeOps rolled back every
  // partial repair, so the TL had to fix the whole legacy tree in
  // one ops batch (batch-857 TL_VALIDATION_EXHAUSTED). Errors that
  // already exist verbatim in the base version are inherited
  // advisories; only NEW errors block. Migration can then land in
  // batches, each batch shrinking the inherited set.
  newVersionErrors(version, opts = {}) {
    const errors = this.validateVersion(version, opts);
    const base = this.#versionRow(version)?.base_version;
    if (base == null || !errors.length) return { errors, inherited: [] };
    const baseErrors = new Set(this.validateVersion(base, opts));
    return {
      errors: errors.filter(e => !baseErrors.has(e)),
      inherited: errors.filter(e => baseErrors.has(e)),
    };
  }

  applyTreeOps(ops) {
    const draft = this.getOpenDraft();
    if (!draft) fail('NO_OPEN_DRAFT', 'no draft version is open');
    if (typeof ops === 'string') {
      // Same string-encoded-ops tolerance as the tool layer: parse it
      // here too so direct store callers get the same behaviour.
      try { ops = JSON.parse(ops); } catch {
        fail('OPS_NOT_ARRAY', 'ops must be an array of operation objects like [{"op":"upsertTask","task":{...}}]; the string passed was not valid JSON');
      }
    }
    if (!Array.isArray(ops) || !ops.length) fail('OPS_NOT_ARRAY', 'ops must be a non-empty ARRAY of operation objects like [{"op":"upsertTask","task":{"id":"...","taskKind":"FEATURE_TASK","title":"..."}}] - pass the array itself, not a JSON string or a single object');
    const version = draft.version;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      ops.forEach((op, index) => {
        const at = `ops[${index}]`;
        if (!op || typeof op !== 'object' || !op.op) fail('BAD_OP', `${at}: op.op is required - each ops entry must be an object like {\"op\":\"createTask\",\"task\":{...}}, {\"op\":\"patchTask\",\"taskId\":\"...\",\"set\":{...}}, {\"op\":\"removeTask\",\"taskId\":\"...\"}, {\"op\":\"createContract\",\"contract\":{...}}, {\"op\":\"patchContract\",\"contractId\":\"...\",\"set\":{...}} or {\"op\":\"removeContract\",\"contractId\":\"...\"}`);
        if (op.op === 'createTask' || op.op === 'upsertTask') {
          // Whole-object writes are CREATE-ONLY (owner design, 2026-11-22):
          // replacing an existing spec wholesale silently dropped fields
          // the author did not resend (SRPG v238 lost five tasks'
          // acceptanceCriteria this way). Changes go through patchTask.
          const task = op.task ?? {};
          const { id, ...spec } = task;
          if (!id) fail('BAD_OP', `${at}: ${op.op} requires task.id`);
          const exists = this.db.prepare('SELECT 1 FROM spec_tasks WHERE version = ? AND task_id = ?').get(version, id);
          if (exists) fail('BAD_OP', `${at}: ${op.op} ${id} already exists in the draft - whole-object replacement is not offered; use patchTask with only the fields you change`);
          this.db.prepare('INSERT INTO spec_tasks (version, task_id, spec_json) VALUES (?, ?, ?)')
            .run(version, id, encode(spec));
        } else if (op.op === 'patchTask') {
          const taskId = op.taskId ?? op.task?.id;
          if (!taskId) fail('BAD_OP', `${at}: patchTask requires taskId`);
          const set = op.set ?? {};
          const badFields = Object.keys(set).filter(k => !TASK_PATCH_FIELDS.includes(k));
          if (badFields.length) fail('BAD_OP', `${at}: patchTask cannot set ${badFields.join(', ')} - patchable task fields: ${TASK_PATCH_FIELDS.join(', ')}`);
          const row = this.db.prepare('SELECT spec_json FROM spec_tasks WHERE version = ? AND task_id = ?').get(version, taskId);
          if (!row) fail('BAD_OP', `${at}: patchTask ${taskId} is not in the draft - use createTask for a new task`);
          const merged = { ...decode(row.spec_json), ...structuredClone(set) };
          this.db.prepare('UPDATE spec_tasks SET spec_json = ? WHERE version = ? AND task_id = ?')
            .run(encode(merged), version, taskId);
        } else if (op.op === 'removeTask') {
          if (!op.taskId) fail('BAD_OP', `${at}: removeTask requires taskId`);
          this.db.prepare('DELETE FROM spec_tasks WHERE version = ? AND task_id = ?').run(version, op.taskId);
        } else if (op.op === 'createContract' || op.op === 'upsertContract') {
          const contract = op.contract ?? {};
          const cid = contract.id ?? contract.nodeId;
          if (!cid) fail('BAD_OP', `${at}: ${op.op} requires contract.id`);
          const exists = this.db.prepare('SELECT 1 FROM spec_contracts WHERE version = ? AND contract_id = ?').get(version, cid);
          if (exists) fail('BAD_OP', `${at}: ${op.op} ${cid} already exists in the draft - whole-object replacement is not offered; use patchContract with only the fields you change`);
          const { id, ...rest } = contract;
          this.db.prepare('INSERT INTO spec_contracts (version, contract_id, contract_json) VALUES (?, ?, ?)')
            .run(version, cid, encode(rest));
        } else if (op.op === 'patchContract') {
          const contractId = op.contractId ?? op.contract?.id ?? op.contract?.nodeId;
          if (!contractId) fail('BAD_OP', `${at}: patchContract requires contractId`);
          const set = op.set ?? {};
          const badFields = Object.keys(set).filter(k => !CONTRACT_PATCH_FIELDS.includes(k));
          if (badFields.length) fail('BAD_OP', `${at}: patchContract cannot set ${badFields.join(', ')} - patchable contract fields: ${CONTRACT_PATCH_FIELDS.join(', ')}`);
          const row = this.db.prepare('SELECT contract_json FROM spec_contracts WHERE version = ? AND contract_id = ?').get(version, contractId);
          if (!row) fail('BAD_OP', `${at}: patchContract ${contractId} is not in the draft - use createContract for a new contract`);
          const merged = { ...decode(row.contract_json), ...structuredClone(set) };
          this.db.prepare('UPDATE spec_contracts SET contract_json = ? WHERE version = ? AND contract_id = ?')
            .run(encode(merged), version, contractId);
        } else if (op.op === 'removeContract') {
          if (!op.contractId) fail('BAD_OP', `${at}: removeContract requires contractId`);
          this.db.prepare('DELETE FROM spec_contracts WHERE version = ? AND contract_id = ?').run(version, op.contractId);
        } else {
          fail('BAD_OP', `${at}: unknown op ${op.op}`);
        }
      });
      const { errors, inherited } = this.newVersionErrors(version);
      if (errors.length) fail('TREE_VALIDATION_FAILED', `draft version ${version} failed validation`, errors);
      this.db.exec('COMMIT');
      return { draftVersion: version, applied: ops.length, inheritedErrors: inherited };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  diffDraft() {
    const draft = this.getOpenDraft();
    if (!draft) fail('NO_OPEN_DRAFT', 'no draft version is open');
    const base = draft.base_version;
    const baseTasks = new Map((base == null ? [] : this.listSpecTasks(base)).map(t => [t.id, t]));
    const draftTasks = new Map(this.listSpecTasks(draft.version).map(t => [t.id, t]));
    const baseContracts = new Map((base == null ? [] : this.listSpecContracts(base)).map(c => [c.id, c]));
    const draftContracts = new Map(this.listSpecContracts(draft.version).map(c => [c.id, c]));
    const changed = (a, b) => stableStringify(a) !== stableStringify(b);
    const out = {
      draftVersion: draft.version, baseVersion: base,
      tasks: { added: [], removed: [], changed: [] },
      contracts: { added: [], removed: [], changed: [] },
    };
    for (const [id, t] of draftTasks) {
      if (!baseTasks.has(id)) out.tasks.added.push(id);
      else if (changed(baseTasks.get(id), t)) out.tasks.changed.push(id);
    }
    for (const id of baseTasks.keys()) if (!draftTasks.has(id)) out.tasks.removed.push(id);
    for (const [id, c] of draftContracts) {
      if (!baseContracts.has(id)) out.contracts.added.push(id);
      else if (changed(baseContracts.get(id), c)) out.contracts.changed.push(id);
    }
    for (const id of baseContracts.keys()) if (!draftContracts.has(id)) out.contracts.removed.push(id);
    // Field-level detail + a canonical hash of the delta (owner design,
    // 2026-11-22): reviewers approve THIS diff, and promotion re-computes
    // the hash - what was approved must be what lands. Values are capped
    // so review payloads stay readable; the hash covers the capped form,
    // which is exactly what reviewers see.
    const capVal = (v) => {
      if (v === undefined) return null;
      const s = stableStringify(v);
      return s.length > 400 ? s.slice(0, 400) + '...' : JSON.parse(s);
    };
    const fieldDetail = (baseMap, draftMap, changedIds) => {
      const detail = {};
      for (const id of changedIds) {
        const a = baseMap.get(id) ?? {};
        const b = draftMap.get(id) ?? {};
        const fields = {};
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
          if (stableStringify(a[k]) !== stableStringify(b[k])) fields[k] = { from: capVal(a[k]), to: capVal(b[k]) };
        }
        detail[id] = fields;
      }
      return detail;
    };
    out.detail = {
      tasks: fieldDetail(baseTasks, draftTasks, out.tasks.changed),
      contracts: fieldDetail(baseContracts, draftContracts, out.contracts.changed),
    };
    out.diffHash = sha256(stableStringify({
      baseVersion: base,
      tasks: { added: [...out.tasks.added].sort(), removed: [...out.tasks.removed].sort(), changed: out.detail.tasks },
      contracts: { added: [...out.contracts.added].sort(), removed: [...out.contracts.removed].sort(), changed: out.detail.contracts },
    }));
    out.protectedTasks = this.protectedTasks();
    out.promotionBlockers = this.promotionBlockers(draft.version);
    return out;
  }

  contentHash(version) {
    const tasks = this.listSpecTasks(version).sort((a, b) => a.id.localeCompare(b.id));
    const contracts = this.listSpecContracts(version).sort((a, b) => a.id.localeCompare(b.id));
    return sha256(stableStringify({ tasks, contracts }));
  }

  // Executed-work protection, made visible BEFORE promotion: the frozen
  // set (DONE / NEEDS_HUMAN / SYSTEM_BLOCKED), the in-flight set
  // (WORKING / RESULT_READY) and the started set (between stages, e.g.
  // READY, with executed stages in history) are execution-side facts
  // that spec drafts do not carry, so planners historically learned them
  // one promotion refusal at a time (SRPG batch-60: three gate rounds,
  // one task each). protectedTasks lists them; promotionBlockers checks
  // a draft against prod for ALL of them at once.
  protectedTasks() {
    const frozen = [];
    const inFlight = [];
    const started = [];
    for (const ex of this.listExecTasks()) {
      if (ex.embedded) continue;
      const state = ex.data?.state;
      if (GATE_STATES_FROZEN.includes(state)) frozen.push({ id: ex.id, state });
      else if (GATE_STATES_IN_FLIGHT.includes(state)) inFlight.push({ id: ex.id, state });
      else if (isStartedTask(state, ex.data)) started.push({ id: ex.id, state });
    }
    return { frozen, inFlight, started };
  }

  // Retire adoption (owner decision, 2026-12-03): when a draft retires
  // a task, its protected children may be re-homed to a live successor
  // in the same draft. parentId is the only gate-signature field that
  // may change for such a child; every other signature field must match
  // prod, the old parent must be retired by this same draft, and the
  // new parent must stay live in the draft. Any other re-signing of a
  // protected task still blocks promotion below.
  #isRetireAdoption(draftVersion, prodSpec, draftSpec) {
    if (!prodSpec || !draftSpec) return false;
    const oldParentId = prodSpec.parentId ?? null;
    const newParentId = draftSpec.parentId ?? null;
    if (!oldParentId || !newParentId || oldParentId === newParentId) return false;
    const sameList = (a, b) => {
      const xs = [...(a ?? [])].sort();
      const ys = [...(b ?? [])].sort();
      return xs.length === ys.length && xs.every((x, i) => x === ys[i]);
    };
    if ((draftSpec.executionMode ?? null) !== (prodSpec.executionMode ?? null)) return false;
    if (!sameList(draftSpec.dependsOn, prodSpec.dependsOn)) return false;
    if (!sameList(draftSpec.interfaceIds, prodSpec.interfaceIds)) return false;
    const oldParentDraft = this.getSpecTask(draftVersion, oldParentId);
    const retireReason = typeof oldParentDraft?.retirement?.reason === 'string' ? oldParentDraft.retirement.reason.trim() : '';
    if (!retireReason) return false;
    const newParentDraft = this.getSpecTask(draftVersion, newParentId);
    if (!newParentDraft || newParentDraft.retirement) return false;
    return true;
  }

  // Legacy flatten adoption (2026-12-20): flattening a pre-model
  // nested tree necessarily reparents protected DONE tasks, and
  // parentId is in the gate signature - so even a perfect migration
  // diff could never promote (SRPG batch-857: 2 nested protected
  // DONE tasks). A parentId-only move OUT of legacy-invalid nesting
  // (parent not a milestone, or milestone under milestone) to a
  // milestone or top level is metadata migration, not a rewrite of
  // executed work. checkIds may only grow (claiming newly added
  // legacy checks); every other signature field must match prod.
  #isLegacyFlattenAdoption(draftVersion, prodSpec, draftSpec) {
    if (!prodSpec || !draftSpec) return false;
    const sameList = (a, b) => {
      const xs = [...(a ?? [])].sort(); const ys = [...(b ?? [])].sort();
      return xs.length === ys.length && xs.every((x, i) => x === ys[i]);
    };
    if ((draftSpec.executionMode ?? null) !== (prodSpec.executionMode ?? null)) return false;
    if (!sameList(draftSpec.dependsOn, prodSpec.dependsOn)) return false;
    const prodChecks = new Set(prodSpec.checkIds ?? []);
    if (![...prodChecks].every(c => (draftSpec.checkIds ?? []).includes(c))) return false;
    const oldParentId = prodSpec.parentId ?? null;
    const newParentId = draftSpec.parentId ?? null;
    if (oldParentId === newParentId) return true; // checkIds-growth only
    if (!oldParentId) return false;
    const prod = this.getProdVersion();
    const oldParent = prod == null ? null : this.getSpecTask(prod, oldParentId);
    if (!oldParent) return false;
    const legacyNested = oldParent.taskKind !== 'MILESTONE_TASK'
      || prodSpec.taskKind === 'MILESTONE_TASK';
    if (!legacyNested) return false;
    if (newParentId == null) return true;
    const newParent = this.getSpecTask(draftVersion, newParentId);
    return !!newParent && newParent.taskKind === 'MILESTONE_TASK' && !newParent.retirement;
  }

  promotionBlockers(draftVersion) {
    const prod = this.getProdVersion();
    const blockers = [];
    for (const ex of this.listExecTasks()) {
      if (ex.embedded) continue;
      const state = ex.data?.state;
      const frozen = GATE_STATES_FROZEN.includes(state);
      const inFlight = GATE_STATES_IN_FLIGHT.includes(state);
      // Started tasks are executed work too (SRPG fix-cinematic,
      // 2026-11-06: developer PASS recorded, task back in READY at
      // test_engineer, a later promotion dropped its spec and the
      // orphan was silently reclassified OBSOLETE - the project
      // SUCCEEDED without it). Protect them like frozen tasks.
      const started = isStartedTask(state, ex.data);
      if (!frozen && !inFlight && !started) continue;
      const draftSpec = this.getSpecTask(draftVersion, ex.id);
      const prodSpec = prod == null ? null : this.getSpecTask(prod, ex.id);
      // Retirement markers on tasks that may not be retired yet: work in
      // flight must settle first, and a gated task's pending human gate
      // must be decided - retirement never bypasses either. (DONE and
      // started tasks retire cleanly; the removal / gate-signature checks
      // below still apply unchanged, so retirement cannot smuggle a
      // re-signing of the task it retires.)
      const retireReason = typeof draftSpec?.retirement?.reason === 'string' ? draftSpec.retirement.reason.trim() : '';
      if (draftSpec && retireReason) {
        if (inFlight) {
          blockers.push({ id: ex.id, state, reason: 'retire-in-flight', code: 'RETIRE_TASK_IN_FLIGHT', message: `draft retires in-flight task ${ex.id}; retirement defers until delivery settles` });
        } else if (state === 'NEEDS_HUMAN' || state === 'SYSTEM_BLOCKED') {
          blockers.push({ id: ex.id, state, reason: 'retire-gated', code: 'RETIRE_TASK_GATED', message: `draft retires ${state} task ${ex.id}; the pending gate must be decided before the task can be retired` });
        }
      }
      if (!draftSpec) {
        blockers.push(frozen
          ? { id: ex.id, state, reason: 'removed', code: 'PROMOTION_REMOVES_EXECUTED_TASK', message: `draft removes ${state} task ${ex.id}` }
          : started
            ? { id: ex.id, state, reason: 'removed', code: 'PROMOTION_REMOVES_STARTED_TASK', message: `draft removes ${state} task ${ex.id} with executed stages in its history` }
            : { id: ex.id, state, reason: 'removed', code: 'UNIFIED_TASK_DELIVERY_IN_FLIGHT', message: `draft touches in-flight task ${ex.id}; promotion defers` });
      } else if (prodSpec && gateSignature(draftSpec) !== gateSignature(prodSpec) && !this.#isRetireAdoption(draftVersion, prodSpec, draftSpec) && !this.#isLegacyFlattenAdoption(draftVersion, prodSpec, draftSpec)) {
        blockers.push(frozen
          ? { id: ex.id, state, reason: 'gate-signature-changed', code: state === 'DONE' ? 'REVISE_COMPLETED_TASK' : 'REVISE_BLOCKED_TASK', message: `draft changes the gate signature of ${state} task ${ex.id}` }
          : started
            ? { id: ex.id, state, reason: 'gate-signature-changed', code: 'REVISE_STARTED_TASK', message: `draft changes the gate signature of ${state} task ${ex.id} with executed stages in its history` }
            : { id: ex.id, state, reason: 'gate-signature-changed', code: 'UNIFIED_TASK_DELIVERY_IN_FLIGHT', message: `draft touches in-flight task ${ex.id}; promotion defers` });
      }
    }
    return blockers;
  }

  promoteDraft({ approvedBy = null } = {}) {
    const draft = this.getOpenDraft();
    if (!draft) fail('NO_OPEN_DRAFT', 'no draft version is open');
    const { errors } = this.newVersionErrors(draft.version);
    if (errors.length) fail('TREE_VALIDATION_FAILED', `draft version ${draft.version} failed validation`, errors);
    // Promotion guards: executed work is never silently rewritten or
    // dropped. ALL blockers are reported at once - reporting only the
    // first turned every repair round into whack-a-mole (SRPG batch-60:
    // the gate named one DONE task per round, three rounds running).
    const blockers = this.promotionBlockers(draft.version);
    if (blockers.length === 1) {
      const b = blockers[0];
      fail(b.code, b.message, { taskId: b.id, state: b.state, violations: blockers });
    }
    if (blockers.length > 1) {
      fail('PROMOTION_BLOCKED_BY_EXECUTED_WORK',
        `draft violates executed-work protection on ${blockers.length} tasks - restore every one of them to its production spec (or restore the removed task) before resubmitting: ${blockers.map(b => `${b.id} (${b.state}: ${b.reason})`).join(', ')}`,
        { violations: blockers });
    }
    // Sanctioned retirement landing (owner decision, 2026-11-27): draft
    // tasks carrying retirement: { reason } are dropped from the promoted
    // spec and their exec records are marked OBSOLETE with a TASK_RETIRED
    // history entry, all inside the flip transaction - a retired task is
    // never silently dropped (plain removal of protected work is refused
    // above) and never stays behind as a schedulable spec.
    const retired = this.listSpecTasks(draft.version)
      .filter(t => typeof t.retirement?.reason === 'string' && t.retirement.reason.trim());
    const ts = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const t of retired) {
        this.db.prepare('DELETE FROM spec_tasks WHERE version = ? AND task_id = ?').run(draft.version, t.id);
      }
      const hash = this.contentHash(draft.version);
      this.db.prepare("UPDATE spec_versions SET state = 'archived' WHERE state = 'prod'").run();
      this.db.prepare("UPDATE spec_versions SET state = 'prod', approved_by = ?, approved_at = ?, content_hash = ? WHERE version = ?")
        .run(approvedBy, ts, hash, draft.version);
      this.#metaSet('prod_version', draft.version);
      for (const t of retired) {
        const ex = this.getExecTask(t.id);
        if (ex && !ex.embedded) {
          this.updateExecTask(t.id, { state: 'OBSOLETE', execution: null },
            { type: 'TASK_RETIRED', reason: t.retirement.reason, version: draft.version, at: ts });
        }
      }
      this.db.exec('COMMIT');
      return { version: draft.version, contentHash: hash, retired: retired.map(t => t.id) };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // ---- execution side ----------------------------------------------------

  upsertExecTask(record, { embedded = false } = {}) {
    if (!record?.id) throw new Error('exec task record.id is required');
    const projectId = record.projectId ?? this.projectId;
    if (!projectId) throw new Error('exec task projectId is required (initProject first)');
    const { id, projectId: _p, version, updatedAt, ...data } = record;
    const existing = this.getExecTask(id);
    const nextVersion = (existing?.version ?? 0) + 1;
    this.db.prepare('INSERT INTO exec_tasks (id, project_id, embedded, data_json, version, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, embedded = excluded.embedded, version = excluded.version, updated_at = excluded.updated_at')
      .run(id, projectId, embedded ? 1 : 0, encode(data), nextVersion, nowIso());
    this._effectiveTasksCache = null;
    return this.getExecTask(id);
  }

  getExecTask(id) {
    const row = this.db.prepare('SELECT * FROM exec_tasks WHERE id = ?').get(id);
    if (!row) return null;
    return { id: row.id, projectId: row.project_id, embedded: !!row.embedded, data: decode(row.data_json), version: row.version, updatedAt: row.updated_at };
  }

  listExecTasks() {
    return this.db.prepare('SELECT * FROM exec_tasks ORDER BY rowid').all()
      .map(row => ({ id: row.id, projectId: row.project_id, embedded: !!row.embedded, data: decode(row.data_json), version: row.version, updatedAt: row.updated_at }));
  }

  updateExecTask(id, patch = {}, historyEntry = null) {
    const current = this.getExecTask(id);
    if (!current) throw new Error(`unknown exec task: ${id}`);
    const data = { ...current.data, ...structuredClone(patch) };
    if (historyEntry) data.history = [...(data.history ?? []), historyEntry];
    return this.upsertExecTask({ id, projectId: current.projectId, ...data }, { embedded: current.embedded });
  }

  effectiveTasks() {
    // Memoized: every merged listTasks()/getTask() call recomputed this
    // merge (two table reads, a decode of every exec history, a full
    // object rebuild), and one reconcile pass calls it many times. The
    // inputs change only when the prod pointer moves (promotion - prod
    // spec rows themselves are immutable), when an exec task is
    // upserted (the single write funnel, which invalidates below), or
    // when the store reopens on a fresh connection.
    const prod = this.getProdVersion();
    const cached = this._effectiveTasksCache;
    if (cached && cached.prodVersion === prod) return [...cached.tasks];
    const specs = prod == null ? [] : this.listSpecTasks(prod);
    const specIds = new Set(specs.map(s => s.id));
    const execById = new Map(this.listExecTasks().map(e => [e.id, e]));
    // milestoneId is never stored on a spec: it is the task's nearest
    // MILESTONE_TASK ancestor in the task tree (a milestone task's own id).
    const specById = new Map(specs.map(s => [s.id, s]));
    const milestoneOf = (spec) => {
      if (spec.taskKind === 'MILESTONE_TASK') return spec.id;
      const seen = new Set([spec.id]);
      let cursor = specById.get(spec.parentId);
      while (cursor && !seen.has(cursor.id)) {
        if (cursor.taskKind === 'MILESTONE_TASK') return cursor.id;
        seen.add(cursor.id);
        cursor = specById.get(cursor.parentId);
      }
      return null;
    };
    const out = [];
    for (const spec of specs) {
      // Media-production tasks (art.required) enter delivery at the artist
      // stage: the artist produces the named deliverables first, then the
      // executor hands off to developer for integration. ART_TASKs enter
      // there too - production is their whole flow. The entry stage
      // only fills a stage that execution has not established yet - it
      // never rewinds a task that already has one.
      const entryStage = spec.taskKind === 'ART_TASK' || spec.art?.required ? 'artist' : 'developer';
      const ex = execById.get(spec.id);
      if (ex && !ex.embedded) {
        // Exec data is the execution face of the spec task (state, stage,
        // history, execution, artifacts, result fields, input overrides);
        // it can never carry spec fields - writers strip them (see
        // VersionedTaskStore), and upsertExecTask strips id/projectId.
        out.push({
          ...spec, ...ex.data, projectId: this.projectId, milestoneId: milestoneOf(spec),
          // Triaged-fix insertion edges (owner model, 2026-12-19): a
          // fix inserted before this task is recorded on the exec
          // record, never in the version-owned spec dependsOn.
          dependsOn: [...new Set([...(spec.dependsOn ?? []), ...(ex.data.insertedDependsOn ?? [])])],
          input: { ...(spec.input ?? {}), ...(ex.data.input ?? {}) },
          state: ex.data.state ?? 'READY', stage: ex.data.stage ?? entryStage,
          history: ex.data.history ?? [], execution: ex.data.execution ?? null,
          artifacts: ex.data.artifacts ?? null,
          version: ex.version, updatedAt: ex.updatedAt,
        });
      } else {
        out.push({ ...spec, projectId: this.projectId, milestoneId: milestoneOf(spec), state: 'READY', stage: entryStage, history: [], execution: null, artifacts: null, version: 1, updatedAt: null });
      }
    }
    for (const ex of this.listExecTasks()) {
      if (ex.embedded) {
        out.push({ ...ex.data, id: ex.id, projectId: ex.projectId, version: ex.version, updatedAt: ex.updatedAt });
      } else if (!specIds.has(ex.id)) {
        out.push({ id: ex.id, projectId: ex.projectId, state: ex.data.state === 'DONE' ? 'DONE' : 'OBSOLETE', stage: ex.data.stage ?? null, history: ex.data.history ?? [], execution: ex.data.execution ?? null, artifacts: ex.data.artifacts ?? null, specMissing: true, version: ex.version, updatedAt: ex.updatedAt });
      }
    }
    this._effectiveTasksCache = { prodVersion: prod, tasks: out };
    return [...out];
  }

  getEffectiveTask(id) {
    return this.effectiveTasks().find(t => t.id === id) ?? null;
  }

  // ---- live issues ----------------------------------------------------------

  createIssue(issue) {
    if (!issue?.id) throw new Error('issue.id is required');
    const projectId = issue.projectId ?? this.projectId;
    const ts = nowIso();
    const { id, projectId: _p, state, ...data } = issue;
    this.db.prepare('INSERT INTO issues (id, project_id, state, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, projectId, state ?? 'OPEN', encode(data), ts, ts);
    return this.getIssue(id);
  }
  getIssue(id) {
    const row = this.db.prepare('SELECT * FROM issues WHERE id = ?').get(id);
    return row ? { ...decode(row.data_json), id: row.id, projectId: row.project_id, state: row.state, createdAt: row.created_at, updatedAt: row.updated_at } : null;
  }
  listIssues({ states = null } = {}) {
    const rows = this.db.prepare('SELECT * FROM issues ORDER BY rowid').all();
    return rows.map(row => ({ ...decode(row.data_json), id: row.id, projectId: row.project_id, state: row.state, createdAt: row.created_at, updatedAt: row.updated_at }))
      .filter(i => !states || states.includes(i.state));
  }
  updateIssue(id, patch) {
    const current = this.getIssue(id);
    if (!current) throw new Error(`unknown issue: ${id}`);
    const { id: _i, projectId, state, createdAt, updatedAt, ...data } = { ...current, ...patch };
    this.db.prepare('UPDATE issues SET state = ?, data_json = ?, updated_at = ? WHERE id = ?')
      .run(state ?? current.state, encode(data), nowIso(), id);
    return this.getIssue(id);
  }
}
