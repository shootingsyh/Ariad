import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteV2Store } from '../src/v2/sqlite-store.js';
import { VersionedStore } from '../src/v2/versioned-store.js';
import { AriadService } from '../src/runtime/ariad-service.js';
import { AriadProjectManager } from '../src/runtime/project-manager.js';
import { ARIAD_MODEL_ROLES } from '../src/runtime/role-models.js';
import { determinePlanPath, planPathOfRequest, PLAN_GUIDANCE } from '../src/v2/plan-entry.js';
import { plannerFlowTasks, createNextPlanningBatch, plannerPhaseReady, usesFeaturePassFlow } from '../src/v2/planner-flow.js';
import { plannerPrompt } from '../src/v2/role-prompts.js';
import { validatePlanDraft } from '../src/v2/plan-validation.js';
import { createDefaultV2Roles } from '../src/v2/default-roles.js';
import { recordRequirementsApproval } from '../src/v2/project-docs.js';

// One planning entrance (owner, 2026-12-19): begin-iteration /
// replan / takeover merged into `project plan`. The path is
// determined from state - no feature tree: takeover; tree with the
// current milestone not terminal: replan; tree with every delivery
// task terminal: iterate.

function seedProdTree(dbPath) {
  const vs = new VersionedStore(dbPath);
  try {
    vs.initProject('P');
    vs.createDraft({ createdBy: 'tl' });
    vs.applyTreeOps([
      { op: 'upsertContract', contract: { id: 'feature.alpha', nodeType: 'feature', checks: [{ id: 'c1', text: 'user sees alpha', source: 'requirements' }] } },
      { op: 'upsertTask', task: { id: 'a-task', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Alpha', parentId: null, dependsOn: [] } },
    ]);
    vs.promoteDraft({ approvedBy: 'pm' });
  } finally { vs.close(); }
}

test('determinePlanPath: no tree is takeover, live milestone is replan, all terminal is iterate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-plan-path-'));
  try {
    const dbPath = join(dir, 'state.db');
    const store = new SQLiteV2Store(dbPath);
    store.createProject({ id: 'P', workspace: dir });
    store.close();
    const fake = tasks => ({ filePath: dbPath, listAllTasks: () => tasks });
    assert.equal(determinePlanPath({ store: fake([]), projectId: 'P', workspace: dir }).path, 'takeover');
    seedProdTree(dbPath);
    const live = [{ id: 'a-task', taskKind: 'FEATURE_TASK', state: 'READY' }];
    assert.equal(determinePlanPath({ store: fake(live), projectId: 'P', workspace: dir }).path, 'replan');
    const done = [{ id: 'a-task', taskKind: 'FEATURE_TASK', state: 'DONE' }];
    const determined = determinePlanPath({ store: fake(done), projectId: 'P', workspace: dir });
    assert.equal(determined.path, 'iterate');
    assert.equal(determined.featureCount, 1);
    assert.equal(determined.deliveryTerminal, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('legacy request purposes drain under their equivalent path', () => {
  assert.equal(planPathOfRequest({ purpose: 'PLAN', path: 'iterate' }), 'iterate');
  assert.equal(planPathOfRequest({ purpose: 'LOCAL_REPLAN' }), 'replan');
  assert.equal(planPathOfRequest({ purpose: 'INITIAL_PLAN' }), 'takeover');
  assert.equal(planPathOfRequest({ purpose: 'TRIAGE_AND_ASSIGN_ISSUE' }), null);
});

function planRequest(path) {
  return [{
    id: 'P:plan:operator-test', sequence: 7, createdAt: new Date().toISOString(),
    request: { purpose: 'PLAN', path, requestedBy: 'project-owner', instruction: 'x', guidance: PLAN_GUIDANCE[path] },
    context: { sourceKind: 'project-owner-decision', planPath: path },
  }];
}

test('batch shape follows the path: takeover TL+PM review, replan PM delta+TL, iterate all three', () => {
  const purposes = tasks => tasks.map(t => t.input.purpose);
  assert.deepEqual(purposes(plannerFlowTasks('b1', planRequest('takeover'))), ['TL_PLANNING', 'PLANNER_PM_REVIEW']);
  assert.deepEqual(purposes(plannerFlowTasks('b2', planRequest('replan'))), ['LOCAL_REPLAN_REQUIREMENTS', 'TL_PLANNING']);
  assert.deepEqual(purposes(plannerFlowTasks('b3', planRequest('iterate'))), ['LOCAL_REPLAN_REQUIREMENTS', 'TL_PLANNING', 'PLANNER_PM_REVIEW']);
  assert.equal(usesFeaturePassFlow(planRequest('takeover')), true);
  assert.equal(usesFeaturePassFlow(planRequest('replan')), false);
  const tasks = plannerFlowTasks('b2', planRequest('replan'));
  const tl = tasks.find(t => t.input.purpose === 'TL_PLANNING');
  assert.equal(plannerPhaseReady({ ...tl, state: 'READY' }, tasks.map(t => ({ ...t, state: 'READY' }))), false);
  assert.ok(tasks.every(t => !(t.dependsOn ?? []).length), 'no dependsOn chain in a planning batch');
});

function makeService(root) {
  const manager = new AriadProjectManager({ projectsRoot: root });
  const service = new AriadService({
    manager,
    provider: {
      id: 'fake',
      start: async () => ({ externalId: 'fake-run' }),
      poll: async () => ({ state: 'RUNNING' }),
      cancel: async () => {},
      close: async () => {},
    },
    memoryCurator: { close: async () => {} },
  });
  return { manager, service };
}

const ROLE_MODELS = Object.fromEntries(ARIAD_MODEL_ROLES.map(role => [role, 'test/runtime']));

test('operator plan on a fresh project is the takeover path, requirements authoring first', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ariad-plan-fresh-'));
  const { manager, service } = makeService(root);
  try {
    const project = manager.create('plan-probe', { goal: 'Verify the plan entrance', roleModels: ROLE_MODELS });
    const result = service.createOperatorPlan(project.id, { id: 'operator-test', instruction: 'Build it.' });
    assert.equal(result.path, 'takeover');
    assert.equal(result.stage, 'requirements-authoring');
    assert.equal(result.purpose, 'REQUIREMENTS_AUTHORING');
    assert.equal(result.state, 'PENDING');
    assert.throws(
      () => service.createOperatorPlan(project.id, { id: 'empty', instruction: '  ' }),
      /PLAN_REQUIRES_INSTRUCTION/,
    );
  } finally {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('operator plan creates the project from existing code and owes the human takeover review', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ariad-plan-takeover-'));
  const code = join(root, 'existing-code');
  mkdirSync(code, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: code, stdio: 'ignore' });
  writeFileSync(join(code, 'tool.js'), 'console.log("hi");\n');
  const { service } = makeService(join(root, 'projects'));
  try {
    const result = service.createOperatorPlan('adopted-tool', {
      id: 'operator-test',
      instruction: 'Take over this tool and plan its next milestone.',
      sourcePath: code,
      roleModels: ROLE_MODELS,
    });
    assert.equal(result.created, true);
    assert.equal(result.path, 'takeover');
    assert.equal(result.determined.existingCode, true);
    const store = new SQLiteV2Store(join(code, '.ariad', 'state.db'));
    try {
      assert.equal(store.getProject('adopted-tool').takeoverReviewRequired, true);
      const [entry] = store.listPlanningRequests('adopted-tool');
      assert.equal(entry.request.purpose, 'REQUIREMENTS_AUTHORING');
      assert.equal(entry.request.planPath, 'takeover');
    } finally { store.close(); }
  } finally {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('operator plan with approved requirements enqueues one PLAN request carrying path guidance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ariad-plan-approved-'));
  const { manager, service } = makeService(root);
  try {
    const project = manager.create('plan-approved', { goal: 'Verify', roleModels: ROLE_MODELS });
    mkdirSync(join(project.workspace, '.ariad', 'docs'), { recursive: true });
    writeFileSync(join(project.workspace, '.ariad', 'docs', 'REQUIREMENTS.md'), '# Requirements\n');
    recordRequirementsApproval(project.workspace, { approvedBy: 'test-owner' });
    const result = service.createOperatorPlan(project.id, { id: 'operator-test', instruction: 'Build it.' });
    assert.equal(result.path, 'takeover');
    assert.equal(result.stage, 'planning');
    assert.equal(result.purpose, 'PLAN');
    assert.match(result.requestId, /:plan:operator-test:\d+$/);
    const store = new SQLiteV2Store(project.stateDb);
    try {
      const [entry] = store.listPlanningRequests(project.id);
      assert.equal(entry.request.purpose, 'PLAN');
      assert.equal(entry.request.path, 'takeover');
      assert.match(entry.request.guidance, /code-inferred/);
      assert.equal(store.listAllTasks(project.id).length, 0, 'the entrance itself creates no tasks');
    } finally { store.close(); }
  } finally {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the TL prompt carries the replan-path section with the owner requests', () => {
  const prompt = plannerPrompt({
    store: {},
    project: { id: 'P' },
    task: {
      input: {
        purpose: 'TL_PLANNING',
        requests: [{
          request: {
            purpose: 'PLAN', path: 'replan', requestedBy: 'project-owner',
            instruction: 'Amend the battle presentation tasks.',
            guidance: PLAN_GUIDANCE.replan,
          },
        }],
      },
    },
    artifactRoot: null,
  });
  assert.match(prompt, /PLAN ENTRANCE - REPLAN PATH/);
  assert.match(prompt, /Amend the battle presentation tasks\./);
  assert.match(prompt, /EXISTING TASK SWEEP/);
  assert.match(prompt, /SWEEP ACCOUNTING/);
});

test('takeover provenance gate: unmarked checks fail validation, marked checks pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-plan-prov-'));
  try {
    const dbPath = join(dir, 'state.db');
    const seed = new SQLiteV2Store(dbPath);
    seed.createProject({ id: 'P', workspace: dir });
    seed.close();
    const vs = new VersionedStore(dbPath);
    vs.initProject('P');
    vs.createDraft({ createdBy: 'tl' });
    vs.applyTreeOps([
      { op: 'upsertContract', contract: { id: 'feature.alpha', nodeType: 'feature', checks: [{ id: 'c1', text: 'user sees alpha' }] } },
      { op: 'upsertTask', task: { id: 'a-task', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Alpha', parentId: null, dependsOn: [] } },
    ]);
    vs.close();
    const store = {
      filePath: dbPath,
      listPlanningRequests: () => [{ batchId: 'batch-1-1', request: { purpose: 'PLAN', path: 'takeover' } }],
      listAllTasks: () => [],
    };
    const task = { id: 'planner:batch-1-1:tl', projectId: 'P', input: { purpose: 'TL_PLANNING', planningBatchId: 'batch-1-1' } };
    const verdict = validatePlanDraft({ store, task, project: { id: 'P', workspace: dir } });
    assert.equal(verdict.outcome, 'NOT_PASS');
    assert.match(verdict.result.error, /no source marker/);

    const vs2 = new VersionedStore(dbPath);
    vs2.applyTreeOps([
      { op: 'patchContract', contractId: 'feature.alpha', set: { checks: [{ id: 'c1', text: 'user sees alpha', source: 'code-inferred', confidence: 'low' }] } },
    ]);
    vs2.close();
    const verdict2 = validatePlanDraft({ store, task, project: { id: 'P', workspace: dir } });
    assert.equal(verdict2.outcome, 'PASS', verdict2.result.error ?? '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// PM-first gate on the replan/iterate paths: a requirements-touching
// batch is a PM bug if the PM lets planning proceed on stale text -
// the PM revises REQUIREMENTS.md and obtains the owner's approval
// FIRST, and only then does the TL pass start.
function pmGateTransition(result, { approved = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-plan-pmgate-'));
  const store = new SQLiteV2Store(join(dir, 'state.db'));
  try {
    store.createProject({ id: 'P', mode: 'NEW', deliveryEnabled: false, workspace: dir });
    if (approved) {
      mkdirSync(join(dir, '.ariad', 'docs'), { recursive: true });
      writeFileSync(join(dir, '.ariad', 'docs', 'REQUIREMENTS.md'), '# Requirements\n');
      recordRequirementsApproval(dir, { approvedBy: 'test-owner' });
    }
    const roles = createDefaultV2Roles({
      store, workspace: dir, artifactRoot: join(dir, '.ariad', 'artifacts'),
      providerId: 'fake', codeProviderId: 'ariad-code',
    });
    const task = {
      id: 'planner:batch-1-1:requirements-delta', projectId: 'P', taskKind: 'PLANNING',
      stage: 'pm', flowId: 'planner:P:batch-1-1',
      input: { purpose: 'LOCAL_REPLAN_REQUIREMENTS', requests: [] }, history: [],
    };
    return roles.pm.transition({ task, result });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('PM gate: no wording change mandated closes the gate at once', () => {
  const transition = pmGateTransition({ outcome: 'PLAN_ACCEPTED', result: { noRequirementsChange: true } });
  assert.equal(transition.state, 'DONE');
  assert.equal(transition.transitionHistory.type, 'LOCAL_REPLAN_REQUIREMENTS_CLEARED');
});

test('PM gate: PLAN_ACCEPTED over an unapproved document still parks', () => {
  const transition = pmGateTransition({ outcome: 'PLAN_ACCEPTED', result: {} });
  assert.equal(transition.state, 'NEEDS_HUMAN');
  assert.match(transition.transitionHistory.questions[0], /approve-requirements/);
});

test('PM gate: once the document stands approved, the gate closes', () => {
  const transition = pmGateTransition({ outcome: 'PLAN_ACCEPTED', result: {} }, { approved: true });
  assert.equal(transition.state, 'DONE');
});
