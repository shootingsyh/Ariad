import test from 'node:test';
import assert from 'node:assert/strict';
import { V2Supervisor } from '../src/v2/supervisor.js';

// Restart orphans (owner-directed platform fix, 2026-11-28): when the
// platform loses a run - daemon restart, vanished run record
// (PI_RUN_NOT_FOUND) - the loss is the platform's, not the task's. The
// supervisor must record the interruption WITHOUT consuming an attempt,
// so a daemon crash cluster cannot burn a healthy task down the
// failure ladder into SYSTEM_BLOCKED (SRPG, 2026-11-22/25: one task
// died on PI_RUN_NOT_FOUND three times in a cycle).

function makeStore(tasks) {
  const byId = new Map(tasks.map(t => [t.id, structuredClone(t)]));
  return {
    byId, incidents: [],
    listTasksByStates(projectId, states) {
      return [...byId.values()].filter(t => t.projectId === projectId && states.includes(t.state));
    },
    listTasksByFlow(projectId, flowId) {
      return [...byId.values()].filter(t => t.projectId === projectId && t.flowId === flowId);
    },
    listTasksByScope(projectId) {
      return [...byId.values()].filter(t => t.projectId === projectId);
    },
    listAllTasks(projectId) {
      return [...byId.values()].filter(t => t.projectId === projectId);
    },
    getTask(id) { return byId.get(id) ?? null; },
    updateTask(id, version, patch) {
      const next = { ...byId.get(id), ...patch, version: byId.get(id).version + 1 };
      byId.set(id, next);
      return next;
    },
    appendTaskHistory(id, version, entry, updated) {
      const base = updated ?? byId.get(id);
      const next = { ...base, history: [...(base.history ?? []), entry], version: byId.get(id).version + 1 };
      byId.set(id, next);
      return next;
    },
    recordIncident(incident) { this.incidents.push(incident); },
    enqueuePlanningRequest() {},
  };
}

function workingTask(priorInterruptions) {
  return {
    id: 'T-orphan', projectId: 'p', taskKind: 'FEATURE_TASK', stage: 'developer',
    state: 'WORKING', version: 1, input: {}, artifacts: [],
    execution: { provider: 'fake', externalId: 'run-1', attemptId: 'a1' },
    history: priorInterruptions,
  };
}

const consumingInterruption = (failure) => ({
  type: 'SYSTEM_INTERRUPTION', role: 'developer', failure, consumeAttempt: true,
  at: '2026-11-22T00:00:00.000Z',
});

function makeSupervisor(store, poll) {
  return new V2Supervisor({
    store,
    providers: { get: () => ({ poll }) },
    resources: { release() {}, claim: () => true, recover() {} },
    startDiagnosisSession: async () => { throw new Error('no diagnosis in this test'); },
  });
}

test('a restart orphan does not consume an attempt and never blocks the task', async () => {
  // Two prior consuming interruptions: one more consumed attempt would
  // trip the failure ladder (systemFailureCount >= 2) and block.
  const store = makeStore([workingTask([consumingInterruption('boom-1'), consumingInterruption('boom-2')])]);
  const supervisor = makeSupervisor(store, async () => ({ state: 'LOST', failure: 'PI_RUN_NOT_FOUND', restartOrphan: true }));
  await supervisor.audit('p');
  const task = store.getTask('T-orphan');
  assert.equal(task.state, 'READY');
  const entry = task.history.at(-1);
  assert.equal(entry.type, 'SYSTEM_INTERRUPTION');
  assert.equal(entry.failure, 'PI_RUN_NOT_FOUND');
  assert.equal(entry.consumeAttempt, false);
  assert.equal(entry.restartOrphan, true);
});

test('a genuine lost run still consumes the ladder and blocks', async () => {
  const store = makeStore([workingTask([consumingInterruption('boom-1'), consumingInterruption('boom-2')])]);
  const supervisor = makeSupervisor(store, async () => ({ state: 'LOST', failure: 'EXECUTION_LOST' }));
  await supervisor.audit('p');
  const task = store.getTask('T-orphan');
  assert.equal(task.state, 'SYSTEM_BLOCKED');
  const entry = task.history.filter(e => e.type === 'SYSTEM_INTERRUPTION').at(-1);
  assert.equal(entry.consumeAttempt, true);
});
