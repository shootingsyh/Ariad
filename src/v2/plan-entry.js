/** Unified planning entry (owner, 2026-12-19: "merge these too - the
 * goal is a feature tree and a bunch of tasks by milestone; still
 * being worked on is a replan, done is an iterate, none is a
 * takeover"). begin-iteration / replan / takeover were three operator
 * entrances to the same product: a feature tree with checks plus a
 * flat milestone task list, produced by the TL general agent as a
 * verifiable diff. There is now ONE entrance - `ariad project plan
 * <name> <instruction>` - and the system picks the path
 * deterministically from project state, never from which command the
 * operator happened to run:
 *
 *   no feature tree in prod            -> takeover
 *   tree, delivery not all terminal    -> replan
 *   tree, every delivery task terminal -> iterate
 *
 * All three paths share the TL diff + deterministic validation gate +
 * promote machinery; they differ only in the PM phases around the TL
 * (planner-flow.js) and in the guidance below. */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { scopeOfTask } from './control-task-policy.js';
import { VersionedStore } from './versioned-store.js';

export const PLAN_PATHS = ['takeover', 'replan', 'iterate'];

// The path a planning request belongs to. New requests carry
// purpose 'PLAN' with an explicit path chosen at enqueue time by
// determinePlanPath. Requests enqueued by the retired entrances
// (LOCAL_REPLAN / INITIAL_PLAN / UPDATE_DELIVERY_PLAN) may still be
// pending in a stopped project's store; they drain through the same
// flow under their equivalent path - no migration, no stranded batch.
export function planPathOfRequest(request) {
  if (!request) return null;
  if (request.purpose === 'PLAN') {
    return PLAN_PATHS.includes(request.path) ? request.path : 'replan';
  }
  if (request.purpose === 'LOCAL_REPLAN') return 'replan';
  if (request.purpose === 'INITIAL_PLAN' || request.purpose === 'UPDATE_DELIVERY_PLAN') return 'takeover';
  return null;
}

export function planPathsOfRequests(requests) {
  const paths = new Set();
  for (const item of requests ?? []) {
    const path = planPathOfRequest(item?.request ?? item);
    if (path) paths.add(path);
  }
  return paths;
}

// Existing product code in the workspace (anything beyond Ariad's own
// state and VCS metadata): the takeover path then reverse-engineers
// the tree from code, and its checks are code-inferred. An empty
// workspace is the same path with nothing to infer from - the tree is
// built from the approved requirements alone.
export function workspaceHasExistingCode(workspace) {
  if (!workspace || !existsSync(workspace)) return false;
  try {
    return readdirSync(workspace).some(name => !['.git', '.ariad', '.gitignore'].includes(name));
  } catch {
    return false;
  }
}

// Deterministic path selection from durable state only: the prod
// feature tree (spec contracts) and the delivery task states. No
// operator choice, no model judgment.
export function determinePlanPath({ store, projectId, workspace = null }) {
  let featureCount = 0;
  let prodVersion = null;
  const dbPath = store?.filePath ?? (workspace ? join(workspace, '.ariad', 'state.db') : null);
  if (dbPath && existsSync(dbPath)) {
    const vs = new VersionedStore(dbPath);
    try {
      prodVersion = vs.getProdVersion();
      if (prodVersion != null) {
        featureCount = vs.listSpecContracts(prodVersion)
          .filter(c => (c.nodeType ?? c.kind) === 'feature').length;
      }
    } catch {
      featureCount = 0;
    } finally {
      vs.close();
    }
  }
  const delivery = (store?.listAllTasks?.(projectId) ?? [])
    .filter(task => scopeOfTask(task) === 'delivery');
  const terminal = delivery.filter(task => ['DONE', 'OBSOLETE'].includes(task.state));
  const evidence = {
    prodVersion,
    featureCount,
    deliveryTotal: delivery.length,
    deliveryTerminal: terminal.length,
    existingCode: workspaceHasExistingCode(workspace),
  };
  if (featureCount === 0) return { path: 'takeover', ...evidence };
  if (delivery.length > 0 && terminal.length === delivery.length) {
    return { path: 'iterate', ...evidence };
  }
  return { path: 'replan', ...evidence };
}

const COMMON_BOUNDARY = [
  'Never modify, remove, or re-run DONE work or work in flight (WORKING / RESULT_READY); executed-work protection at promotion is a backstop, not permission to try.',
  'Do not stop the project or archive its store; the plan lands as a draft diff through the deterministic gate.',
].join(' ');

export const PLAN_GUIDANCE = {
  takeover: [
    'TAKEOVER PATH (no feature tree exists yet): build the whole product record in this batch - the feature tree with user-perspective check lists, the feature documents generated from the approved requirements, and the flat milestone task list claiming every check.',
    'Inventory the existing code, tests, assets and docs first; work the records prove done is an immutable DONE baseline - never re-plan or re-run it, and reuse existing implementation instead of scheduling its recreation.',
    'CHECK PROVENANCE (deterministic gate enforces it): every check carries a source marker in the diff. A check reverse-engineered from existing code is {source: "code-inferred", confidence: "low"} - it describes behavior the code happens to have, not behavior anyone required. A check taken from the approved requirements is {source: "requirements"}. Never present a code-inferred check as a requirement.',
    COMMON_BOUNDARY,
  ].join(' '),
  replan: [
    'REPLAN PATH (a feature tree exists and the current milestone is not terminal): actualize this project-owner decision as the smallest correct change to the current plan.',
    'The PM gate before you classifies the change: a requirements change moves the feature tree and its checks first, then the task list; a pure implementation change edits only the current milestone flat task list and never touches the feature tree or feature documents.',
    'You may amend not-yet-started features and tasks, add bounded new tasks, and remove not-yet-started tasks (a task removed from the spec is obsoleted at promotion). Leave every unrelated part of the plan untouched.',
    COMMON_BOUNDARY,
  ].join(' '),
  iterate: [
    'ITERATE PATH (a feature tree exists and every delivery task is terminal - the previous milestone round is done): fold the new requirements into the existing feature tree and open a NEW milestone for the new work.',
    'The completed tree and its DONE tasks are the baseline: keep their ids and checks, add or amend features and checks only where the new requirements move behavior, and claim every new or changed check from tasks in the new milestone. Do not re-plan, re-run, or reopen finished work.',
    'New checks carry a source marker in the diff ({source: "requirements"} for checks from the approved requirements; {source: "code-inferred", confidence: "low"} for any check reverse-engineered from code).',
    COMMON_BOUNDARY,
  ].join(' '),
};
