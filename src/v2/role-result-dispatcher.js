import { subPlanResultTransition } from './sub-plan-result-executor.js';
import { adhocResultTransition } from './adhoc-result-executor.js';
import { milestoneResultTransition } from './milestone-result-executor.js';
import { persistRoleExecutorTransition } from './role-executor-persistence.js';
import { isAdhocAnalysis, TASK_KINDS } from './control-task-policy.js';
import { integrityErrorOf } from './db-open-guard.js';

// Result advancement is dispatched by the task's single type field. Kinds
// with a dedicated executor machine resolve through it; every other kind
// (PLANNING, REVIEW_GATE, WORKFLOW, ...) advances through its role's
// transition, which for planner roles is itself DSL-backed. A dedicated
// executor may decline (null), in which case the role transition is the
// fallback — the same contract the old try-chain had, made explicit.
async function fallbackTransition(role, task, result) {
  if (typeof role.transition !== 'function') {
    throw new Error(`ROLE_TRANSITION_UNAVAILABLE:${task.stage}`);
  }
  return role.transition({ task, result });
}

function latestResult(task) {
  const history = task.history ?? [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]?.type === 'ROLE_RESULT' && history[i]?.role === task.stage) return history[i];
  }
  return null;
}

const DELIVERY_RESULT_STAGES = new Set([
  'developer', 'test_engineer', 'tester', 'reviewer', 'ux_reviewer', 'project_debugger',
]);

// ART_TASK stages with a dedicated executor route. The 'pm' stage an
// escalated art task can land on keeps the PM role's own transition.
const ART_RESULT_STAGES = new Set(['artist', 'art_reviewer', 'project_debugger']);

// Scheduler completion gate (owner rule, 2026-11-14): a delivery task
// whose latest UX verdict is NOT_PASS must not reach DONE through another
// stage's PASS. Observed failure: T-store-materials was closed on a
// reviewer PASS after a replan dropped the task's ux flag, while four UX
// NOT_PASS verdicts were still standing - the flagged assets shipped
// unreviewed. The gate keys off history, not the (losable) ux flag: any
// task that has ever been UX-reviewed stays in the UX regime until a UX
// PASS lands. Debugger/planning close-outs (blockedRoute/planningRequest)
// and the UX reviewer's own PASS are exempt.
export function latestUxOutcome(task) {
  const history = task?.history ?? [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry?.type === 'ROLE_RESULT' && entry?.role === 'ux_reviewer') return entry.outcome ?? null;
  }
  return null;
}

export function applyUxCompletionGate(task, next) {
  if (!next || next.state !== 'DONE') return next;
  if (next.blockedRoute || next.planningRequest) return next;
  if (task?.stage === 'ux_reviewer') return next;
  const uxOutcome = latestUxOutcome(task);
  if (uxOutcome === null || uxOutcome === 'PASS') return next;
  return {
    stage: 'ux_reviewer', state: 'READY',
    transitionHistory: {
      type: 'UX_COMPLETION_GATE', role: 'scheduler',
      reason: 'LATEST_UX_VERDICT_NOT_PASS', latestUxOutcome: uxOutcome,
      at: new Date().toISOString(),
    },
  };
}

export class RoleResultDispatcher {
  constructor({ store, roles, uxReviewEnabled = false }) {
    this.store = store;
    this.roles = roles;
    this.uxReviewEnabled = uxReviewEnabled;
  }

  #dispatchTable() {
    const milestone = (task, result, role) => (DELIVERY_RESULT_STAGES.has(task.stage)
      ? milestoneResultTransition(task, result, {
        uxReviewEnabled: this.uxReviewEnabled
          || (this.roles.roles?.get('reviewer')?.uxReviewEnabled === true
            || (!this.roles.roles && role.uxReviewEnabled === true)),
      })
      : null);
    return {
      [TASK_KINDS.NODE_PLANNING]: (task, result) => subPlanResultTransition(task, result),
      [TASK_KINDS.GLOBAL_REVIEW]: (task, result) => subPlanResultTransition(task, result),
      [TASK_KINDS.ADHOC_ANALYSIS]: (task, result) => adhocResultTransition(task, result),
      [TASK_KINDS.MILESTONE_TASK]: milestone,
      [TASK_KINDS.FEATURE_TASK]: milestone,
      [TASK_KINDS.INTEGRATION_TASK]: milestone,
      [TASK_KINDS.DIAGNOSTIC]: milestone,
      // uxReviewEnabled only steers the milestone 'reviewer' stage,
      // which ART_TASKs never enter.
      [TASK_KINDS.ART_TASK]: (task, result) => (ART_RESULT_STAGES.has(task.stage)
        ? milestoneResultTransition(task, result, { uxReviewEnabled: false })
        : null),
    };
  }

  async advanceResults(projectId, { adhocOnly = false } = {}) {
    // Result-acceptance integrity gate (2026-11-03 incident): a role
    // result was accepted and booked PLANNED against a store the same
    // session had just destroyed. Before accepting ANY result for this
    // project, verify the store's integrity; a damaged store refuses
    // acceptance (results stay RESULT_READY, nothing is booked) and an
    // incident is recorded instead.
    const integrityError = integrityErrorOf(this.store?.db);
    if (integrityError) {
      try {
        this.store?.recordIncident?.({
          projectId,
          taskId: null,
          kind: 'RESULT_ACCEPTANCE_REFUSED_DB_CORRUPT',
          error: integrityError,
        });
      } catch { /* the store may be too damaged to hold the record */ }
      return;
    }
    const table = this.#dispatchTable();
    for (const task of this.store.listTasksByStates(projectId, ['RESULT_READY'])) {
      if (task.state !== 'RESULT_READY') continue;
      if (adhocOnly && !isAdhocAnalysis(task)) continue;
      const result = latestResult(task);
      if (!result) throw new Error(`task ${task.id} is RESULT_READY without a role result`);
      const role = this.roles.get(task.stage);
      const entry = table[task.taskKind];
      try {
        const proposed = (entry ? entry(task, result, role) : null)
          ?? await fallbackTransition(role, task, result);
        const next = applyUxCompletionGate(task, proposed);
        await persistRoleExecutorTransition({ store: this.store, roles: this.roles, task, result, next });
      } catch (error) {
        // A transition that must wait for in-flight delivery execution is
        // deferred, not failed: the task stays RESULT_READY with its result
        // intact and a later tick retries the same transition.
        if (error?.code === 'UNIFIED_TASK_DELIVERY_IN_FLIGHT') continue;
        throw error;
      }
    }
  }
}
