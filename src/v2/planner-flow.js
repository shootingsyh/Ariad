import { TASK_KINDS } from './control-task-policy.js';

function taskId(batchId, name) {
  return `planner:${batchId}:${name}`;
}

// Simplified planning flow (owner model, 2026-12-19): the Tech Lead
// produces the whole change set in one pass - feature tree delta (when
// the change is a requirements change) plus the flat milestone task
// list with dependencies - and ONE deterministic validation gate
// (check coverage, dependency acyclicity, structural rules) decides
// promotion. The old decompose -> dependencies -> validate -> critic
// -> repair x3 loop is gone: it cost more planning sessions than the
// work it planned. PM review remains only where requirements change:
// initial/update plans (PM reviews the complete plan once) and local
// replans (PM settles the requirements side first, classifying the
// change as requirements vs implementation; a pure implementation
// change then only edits the current milestone task list and never
// touches the feature tree).
export const FEATURE_PASS_REQUEST_PURPOSES = ['INITIAL_PLAN', 'UPDATE_DELIVERY_PLAN'];
// Back-compat alias for callers that still name the old three-pass flow.
export const THREE_PASS_REQUEST_PURPOSES = FEATURE_PASS_REQUEST_PURPOSES;

export function usesFeaturePassFlow(requests) {
  return (requests ?? []).some(item => FEATURE_PASS_REQUEST_PURPOSES.includes(item?.request?.purpose));
}
export const usesThreePassFlow = usesFeaturePassFlow;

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

  const ids = {
    features: taskId(batchId, 'features'),
    requirementsDelta: taskId(batchId, 'requirements-delta'),
    decompose: taskId(batchId, 'decompose'),
    finalValidate: taskId(batchId, 'final-validate'),
    pmReview: taskId(batchId, 'pm-review'),
  };
  const common = { input: { planningBatchId: batchId } };
  const featurePass = usesFeaturePassFlow(requests);
  const hasLocalReplan = requests.some(item => item?.request?.purpose === 'LOCAL_REPLAN');

  const tasks = [];
  if (featurePass) {
    // One TL pass authors the whole feature tree (functional and
    // non-functional together) with each feature's user-perspective
    // check list, generated from the approved requirements.
    tasks.push({
      id: ids.features,
      stage: 'tech_lead',
      ...common,
      input: {
        ...common.input,
        purpose: 'PLANNER_FEATURES',
        requests: structuredClone(requests),
      },
    });
  }
  if (hasLocalReplan) {
    // PM first: classify requirements vs implementation change and
    // settle any requirements wording (with human approval) before
    // the Tech Lead plans from it.
    tasks.push({
      id: ids.requirementsDelta,
      stage: 'pm',
      ...common,
      input: {
        ...common.input,
        purpose: 'LOCAL_REPLAN_REQUIREMENTS',
        requests: structuredClone(requests),
      },
    });
  }
  const decomposeDependsOn = [
    ...(featurePass ? [ids.features] : []),
    ...(hasLocalReplan ? [ids.requirementsDelta] : []),
  ];
  tasks.push({
    id: ids.decompose,
    stage: 'tech_lead',
    ...(decomposeDependsOn.length ? { dependsOn: decomposeDependsOn } : {}),
    ...common,
    input: {
      ...common.input,
      purpose: 'PLANNER_DECOMPOSE',
      requests: structuredClone(requests),
    },
  });
  // The single deterministic gate. On failure the validator routes
  // back to the Tech Lead with the exact errors (gate repair return),
  // bounded by the usual escalation machinery - no critic rounds.
  tasks.push({
    id: ids.finalValidate,
    stage: 'plan_validator',
    dependsOn: [ids.decompose],
    ...common,
    input: { ...common.input, purpose: 'PLANNER_FINAL_VALIDATE' },
  });
  // PM review also closes a PM-revision batch: without it the revised
  // draft validates but never promotes (wordcount experiment 2026-12-19).
  const isPmRevision = requests.some(item => item?.request?.purpose === 'PM_PLAN_REVISION');
  if (featurePass || isPmRevision) {
    tasks.push({
      id: ids.pmReview,
      stage: 'pm',
      dependsOn: [ids.finalValidate],
      ...common,
      input: { ...common.input, purpose: 'PLANNER_PM_REVIEW' },
    });
  }
  return tasks;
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
