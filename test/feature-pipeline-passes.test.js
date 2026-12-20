import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plannerFlowTasks, plannerPhaseReady, usesFeaturePassFlow } from '../src/v2/planner-flow.js';
import { createDefaultV2Roles } from '../src/v2/default-roles.js';
import { plannerPrompt } from '../src/v2/role-prompts.js';
import { buildTechLeadPrompt } from '../src/v2/tech-lead-prompt.js';
import { VersionedStore } from '../src/v2/versioned-store.js';
import { recordRequirementsApproval } from '../src/v2/project-docs.js';

// TL general agent (owner, 2026-12-19): the Tech Lead is not a task
// in a planning chain. A batch carries at most three phase records
// with no dependsOn chain - [requirements-delta (pm)] -> tl wake
// record -> [pm-review (pm)] - phase order enforced by the
// scheduler's plannerPhaseReady gate. The TL submits a structured
// DB draft diff; the deterministic validation gate runs inline in
// the submission transition (PASS promotes, FAIL returns the exact
// errors to the same TL session, bounded). PM keeps only the
// requirements side.

const req = purpose => [{ id: `r-${purpose}`, request: { purpose }, context: {} }];
const names = tasks => tasks.map(t => t.id.split(':').pop());

test('requirements-changing batches: TL wake record plus pm-review, no task chain', () => {
  for (const purpose of ['INITIAL_PLAN', 'UPDATE_DELIVERY_PLAN']) {
    assert.equal(usesFeaturePassFlow(req(purpose)), true, purpose);
    const tasks = plannerFlowTasks('batch-1-1', req(purpose));
    assert.deepEqual(names(tasks), ['tl', 'pm-review']);
    assert.ok(tasks.every(t => t.dependsOn === undefined), 'no dependsOn chain');
    assert.equal(tasks[0].stage, 'tech_lead');
    assert.equal(tasks[0].input.purpose, 'TL_PLANNING');
    assert.equal(tasks[1].input.purpose, 'PLANNER_PM_REVIEW');
  }
});

test('pure implementation batches: TL wake record alone, PM never involved', () => {
  for (const purpose of ['TRIAGE_AND_ASSIGN_ISSUE', 'REPLAN_TASK', 'PRODUCT_DECISION_REPLAN']) {
    assert.equal(usesFeaturePassFlow(req(purpose)), false, purpose);
    const tasks = plannerFlowTasks('batch-3-3', req(purpose));
    assert.deepEqual(names(tasks), ['tl'], purpose);
    assert.equal(tasks[0].input.purpose, 'TL_PLANNING');
  }
  // PM revision batches must close with pm-review or the revised draft
  // validates but never promotes (wordcount experiment 2026-12-19).
  const revision = plannerFlowTasks('batch-3-3', req('PM_PLAN_REVISION'));
  assert.deepEqual(names(revision), ['tl', 'pm-review']);
  const authoring = plannerFlowTasks('batch-r', [{ id: 'x', request: { purpose: 'REQUIREMENTS_AUTHORING' }, context: {} }]);
  assert.equal(authoring.length, 1);
  assert.equal(authoring[0].input.purpose, 'REQUIREMENTS_AUTHORING');
});

test('plannerPhaseReady gates TL on the PM delta and pm-review on the TL', () => {
  const tasks = plannerFlowTasks('batch-7-7', [
    { id: 'r', request: { purpose: 'LOCAL_REPLAN' }, context: {} },
    { id: 'i', request: { purpose: 'INITIAL_PLAN' }, context: {} },
  ]);
  assert.deepEqual(names(tasks), ['requirements-delta', 'tl', 'pm-review']);
  const withStates = states => tasks.map((t, i) => ({ ...t, state: states[i] }));
  let flow = withStates(['READY', 'READY', 'READY']);
  assert.equal(plannerPhaseReady(flow[0], flow), true);
  assert.equal(plannerPhaseReady(flow[1], flow), false, 'TL waits for the PM requirements delta');
  assert.equal(plannerPhaseReady(flow[2], flow), false, 'pm-review waits for the TL');
  flow = withStates(['DONE', 'READY', 'READY']);
  assert.equal(plannerPhaseReady(flow[1], flow), true);
  assert.equal(plannerPhaseReady(flow[2], flow), false);
  flow = withStates(['DONE', 'DONE', 'READY']);
  assert.equal(plannerPhaseReady(flow[2], flow), true);
  // A TL record escalated to another stage is still the TL phase.
  flow = withStates(['DONE', 'NEEDS_HUMAN', 'READY']);
  assert.equal(plannerPhaseReady(flow[2], flow), false);
});

const CONTRACT = { id: 'feature.alpha', nodeType: 'feature', checks: [{ id: 'c1', text: 'Alpha behaves.' }] };
const TASK_A = { id: 'a-task', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Alpha task', parentId: null, dependsOn: [], executionMode: 'direct' };

function tlSetup({ draftOps = null, siblings = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-tl-agent-'));
  mkdirSync(join(dir, '.ariad', 'docs'), { recursive: true });
  writeFileSync(join(dir, '.ariad', 'docs', 'REQUIREMENTS.md'), '# Requirements\n\n## 1. Alpha\nAlpha must behave.\n');
  recordRequirementsApproval(dir, { approvedBy: 'test' });
  const dbPath = join(dir, 'state.db');
  const vs = new VersionedStore(dbPath);
  vs.initProject('P');
  if (draftOps) {
    vs.createDraft({ createdBy: 'tl' });
    vs.applyTreeOps(draftOps);
  }
  vs.close();
  const project = { id: 'P', versionedTree: true, workspace: dir, goal: 'G', mode: 'STANDARD', deliveryEnabled: false, version: 1 };
  const store = {
    filePath: dbPath,
    getProject: () => project,
    updateProject: (id, version, patch) => { Object.assign(project, patch); project.version += 1; },
    listTasksByScope: () => siblings,
    listPlanningRequests: () => [],
    listAllTasks: () => siblings,
  };
  const roles = createDefaultV2Roles({ store, workspace: dir, enqueuePlanning: () => {} });
  const task = {
    id: 'planner:batch-1-1:tl', projectId: 'P', taskKind: 'PLANNING', stage: 'tech_lead',
    flowId: 'planner:P:batch-1-1', history: [],
    input: { purpose: 'TL_PLANNING', planningBatchId: 'batch-1-1', requests: [] },
  };
  return { dir, dbPath, project, roles, task };
}

test('TL submission: deterministic gate PASS promotes inline and opens delivery (no pm-review)', () => {
  const { dbPath, project, roles, task } = tlSetup({
    draftOps: [{ op: 'upsertContract', contract: CONTRACT }, { op: 'upsertTask', task: TASK_A }],
  });
  const out = roles.tech_lead.transition({ task, result: { outcome: 'PLANNED', summary: 'diff ready', result: {} } });
  assert.equal(out.state, 'DONE');
  assert.equal(out.transitionHistory.type, 'TL_PLAN_PROMOTED');
  assert.equal(project.deliveryEnabled, true);
  const vs = new VersionedStore(dbPath);
  try {
    assert.equal(vs.getProdVersion(), 1);
    assert.equal(vs.getOpenDraft(), null);
  } finally { vs.close(); }
});

test('TL submission: with pm-review in the batch, PASS hands promotion to the PM', () => {
  const siblings = [{ id: 'planner:batch-1-1:pm-review', input: { planningBatchId: 'batch-1-1', purpose: 'PLANNER_PM_REVIEW' } }];
  const { dbPath, roles, task } = tlSetup({
    draftOps: [{ op: 'upsertContract', contract: CONTRACT }, { op: 'upsertTask', task: TASK_A }],
    siblings,
  });
  const out = roles.tech_lead.transition({ task, result: { outcome: 'PLANNED', summary: 'diff ready', result: {} } });
  assert.equal(out.state, 'DONE');
  assert.equal(out.transitionHistory.type, 'TL_PLAN_VALIDATED');
  const vs = new VersionedStore(dbPath);
  try {
    assert.equal(vs.getProdVersion(), null);
    assert.ok(vs.getOpenDraft(), 'draft stays open for pm-review promotion');
  } finally { vs.close(); }
});

test('TL submission: validation FAIL returns exact errors to the same session, bounded, then NEEDS_HUMAN', () => {
  // Draft with a contract whose check no task claims: validateVersion fails.
  const { roles, task } = tlSetup({
    draftOps: [{ op: 'upsertContract', contract: CONTRACT }, { op: 'upsertTask', task: { ...TASK_A, checkIds: [] } }],
  });
  let current = task;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const out = roles.tech_lead.transition({ task: current, result: { outcome: 'PLANNED', summary: 'diff', result: {} } });
    assert.equal(out.state, 'READY', `attempt ${attempt}`);
    assert.equal(out.stage, 'tech_lead');
    assert.equal(out.transitionHistory.type, 'TL_VALIDATION_RETRY');
    assert.equal(out.input.tlValidationRetries, attempt);
    assert.equal(out.input.previousGateFailure.stage, 'plan_validation');
    assert.ok(out.input.previousGateFailure.error.length > 0, 'exact error rides back');
    current = { ...current, input: out.input };
  }
  const exhausted = roles.tech_lead.transition({ task: current, result: { outcome: 'PLANNED', summary: 'diff', result: {} } });
  assert.equal(exhausted.state, 'NEEDS_HUMAN');
  assert.equal(exhausted.transitionHistory.type, 'TL_VALIDATION_EXHAUSTED');
});

test('TL wake record runs a batch-persistent session; other TL work stays fresh', () => {
  const { roles, task } = tlSetup();
  const project = { id: 'P', workspace: '/tmp', mode: 'STANDARD' };
  const prepared = roles.tech_lead.prepare({ project, task });
  assert.equal(prepared.sessionPolicy, 'persistent');
  assert.equal(prepared.sessionKey, 'tech_lead:P:batch-1-1');
  assert.equal(prepared.context.sessionKey, 'tech_lead:P:batch-1-1');
});

test('TL prompt carries the single-pass model, Supports rule and sweep mandate', () => {
  const store = { listPlanningRequests: () => [], listTasks: () => [], listAllTasks: () => [], listTasksByStates: () => [], listTasksByFlow: () => [], listTasksByScope: () => [], listHumanDecisions: () => [] };
  const project = { id: 'P', spec: 'spec', mode: 'NEW' };
  const prompt = plannerPrompt({
    store, project, artifactRoot: '/tmp',
    task: { id: 'planner:b:tl', projectId: 'P', input: { purpose: 'TL_PLANNING', requests: [{ request: { purpose: 'INITIAL_PLAN' } }] } },
  });
  assert.match(prompt, /SINGLE TL PASS/);
  assert.match(prompt, /CHECK LIST|check list/i);
  assert.match(prompt, /Supports/);
  assert.match(prompt, /SWEEP ACCOUNTING IS DERIVED, NOT AUTHORED/);
  assert.match(buildTechLeadPrompt({ projectContext: {}, schema: null }), /Supports declarations/);
});
