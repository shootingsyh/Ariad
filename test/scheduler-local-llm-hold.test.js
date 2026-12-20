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
    dependsOn: [], input: { milestoneId: 'A' }, history: [], ...extra,
  });
  const roles = new RoleRegistry();
  for (const role of ['developer', 'reviewer', 'tester', 'reviewer']) roles.register(role, {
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
    result: {},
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

    for (const role of ['reviewer']) {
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

    fx.store.createTask(fx.mk('rival', { queue: 'issue', input: { milestoneId: 'A', queue: 'issue' } }));
    const started = await fx.scheduler.tick('p');
    // Single queue (owner 2026-12-19): both start in the two slots,
    // order by impact/tie-breakers only.
    assert.deepEqual(new Set(started.started), new Set(['rival', 'holder']));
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

// Per-project local-slot quota (owner, 2026-12-19): two projects at
// once, two local slots each, global capacity 4.
import { projectLocalLlmCap } from '../src/v2/scheduler.js';

test('projectLocalLlmCap: unset means global capacity, quota caps below it, 0 means no local work', () => {
  const prior = process.env.ARIAD_LOCAL_LLM_CAPACITY;
  process.env.ARIAD_LOCAL_LLM_CAPACITY = '4';
  try {
    assert.equal(projectLocalLlmCap({}), 4);
    assert.equal(projectLocalLlmCap({ localSlots: null }), 4);
    assert.equal(projectLocalLlmCap({ localSlots: 2 }), 2);
    assert.equal(projectLocalLlmCap({ localSlots: 99 }), 4, 'quota never exceeds the global capacity');
    assert.equal(projectLocalLlmCap({ localSlots: 0 }), 0);
    assert.equal(projectLocalLlmCap({ localSlots: '2' }), 4, 'non-integer quota is ignored');
  } finally {
    if (prior === undefined) delete process.env.ARIAD_LOCAL_LLM_CAPACITY;
    else process.env.ARIAD_LOCAL_LLM_CAPACITY = prior;
  }
});

function quotaFixture(projectId, { localSlots, resources }) {
  const dir = mkdtempSync(join(tmpdir(), `ariad-local-quota-${projectId}-`));
  const store = new SQLiteV2Store(join(dir, 'state.db'));
  store.createProject({
    id: projectId, spec: 'fixture', deliveryEnabled: true,
    unifiedTaskCompilerVersion: 1, deliveryPlanVersion: 3,
    ...(localSlots !== undefined ? { localSlots } : {}),
  });
  const roles = new RoleRegistry();
  roles.register('developer', {
    prepare: () => ({ provider: 'fake', resources: ['local-llm'] }),
    transition: () => { throw new Error('legacy role transition invoked'); },
  });
  let counter = 0;
  const provider = {
    id: 'fake',
    async start() { return { externalId: `${projectId}-${++counter}` }; },
    async poll() { return { state: 'RUNNING' }; },
    async cancel() {},
  };
  const providers = new ProviderRegistry(); providers.register(provider);
  const scheduler = new V2Scheduler({ store, roles, providers, resources });
  const addTasks = (n) => {
    for (let i = 0; i < n; i += 1) {
      store.createTask({
        id: `${projectId}-t${i}`, projectId, taskKind: 'MILESTONE_TASK', stage: 'developer',
        state: 'READY', milestoneId: 'A', executionMode: 'implementation',
        unifiedTaskSchemaVersion: 1, dependsOn: [], input: { milestoneId: 'A' }, history: [],
      });
    }
  };
  return { dir, store, scheduler, addTasks, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('two projects with localSlots=2 each run two local pipelines apiece under global capacity 4', async () => {
  const prior = process.env.ARIAD_LOCAL_LLM_CAPACITY;
  process.env.ARIAD_LOCAL_LLM_CAPACITY = '4';
  const resources = new ResourcePool({ 'local-llm': 4 });
  const a = quotaFixture('pa', { localSlots: 2, resources });
  const b = quotaFixture('pb', { localSlots: 2, resources });
  try {
    a.addTasks(4); b.addTasks(4);
    const firstA = await a.scheduler.tick('pa');
    assert.equal(firstA.started.length, 2, 'project A capped at its 2 slots, not the global 4');
    const firstB = await b.scheduler.tick('pb');
    assert.equal(firstB.started.length, 2, 'project B still gets its 2 slots; A cannot starve it');
    const secondA = await a.scheduler.tick('pa');
    assert.equal(secondA.started.length, 0);
    const secondB = await b.scheduler.tick('pb');
    assert.equal(secondB.started.length, 0);
    assert.equal(a.store.getProject('pa').localLlmHolderTaskIds.length, 2);
    assert.equal(b.store.getProject('pb').localLlmHolderTaskIds.length, 2);
  } finally {
    a.cleanup(); b.cleanup();
    if (prior === undefined) delete process.env.ARIAD_LOCAL_LLM_CAPACITY;
    else process.env.ARIAD_LOCAL_LLM_CAPACITY = prior;
  }
});

test('localSlots=1 caps a single project; unset quota may use the whole global capacity', async () => {
  const prior = process.env.ARIAD_LOCAL_LLM_CAPACITY;
  process.env.ARIAD_LOCAL_LLM_CAPACITY = '4';
  const capped = quotaFixture('pc', { localSlots: 1, resources: new ResourcePool({ 'local-llm': 4 }) });
  const uncapped = quotaFixture('pd', { resources: new ResourcePool({ 'local-llm': 4 }) });
  try {
    capped.addTasks(3);
    assert.equal((await capped.scheduler.tick('pc')).started.length, 1);
    uncapped.addTasks(4);
    assert.equal((await uncapped.scheduler.tick('pd')).started.length, 4, 'no quota: pre-quota behavior');
  } finally {
    capped.cleanup(); uncapped.cleanup();
    if (prior === undefined) delete process.env.ARIAD_LOCAL_LLM_CAPACITY;
    else process.env.ARIAD_LOCAL_LLM_CAPACITY = prior;
  }
});


test('setLocalSlots writes the manifest quota, requires STOPPED, and clears with null', async () => {
  const { AriadProjectManager } = await import('../src/runtime/project-manager.js');
  const { ARIAD_MODEL_ROLES } = await import('../src/runtime/role-models.js');
  const dir = mkdtempSync(join(tmpdir(), 'ariad-local-slots-'));
  try {
    const manager = new AriadProjectManager({ projectsRoot: dir });
    const models = Object.fromEntries(ARIAD_MODEL_ROLES.map(role => [role, 'fake/model']));
    manager.create('slots', { roleModels: models });
    assert.equal(manager.status('slots').localSlots ?? null, null, 'default: no per-project cap');
    manager.setLocalSlots('slots', { slots: 2 });
    assert.equal(manager.status('slots').localSlots, 2);
    assert.throws(() => manager.setLocalSlots('slots', { slots: -1 }), /localSlots must be/);
    assert.throws(() => manager.setLocalSlots('slots', { slots: 1.5 }), /localSlots must be/);
    manager.setDesiredState('slots', 'RUNNING');
    assert.throws(() => manager.setLocalSlots('slots', { slots: 3 }), /REQUIRES_STOPPED_PROJECT/);
    manager.setDesiredState('slots', 'STOPPED');
    manager.setLocalSlots('slots', { slots: null });
    assert.equal(manager.status('slots').localSlots, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
