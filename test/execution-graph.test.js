import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExecutionGraph, partitionExecutionGraphs } from '../src/v2/execution-graph.js';

const task = (id, extra = {}) => ({ id, state: 'READY', dependsOn: [], ...extra });

test('parentage: a parent is not runnable while a child is unfinished', () => {
  const child = task('child', { parentId: 'parent' });
  const parent = task('parent');
  const graph = buildExecutionGraph([child, parent]);
  assert.equal(graph.isRunnable(parent), false);
  assert.deepEqual(graph.prerequisitesOf('parent'), ['child']);
});

test('parentage: a parent becomes runnable when every child is DONE or SKIPPED', () => {
  const a = task('a', { parentId: 'parent', state: 'DONE' });
  const b = task('b', { parentId: 'parent', state: 'SKIPPED' });
  const parent = task('parent');
  const graph = buildExecutionGraph([a, b, parent]);
  assert.equal(graph.isRunnable(parent), true);
});

test('parentage: ordering is transitive through the tree', () => {
  const leaf = task('leaf', { parentId: 'mid' });
  const mid = task('mid', { parentId: 'root' });
  const root = task('root');
  const graph = buildExecutionGraph([leaf, mid, root]);
  assert.deepEqual(graph.order, ['leaf', 'mid', 'root']);
  assert.equal(graph.isRunnable(root), false);
});

test('parentage: children sort before their parent in the topological order', () => {
  const child = task('child', { parentId: 'parent' });
  const parent = task('parent');
  const graph = buildExecutionGraph([parent, child]);
  assert.ok(graph.order.indexOf('child') < graph.order.indexOf('parent'));
});

test('dependsOn still carries extra cross-subtree prerequisites alongside parentage', () => {
  const other = task('other');
  const child = task('child', { parentId: 'parent', dependsOn: ['other'] });
  const parent = task('parent');
  const graph = buildExecutionGraph([other, child, parent]);
  assert.deepEqual(graph.prerequisitesOf('child'), ['other']);
  assert.deepEqual(graph.prerequisitesOf('parent'), ['child']);
  assert.equal(graph.isRunnable(child), false);
  other.state = 'DONE';
  assert.equal(graph.isRunnable(child), true);
  assert.equal(graph.isRunnable(parent), false);
});

test('parentage: a parent outside the task list derives no edge', () => {
  const orphan = task('orphan', { parentId: 'elsewhere' });
  const graph = buildExecutionGraph([orphan]);
  assert.equal(graph.isRunnable(orphan), true);
});

test('parentage combined with dependsOn can still cycle and is rejected', () => {
  const child = task('child', { parentId: 'parent', dependsOn: ['parent'] });
  const parent = task('parent');
  assert.throws(() => buildExecutionGraph([child, parent]), /cycle/);
});

test('a task with no parentage behaves exactly as before', () => {
  const dep = task('dep', { state: 'DONE' });
  const main = task('main', { dependsOn: ['dep'] });
  const graph = buildExecutionGraph([dep, main]);
  assert.equal(graph.isRunnable(main), true);
  assert.deepEqual(graph.prerequisitesOf('main'), ['dep']);
});

test('external prerequisite: a dep outside the set that is DONE in the ledger is satisfied', () => {
  const main = task('main', { dependsOn: ['predecessor'] });
  const graph = buildExecutionGraph([main], new Map([['predecessor', 'DONE']]));
  assert.deepEqual(graph.prerequisitesOf('main'), []);
  assert.equal(graph.isRunnable(main), true);
});

test('external prerequisite: SKIPPED and OBSOLETE ledger states are also satisfied', () => {
  const a = task('a', { dependsOn: ['gone-a'] });
  const b = task('b', { dependsOn: ['gone-b'] });
  const graph = buildExecutionGraph([a, b], new Map([['gone-a', 'SKIPPED'], ['gone-b', 'OBSOLETE']]));
  assert.equal(graph.isRunnable(a), true);
  assert.equal(graph.isRunnable(b), true);
});

test('external prerequisite: an unfinished ledger dep keeps the dependent waiting, no throw', () => {
  const main = task('main', { dependsOn: ['predecessor'] });
  const graph = buildExecutionGraph([main], new Map([['predecessor', 'READY']]));
  assert.deepEqual(graph.prerequisitesOf('main'), ['predecessor']);
  assert.equal(graph.isRunnable(main), false);
  assert.deepEqual(graph.order, ['main']);
});

test('external prerequisite: a dep absent from the ledger entirely still throws', () => {
  const main = task('main', { dependsOn: ['ghost'] });
  assert.throws(
    () => buildExecutionGraph([main], new Map([['predecessor', 'DONE']])),
    /depends on unknown task ghost/,
  );
});

test('external prerequisite: without ledger states an absent dep still throws', () => {
  const main = task('main', { dependsOn: ['predecessor'] });
  assert.throws(() => buildExecutionGraph([main]), /depends on unknown task predecessor/);
});

test('external prerequisite: partitionExecutionGraphs forwards ledger states', () => {
  const main = task('main', { dependsOn: ['predecessor'] });
  const groups = partitionExecutionGraphs([main], new Map([['predecessor', 'DONE']]));
  assert.equal(groups.length, 1);
  assert.equal(groups[0].graph.isRunnable(main), true);
});
