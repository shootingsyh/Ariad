import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authorshipResultsForBatch,
  derivedSweepAccounting,
} from '../src/v2/sweep-accounting.js';
import { plannerPrompt, SWEEP_ACCOUNTING_MANDATE } from '../src/v2/role-prompts.js';

const BASE = ['T-battle', 'T-combat', 'I-root'];

test('derivedSweepAccounting: every base task accounted for from the diff itself', () => {
  const diff = {
    tasks: { added: ['T-new'], removed: ['I-root'], changed: ['T-battle'] },
    contracts: { added: [], removed: [], changed: [] },
    detail: {
      tasks: { 'T-battle': { acceptanceCriteria: { from: ['a'], to: ['b'] }, title: { from: 'x', to: 'y' } } },
      contracts: {},
    },
  };
  const entries = derivedSweepAccounting(diff, BASE);
  const byId = Object.fromEntries(entries.map(e => [e.taskId, e]));
  assert.equal(byId['T-battle'].disposition, 'revised');
  assert.match(byId['T-battle'].reason, /acceptanceCriteria/);
  assert.match(byId['T-battle'].reason, /title/);
  assert.equal(byId['T-combat'].disposition, 'non-conflicting');
  assert.equal(byId['I-root'].disposition, 'retired');
  assert.equal(byId['T-new'].disposition, 'created');
  assert.equal(entries.length, 4);
});

test('derivedSweepAccounting: empty diff accounts every base task as non-conflicting', () => {
  const diff = { tasks: { added: [], removed: [], changed: [] }, contracts: { added: [], removed: [], changed: [] }, detail: { tasks: {}, contracts: {} } };
  const entries = derivedSweepAccounting(diff, BASE);
  assert.equal(entries.length, 3);
  assert.ok(entries.every(e => e.disposition === 'non-conflicting'));
  assert.deepEqual(derivedSweepAccounting(diff, []), []);
  assert.deepEqual(derivedSweepAccounting(null, null), []);
});

const roleResult = (result) => [{ type: 'ROLE_RESULT', role: 'tech_lead', result }];
const batchTasks = () => [
  { id: 'planner:b:tl', projectId: 'p', input: { planningBatchId: 'b', purpose: 'TL_PLANNING' }, history: roleResult({ draftVersion: 47 }) },
  { id: 'planner:b:pm-review', projectId: 'p', input: { planningBatchId: 'b', purpose: 'PLANNER_PM_REVIEW' }, history: roleResult({}) },
  { id: 'planner:other:tl', projectId: 'p', input: { planningBatchId: 'other', purpose: 'TL_PLANNING' }, history: roleResult({}) },
];

test('authorshipResultsForBatch: TL wake record only, latest result per task', () => {
  const store = { listAllTasks: () => batchTasks() };
  const out = authorshipResultsForBatch(store, { projectId: 'p', input: { planningBatchId: 'b' } });
  assert.deepEqual(out.map(item => item.taskId), ['planner:b:tl']);
  assert.equal(out[0].result.draftVersion, 47);
});

test('authorshipResultsForBatch: no authorship from non-TL callers or records', () => {
  const store = { listAllTasks: () => [] };
  const pmReviewTask = {
    id: 'planner:b:pm-review',
    projectId: 'p',
    input: { planningBatchId: 'b', purpose: 'PLANNER_PM_REVIEW' },
    history: [{ type: 'ROLE_RESULT', role: 'tech_lead', result: {} }],
  };
  assert.deepEqual(authorshipResultsForBatch(store, pmReviewTask), []);
});

const storeOf = (tasks, requests = []) => ({
  listPlanningRequests: () => requests,
  listTasks: () => tasks,
  listAllTasks: () => tasks,
  listTasksByStates: () => tasks,
  listTasksByFlow: () => tasks,
  listTasksByScope: () => tasks,
  listHumanDecisions: () => [],
});

test('plannerPrompt TL_PLANNING: derived sweep note, humanDecisions payload, decision check', () => {
  const decisionTask = { id: 'planner:b:pm-review', projectId: 'P', history: [{ type: 'HUMAN_DECISION', at: '2026-01-01T00:00:00Z', decision: 'Keep the support-pair scope as approved.' }] };
  const store = storeOf([decisionTask]);
  store.listHumanDecisions = () => [
    { taskId: 'planner:b:pm-review', at: '2026-01-01T00:00:00Z', decision: 'Keep the support-pair scope as approved.' },
  ];
  const prompt = plannerPrompt({
    store,
    project: { id: 'P', spec: null, mode: 'NEW' },
    artifactRoot: '/tmp',
    task: { id: 'planner:b:tl', projectId: 'P', input: { purpose: 'TL_PLANNING', requests: [{ request: { purpose: 'PM_PLAN_REVISION', guidance: 'g', reason: 'r', rejectedDraftVersion: 3 } }] } },
  });
  // The derived-accounting mandate.
  assert.match(prompt, /SWEEP ACCOUNTING IS DERIVED, NOT AUTHORED/);
  assert.doesNotMatch(prompt, /at the TOP LEVEL of the result/);
  // Project-wide human decisions reach the Tech Lead, as they reach the PM.
  assert.match(prompt, /"humanDecisions": \[/);
  assert.match(prompt, /Keep the support-pair scope as approved\./);
  // The revision section orders a decision check, and the system prompt
  // states the precedence order.
  assert.match(prompt, /DECISION CHECK/);
  assert.match(prompt, /AUTHORITY AND PRECEDENCE/);
});
