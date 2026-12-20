import { TASK_KINDS } from './control-task-policy.js';
import { planPathsOfRequests } from './plan-entry.js';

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
//   [requirements-delta (pm, replan/iterate paths)]
//   tl (tech_lead general agent wake record)
//   [pm-review (pm, takeover/iterate paths)]
//
// The TL record is an internal wake record, not delivery work: it is
// control-scope, never appears in the delivery task list, and exists
// only because dispatch/session/result persistence is task-row based
// (START events, execution handles, ROLE_RESULT history, NEEDS_HUMAN
// surfacing). Rebuilding that machinery off-table would duplicate the
// task system to save one row. Phase order is enforced by the
// scheduler via plannerPhaseReady below, not by dependsOn edges.
//
// One entrance, three paths (owner, 2026-12-19; plan-entry.js): the
// batch shape follows the path the system determined from state.
//   takeover - TL builds tree+checks+milestones, PM reviews the diff
//     (and the one-time human takeover gate parks there when the tree
//     was reverse-engineered from existing code). Requirements
//     authoring, when the document is not yet approved, runs as its
//     own preceding batch (see enqueuePlan).
//   replan - PM first classifies requirements vs implementation
//     change and settles any requirements wording (with human
//     approval); the TL diff then promotes inline on gate PASS - a
//     pure implementation change never touches PM review, and a
//     requirements change was already gated at the delta.
//   iterate - PM delta folds the new requirements in, TL opens the
//     new milestone, PM reviews the diff before promotion.
// PM keeps only the requirements side: authoring, classification, and
// review of tree-building / new-milestone plans.
export function usesFeaturePassFlow(requests) {
  const paths = planPathsOfRequests(requests);
  return paths.has('takeover') || paths.has('iterate');
}

export function plannerFlowTasks(batchId, requests) {
  // Requirements-first flow (design 2026-10-31): a project whose
  // requirements document is not yet human-approved starts with a
  // single PM authoring task, not a decomposition. On approval the
  // PM transition enqueues the PLAN request that continues the same
  // entrance.
  if (requests.length === 1 && requests[0]?.request?.purpose === 'REQUIREMENTS_AUTHORING') {
    return [
      { id: taskId(batchId, 'requirements'), stage: 'pm', input: {
        planningBatchId: batchId, purpose: 'REQUIREMENTS_AUTHORING',
        requests: structuredClone(requests),
      } },
    ];
  }

  const paths = planPathsOfRequests(requests);
  const needsRequirementsDelta = paths.has('replan') || paths.has('iterate');
  // PM review also closes a PM-revision batch: without it the revised
  // draft validates but never promotes (wordcount experiment 2026-12-19).
  const isPmRevision = requests.some(item => item?.request?.purpose === 'PM_PLAN_REVISION');

  const tasks = [];
  if (needsRequirementsDelta) {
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
  if (usesFeaturePassFlow(requests) || isPmRevision) {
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
