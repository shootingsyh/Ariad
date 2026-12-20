// Triaged-fix placement (owner model, 2026-12-19): an issue fix is a
// general delivery task inserted into the current milestone's task
// list - there is no standalone issue queue and no queue field. The
// Tech Lead decides where it lands: beforeTaskIds names the tasks it
// must precede, and each named task that has not finished gains the
// fix as a dependsOn prerequisite. Shared by both stores (the
// versioned facade and the runtime store) so placement never drifts.

export const TERMINAL_TASK_STATES = new Set(['DONE', 'SKIPPED', 'OBSOLETE']);

// A task's milestone: its stored milestoneId, a milestone task's own
// id, or (flat milestone lists) its parentId.
export function milestoneIdOf(task) {
  if (!task) return null;
  if (task.milestoneId) return task.milestoneId;
  if (task.taskKind === 'MILESTONE_TASK') return task.id ?? null;
  return task.parentId ?? null;
}

// Milestone derivation, in order:
// 1. task.milestoneId (or the legacy ownerMilestoneId alias);
// 2. the milestone of the first beforeTaskIds target that has one -
//    inserting before a task puts the fix in that task's milestone;
// 3. the current active milestone: the milestone of the first
//    non-terminal delivery task (list order) that has one, else the
//    first delivery task's milestone, else null (no milestone yet -
//    the fix stands alone until a plan gives it one).
// parentId follows the flat-list shape: the milestone task id, unless
// the fix is itself a milestone task or the TL named a parent.
// featureId/checkIds pass through (ownerFeatureId is the legacy alias)
// so the fix declares the feature checks it implements like any task.
export function resolveTriagedFixPlacement({ task, beforeTasks = [], deliveryTasks = [] }) {
  const taskKind = task.taskKind ?? 'FEATURE_TASK';
  let milestoneId = task.milestoneId ?? task.ownerMilestoneId ?? null;
  if (taskKind === 'MILESTONE_TASK') milestoneId = task.id;
  if (!milestoneId) {
    for (const target of beforeTasks) {
      milestoneId = milestoneIdOf(target);
      if (milestoneId) break;
    }
  }
  if (!milestoneId) {
    const active = deliveryTasks.find(t => !TERMINAL_TASK_STATES.has(t.state) && milestoneIdOf(t));
    const any = deliveryTasks.find(t => milestoneIdOf(t));
    milestoneId = milestoneIdOf(active ?? any) ?? null;
  }
  const parentId = task.parentId
    ?? (milestoneId && milestoneId !== task.id ? milestoneId : null);
  return {
    milestoneId,
    parentId,
    featureId: task.featureId ?? task.ownerFeatureId ?? null,
    checkIds: [...(task.checkIds ?? [])],
  };
}

// Inserting the fix makes it a prerequisite of every wired
// beforeTaskIds target and (through parentage) of its parent
// milestone. That closes a cycle exactly when one of those tasks is
// already a transitive prerequisite of the fix - prerequisites being
// dependsOn edges plus children (a parent waits for its children).
export function assertNoInsertionCycle({ fixId, fixDependsOn = [], parentId = null, beforeTasks = [], allTasks = [] }) {
  const byId = new Map(allTasks.map(t => [t.id, t]));
  const children = new Map();
  for (const t of allTasks) {
    if (!t.parentId) continue;
    if (!children.has(t.parentId)) children.set(t.parentId, []);
    children.get(t.parentId).push(t.id);
  }
  const prerequisites = new Set();
  const stack = [...fixDependsOn];
  while (stack.length) {
    const id = stack.pop();
    if (prerequisites.has(id)) continue;
    prerequisites.add(id);
    const node = byId.get(id);
    if (node) stack.push(...(node.dependsOn ?? []));
    stack.push(...(children.get(id) ?? []));
  }
  const wired = beforeTasks
    .filter(t => !TERMINAL_TASK_STATES.has(t.state))
    .map(t => t.id);
  for (const id of [...wired, ...(parentId ? [parentId] : [])]) {
    if (prerequisites.has(id)) {
      throw new Error(`fix task insertion would create a dependency cycle: ${id} is already a prerequisite of ${fixId}`);
    }
  }
}
