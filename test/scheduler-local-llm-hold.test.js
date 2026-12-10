import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteV2Store } from '../src/v2/sqlite-store.js';
import { V2Scheduler, activeLocalLlmHolder, activeLocalLlmHolders, localLlmHolderIdsOf, LOCAL_LLM_CAPACITY } from '../src/v2/scheduler.js';
import { V2Supervisor } from '../src/v2/supervisor.js';
import { RoleRegistry } from '../src/v2/role-registry.js';
import { ProviderRegistry } from '../src/v2/provider-registry.js';
import { ResourcePool } from '../src/v2/resource-pool.js';

test('activeLocalLlmHolder only honors live pipeline states', () => {
  assert.equal(activeLocalLlmHolder([{ id: 'x', state: 'READY' }], null), null);
  assert.equal(activeLocalLlmHolder([{ id: 'x', state: 'READY' }], 'missing'), null);
  for (const state of ['READY', 'WORKING', 'RESULT_READY']) {
    assert.equal(activeLocalLlmHolder([{ id: 'x', state }], 'x')?.id, 'x', state);
  }
  for (const state of ['DONE', 'SKIPPED', 'OBSOLETE', 'NEEDS_HUMAN', 'SYSTEM_BLOCKED', 'BLOCKED']) {
    assert.equal(activeLocalLlmHolder([{ id: 'x', state }], 'x'), null, state);
  }
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-local-hold-'));
  const store = new SQLiteV2Store(join(dir, 'state.db'));
  store.createProject({ id: 'p', spec: 'fixture', deliveryEnabled: true, unifiedTaskCompilerVersion: 1, deliveryPlanVersion: 3 });
  const mk = (id, extra = {}) => ({
    id, projectId: 'p', taskKind: 'MILESTONE_TASK', stage: 'developer', state: 'READY',
    milestoneId: 'A', executionMode: 'implementation', unifiedTaskSchemaVersion: 1,
    dependsOn: [], interfaceIds: ['iface'], input: { interfaceIds: ['iface'], milestoneId: 'A' }, history: [], ...extra,
  });
  const roles = new RoleRegistry();
  for (const role of ['developer', 'test_engineer', 'tester', 'reviewer']) roles.register(role, {
    prepare: () => ({ provider: 'fake', resources: ['local-llm'] }),
    transition: () => { throw new Error('legacy role transition invoked'); },
  });
  let counter = 0;
  const statuses = new Map(); const starts = [];
  const provider = {
    id: 'fake',
    async start(spec) { const externalId = `f-${++counter}`; starts.push(`${spec.taskId}:${spec.role}`); statuses.set(externalId, { state: 'RUNNING' }); return { externalId }; },
    async poll({ externalId }) { return statuses.get(externalId); },
    async cancel() {},
  };
  const providers = new ProviderRegistry(); providers.register(provider);
  const resources = new ResourcePool({ 'local-llm': LOCAL_LLM_CAPACITY });
  return {
    dir, store, mk, starts, statuses,
    scheduler: new V2Scheduler({ store, roles, providers, resources }),
    supervisor: new V2Supervisor({ store, providers, resources }),
  };
}

async function runStage(fx, id, role) {
  if (fx.store.getTask(id).state !== 'WORKING') await fx.scheduler.tick('p');
  const task = fx.store.getTask(id);
  assert.equal(task.state, 'WORKING', `${id} should be WORKING at ${role}`);
  assert.equal(task.stage, role);
  fx.statuses.set(task.execution.externalId, {
    state: 'COMPLETED', outcome: 'PASS',
    result: role === 'test_engineer'
      ? { testPlan: { testCases: [{ entry: 'src/index.js', command: 'node --check src/index.js', covers: [], executionScope: ['src/index.js'] }] } }
      : {},
  });
  await fx.supervisor.audit('p');
  assert.equal(fx.store.getTask(id).state, 'RESULT_READY');
}

test('localLlmHolderIdsOf falls back to the legacy single holder', () => {
  assert.deepEqual(localLlmHolderIdsOf({}), []);
  assert.deepEqual(localLlmHolderIdsOf({ localLlmHolderTaskId: 'x' }), ['x']);
  assert.deepEqual(localLlmHolderIdsOf({ localLlmHolderTaskIds: ['a', 'b', 'a'] }), ['a', 'b']);
  assert.deepEqual(localLlmHolderIdsOf({ localLlmHolderTaskIds: [], localLlmHolderTaskId: 'x' }), ['x']);
  const tasks = [{ id: 'a', state: 'WORKING' }, { id: 'b', state: 'DONE' }, { id: 'c', state: 'READY' }];
  assert.deepEqual(activeLocalLlmHolders(tasks, { localLlmHolderTaskIds: ['a', 'b', 'c'] }).map(t => t.id), ['a', 'c']);
});

test('local-llm holds admit two pipelines at once; a third waits for a free slot', async () => {
  const fx = fixture();
  try {
    fx.store.createTask(fx.mk('a'));
    fx.store.createTask(fx.mk('b'));
    fx.store.createTask(fx.mk('c'));
    const first = await fx.scheduler.tick('p');
    assert.equal(first.started.length, 2);
    assert.deepEqual(new Set(first.started), new Set(['a', 'b']));
    assert.deepEqual(new Set(fx.store.getProject('p').localLlmHolderTaskIds), new Set(['a', 'b']));
    assert.equal(fx.store.getTask('c').state, 'READY');

    // While both slots are held, c must not interleave between stages.
    await runStage(fx, 'a', 'developer');
    const second = await fx.scheduler.tick('p');
    assert.ok(!second.started.includes('c'));
    assert.equal(fx.store.getTask('c').state, 'READY');

    for (const role of ['test_engineer', 'tester', 'reviewer']) {
      await runStage(fx, 'a', role);
      assert.equal(fx.store.getTask('c').state, 'READY', `c must wait during a ${role}`);
    }
    await fx.scheduler.tick('p');
    assert.equal(fx.store.getTask('a').state, 'DONE');
    // The freed slot hands over in the same tick that settles a:
    // c starts immediately and takes the hold.
    assert.deepEqual(fx.starts.filter(x => x.startsWith('c:')), ['c:developer']);
    assert.ok(fx.store.getProject('p').localLlmHolderTaskIds.includes('c'));
  } finally { fx.store.close(); rmSync(fx.dir, { recursive: true, force: true }); }
});

test('a legacy single hold counts toward capacity', async () => {
  const fx = fixture();
  try {
    fx.store.createTask(fx.mk('a'));
    const project = fx.store.getProject('p');
    fx.store.updateProject('p', project.version, { localLlmHolderTaskId: 'a' });
    fx.store.createTask(fx.mk('b'));
    fx.store.createTask(fx.mk('c'));
    const started = await fx.scheduler.tick('p');
    assert.deepEqual(new Set(started.started), new Set(['a', 'b']));
    assert.equal(fx.store.getTask('c').state, 'READY');
    assert.deepEqual(new Set(fx.store.getProject('p').localLlmHolderTaskIds), new Set(['a', 'b']));
  } finally { fx.store.close(); rmSync(fx.dir, { recursive: true, force: true }); }
});

test('a parked holder releases the local model to the next task', async () => {
  const fx = fixture();
  try {
    fx.store.createTask(fx.mk('holder'));
    await fx.scheduler.tick('p');
    assert.equal(fx.store.getProject('p').localLlmHolderTaskId, 'holder');
    await runStage(fx, 'holder', 'developer');

    const parked = fx.store.getTask('holder');
    fx.store.updateTask('holder', parked.version, { state: 'NEEDS_HUMAN', execution: null });

    fx.store.createTask(fx.mk('next'));
    const started = await fx.scheduler.tick('p');
    assert.deepEqual(started.started, ['next']);
    assert.equal(fx.store.getProject('p').localLlmHolderTaskId, 'next');
  } finally { fx.store.close(); rmSync(fx.dir, { recursive: true, force: true }); }
});

test('an interrupted holder releases the local model and a rival can start', async () => {
  const fx = fixture();
  try {
    fx.store.createTask(fx.mk('holder'));
    await fx.scheduler.tick('p');
    assert.equal(fx.store.getProject('p').localLlmHolderTaskId, 'holder');
    const working = fx.store.getTask('holder');
    assert.equal(working.state, 'WORKING');
    fx.statuses.set(working.execution.externalId, { state: 'LOST', failure: 'run vanished' });
    await fx.supervisor.audit('p');
    const knocked = fx.store.getTask('holder');
    assert.equal(knocked.state, 'READY');
    assert.equal(knocked.history.at(-1).type, 'SYSTEM_INTERRUPTION');
    assert.equal(fx.store.getProject('p').localLlmHolderTaskId, null);

    fx.store.createTask(fx.mk('rival', { queue: 'issue', input: { interfaceIds: ['iface'], milestoneId: 'A', queue: 'issue' } }));
    const started = await fx.scheduler.tick('p');
    // With two slots the rival starts first (issue queue outranks) and
    // the interrupted holder retries alongside it in the second slot.
    assert.deepEqual(started.started, ['rival', 'holder']);
    assert.deepEqual(new Set(fx.store.getProject('p').localLlmHolderTaskIds), new Set(['rival', 'holder']));
  } finally { fx.store.close(); rmSync(fx.dir, { recursive: true, force: true }); }
});

test('recover clears a wedged interrupted hold but keeps a between-stages hold', async () => {
  const fx = fixture();
  try {
    fx.store.createTask(fx.mk('wedged'));
    fx.store.createTask(fx.mk('between'));
    const wedged = fx.store.getTask('wedged');
    fx.store.updateTask('wedged', wedged.version, {
      history: [...wedged.history, { type: 'SYSTEM_INTERRUPTION', role: 'developer', failure: 'PROJECT_STOPPED', consumeAttempt: false, at: new Date().toISOString() }],
    });
    let project = fx.store.getProject('p');
    fx.store.updateProject('p', project.version, { localLlmHolderTaskId: 'wedged' });
    fx.supervisor.recover('p');
    assert.equal(fx.store.getProject('p').localLlmHolderTaskId, null);

    const between = fx.store.getTask('between');
    fx.store.updateTask('between', between.version, {
      history: [...between.history, { type: 'ROLE_RESULT', role: 'developer', outcome: 'PASS', at: new Date().toISOString() }],
    });
    project = fx.store.getProject('p');
    fx.store.updateProject('p', project.version, { localLlmHolderTaskId: 'between' });
    fx.supervisor.recover('p');
    assert.equal(fx.store.getProject('p').localLlmHolderTaskId, 'between');
  } finally { fx.store.close(); rmSync(fx.dir, { recursive: true, force: true }); }
});
