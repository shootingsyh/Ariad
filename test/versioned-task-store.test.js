import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteV2Store } from '../src/v2/sqlite-store.js';
import { VersionedStore } from '../src/v2/versioned-store.js';
import { VersionedTaskStore } from '../src/v2/versioned-task-store.js';
import { promoteVersionedDraft } from '../src/v2/versioned-promotion.js';

const CONTRACT = {
  id: 'feature.alpha', nodeType: 'feature',
  
  checks: [{ id: 'c1', text: 'Alpha must charge before it can fire.' }],
};
const M = { id: 'm-1', taskKind: 'MILESTONE_TASK', title: 'Milestone one', parentId: null, dependsOn: [], executionMode: 'direct' };
const F = { id: 'f-1', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Feature leaf', parentId: 'm-1', dependsOn: [], executionMode: 'direct' };

function makeFacade(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-vts-'));
  const file = join(dir, 'state.db');
  const runtime = new SQLiteV2Store(file);
  runtime.createProject({ id: 'proj', name: 'P', versionedTree: true });
  const seed = new VersionedStore(file);
  seed.initProject('proj');
  const facade = new VersionedTaskStore(runtime);
  t.after(() => { facade.close(); seed.close(); runtime.db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { runtime, seed, facade };
}

function seedAndPromote(seed) {
  seed.createDraft({ createdBy: 'tl' });
  seed.applyTreeOps([
    { op: 'upsertContract', contract: CONTRACT },
    { op: 'upsertTask', task: M },
    { op: 'upsertTask', task: F },
  ]);
  promoteVersionedDraft({ versionedStore: seed, approvedBy: 'pm' });
}

test('facade serves the prod task tree without runtime copies', (t) => {
  const { runtime, seed, facade } = makeFacade(t);
  seedAndPromote(seed);
  assert.equal(runtime.listTasksByScope('proj', 'delivery').length, 0);
  const delivery = facade.listTasksByScope('proj', 'delivery');
  assert.deepEqual(delivery.map(x => x.id).sort(), ['f-1', 'm-1']);
  const leaf = facade.getTask('f-1');
  assert.equal(leaf.title, 'Feature leaf');
  assert.equal(leaf.state, 'READY');
  assert.equal(leaf.milestoneId, 'm-1');
  assert.equal(facade.getTask('m-1').milestoneId, 'm-1');
});

test('facade writes land in the exec record, respect versions, and cannot rewrite spec fields', (t) => {
  const { runtime, seed, facade } = makeFacade(t);
  seedAndPromote(seed);
  const leaf = facade.getTask('f-1');
  const updated = facade.updateTask('f-1', leaf.version, { state: 'WORKING', stage: 'developer', title: 'HACKED', parentId: 'nope' });
  assert.equal(updated.state, 'WORKING');
  assert.equal(updated.stage, 'developer');
  assert.equal(updated.title, 'Feature leaf');
  assert.equal(updated.parentId, 'm-1');
  assert.equal(updated.version, leaf.version + 1);
  assert.throws(() => facade.updateTask('f-1', leaf.version, { state: 'DONE' }), /task version conflict: f-1/);
  const withHistory = facade.appendTaskHistory('f-1', updated.version, { type: 'NOTE', text: 'hi' });
  assert.equal(withHistory.history.length, 1);
  assert.equal(withHistory.history[0].type, 'NOTE');
  assert.equal(runtime.getTask('f-1'), null);
});

test('control tasks stay runtime-side; runtime-born delivery tasks become embedded exec tasks', (t) => {
  const { runtime, seed, facade } = makeFacade(t);
  seedAndPromote(seed);
  facade.createControlFlow({ projectId: 'proj', flowId: 'batch-1', tasks: [{ id: 'plan-1', stage: 'pm', state: 'READY', title: 'Plan', input: { purpose: 'X' } }] });
  assert.ok(runtime.getTask('plan-1'));
  assert.equal(facade.getTask('plan-1').title, 'Plan');
  facade.createTask({ id: 'fix-1', projectId: 'proj', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], stage: 'developer', state: 'READY', title: 'Runtime fix', parentId: null, dependsOn: [], executionMode: 'direct' });
  assert.equal(runtime.getTask('fix-1'), null);
  assert.equal(facade.getTask('fix-1').title, 'Runtime fix');
  assert.ok(facade.listTasksByScope('proj', 'delivery').some(x => x.id === 'fix-1'));
  assert.ok(facade.listTasksByScope('proj', 'control').some(x => x.id === 'plan-1'));
});

test('a second promotion keeps exec state; nothing is ever copied into the runtime table', (t) => {
  const { runtime, seed, facade } = makeFacade(t);
  seedAndPromote(seed);
  const leaf = facade.getTask('f-1');
  facade.updateTask('f-1', leaf.version, { state: 'DONE', stage: 'reviewer' });
  seed.createDraft({ createdBy: 'tl' });
  seed.applyTreeOps([{ op: 'patchTask', taskId: F.id, set: { title: 'Feature leaf renamed' } }]);
  promoteVersionedDraft({ versionedStore: seed, approvedBy: 'pm' });
  const after = facade.getTask('f-1');
  assert.equal(after.state, 'DONE');
  assert.equal(after.title, 'Feature leaf renamed');
  assert.equal(runtime.listTasksByScope('proj', 'delivery').length, 0);
});

test('standalone runtime wraps versioned projects in the facade and sees the prod task tree', async (t) => {
  const { StandaloneProjectRuntime } = await import('../src/runtime/standalone-project-runtime.js');
  const dir = mkdtempSync(join(tmpdir(), 'ariad-vts-rt-'));
  const file = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seedRuntime = new SQLiteV2Store(file);
  seedRuntime.createProject({ id: 'proj', name: 'P', versionedTree: true, workspace: dir });
  seedRuntime.db.close();
  const seed = new VersionedStore(file);
  seed.initProject('proj');
  seed.createDraft({ createdBy: 'tl' });
  seed.applyTreeOps([
    { op: 'upsertContract', contract: CONTRACT },
    { op: 'upsertTask', task: M },
    { op: 'upsertTask', task: F },
  ]);
  promoteVersionedDraft({ versionedStore: seed, approvedBy: 'pm' });
  seed.close();

  const runtime = new StandaloneProjectRuntime({
    project: { id: 'proj', workspace: dir, stateDb: file },
    provider: { id: 'fake', start: async () => {}, poll: async () => {}, cancel: async () => {} },
    resolveRoleModel: () => null,
  });
  assert.ok(runtime.store instanceof VersionedTaskStore);
  const delivery = runtime.store.listTasksByScope('proj', 'delivery');
  assert.deepEqual(delivery.map(x => x.id).sort(), ['f-1', 'm-1']);
  assert.equal(runtime.store.getTask('f-1').milestoneId, 'm-1');
});

test('facade inserts triaged fixes into the current milestone list and resolves the issue on completion', (t) => {
  const { runtime, seed, facade } = makeFacade(t);
  seedAndPromote(seed);
  const issue = runtime.createIssue({ projectId: 'proj', title: 'Crash on save', description: 'Boom' });
  const fix = facade.insertTriagedFixTask({
    projectId: 'proj', issueId: issue.id, actor: 'tech_lead',
    task: { id: 'fix-1', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Fix crash', dependsOn: [] },
    beforeTaskIds: ['f-1'],
  });
  // General task in f-1's milestone list: no queue field, feature and
  // checks declared, and f-1 now waits for the fix.
  assert.equal(fix.queue, undefined);
  assert.equal(fix.milestoneId, 'm-1');
  assert.equal(fix.parentId, 'm-1');
  assert.equal(fix.featureId, 'feature.alpha');
  assert.deepEqual(fix.checkIds, ['c1']);
  assert.deepEqual(facade.getTask('f-1').dependsOn, ['fix-1']);
  // The fix is an embedded exec record on the versioned side: no
  // runtime row, and the prod spec (the task tree) is untouched - the
  // insertion edge lives on f-1's exec record, not in its spec.
  assert.equal(runtime.getTask('fix-1'), null);
  assert.deepEqual(seed.listSpecTasks(1).map(x => x.id).sort(), ['f-1', 'm-1']);
  assert.equal(runtime.getIssue(issue.id).state, 'ASSIGNED');
  const live = facade.getTask('fix-1');
  facade.updateTask('fix-1', live.version, { state: 'DONE', stage: 'reviewer' });
  assert.deepEqual(facade.reconcileAssignedIssues('proj'), [issue.id]);
  assert.equal(runtime.getIssue(issue.id).state, 'RESOLVED');
  // A finished target is skipped (no edge rewired onto DONE work), an
  // unknown target is refused, and a cycle-closing insertion is refused.
  const issue2 = runtime.createIssue({ projectId: 'proj', title: 'Second', description: 'Boom again' });
  const fix2 = facade.insertTriagedFixTask({
    projectId: 'proj', issueId: issue2.id, actor: 'tech_lead',
    task: { id: 'fix-2', taskKind: 'FEATURE_TASK', title: 'Fix again', dependsOn: [] },
    beforeTaskIds: ['fix-1'],
  });
  assert.equal(fix2.milestoneId, 'm-1');
  assert.deepEqual(facade.getTask('fix-1').dependsOn, []);
  assert.throws(() => facade.insertTriagedFixTask({
    projectId: 'proj', issueId: issue2.id, actor: 'tech_lead',
    task: { id: 'fix-3', title: 'Nope', dependsOn: [] }, beforeTaskIds: ['no-such-task'],
  }), /unknown insertion target: no-such-task/);
  assert.throws(() => facade.insertTriagedFixTask({
    projectId: 'proj', issueId: issue2.id, actor: 'tech_lead',
    task: { id: 'fix-4', title: 'Cycle', dependsOn: ['f-1'] }, beforeTaskIds: ['f-1'],
  }), /dependency cycle/);
});

test('facade featureDepths: prod contract tree depths, root is 1', (t) => {
  const { seed, facade } = makeFacade(t);
  const root = { id: 'feature.root', nodeType: 'feature', parentId: null, checks: [{ id: 'c1', text: 'Root behavior.' }] };
  const mid = { id: 'feature.mid', nodeType: 'feature', parentId: 'feature.root', checks: [{ id: 'c1', text: 'Mid behavior.' }] };
  const leaf = { id: 'feature.leaf', nodeType: 'feature', parentId: 'feature.mid', checks: [{ id: 'c1', text: 'Leaf behavior.' }] };
  const task = { id: 'f-leaf-task', taskKind: 'FEATURE_TASK', featureId: 'feature.leaf', checkIds: ['c1'], title: 'Leaf task', parentId: 'm-1', dependsOn: [], executionMode: 'direct' };
  seed.createDraft({ createdBy: 'tl' });
  seed.applyTreeOps([
    { op: 'upsertContract', contract: root },
    { op: 'upsertContract', contract: mid },
    { op: 'upsertContract', contract: leaf },
    { op: 'upsertTask', task: M },
    { op: 'upsertTask', task },
    { op: 'upsertTask', task: { id: 'i-root', taskKind: 'INTEGRATION_TASK', featureId: 'feature.root', checkIds: ['c1'], title: 'Root integration', parentId: 'm-1', dependsOn: ['f-leaf-task'], executionMode: 'direct' } },
    { op: 'upsertTask', task: { id: 'i-mid', taskKind: 'INTEGRATION_TASK', featureId: 'feature.mid', checkIds: ['c1'], title: 'Mid integration', parentId: 'm-1', dependsOn: ['f-leaf-task'], executionMode: 'direct' } },
  ]);
  promoteVersionedDraft({ versionedStore: seed, approvedBy: 'pm' });
  const depths = facade.featureDepths('proj');
  assert.equal(depths.get('feature.root'), 1);
  assert.equal(depths.get('feature.mid'), 2);
  assert.equal(depths.get('feature.leaf'), 3);
});
