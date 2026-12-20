import { TASK_KINDS } from './control-task-policy.js';

function taskId(batchId, name) {
  return `planner:${batchId}:${name}`;
}

// TL general agent (owner, 2026-12-19: "tl still does not go through
// tasks, make it a general agent; output still goes through a
// verifiable diff"). A planning batch is no longer a task chain
// (decompose -> final-validate -> pm-review). The claimed planning
// requests themselves are the wake source; the batch carries at most
// three phase records and NO dependsOn chain:
//
//   [requirements-delta (pm, LOCAL_REPLAN only)]
//   tl (tech_lead general agent wake record)
//   [pm-review (pm, requirements-changing batches only)]
//
// The TL record is an internal wake record, not delivery work: it is
// control-scope, never appears in the delivery task list, and exists
// only because dispatch/session/result persistence is task-row based
// (START events, execution handles, ROLE_RESULT history, NEEDS_HUMAN
// surfacing). Rebuilding that machinery off-table would duplicate the
// task system to save one row. Phase order is enforced by the
// scheduler via plannerPhaseReady below, not by dependsOn edges.
//
// The TL produces the whole change set in one pass - feature tree
// delta (requirements change) plus the flat milestone task list - as
// a structured DB draft diff via ariad_tree_patch. On submission the
// system runs the deterministic validation gate inline in the same
// result transition (validatePlanDraft): PASS promotes immediately
// (or hands to pm-review where requirements change), FAIL returns
// the exact errors to the same TL session for a bounded repair.
// PM keeps only the requirements side: authoring, local-replan
// classification, and review of requirements-changing plans. A pure
// implementation change never touches PM.
export const FEATURE_PASS_REQUEST_PURPOSES = ['INITIAL_PLAN', 'UPDATE_DELIVERY_PLAN'];

export function usesFeaturePassFlow(requests) {
  return (requests ?? []).some(item => FEATURE_PASS_REQUEST_PURPOSES.includes(item?.request?.purpose));
}

export function plannerFlowTasks(batchId, requests) {
  // Requirements-first flow (design 2026-10-31): a versioned iteration
  // whose requirements document is not yet human-approved starts with
  // a single PM authoring task, not a decomposition.
  if (requests.length === 1 && requests[0]?.request?.purpose === 'REQUIREMENTS_AUTHORING') {
    return [
      { id: taskId(batchId, 'requirements'), stage: 'pm', input: {
        planningBatchId: batchId, purpose: 'REQUIREMENTS_AUTHORING',
        requests: structuredClone(requests),
      } },
    ];
  }

  const featurePass = usesFeaturePassFlow(requests);
  const hasLocalReplan = requests.some(item => item?.request?.purpose === 'LOCAL_REPLAN');
  // PM review also closes a PM-revision batch: without it the revised
  // draft validates but never promotes (wordcount experiment 2026-12-19).
  const isPmRevision = requests.some(item => item?.request?.purpose === 'PM_PLAN_REVISION');

  const tasks = [];
  if (hasLocalReplan) {
    // PM first: classify requirements vs implementation change and
    // settle any requirements wording (with human approval) before
    // the Tech Lead plans from it.
    tasks.push({
      id: taskId(batchId, 'requirements-delta'),
      stage: 'pm',
      input: {
        planningBatchId: batchId,
        purpose: 'LOCAL_REPLAN_REQUIREMENTS',
        requests: structuredClone(requests),
      },
    });
  }
  tasks.push({
    id: taskId(batchId, 'tl'),
    stage: 'tech_lead',
    input: {
      planningBatchId: batchId,
      purpose: 'TL_PLANNING',
      requests: structuredClone(requests),
    },
  });
  if (featurePass || isPmRevision) {
    tasks.push({
      id: taskId(batchId, 'pm-review'),
      stage: 'pm',
      input: { planningBatchId: batchId, purpose: 'PLANNER_PM_REVIEW' },
    });
  }
  return tasks;
}

// Phase gate replacing the old dependsOn chain: a batch record is
// dispatchable only once the phase before it has settled. Keyed on
// purpose, not stage - escalation flips a record's stage (pm-review
// repaired by tech_lead, TL escalated to pm/debugger) without
// changing which phase it is.
export function plannerPhaseReady(task, flowTasks) {
  const purpose = task?.input?.purpose;
  const settled = sibling => ['DONE', 'SKIPPED'].includes(sibling.state);
  if (purpose === 'TL_PLANNING') {
    return (flowTasks ?? [])
      .filter(sibling => sibling.id !== task.id && sibling.input?.purpose === 'LOCAL_REPLAN_REQUIREMENTS')
      .every(settled);
  }
  if (purpose === 'PLANNER_PM_REVIEW') {
    return (flowTasks ?? [])
      .filter(sibling => sibling.id !== task.id && sibling.input?.purpose === 'TL_PLANNING')
      .every(settled);
  }
  return true;
}

export function createNextPlanningBatch({ store, projectId }) {
  const claimed = store.listClaimedPlanningBatches(projectId);
  if (claimed.length > 0) return { batchId: claimed[0], existing: true };

  const pending = store.listPlanningRequests(projectId, { states: ['PENDING'] });
  if (pending.length === 0) return null;

  const first = pending[0].sequence;
  const last = pending[pending.length - 1].sequence;
  const batchId = `batch-${first}-${last}`;
  const requestSnapshot = pending.map(item => ({
    id: item.id,
    sequence: item.sequence,
    createdAt: item.createdAt,
    request: structuredClone(item.request),
    context: structuredClone(item.context),
  }));

  return store.createPlanningBatch({
    projectId,
    batchId,
    requestIds: pending.map(item => item.id),
    tasks: plannerFlowTasks(batchId, requestSnapshot).map(task => ({
      ...task,
      taskKind: TASK_KINDS.PLANNING,
    })),
  });
}

export function isPlannerTask(task) {
  return task?.taskKind === TASK_KINDS.PLANNING
    && typeof task.flowId === 'string'
    && task.flowId.startsWith('planner:');
}

export function plannerBatchIdFromTask(task) {
  return task?.input?.planningBatchId ?? null;
}
