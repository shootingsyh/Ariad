import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VersionedStore } from '../src/v2/versioned-store.js';

// Legacy prod seeded directly: it predates the 2026-12-19 data model
// (feature without checks, milestone nested under milestone, DONE
// task nested under a delivery task) - the SRPG batch-857 shape.
function makeLegacyStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-legacy-'));
  const store = new VersionedStore(join(dir, 'state.db'));
  store.initProject('proj');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const db = store.db;
  db.prepare("INSERT INTO spec_versions (version, state, base_version, created_at) VALUES (1, 'prod', NULL, '2026-12-01T00:00:00Z')").run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('prod_version', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
  const contract = (id, obj) => db.prepare('INSERT INTO spec_contracts (version, contract_id, contract_json) VALUES (1, ?, ?)').run(id, JSON.stringify(obj));
  const task = (id, obj) => db.prepare('INSERT INTO spec_tasks (version, task_id, spec_json) VALUES (1, ?, ?)').run(id, JSON.stringify(obj));
  contract('feature.legacy', { nodeType: 'feature' });
  contract('feature.ok', { nodeType: 'feature', checks: [{ id: 'c1', text: 'user sees ok' }] });
  task('ms-outer', { taskKind: 'MILESTONE_TASK', title: 'Outer', parentId: null, dependsOn: [], executionMode: 'direct' });
  task('ms-inner', { taskKind: 'MILESTONE_TASK', title: 'Inner', parentId: 'ms-outer', dependsOn: [], executionMode: 'direct' });
  task('wrapper', { taskKind: 'FEATURE_TASK', featureId: 'feature.ok', checkIds: ['c1'], title: 'Wrapper', parentId: 'ms-outer', dependsOn: [], executionMode: 'direct' });
  task('done-task', { taskKind: 'FEATURE_TASK', featureId: 'feature.ok', checkIds: ['c1'], title: 'Done', parentId: 'wrapper', dependsOn: [], executionMode: 'direct' });
  store.upsertExecTask({ id: 'done-task', projectId: 'proj', state: 'DONE', history: [] });
  return store;
}

test('legacy draft: partial repair applies, inherited errors are advisories', (t) => {
  const store = makeLegacyStore(t);
  store.createDraft({ createdBy: 'tl' });
  const res = store.applyTreeOps([{ op: 'patchTask', taskId: 'wrapper', set: { title: 'Wrapper v2' } }]);
  assert.equal(res.applied, 1);
  assert.ok(res.inheritedErrors.some(e => e.includes('feature.legacy')));
  assert.ok(res.inheritedErrors.some(e => e.includes('ms-inner')));
});

test('legacy draft: NEW validation errors still block and roll back', (t) => {
  const store = makeLegacyStore(t);
  store.createDraft({ createdBy: 'tl' });
  assert.throws(
    () => store.applyTreeOps([{ op: 'createContract', contract: { id: 'feature.new', nodeType: 'feature' } }]),
    /failed validation/,
  );
  assert.equal(store.getSpecContract(2, 'feature.new'), null);
});

test('legacy migration: flatten protected DONE + promote with inherited remainder', (t) => {
  const store = makeLegacyStore(t);
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([
    { op: 'patchTask', taskId: 'ms-inner', set: { parentId: null } },
    { op: 'patchTask', taskId: 'done-task', set: { parentId: 'ms-outer' } },
  ]);
  // feature.legacy still lacks checks (inherited) - promote must pass.
  const { version } = store.promoteDraft({ approvedBy: 'pm' });
  assert.equal(version, 2);
  assert.equal(store.getProdVersion(), 2);
});

test('reparenting DONE out of a VALID milestone still blocks promotion', (t) => {
  const store = makeLegacyStore(t);
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([
    { op: 'patchTask', taskId: 'ms-inner', set: { parentId: null } },
    { op: 'patchTask', taskId: 'done-task', set: { parentId: 'ms-outer' } },
  ]);
  store.promoteDraft({ approvedBy: 'pm' });
  store.createDraft({ createdBy: 'tl' });
  store.applyTreeOps([{ op: 'patchTask', taskId: 'done-task', set: { parentId: 'ms-inner' } }]);
  assert.throws(() => store.promoteDraft({ approvedBy: 'pm' }), /gate signature|PROMOTION/);
});
