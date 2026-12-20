import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VersionedStore } from '../src/v2/versioned-store.js';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-vs-'));
  const store = new VersionedStore(join(dir, 'state.db'));
  store.initProject('proj');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

const FEATURE_CONTRACT = {
  id: 'feature.alpha', nodeType: 'feature',
  checks: [{ id: 'c1', text: 'user sees alpha charge before it can fire' }],
};
const TASK_A = { id: 'a-task', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Alpha task', parentId: null, dependsOn: [], checkIds: ['c1'], executionMode: 'direct' };
const TASK_B = { id: 'b-task', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Beta task', parentId: null, dependsOn: ['a-task'], executionMode: 'direct' };

function seedV1(store) {
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([
    { op: 'upsertContract', contract: FEATURE_CONTRACT },
    { op: 'upsertTask', task: TASK_A },
    { op: 'upsertTask', task: TASK_B },
  ]);
  return store.promoteDraft({ approvedBy: 'pm' });
}

test('draft -> promote -> prod effective tasks are READY', (t) => {
  const store = makeStore(t);
  const { version, contentHash } = seedV1(store);
  assert.equal(version, 1);
  assert.ok(contentHash && contentHash.length === 64);
  assert.equal(store.getProdVersion(), 1);
  const tasks = store.effectiveTasks().filter(x => !x.specMissing);
  assert.deepEqual(tasks.map(x => x.id), ['a-task', 'b-task']);
  assert.ok(tasks.every(x => x.state === 'READY'));
  assert.equal(tasks[0].title, 'Alpha task');
  // Fresh spec tasks enter delivery at the developer stage (a null stage
  // crashes scheduler dispatch with "unknown role: null").
  assert.ok(tasks.every(x => x.stage === 'developer'));
});

test('an exec record without a stage still surfaces the developer stage', (t) => {
  const store = makeStore(t);
  seedV1(store);
  store.upsertExecTask({ id: 'a-task', projectId: 'proj', state: 'READY', history: [] });
  assert.equal(store.getEffectiveTask('a-task').stage, 'developer');
});

const TASK_ART = { id: 'art-task', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Art task', parentId: null, dependsOn: [], executionMode: 'direct', art: { required: true, media: ['image'], deliverables: ['title image'] } };

function seedArtV1(store) {
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([
    { op: 'upsertContract', contract: FEATURE_CONTRACT },
    { op: 'upsertTask', task: TASK_A },
    { op: 'upsertTask', task: TASK_ART },
  ]);
  return store.promoteDraft({ approvedBy: 'pm' });
}

test('art-required spec tasks enter delivery at the artist stage', (t) => {
  const store = makeStore(t);
  seedArtV1(store);
  assert.equal(store.getEffectiveTask('art-task').stage, 'artist');
  assert.equal(store.getEffectiveTask('a-task').stage, 'developer');
});

test('artist entry stage fills only a stage execution has not established', (t) => {
  const store = makeStore(t);
  seedArtV1(store);
  // A stageless exec record still surfaces the entry stage for its spec.
  store.upsertExecTask({ id: 'art-task', projectId: 'proj', state: 'READY', history: [] });
  assert.equal(store.getEffectiveTask('art-task').stage, 'artist');
  // Once execution has established a stage, it is preserved as-is.
  store.upsertExecTask({ id: 'art-task', projectId: 'proj', state: 'WORKING', stage: 'reviewer', history: [] });
  assert.equal(store.getEffectiveTask('art-task').stage, 'reviewer');
});

test('draft edits are isolated until promotion; diff reports the change', (t) => {
  const store = makeStore(t);
  seedV1(store);
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([{ op: 'patchTask', taskId: TASK_A.id, set: { title: 'Alpha task v2' } }]);
  const diff = store.diffDraft();
  assert.deepEqual(diff.tasks.changed, ['a-task']);
  assert.equal(diff.detail.tasks['a-task'].title.to, 'Alpha task v2');
  assert.equal(diff.detail.tasks['a-task'].title.from, 'Alpha task');
  assert.equal(typeof diff.diffHash, 'string');
  assert.equal(diff.diffHash.length, 64);
  assert.equal(store.getEffectiveTask('a-task').title, 'Alpha task');
  store.promoteDraft({ approvedBy: 'pm' });
  assert.equal(store.getProdVersion(), 2);
  assert.equal(store.getEffectiveTask('a-task').title, 'Alpha task v2');
});

test('invalid ops roll back the whole batch', (t) => {
  const store = makeStore(t);
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([{ op: 'upsertContract', contract: FEATURE_CONTRACT }, { op: 'upsertTask', task: TASK_A }]);
  assert.throws(
    () => store.applyTreeOps([
      { op: 'upsertTask', task: { ...TASK_B, dependsOn: ['b-task'] } },
    ]),
    (e) => e.code === 'TREE_VALIDATION_FAILED',
  );
  assert.equal(store.getSpecTask(1, 'b-task'), null);
  // cycle across two tasks also rejected
  assert.throws(
    () => store.applyTreeOps([
      { op: 'upsertTask', task: { id: 'x', taskKind: 'INTEGRATION_TASK', title: 'X', dependsOn: ['y'] } },
      { op: 'upsertTask', task: { id: 'y', taskKind: 'INTEGRATION_TASK', title: 'Y', dependsOn: ['x'] } },
    ]),
    (e) => e.code === 'TREE_VALIDATION_FAILED',
  );
});

test('checks layer: feature needs user-perspective checks with unique ids (owner model 2026-12-19)', (t) => {
  const store = makeStore(t);
  store.createDraft({ createdBy: 'tl' });
  assert.throws(
    () => store.applyTreeOps([{ op: 'upsertContract', contract: { id: 'feature.bare', nodeType: 'feature' } }]),
    (e) => e.code === 'TREE_VALIDATION_FAILED',
  );
  assert.throws(
    () => store.applyTreeOps([{ op: 'upsertContract', contract: { id: 'feature.dup', nodeType: 'feature', checks: [{ id: 'c1', text: 'a' }, { id: 'c1', text: 'b' }] } }]),
    (e) => e.code === 'TREE_VALIDATION_FAILED',
  );
  const ok = store.applyTreeOps([{ op: 'upsertContract', contract: { id: 'feature.parent', nodeType: 'feature', checks: [{ id: 'c1', text: 'user sees children work together' }] } }]);
  assert.equal(ok.applied, 1);
});

test('check coverage: every check claimed by a task; flat milestones enforced', (t) => {
  const store = makeStore(t);
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([
    { op: 'upsertContract', contract: { id: 'feature.alpha', nodeType: 'feature', checks: [{ id: 'c1', text: 'user can do alpha' }] } },
    { op: 'upsertTask', task: { id: 'm1', taskKind: 'MILESTONE_TASK', title: 'M1', parentId: null, dependsOn: [] } },
  ]);
  store.applyTreeOps([{ op: 'upsertTask', task: { id: 't1', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', title: 'T1', parentId: 'm1', dependsOn: [] } }]);
  assert.ok(store.validateVersion(1, { requireCheckCoverage: true }).some(d => d.includes('not claimed')));
  assert.throws(
    () => store.applyTreeOps([{ op: 'upsertTask', task: { id: 'm2', taskKind: 'MILESTONE_TASK', title: 'M2', parentId: 'm1', dependsOn: [] } }]),
    (e) => e.code === 'TREE_VALIDATION_FAILED' && e.details.some(d => d.includes('flat')),
  );
  const ok = store.applyTreeOps([{ op: 'patchTask', taskId: 't1', set: { checkIds: ['c1'] } }]);
  assert.equal(ok.applied, 1);
  store.promoteDraft({ approvedBy: 'pm' });
  assert.equal(store.featureCheckStatus(1)[0].complete, false);
  store.upsertExecTask({ id: 't1', projectId: 'proj', state: 'DONE', stage: 'reviewer', history: [] });
  assert.equal(store.featureCheckStatus(1)[0].complete, true);
});

test('promotion guards: DONE gate signature frozen, text drift allowed, in-flight defers', (t) => {
  const store = makeStore(t);
  seedV1(store);
  store.upsertExecTask({ id: 'a-task', projectId: 'proj', state: 'DONE', stage: 'reviewer', history: [{ at: 'x' }] });
  store.upsertExecTask({ id: 'b-task', projectId: 'proj', state: 'WORKING', stage: 'developer', history: [] });
  // structural change to DONE task -> blocked
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([{ op: 'patchTask', taskId: TASK_A.id, set: { executionMode: 'staged' } }]);
  assert.throws(() => store.promoteDraft({ approvedBy: 'pm' }), (e) => e.code === 'REVISE_COMPLETED_TASK');
  store.discardDraft();
  // removing in-flight task -> defer
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([{ op: 'removeTask', taskId: 'b-task' }]);
  assert.throws(() => store.promoteDraft({ approvedBy: 'pm' }), (e) => e.code === 'UNIFIED_TASK_DELIVERY_IN_FLIGHT');
  store.discardDraft();
  // text-only drift on DONE task -> allowed
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([{ op: 'patchTask', taskId: TASK_A.id, set: { title: 'Alpha task (renamed)' } }]);
  const res = store.promoteDraft({ approvedBy: 'pm' });
  assert.equal(store.getProdVersion(), res.version);
  const eff = store.getEffectiveTask('a-task');
  assert.equal(eff.state, 'DONE');
  assert.equal(eff.title, 'Alpha task (renamed)');
  assert.equal(eff.history.length, 1);
});

test('embedded process tasks pass through the effective view', (t) => {
  const store = makeStore(t);
  seedV1(store);
  store.upsertExecTask({ id: 'planner:batch-1', projectId: 'proj', taskKind: 'PLANNING', state: 'WORKING', stage: 'tech_lead', flowId: 'planner:batch-1' }, { embedded: true });
  const eff = store.getEffectiveTask('planner:batch-1');
  assert.equal(eff.taskKind, 'PLANNING');
  assert.equal(eff.state, 'WORKING');
});

test('live issues roundtrip', (t) => {
  const store = makeStore(t);
  const issue = store.createIssue({ id: 'issue-1', title: 'Bug', severity: 'high' });
  assert.equal(issue.state, 'OPEN');
  store.updateIssue('issue-1', { state: 'ASSIGNED' });
  assert.equal(store.listIssues({ states: ['ASSIGNED'] }).length, 1);
  assert.equal(store.listIssues({ states: ['OPEN'] }).length, 0);
});

test('two trees: featureId is required and must reference a feature node', (t) => {
  const store = makeStore(t);
  store.createDraft({ createdBy: 'tl' });
  assert.throws(
    () => store.applyTreeOps([
      { op: 'upsertContract', contract: FEATURE_CONTRACT },
      { op: 'upsertTask', task: { id: 'no-ref', taskKind: 'FEATURE_TASK', title: 'No ref', parentId: null, dependsOn: [], executionMode: 'direct' } },
    ]),
    err => err.code === 'TREE_VALIDATION_FAILED' && err.details.some(d => d.includes('featureId')),
  );
  store.applyTreeOps([{ op: 'upsertContract', contract: FEATURE_CONTRACT }]);
  assert.throws(
    () => store.applyTreeOps([
      { op: 'upsertTask', task: { id: 'bad-ref', taskKind: 'FEATURE_TASK', featureId: 'feature.missing', checkIds: ['c1'], title: 'Bad ref', parentId: null, dependsOn: [], executionMode: 'direct' } },
    ]),
    err => err.code === 'TREE_VALIDATION_FAILED' && err.details.some(d => d.includes('feature.missing')),
  );
  assert.throws(
    () => store.applyTreeOps([
      { op: 'upsertTask', task: { id: 'ms', taskKind: 'MILESTONE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Milestone', parentId: null, dependsOn: [], executionMode: 'direct' } },
    ]),
    err => err.code === 'TREE_VALIDATION_FAILED' && err.details.some(d => d.includes('must not carry featureId')),
  );
});

test('feature tree: contract parentId builds a hierarchy and rejects dangling parents and cycles', (t) => {
  const store = makeStore(t);
  store.createDraft({ createdBy: 'tl' });
  const parent = { id: 'feature.sys', nodeType: 'feature', checks: [{ id: 'c1', text: 'user sees sys hold together' }] };
  const child = { id: 'feature.sys.sub', nodeType: 'feature', parentId: 'feature.sys', checks: [{ id: 'c1', text: 'Sub behaves.' }] };
  store.applyTreeOps([
    { op: 'upsertContract', contract: parent },
    { op: 'upsertContract', contract: child },
  ]);
  assert.throws(
    () => store.applyTreeOps([
      { op: 'upsertContract', contract: { id: 'feature.orphan', nodeType: 'feature', parentId: 'feature.nope', checks: [{ id: 'c1', text: 'x' }] } },
    ]),
    err => err.code === 'TREE_VALIDATION_FAILED' && err.details.some(d => d.includes('parentId feature.nope')),
  );
  assert.throws(
    () => store.applyTreeOps([
      { op: 'patchContract', contractId: 'feature.sys', set: { parentId: 'feature.sys.sub' } },
    ]),
    err => err.code === 'TREE_VALIDATION_FAILED' && err.details.some(d => d.includes('feature tree cycle')),
  );
});

test('effective tasks derive milestoneId from the flat milestone parent', (t) => {
  const store = makeStore(t);
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([
    { op: 'upsertContract', contract: FEATURE_CONTRACT },
    { op: 'upsertTask', task: { id: 'm-root', taskKind: 'MILESTONE_TASK', title: 'Root', parentId: null, dependsOn: [], executionMode: 'direct' } },
    { op: 'upsertTask', task: { id: 'leaf', taskKind: 'FEATURE_TASK', featureId: 'feature.alpha', checkIds: ['c1'], title: 'Leaf', parentId: 'm-root', dependsOn: [], executionMode: 'direct' } },
  ]);
  store.promoteDraft({ approvedBy: 'pm' });
  const byId = new Map(store.effectiveTasks().map(x => [x.id, x]));
  assert.equal(byId.get('leaf').milestoneId, 'm-root');
  assert.equal(byId.get('m-root').milestoneId, 'm-root');
});

test('reopen recovers from a dead cached handle', (t) => {
  const store = makeStore(t);
  seedV1(store);
  assert.equal(store.getProdVersion(), 1);
  store.db.close(); // simulate the cached handle dying underneath the store
  assert.throws(() => store.getProdVersion());
  store.reopen();
  assert.equal(store.getProdVersion(), 1);
  assert.ok(store.effectiveTasks().length > 0);
});
