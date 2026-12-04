import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteV2Store } from '../src/v2/sqlite-store.js';
import { VersionedStore } from '../src/v2/versioned-store.js';
import { createDefaultV2Roles } from '../src/v2/default-roles.js';

function makeWorld(t, projectId) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-cg-'));
  const file = join(dir, 'state.db');
  const store = new SQLiteV2Store(file);
  store.createProject({
    id: projectId, pmBinding: `pm:${projectId}`, mode: 'TAKEOVER',
    sourcePath: '/tmp/existing-repo', workspace: dir,
    versionedTree: true, takeoverReviewRequired: false, deliveryEnabled: true,
  });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const definitions = createDefaultV2Roles({ store, workspace: dir, providerId: 'fake', codeProviderId: 'ariad-code' });
  return { dir, file, store, definitions };
}

function criticTask(store, { projectId, batchId, round, request }) {
  store.enqueuePlanningRequest({ id: `${batchId}-req`, projectId, request });
  store.createPlanningBatch({
    projectId, batchId, requestIds: [`${batchId}-req`],
    tasks: [{
      id: `planner:${batchId}:critic-${round}`,
      stage: 'tech_lead_critic',
      taskKind: 'PLANNING',
      flowId: `planner:${projectId}:${batchId}`,
      input: { planningBatchId: batchId, purpose: 'PLANNER_CRITIC', round },
    }],
  });
  return store.getTask(`planner:${batchId}:critic-${round}`);
}

test('critic: an ISSUES verdict whose issues are all advisory opens no repair rounds', (t) => {
  const { store, definitions } = makeWorld(t, 'P-adv');
  const task = criticTask(store, { projectId: 'P-adv', batchId: 'batch-adv', round: 1, request: { purpose: 'UPDATE_DELIVERY_PLAN' } });
  const next = definitions.tech_lead_critic.transition({
    task,
    result: {
      outcome: 'ISSUES',
      summary: 'Only polish remains.',
      result: { issues: [
        { severity: 'advisory', text: 'Rename the milestone for clarity.' },
        { severity: 'advisory', text: 'Tighten a description.' },
      ] },
    },
  });
  assert.equal(next.state, 'DONE');
  assert.ok(next.skipTaskIds.includes('planner:batch-adv:repair-1'));
  assert.equal(next.transitionHistory.type, 'CRITIC_ADVISORY_ONLY');
  assert.equal(next.transitionHistory.issues.length, 2);
});

test('critic: a single blocking issue keeps the repair loop', (t) => {
  const { store, definitions } = makeWorld(t, 'P-block');
  const task = criticTask(store, { projectId: 'P-block', batchId: 'batch-block', round: 1, request: { purpose: 'UPDATE_DELIVERY_PLAN' } });
  const next = definitions.tech_lead_critic.transition({
    task,
    result: {
      outcome: 'ISSUES',
      result: { issues: [
        { severity: 'advisory', text: 'Polish.' },
        { severity: 'blocking', text: 'A required task is missing.' },
      ] },
    },
  });
  assert.equal(next.state, 'DONE');
  assert.equal(next.skipTaskIds, undefined);
  assert.equal(next.transitionHistory, undefined);
});

test('critic: ungraded legacy issues keep the repair loop', (t) => {
  const { store, definitions } = makeWorld(t, 'P-legacy');
  const task = criticTask(store, { projectId: 'P-legacy', batchId: 'batch-legacy', round: 2, request: { purpose: 'UPDATE_DELIVERY_PLAN' } });
  const next = definitions.tech_lead_critic.transition({
    task,
    result: { outcome: 'ISSUES', result: { issues: [{ text: 'No severity recorded.' }] } },
  });
  assert.equal(next.state, 'DONE');
  assert.equal(next.skipTaskIds, undefined);
});

test('critic: round 3 on an owner-directed batch escalates instead of opening repair-3', (t) => {
  const { store, definitions } = makeWorld(t, 'P-esc');
  const task = criticTask(store, {
    projectId: 'P-esc', batchId: 'batch-esc', round: 3,
    request: { purpose: 'LOCAL_REPLAN', instruction: 'Park the delivery milestone and seat its successor.' },
  });
  const next = definitions.tech_lead_critic.transition({
    task,
    result: { outcome: 'ISSUES', result: { issues: [{ severity: 'blocking', text: 'Protected children cannot be reparented.' }] } },
  });
  assert.equal(next.state, 'DONE');
  assert.deepEqual(next.skipTaskIds, ['planner:batch-esc:repair-3']);
  assert.equal(next.transitionHistory.type, 'CRITIC_OWNER_CONFLICT_ESCALATION');
});

test('critic: round 3 on an ordinary batch still opens repair-3', (t) => {
  const { store, definitions } = makeWorld(t, 'P-ord3');
  const task = criticTask(store, { projectId: 'P-ord3', batchId: 'batch-ord3', round: 3, request: { purpose: 'UPDATE_DELIVERY_PLAN' } });
  const next = definitions.tech_lead_critic.transition({
    task,
    result: { outcome: 'ISSUES', result: { issues: [{ severity: 'blocking', text: 'Still broken.' }] } },
  });
  assert.equal(next.state, 'DONE');
  assert.equal(next.skipTaskIds, undefined);
  assert.equal(next.transitionHistory, undefined);
});

test('PM: an empty acceptance on an owner-directed batch escalates to the human gate', (t) => {
  const { dir, file, store, definitions } = makeWorld(t, 'P-empty-esc');
  const vs = new VersionedStore(file);
  vs.initProject('P-empty-esc');
  vs.createDraft({ createdBy: 'tl' });
  vs.applyTreeOps([{ op: 'upsertTask', task: { id: 'ROOT', taskKind: 'MILESTONE_TASK', title: 'Root', intent: 'Ship it.', acceptanceCriteria: ['It ships.'], testStrategy: 'Run project E2E.' } }]);
  vs.promoteDraft({ approvedBy: 'pm' });
  vs.createDraft({ createdBy: 'tl' });
  const emptyHash = vs.diffDraft().diffHash;
  vs.close();
  store.enqueuePlanningRequest({
    id: 'esc-1', projectId: 'P-empty-esc',
    request: { purpose: 'LOCAL_REPLAN', instruction: 'Park the delivery milestone and seat its successor.' },
  });
  store.createPlanningBatch({
    projectId: 'P-empty-esc', batchId: 'batch-empty-esc', requestIds: ['esc-1'],
    tasks: [
      {
        id: 'TL-esc', stage: 'tech_lead', state: 'DONE',
        history: [{ type: 'ROLE_RESULT', role: 'tech_lead', outcome: 'PLANNED', result: { plan: { source: 'db-draft', version: 2 } } }],
      },
      {
        id: 'PM-esc', stage: 'pm', dependsOn: ['TL-esc'],
        input: { planningBatchId: 'batch-empty-esc', purpose: 'PLANNER_PM_REVIEW' },
      },
    ],
  });
  const landed = definitions.pm.transition({
    task: store.getTask('PM-esc'),
    result: { outcome: 'PLAN_ACCEPTED', result: { reason: 'Looks fine.', approvedDiffHash: emptyHash } },
  });
  assert.equal(landed.state, 'NEEDS_HUMAN');
  assert.equal(landed.transitionHistory.type, 'VERSIONED_TREE_PLAN_EMPTY_ESCALATION');
  assert.match(landed.transitionHistory.questions[0], /Park the delivery milestone/);
  const check = new VersionedStore(file);
  assert.equal(check.getProdVersion(), 1, 'escalation must not promote');
  check.close();
});
